import {
  AcpRegistryOperationError,
  type AcpRegistryDeleteSessionInput,
  type AcpRegistryDeleteSessionResult,
  type AcpRegistryImportSessionInput,
  type AcpRegistryImportSessionResult,
  type AcpRegistryListSessionsInput,
  type AcpRegistryListSessionsResult,
} from "@t3tools/contracts/acpRegistry";
import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const encodeSessionIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export const importedThreadId = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
}) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: input.driver,
    providerInstanceId: input.instanceId,
    nativeThreadId: input.sessionId,
  });

export class AcpRegistrySessions extends Context.Service<
  AcpRegistrySessions,
  {
    readonly project: (projectId: ProjectId) => Effect.Effect<Project, AcpRegistryOperationError>;
    readonly sessionManager: (instanceId: ProviderInstanceId) => Effect.Effect<
      {
        readonly instance: ProviderInstance;
        readonly manager: NonNullable<ProviderInstance["acpSessionManagement"]>;
      },
      AcpRegistryOperationError
    >;
    readonly findOwner: (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly sessionId: string;
    }) => Effect.Effect<ThreadId | null, AcpRegistryOperationError>;
    readonly listSessions: (
      input: AcpRegistryListSessionsInput,
    ) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly deleteSession: (
      input: AcpRegistryDeleteSessionInput,
    ) => Effect.Effect<AcpRegistryDeleteSessionResult, AcpRegistryOperationError>;
    /**
     * Binds a native ACP session to a T3 thread and copies its history in. Importing a
     * session whose thread still lacks its history repairs that thread instead.
     */
    readonly importSession: (
      input: AcpRegistryImportSessionInput,
    ) => Effect.Effect<AcpRegistryImportSessionResult, AcpRegistryOperationError>;
  }
>()("t3/provider/AcpRegistrySessions") {}

const make = Effect.gen(function* () {
  const projectService = yield* ProjectService.ProjectService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;

  const project = Effect.fn("AcpRegistrySessions.project")(function* (projectId: ProjectId) {
    const found = yield* projectService.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "project_not_found",
            message: `Project ${projectId} is unavailable.`,
            cause,
          }),
      ),
    );
    return yield* Effect.fromOption(
      found,
      () =>
        new AcpRegistryOperationError({
          reason: "project_not_found",
          message: `Project ${projectId} was not found.`,
        }),
    );
  });

  const sessionManager = Effect.fn("AcpRegistrySessions.sessionManager")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* providerInstances.getInstance(instanceId);
    if (instance === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "instance_not_found",
        message: `Provider instance ${instanceId} was not found.`,
      });
    }
    if (instance.acpSessionManagement === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: `Provider instance ${instanceId} does not expose ACP session management.`,
      });
    }
    return { instance, manager: instance.acpSessionManagement };
  });

  interface NativeOwner {
    readonly threadId: ThreadId | null;
    readonly nodeOwned: boolean;
  }

  const findOwners = Effect.fn("AcpRegistrySessions.findOwners")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionIds: ReadonlyArray<string>;
  }) {
    const rows = yield* sql<{
      readonly session_id: string;
      readonly thread_id: string | null;
      readonly owner_node_id: string | null;
    }>`
      SELECT wanted.value AS session_id, COALESCE(owned.thread_id, node.thread_id) AS thread_id,
        owned.owner_node_id
      FROM json_each(${encodeSessionIds(input.sessionIds)}) AS wanted
      CROSS JOIN orchestration_v2_projection_provider_threads AS owned
      LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = owned.owner_node_id
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = COALESCE(owned.thread_id, node.thread_id)
      WHERE owned.driver = ${input.driver}
        AND owned.provider_instance_id = ${input.instanceId}
        AND (
          CASE WHEN json_valid(owned.payload_json) THEN json_extract(owned.payload_json, '$.nativeThreadRef.nativeId') END
        ) = wanted.value
        AND (owned.driver = 'kiro' OR thread.deleted_at IS NULL)
      ORDER BY (thread.deleted_at IS NULL) DESC, thread.updated_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect the native ACP session owner.",
            cause,
          }),
      ),
    );
    const owners = new Map<string, NativeOwner>();
    for (const row of rows) {
      if (!owners.has(row.session_id)) {
        owners.set(row.session_id, {
          threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
          nodeOwned: row.owner_node_id !== null,
        });
      }
    }
    return owners;
  });

  const owner = Effect.fn("AcpRegistrySessions.owner")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionId: string;
  }) {
    const owners = yield* findOwners({ ...input, sessionIds: [input.sessionId] });
    return owners.get(input.sessionId);
  });

  const inWorkspace = (
    session: AcpRegistryListSessionsResult["sessions"][number],
    workspaceRoot: string,
  ) => path.isAbsolute(session.cwd) && path.resolve(session.cwd) === path.resolve(workspaceRoot);

  const requireListed = Effect.fn("AcpRegistrySessions.requireListed")(function* (
    manager: NonNullable<ProviderInstance["acpSessionManagement"]>,
    workspaceRoot: string,
    sessionId: string,
    reason: "session_import_failed" | "session_delete_failed",
  ) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 64; page += 1) {
      const listed = yield* manager.listSessions({
        cwd: workspaceRoot,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (
        listed.sessions.some(
          (session) => session.sessionId === sessionId && inWorkspace(session, workspaceRoot),
        )
      )
        return;
      const next = listed.nextCursor;
      if (next === null || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return yield* new AcpRegistryOperationError({
      reason,
      message:
        "The native ACP session is not available in this project's session list. Refresh the session browser and try again.",
    });
  });

  const deleteSession = Effect.fn("AcpRegistrySessions.deleteSession")(function* (
    input: AcpRegistryDeleteSessionInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canDelete !== true)
      return yield* new AcpRegistryOperationError({
        reason: "session_delete_unsupported",
        message: "The ACP agent does not advertise session deletion.",
      });
    const ownership = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const refuseOwned = Effect.fn("AcpRegistrySessions.refuseOwnedDeletion")(function* () {
      const existing = yield* owner(ownership);
      const legacy =
        existing === undefined
          ? yield* threadManagement.getThreadShell(importedThreadId(ownership)).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryOperationError({
                    reason: "session_delete_failed",
                    message: "Could not inspect the imported ACP session mapping.",
                    cause,
                  }),
              ),
            )
          : null;
      if (existing !== undefined || legacy !== null)
        return yield* new AcpRegistryOperationError({
          reason: "session_delete_failed",
          message:
            instance.driverKind === "kiro"
              ? "This native ACP session belongs to a T3 thread and cannot be deleted here."
              : "Delete the imported T3 thread before deleting its native ACP session.",
        });
    });
    yield* refuseOwned();
    if (instance.driverKind === "kiro") {
      yield* requireListed(manager, workspaceRoot, input.sessionId, "session_delete_failed");
      yield* refuseOwned();
    }
    yield* manager.deleteSession({ cwd: workspaceRoot, sessionId: input.sessionId });
    return { deleted: true } as const;
  }, coordinator.withSessionMutation);

  const importSession = Effect.fn("AcpRegistrySessions.importSession")(function* (
    input: AcpRegistryImportSessionInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const providerSnapshot = yield* instance.snapshot.getSnapshot;
    if (
      providerSnapshot.nativeSessions?.canLoad !== true &&
      providerSnapshot.nativeSessions?.canResume !== true
    ) {
      return yield* new AcpRegistryOperationError({
        reason: "session_resume_unsupported",
        message: "The ACP agent cannot load or resume native sessions.",
      });
    }
    if (instance.driverKind === "kiro")
      yield* requireListed(manager, workspaceRoot, input.sessionId, "session_import_failed");
    const ownership = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const owned = yield* owner(ownership);
    if (owned?.threadId === null)
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "This native ACP session already belongs to unavailable T3 work.",
      });
    const threadId = owned?.threadId ?? importedThreadId(ownership);
    const existing = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect the imported ACP session mapping.",
            cause,
          }),
      ),
    );
    const copyHistory = (threadId: ThreadId) =>
      agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message:
                cause._tag === "NativeHistoryUnsupportedError"
                  ? "This agent can resume the session but cannot load its history."
                  : "Could not import the ACP session history.",
              threadId,
              cause,
            }),
        ),
        Effect.as({ threadId, imported: true } as const),
      );
    if (existing !== null) {
      if (existing.deletedAt !== null)
        return yield* new AcpRegistryOperationError({
          reason: "session_import_failed",
          message: "This native ACP session already belongs to an unavailable T3 thread.",
        });
      // A derived ID alone does not verify the native session binding for a cross-project repair.
      if (owned?.nodeOwned || (owned === undefined && existing.projectId !== input.projectId))
        return { threadId, imported: false } as const;
      const repairing = AgentSessionImporter.isNativeHistoryPending({
        historyOrigin: existing.historyOrigin,
        hasRun: existing.latestRunId !== null,
      });
      if (!repairing) return { threadId, imported: false } as const;
      return yield* copyHistory(threadId);
    }

    if (owned !== undefined)
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "This native ACP session already belongs to an unavailable T3 thread.",
      });
    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === input.instanceId,
    );
    const model =
      provider?.models.find((candidate) => candidate.isDefault)?.slug ??
      provider?.models[0]?.slug ??
      "default";
    const commandId = CommandId.make(yield* random.uuidV4());
    const launched = yield* Effect.result(
      startup.enqueueCommand(
        threadLaunch.launch({
          commandId,
          projectId: input.projectId,
          title: input.title ?? "Imported ACP session",
          modelSelection: { instanceId: input.instanceId, model },
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          importedNativeThread: {
            ref: {
              driver: instance.driverKind,
              nativeId: input.sessionId,
              strength: "strong",
            },
            metadata: {
              itemIdentityVersion: 2,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
            },
          },
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    );
    if (Result.isFailure(launched)) {
      const racedOwner = yield* owner(ownership).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not inspect the imported ACP session after launch failed.",
              cause,
            }),
        ),
      );
      if (racedOwner?.threadId) return { threadId: racedOwner.threadId, imported: false } as const;
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not create a T3 thread for the ACP session.",
        cause: launched.failure,
      });
    }
    // The launched thread stays history-pending, so importing this session again repairs it.
    return yield* copyHistory(launched.success.threadId);
  }, coordinator.withSessionMutation);

  const listSessions = Effect.fn("AcpRegistrySessions.listSessions")(function* (
    input: AcpRegistryListSessionsInput,
  ) {
    const targetProject = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    // Only a probed agent advertises listing, so a read never installs or first-starts one.
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canList !== true) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The ACP agent does not advertise session listing.",
      });
    }
    const listed = yield* manager.listSessions({
      cwd: targetProject.workspaceRoot,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const inScope = listed.sessions.filter((session) =>
      inWorkspace(session, targetProject.workspaceRoot),
    );
    if (inScope.length === 0) return { ...listed, sessions: inScope };
    const owners = yield* findOwners({
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionIds: inScope.map((session) => session.sessionId),
    });
    const candidates = inScope.flatMap((session) => {
      const owned = owners.get(session.sessionId);
      if (owned?.threadId === null) return [];
      return [
        {
          session,
          owned,
          threadId:
            owned?.threadId ??
            importedThreadId({
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: session.sessionId,
            }),
        },
      ];
    });
    const shellSnapshot = yield* threadManagement
      .getShellSnapshot({ threadIds: candidates.map(({ threadId }) => threadId) })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not inspect existing imported ACP sessions.",
              cause,
            }),
        ),
      );
    const shells = new Map(
      [...shellSnapshot.threads, ...shellSnapshot.archivedThreads].map((thread) => [
        thread.id,
        thread,
      ]),
    );
    const sessions = candidates.flatMap(({ session, threadId, owned }) => {
      const thread = shells.get(threadId);
      if (thread === undefined && owned !== undefined) return [];
      return {
        ...session,
        importedThreadId: thread === undefined ? null : threadId,
        ...(thread !== undefined &&
        !owned?.nodeOwned &&
        AgentSessionImporter.isNativeHistoryPending({
          historyOrigin: thread.historyOrigin,
          hasRun: thread.latestRunId !== null,
        })
          ? { nativeHistoryPending: true }
          : {}),
      };
    });
    return { ...listed, sessions };
  });

  return AcpRegistrySessions.of({
    project,
    sessionManager,
    findOwner: Effect.fn("AcpRegistrySessions.findOwner")((input) =>
      owner(input).pipe(Effect.map((owned) => owned?.threadId ?? null)),
    ),
    listSessions,
    deleteSession,
    importSession,
  });
});

export const layer = Layer.effect(AcpRegistrySessions, make);
