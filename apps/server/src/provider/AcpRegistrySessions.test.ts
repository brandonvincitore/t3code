import type { AcpRegistryListSessionsResult } from "@t3tools/contracts/acpRegistry";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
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
  EventId,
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
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../testkit/McpToolkitSupport.ts";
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

const makeTestAcpProvider = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  canResume: boolean,
): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  nativeSessions: { canList: true, canLoad: true, canResume, canDelete: true },
});

const makeAcpInstance = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly cwd: string;
  readonly canResume: boolean;
  readonly management: NonNullable<ProviderInstance["acpSessionManagement"]>;
}): ProviderInstance => {
  const { instanceId, driver, cwd, canResume, management } = input;
  const provider = makeTestAcpProvider(instanceId, driver, canResume);
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: defaultProviderContinuationIdentity({ driverKind: driver, instanceId }),
    displayName: "ACP Test",
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: "default",
      cwd,
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
    textGeneration: fromRunner("acp-test", () =>
      Effect.die("text generation is outside the ACP session-management boundary"),
    ),
    acpSessionManagement: management,
  };
};

const layerReadyStartup = Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
  awaitCommandReady: Effect.void,
  markHttpListening: Effect.void,
  enqueueCommand: (effect) => effect,
});

const makeAcpTestLayer = (
  instance: ProviderInstance,
  importNativeHistory: AgentSessionImporter.AgentSessionImporter["Service"]["importNativeHistory"],
  onLaunch?: () => void,
) => {
  const base = makeMcpTestBaseLayer({ prefix: "t3-acp-sessions-" });
  const layerInstance = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) => ({
      ...registry,
      getInstance: (id) =>
        id === instance.instanceId ? Effect.succeed(instance) : registry.getInstance(id),
    })),
  );
  const layerImporter = Layer.effect(
    AgentSessionImporter.AgentSessionImporter,
    Effect.map(AgentSessionImporter.AgentSessionImporter, (importer) => ({
      ...importer,
      importNativeHistory,
    })),
  );
  const layerLaunch =
    onLaunch === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(ThreadLaunchService.ThreadLaunchService, (launches) => ({
            ...launches,
            launch: (input) => Effect.sync(onLaunch).pipe(Effect.andThen(launches.launch(input))),
          })),
        );
  return AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        AcpRegistryRuntimeCoordinator.layer,
        layerReadyStartup,
        layerInstance,
        layerImporter,
        layerLaunch,
      ).pipe(Layer.provideMerge(base)),
    ),
  );
};

const seedProject = Effect.fn("test.AcpRegistrySessions.seedProject")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
) {
  const store = yield* ProjectStore.ProjectStoreV2;
  const timestamp = "2026-10-23T00:00:00.000Z";
  yield* store.apply({
    type: "project.created",
    eventId: EventId.make(`project:${projectId}:created`),
    sequence: 1,
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: timestamp,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: "ACP",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  });
});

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
        instanceId: acpInstanceId,
        driver: acpDriver,
        cwd: "/workspace/acp",
        canResume: true,
        management: {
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
        },
      });
      const testLayer = makeAcpTestLayer(instance, ({ threadId, workspaceRoot }) =>
        Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
      );

      yield* Effect.gen(function* () {
        const acpSessions = yield* AcpRegistrySessions.AcpRegistrySessions;
        yield* seedProject(acpProjectId, "/workspace/acp");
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
        yield* seedProject(acpProjectId, "/workspace/moved");
        yield* seedProject(otherProjectId, "/workspace/acp");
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

const makeNativeSessionHarness = (sessionDriver: ProviderDriverKind) => {
  const calls = { launches: 0, imports: 0, deletions: 0 };
  const pages = new Map<string | undefined, AcpRegistryListSessionsResult>([[undefined, page]]);
  const instance = makeAcpInstance({
    instanceId,
    driver: sessionDriver,
    cwd,
    canResume: false,
    management: {
      listSessions: ({ cursor }) =>
        Effect.sync(() => pages.get(cursor) ?? { ...page, sessions: [] }),
      deleteSession: () =>
        Effect.sync(() => {
          calls.deletions += 1;
        }),
    },
  });
  const layer = makeAcpTestLayer(
    instance,
    () =>
      Effect.sync(() => {
        calls.imports += 1;
        return 0;
      }),
    () => {
      calls.launches += 1;
    },
  );
  const seedThread = Effect.fn("test.AcpRegistrySessions.seedNativeThread")(function* (
    threadId: ThreadId,
    ownsNativeSession: boolean,
  ) {
    const sink = yield* EventSink.EventSinkV2;
    const now = DateTime.makeUnsafe("2026-11-09T00:00:00.000Z");
    const thread = makeThread(threadId, now, {
      projectId,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "default" },
      historyOrigin: "native",
    });
    const events: OrchestrationV2DomainEvent[] = [
      threadCreatedEvent(`${threadId}:created`, thread),
    ];
    if (ownsNativeSession) {
      events.push(
        providerThreadUpdatedEvent(
          `${threadId}:provider-thread`,
          makeProviderThread(threadId, ProviderThreadId.make(`provider:${threadId}`), now, {
            driver: sessionDriver,
            providerInstanceId: instanceId,
            nativeThreadRef: {
              driver: sessionDriver,
              nativeId: target.sessionId,
              strength: "strong",
            },
          }),
        ),
        runEvent(
          `${threadId}:run`,
          "run.updated",
          makeRun(threadId, RunId.make("existing-run"), now, {
            providerInstanceId: instanceId,
            modelSelection: thread.modelSelection,
          }),
        ),
      );
    }
    yield* sink.write({ events });
    return thread;
  });
  return { calls, pages, seedThread, layer };
};

describe("ACP native session ownership", () => {
  it.effect(
    "recognizes ordinary T3-owned native sessions without creating a duplicate import",
    () => {
      const h = makeNativeSessionHarness(driver);
      return Effect.gen(function* () {
        const service = yield* AcpRegistrySessions.AcpRegistrySessions;
        yield* seedProject(projectId, cwd);
        const owner = ThreadId.make("ordinary-t3-thread");
        const thread = yield* h.seedThread(owner, true);
        const result = yield* Effect.result(service.importSession(target));
        assert.ok(Result.isSuccess(result));
        assert.deepEqual(result.success, { threadId: owner, imported: false });
        assert.equal(h.calls.launches, 0);
        assert.equal(h.calls.imports, 0);
        const listed = yield* service.listSessions({ instanceId, projectId });
        assert.equal(listed.sessions[0]?.importedThreadId, owner);
        assert.equal(
          (yield* service.deleteSession(target).pipe(Effect.flip)).reason,
          "session_delete_failed",
        );
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${owner}`;
        yield* sink.write({
          events: [
            {
              id: EventId.make("native-owner-moved"),
              type: "thread.metadata-updated",
              threadId: owner,
              occurredAt: thread.updatedAt,
              payload: { ...thread, projectId: ProjectId.make("another-project") },
            },
          ],
        });
        assert.deepEqual(yield* service.importSession(target), {
          threadId: owner,
          imported: true,
        });
        assert.equal(h.calls.imports, 1);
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
        assert.deepEqual(yield* service.importSession(target), {
          threadId: owner,
          imported: false,
        });
        assert.equal(
          (yield* service.listSessions({ instanceId, projectId })).sessions[0]?.importedThreadId,
          owner,
        );
        const deletedAt = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
        yield* sink.write({
          events: [
            {
              id: EventId.make("native-owner-deleted"),
              type: "thread.deleted",
              threadId: owner,
              occurredAt: deletedAt,
              payload: { ...thread, deletedAt },
            },
          ],
        });
        assert.equal(
          (yield* service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${owner}`;
        assert.equal(
          (yield* service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        assert.equal(
          (yield* service.deleteSession(target).pipe(Effect.flip)).reason,
          "session_delete_failed",
        );
        assert.equal(h.calls.launches, 0);
        assert.equal(h.calls.imports, 1);
        assert.equal(h.calls.deletions, 0);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect.each([driver, acpDriver])(
    "validates paged project membership before importing or deleting a %s session",
    (sessionDriver) => {
      const h = makeNativeSessionHarness(sessionDriver);
      return Effect.gen(function* () {
        const service = yield* AcpRegistrySessions.AcpRegistrySessions;
        yield* seedProject(projectId, cwd);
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
        const deletion = yield* service.deleteSession(target).pipe(Effect.result);
        yield* h.seedThread(imported, false);
        const repair = yield* service.importSession(target).pipe(Effect.result);
        assert.deepEqual([deletion._tag, repair._tag], ["Failure", "Failure"]);
        assert.equal(h.calls.deletions, 0);
        assert.equal(h.calls.imports, 0);
        assert.equal(h.calls.launches, 0);
        h.pages.set("second", page);
        assert.deepEqual(yield* service.importSession(target), {
          threadId: imported,
          imported: true,
        });
        assert.equal(h.calls.imports, 1);
        h.pages.set(undefined, { ...page, sessions: [], nextCursor: "loop" });
        h.pages.set("loop", { ...page, sessions: [], nextCursor: "loop" });
        assert.equal(
          (yield* service.importSession(target).pipe(Effect.flip)).reason,
          "session_import_failed",
        );
        assert.equal(h.calls.imports, 1);
      }).pipe(Effect.provide(h.layer));
    },
  );
});
