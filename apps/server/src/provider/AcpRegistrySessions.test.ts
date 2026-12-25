import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AcpRegistryListSessionsResult } from "@t3tools/contracts/acpRegistry";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { assert, describe, it } from "@effect/vitest";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import {
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acp-test");
const acpProjectId = ProjectId.make("project:acp");

const makeTestAcpProvider = (): ServerProvider => ({
  instanceId: acpInstanceId,
  driver: acpDriver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  nativeSessions: { canList: true, canLoad: true, canResume: true, canDelete: true },
});

const makeAcpInstance = (
  acpSessionManagement: NonNullable<ProviderInstance["acpSessionManagement"]>,
): ProviderInstance => {
  const provider = makeTestAcpProvider();
  return {
    instanceId: acpInstanceId,
    driverKind: acpDriver,
    continuationIdentity: defaultProviderContinuationIdentity({
      driverKind: acpDriver,
      instanceId: acpInstanceId,
    }),
    displayName: "ACP Test",
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: acpDriver,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId: acpInstanceId,
      driver: acpDriver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("session opening is not exercised by AcpRegistrySessions"),
    },
    textGeneration: fromRunner("acp-test", () =>
      Effect.die("text generation is not exercised by AcpRegistrySessions"),
    ),
    acpSessionManagement,
  };
};

const seedAcpThread = Effect.fn("test.seedAcpThread")(function* (
  sessionId: string,
  options: {
    readonly imported: boolean;
    readonly ran: boolean;
    readonly nativeId?: string;
    readonly archived?: boolean;
    readonly updatedAt?: string;
  },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe(options.updatedAt ?? "2026-10-23T00:00:00.000Z");
  const threadId =
    options.nativeId === undefined
      ? AcpRegistrySessions.importedThreadId({
          driver: acpDriver,
          instanceId: acpInstanceId,
          sessionId,
        })
      : ThreadId.make(sessionId);
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(
      `${sessionId}:created`,
      makeThread(threadId, now, {
        projectId: acpProjectId,
        title: sessionId,
        providerInstanceId: acpInstanceId,
        modelSelection: { instanceId: acpInstanceId, model: "default" },
        runtimeMode: "approval-required",
        archivedAt: options.archived ? now : null,
        ...(options.imported ? { historyOrigin: "v1_import" } : {}),
      }),
    ),
  ];
  if (options.nativeId !== undefined) {
    events.push(
      providerThreadUpdatedEvent(
        `${sessionId}:provider-thread`,
        makeProviderThread(threadId, ProviderThreadId.make(`${sessionId}:pt`), now, {
          driver: acpDriver,
          providerInstanceId: acpInstanceId,
          nativeThreadRef: { driver: acpDriver, nativeId: options.nativeId, strength: "strong" },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          pendingBackgroundTasks: [],
        }),
      ),
    );
  }
  if (options.ran) {
    events.push(
      runEvent(
        `${sessionId}:run`,
        "run.updated",
        makeRun(threadId, RunId.make(`${sessionId}:run`), now, {
          providerInstanceId: acpInstanceId,
          modelSelection: { instanceId: acpInstanceId, model: "default" },
          userMessageId: MessageId.make(`${sessionId}:prompt`),
        }),
      ),
    );
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect(
  "lists threads missing native history, repairs on import, and blocks deleting owned sessions",
  () =>
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("project:acp-other");
      let ownerRoot = "/workspace/acp";
      const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
      const deleted: Array<string> = [];
      const session = (sessionId: string) => ({
        sessionId,
        cwd: "/workspace/acp",
        additionalDirectories: [],
        title: null,
        updatedAt: null,
        importedThreadId: null,
      });
      const unsupported = () =>
        Effect.fail(
          new AcpRegistryOperationError({
            reason: "providers_unsupported",
            message: "unsupported",
          }),
        );
      const instance = makeAcpInstance({
        listSessions: ({ cwd }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? [
                    "new",
                    "pending",
                    "complete",
                    "ran",
                    "archived",
                    "owned-session",
                    "cross-project",
                  ].map(session)
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
        logout: unsupported,
        listProviders: unsupported,
        setProvider: unsupported,
        disableProvider: unsupported,
      });

      const baseLayer = makeMcpTestBaseLayer({ prefix: "t3-acp-sessions-" });
      const depsLayer = Layer.mergeAll(
        AcpRegistryRuntimeCoordinator.layer,
        Layer.succeed(
          ServerRuntimeStartup.ServerRuntimeStartup,
          ServerRuntimeStartup.ServerRuntimeStartup.of({
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
          }),
        ),
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (base) =>
            ProjectService.ProjectService.of({
              ...base,
              getById: (id) =>
                Effect.succeedSome({
                  id,
                  title: "ACP",
                  workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-23T00:00:00.000Z",
                  updatedAt: "2026-10-23T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
        ),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...base,
              getInstance: () => Effect.succeed(instance),
            }),
          ),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.succeed(
          AgentSessionImporter.AgentSessionImporter,
          AgentSessionImporter.AgentSessionImporter.of({
            importRecentAgentThreads: () => Effect.die("unused"),
            syncNativeHistory: () => Effect.die("unused"),
            importNativeHistory: ({ threadId, workspaceRoot }) =>
              Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
          }),
        ),
      ).pipe(Layer.provideMerge(baseLayer));

      const testLayer = AcpRegistrySessions.layer.pipe(Layer.provideMerge(depsLayer));

      yield* Effect.gen(function* () {
        const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
        const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
        const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
        const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
        const archived = yield* seedAcpThread("archived", {
          imported: false,
          ran: false,
          archived: true,
        });
        const owned = yield* seedAcpThread("existing-t3-thread", {
          imported: false,
          ran: true,
          nativeId: "owned-session",
        });
        yield* seedAcpThread("a-stale-owner", {
          imported: false,
          ran: false,
          nativeId: "owned-session",
          updatedAt: "2026-10-22T00:00:00.000Z",
        });
        const crossProject = yield* seedAcpThread("existing-pending-thread", {
          imported: false,
          ran: false,
          nativeId: "cross-project",
        });

        const listed = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
        });
        assert.deepEqual(
          listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
            sessionId,
            importedThreadId,
            nativeHistoryPending,
          ]),
          [
            ["new", null, undefined],
            ["pending", pending, true],
            ["complete", complete, undefined],
            ["ran", ran, undefined],
            ["archived", archived, true],
            ["owned-session", owned, undefined],
            ["cross-project", crossProject, true],
          ],
        );

        const imported = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "pending",
        });
        assert.deepEqual(imported, { threadId: pending, imported: true });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const reopened = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "owned-session",
        });
        assert.deepEqual(reopened, { threadId: owned, imported: false });
        assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);

        const ownershipRefusal = yield* acpSessions
          .deleteSession({
            instanceId: acpInstanceId,
            projectId: acpProjectId,
            sessionId: "owned-session",
          })
          .pipe(Effect.flip);
        assert.strictEqual(ownershipRefusal._tag, "AcpRegistryOperationError");
        assert.include(ownershipRefusal.message, "Delete the imported T3 thread");
        assert.deepEqual(deleted, []);

        const unownedDeletion = yield* acpSessions.deleteSession({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "new",
        });
        assert.deepEqual(unownedDeletion, { deleted: true });
        assert.deepEqual(deleted, ["new"]);

        // The owner project moved, and a new project now points to the session's original directory.
        ownerRoot = "/workspace/moved";
        const otherListing = yield* acpSessions.listSessions({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
        });
        const pendingElsewhere = otherListing.sessions.find(
          ({ sessionId }) => sessionId === "cross-project",
        );
        assert.strictEqual(pendingElsewhere?.nativeHistoryPending, true);

        const retried = yield* acpSessions.importSession({
          instanceId: acpInstanceId,
          projectId: otherProjectId,
          sessionId: "cross-project",
        });
        assert.strictEqual(retried.imported, true);
        assert.strictEqual(retried.threadId, crossProject);
        assert.deepEqual(repaired, [
          { threadId: pending, workspaceRoot: "/workspace/acp" },
          { threadId: crossProject, workspaceRoot: "/workspace/acp" },
        ]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);

const projectId = ProjectId.make("native-session-project");
const instanceId = ProviderInstanceId.make("kiro");
const driver = ProviderDriverKind.make("kiro");
const target = { projectId, instanceId, sessionId: "native-session" };
const cwd = "/workspace/project";
const nativeSession = {
  sessionId: target.sessionId,
  cwd,
  additionalDirectories: [],
  title: null,
  updatedAt: null,
  importedThreadId: null,
};
const page: AcpRegistryListSessionsResult = {
  sessions: [nativeSession],
  nextCursor: null,
  canLoad: true,
  canResume: false,
  canDelete: true,
};

const setup = Effect.fn("test.AcpRegistrySessions.setup")(function* (sessionDriver = driver) {
  const sql = yield* SqlClient.SqlClient;
  const calls = { launches: 0, imports: 0, deletions: 0, cursors: [] as Array<string | undefined> };
  const pages = new Map<string | undefined, AcpRegistryListSessionsResult>([[undefined, page]]);
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const snapshot = {
    nativeSessions: { canList: true, canLoad: true, canResume: false, canDelete: true },
  } as ServerProvider;
  const instance = {
    instanceId,
    driverKind: sessionDriver,
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    acpSessionManagement: {
      listSessions: ({ cursor }: { readonly cwd: string; readonly cursor?: string }) =>
        Effect.sync(() => {
          calls.cursors.push(cursor);
          return pages.get(cursor) ?? { ...page, sessions: [] };
        }),
      deleteSession: () =>
        Effect.sync(() => {
          calls.deletions += 1;
        }),
    },
  } as unknown as ProviderInstance;
  const context = yield* Layer.build(
    AcpRegistrySessions.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService.ProjectService, {
            getById: () => Effect.succeedSome({ id: projectId, workspaceRoot: cwd } as Project),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: () => Effect.succeed(instance),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry, { getProviders: Effect.succeed([]) }),
          AcpRegistryRuntimeCoordinator.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService, {
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
            getShellSnapshot: (options) =>
              Effect.succeed({
                schemaVersion: 2,
                snapshotSequence: 0,
                projects: [],
                threads: (options?.threadIds ?? []).flatMap((id) => {
                  const shell = shells.get(id);
                  return shell === undefined || shell.deletedAt !== null ? [] : [shell];
                }),
                archivedThreads: [],
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService, {
            launch: (input) =>
              Effect.gen(function* () {
                calls.launches += 1;
                return yield* new ThreadLaunchService.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId,
                  cause: new Error("Unexpected thread launch"),
                });
              }),
          }),
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup, {
            enqueueCommand: (effect) => effect,
          }),
          Layer.mock(AgentSessionImporter.AgentSessionImporter, {
            importNativeHistory: () =>
              Effect.sync(() => {
                calls.imports += 1;
                return 0;
              }),
          }),
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      ),
      Layer.provide(NodeServices.layer),
    ),
  );
  const service = yield* Effect.service(AcpRegistrySessions.AcpRegistrySessions).pipe(
    Effect.provide(context),
  );
  const seedOwner = Effect.fn("test.AcpRegistrySessions.seedOwner")(function* (
    ownerId: ThreadId,
    providerInstanceId = instanceId,
    deleted = false,
  ) {
    shells.set(ownerId, {
      id: ownerId,
      projectId,
      historyOrigin: "native",
      latestRunId: RunId.make("existing-run"),
      deletedAt: deleted ? "2026-11-09T00:00:00.000Z" : null,
    } as OrchestrationV2ThreadShell);
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id, provider_session_id, status, updated_at, payload_json)
      VALUES (${`provider:${ownerId}`}, ${ownerId}, NULL, ${providerInstanceId}, ${sessionDriver}, ${providerInstanceId}, NULL, 'idle', '2026-11-09T00:00:00.000Z',
        ${JSON.stringify({ nativeThreadRef: { nativeId: target.sessionId } })})
    `;
  });
  return { service, calls, pages, shells, seedOwner };
});

describe("ACP native session ownership", () => {
  it.effect(
    "recognizes ordinary T3-owned native sessions without creating a duplicate import",
    () =>
      Effect.gen(function* () {
        const h = yield* setup();
        const owner = ThreadId.make("ordinary-t3-thread");
        yield* h.seedOwner(owner);
        const result = yield* Effect.result(h.service.importSession(target));
        assert.ok(Result.isSuccess(result));
        assert.deepEqual(result.success, { threadId: owner, imported: false });
        assert.equal(h.calls.launches, 0);
        assert.equal(h.calls.imports, 0);
        const listed = yield* h.service.listSessions({ instanceId, projectId });
        assert.equal(listed.sessions[0]?.importedThreadId, owner);
        assert.equal(
          (yield* h.service.deleteSession(target).pipe(Effect.flip)).reason,
          "session_delete_failed",
        );
        const initial = h.shells.get(owner)!;
        h.shells.set(owner, {
          ...initial,
          latestRunId: null,
          projectId: ProjectId.make("another-project"),
        });
        assert.deepEqual(yield* h.service.importSession(target), {
          threadId: owner,
          imported: true,
        });
        assert.equal(h.calls.imports, 1);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes
            (node_id, thread_id, root_node_id, kind, status, payload_json)
          VALUES ('native-owner-node', ${owner}, 'native-owner-node', 'subagent', 'completed', '{}')
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_provider_threads
          SET thread_id = NULL, owner_node_id = 'native-owner-node'
          WHERE provider_thread_id = ${`provider:${owner}`}
        `;
        assert.deepEqual(yield* h.service.importSession(target), {
          threadId: owner,
          imported: false,
        });
        assert.equal(
          (yield* h.service.listSessions({ instanceId, projectId })).sessions[0]?.importedThreadId,
          owner,
        );
        const shell = h.shells.get(owner);
        assert.ok(shell);
        h.shells.set(owner, {
          ...shell,
          deletedAt: DateTime.makeUnsafe("2026-11-09T00:00:00.000Z"),
        });
        assert.equal(
          (yield* h.service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        h.shells.delete(owner);
        assert.equal(
          (yield* h.service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        assert.equal(
          (yield* h.service.deleteSession(target).pipe(Effect.flip)).reason,
          "session_delete_failed",
        );
        assert.equal(h.calls.launches, 0);
        assert.equal(h.calls.imports, 1);
        assert.equal(h.calls.deletions, 0);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect.each([driver, acpDriver])(
    "validates paged project membership before importing or deleting a %s session",
    (sessionDriver) =>
      Effect.gen(function* () {
        const h = yield* setup(sessionDriver);
        const imported = AcpRegistrySessions.importedThreadId({
          driver: sessionDriver,
          instanceId,
          sessionId: target.sessionId,
        });
        h.pages.set(undefined, { ...page, sessions: [], nextCursor: "second" });
        h.pages.set("second", {
          ...page,
          sessions: [{ ...nativeSession, cwd: "/workspace/other" }],
        });
        const deletion = yield* h.service.deleteSession(target).pipe(Effect.result);
        h.shells.set(imported, {
          id: imported,
          projectId,
          historyOrigin: "native",
          latestRunId: null,
          deletedAt: null,
        } as OrchestrationV2ThreadShell);
        const repair = yield* h.service.importSession(target).pipe(Effect.result);
        assert.deepEqual([deletion._tag, repair._tag], ["Failure", "Failure"]);
        assert.equal(h.calls.deletions, 0);
        assert.equal(h.calls.imports, 0);
        assert.equal(h.calls.launches, 0);
        h.pages.set("second", page);
        assert.deepEqual(yield* h.service.importSession(target), {
          threadId: imported,
          imported: true,
        });
        assert.equal(h.calls.imports, 1);
        h.pages.set(undefined, { ...page, sessions: [], nextCursor: "loop" });
        h.pages.set("loop", { ...page, sessions: [], nextCursor: "loop" });
        assert.equal(
          (yield* h.service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        assert.equal(h.calls.imports, 1);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
  );
});
