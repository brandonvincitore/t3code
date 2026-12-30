import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextHref,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:title-regeneration");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateThreadTitle },
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerProject,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
    ),
    generateThreadTitle,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly worktreePath?: string;
  readonly title?: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: input.title ?? "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly titleSeed?: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.command}:message`),
      text: input.text,
      ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
      attachments: input.attachments ?? [],
      ...(input.context === undefined ? {} : { context: input.context }),
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

/** Records a settled source run with one exchange, as a provider turn would. */
function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
  readonly status?: "completed" | "rolled_back";
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) =>
      messageUpdatedEvent(
        `${input.runId}:${role}`,
        makeMessage(input.threadId, MessageId.make(`${input.runId}:${role}`), now, {
          runId: input.runId,
          role,
          text,
          createdBy: "user",
          creationSource: "web",
        }),
      );
    yield* eventSink.write({
      events: [
        runEvent(
          `${input.runId}:created`,
          "run.created",
          makeRun(input.threadId, input.runId, now, {
            ordinal: input.ordinal,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`${input.runId}:user`),
            status: input.status ?? "completed",
            completedAt: now,
          }),
        ),
        providerThreadUpdatedEvent(
          `${input.runId}:provider-thread`,
          makeProviderThread(input.threadId, providerThreadId, now, {
            driver: adapter.driver,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            lastRunOrdinal: input.ordinal,
          }),
        ),
        message("user", input.user),
        message("assistant", input.assistant),
      ],
    });
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

/** Forks a source thread at its middle run, between a rolled-back run and later work. */
function forkSeededSource(
  prefix: string,
  options: {
    readonly sideChat?: boolean;
    readonly latestStable?: boolean;
    readonly rollbackPriorRun?: boolean;
    readonly title?: string;
    readonly titleRenamed?: boolean;
    readonly creationSource?: "web" | "mobile" | "mcp";
  } = {},
) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sourceThreadId = yield* createThread({
      command: `${prefix}:create`,
      thread: `${prefix}:source`,
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:0`),
      ordinal: 1,
      user: "Rolled back attempt",
      assistant: "Discarded.",
      status: options.rollbackPriorRun === false ? "completed" : "rolled_back",
    });
    yield* TestClock.adjust(1);
    const forkRunId = RunId.make(`${prefix}:run:1`);
    yield* recordRun({
      threadId: sourceThreadId,
      runId: forkRunId,
      ordinal: 2,
      user: "Move session storage from Redis to Postgres",
      assistant: "Sessions now persist in the Postgres sessions table.",
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:2`),
      ordinal: 3,
      user: "Later work the fork never saw",
      assistant: "Done.",
    });
    const forkThreadId = ThreadId.make(`${prefix}:target`);
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${prefix}:fork`),
      sourceThreadId,
      targetThreadId: forkThreadId,
      sourcePoint: options.latestStable
        ? { type: "latest_stable" }
        : { type: "run", runId: forkRunId },
      ...(options.sideChat === undefined ? {} : { sideChat: options.sideChat }),
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.titleRenamed === undefined ? {} : { titleRenamed: options.titleRenamed }),
      createdBy: options.creationSource === "mcp" ? "agent" : "user",
      creationSource: options.creationSource ?? "web",
    });
    return { sourceThreadId, forkRunId, forkThreadId };
  });
}

describe("ThreadTitleRegenerationService", () => {
  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, titleOwner, compactFirst, expectedTitle, generates] of [
          [
            "preset",
            "[API] #4821 - retry webhook deliveries after a timeout",
            undefined,
            false,
            undefined,
            false,
          ],
          ["placeholder", placeholderThreadTitle("Parent", 0), undefined, false, seed, true],
          [
            "legacy manual placeholder",
            placeholderThreadTitle("Parent", 0),
            "legacy",
            false,
            undefined,
            false,
          ],
          ["named like a placeholder", "Release thread 2", "renamed", false, undefined, false],
          ["named, then compacted", "Release notes", "renamed", true, undefined, false],
          ["draft titled by its /compact", "/compact", undefined, true, seed, true],
          ["launch named /compact", "/compact", "renamed", true, undefined, false],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            ...(titleOwner === "renamed" ? { titleRenamed: true } : {}),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (titleOwner === "legacy") {
            const { thread } = yield* threads.getThreadProjection(threadId);
            const eventSink = yield* EventSink.EventSinkV2;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`event:title:${key}:legacy`),
                  type: "thread.metadata-updated",
                  threadId,
                  occurredAt: thread.updatedAt,
                  payload: { ...thread, titleRenamed: undefined, titleManuallySet: true },
                },
              ],
            });
          }
          if (compactFirst) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:${key}:compact`),
              threadId,
              messageId: MessageId.make(`command:title:${key}:compact:message`),
              text: "/compact",
              titleSeed: "/compact",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each([
    {
      name: "web side chat",
      title: "Side chat",
      creationSource: "web",
      sideChat: true,
      latestStable: true,
      generates: true,
    },
    {
      name: "mobile side chat",
      title: "Discussion annexe",
      creationSource: "mobile",
      sideChat: true,
      latestStable: true,
      generates: true,
    },
    {
      name: "web rewind",
      title: "Earlier parent title fork",
      creationSource: "web",
      generates: true,
    },
    {
      name: "mobile regular fork",
      title: "Seed title fork",
      creationSource: "mobile",
      generates: true,
    },
    {
      name: "localized app fork",
      title: "Bifurcation de Stockage",
      titleRenamed: false,
      creationSource: "web",
      generates: true,
    },
    { name: "named MCP fork", title: "Seed title fork", creationSource: "mcp", generates: false },
    {
      name: "legacy named MCP fork",
      title: "Seed title fork",
      creationSource: "mcp",
      legacyTitleManuallySet: true,
      generates: false,
    },
    {
      name: "legacy named MCP fork, then compacted",
      title: "Seed title fork",
      creationSource: "mcp",
      legacyTitleManuallySet: true,
      compactFirst: true,
      generates: false,
    },
    {
      name: "legacy unnamed MCP fork",
      creationSource: "mcp",
      legacyTitleManuallySet: false,
      generates: true,
    },
    {
      name: "legacy mobile side chat",
      title: "Discussion annexe",
      creationSource: "mobile",
      sideChat: true,
      latestStable: true,
      legacyTitleManuallySet: true,
      generates: true,
    },
    {
      name: "legacy web rewind",
      title: "Seed title fork",
      creationSource: "web",
      legacyTitleManuallySet: true,
      generates: true,
    },
    {
      name: "named web fork",
      title: "Storage migration notes",
      creationSource: "web",
      generates: false,
    },
  ] as const)("handles first-message title generation for a $name", (testCase) =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { forkThreadId } = yield* forkSeededSource("thread:title:fork-placeholder", testCase);
        const { thread } = yield* threads.getThreadRecords(forkThreadId, []);
        if ("legacyTitleManuallySet" in testCase) {
          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:title:fork-placeholder:legacy"),
                type: "thread.metadata-updated",
                threadId: forkThreadId,
                occurredAt: thread.updatedAt,
                payload: {
                  ...thread,
                  titleManuallySet: testCase.legacyTitleManuallySet,
                  titleRenamed: false,
                },
              },
            ],
          });
        }
        const command = "command:title:fork-placeholder:message";
        const titleSeed = "Try SQLite instead";
        if ("compactFirst" in testCase) {
          yield* dispatchUserMessage({
            command: "command:title:fork-placeholder:compact",
            threadId: forkThreadId,
            text: "/compact",
            titleSeed: "/compact",
          });
        }
        yield* dispatchUserMessage({ command, threadId: forkThreadId, text: titleSeed, titleSeed });

        const effects = yield* outbox.listByCommandId(CommandId.make(command));
        const fork = yield* threads.getThreadRecords(forkThreadId, []);
        assert.equal(fork.thread.title, testCase.generates ? titleSeed : thread.title);
        assert.equal(
          effects.some((effect) => effect.request.type === "thread-title.generate"),
          testCase.generates,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps a fork's own rename when its first message arrives", () =>
    Effect.gen(function* () {
      const seed = "Try SQLite instead";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const prefix = "thread:title:renamed-fork";
        const { sourceThreadId, forkRunId, forkThreadId } = yield* forkSeededSource(prefix);
        const rename = (key: string, threadId: ThreadId, title: string) =>
          threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${prefix}:${key}:rename`),
            threadId,
            title,
          });
        const fork = (key: string) =>
          Effect.gen(function* () {
            const targetThreadId = ThreadId.make(`${prefix}:${key}`);
            yield* threads.dispatch({
              type: "thread.fork",
              commandId: CommandId.make(`${prefix}:${key}:fork`),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "run", runId: forkRunId },
              createdBy: "user",
              creationSource: "web",
            });
            return targetThreadId;
          });
        yield* rename("renamed", forkThreadId, "Storage migration notes");
        yield* rename("source", sourceThreadId, "Renamed source");
        const forkOfRenamedSource = yield* fork("fork-of-renamed-source");
        const { forkThreadId: regenerated } = yield* forkSeededSource(`${prefix}:regenerated`, {
          title: "MCP name",
          creationSource: "mcp",
        });
        yield* rename("regenerated", regenerated, "Scratch name");
        yield* titleRegeneration.execute({
          threadId: regenerated,
          requestId: yield* armRegeneration({
            command: `${prefix}:regenerated:regenerate`,
            threadId: regenerated,
          }),
          kind: { type: "regenerate" },
        });

        for (const [key, threadId, expectedTitle, generates] of [
          ["renamed", forkThreadId, "Storage migration notes", false],
          ["fork of a renamed source", forkOfRenamedSource, seed, true],
          ["renamed, then regenerated", regenerated, seed, true],
        ] as const) {
          const requestId = CommandId.make(`${prefix}:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`${prefix}:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "titles an image-only first message without sending bootstrap text to the title model",
    () =>
      Effect.gen(function* () {
        for (const prefix of ["", "Ultrathink:\n"]) {
          const harness = makeHarness();
          yield* Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
            const threadId = yield* createThread({
              command: "image:create",
              thread: "image:thread",
            });
            const text = prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
            const attachments = [
              {
                type: "image" as const,
                id: ChatAttachmentId.make("diagram"),
                name: "diagram.png",
                mimeType: "image/png",
                sizeBytes: 10,
              },
            ];
            yield* dispatchUserMessage({ command: "image:message", threadId, text, attachments });
            const requestId = yield* armRegeneration({ command: "image:title", threadId });
            const messageId = MessageId.make("image:message:message");
            yield* service.execute({ threadId, requestId, kind: { type: "initial", messageId } });
            const call = harness.generateThreadTitle.mock.calls[0]?.[0];
            assert.equal(call?.message, "");
            assert.deepEqual(call?.attachments, attachments);
            const projection = yield* threads.getThreadProjection(threadId);
            assert.equal(projection.messages[0]?.text, text);
            assert.equal(projection.thread.title, "Generated title");
          }).pipe(Effect.provide(harness.layer));
        }
      }),
  );

  it.effect.each([
    { action: "rename", manualTitle: "Manual title", maintenance: false },
    { action: "rename", manualTitle: "New thread", maintenance: false },
    { action: "cancel", manualTitle: "New thread", maintenance: false },
    { action: "rename", manualTitle: "New thread", maintenance: true },
    { action: "cancel", manualTitle: "New thread", maintenance: true },
  ])(
    "arms and clears the regeneration marker through metadata commands: $action $manualTitle maintenance=$maintenance",
    ({ action, manualTitle, maintenance }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const threadId = yield* createThread({
            command: "command:title:arm:create",
            thread: "thread:title:arm",
            ...(action === "cancel" ? { title: "New thread" } : {}),
          });

          const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
          const armed = yield* threads.getThreadProjection(threadId);
          assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
          assert.deepEqual(
            (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
            [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
          );

          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:title:arm:abandon"),
            threadId,
            regenerateTitle: false,
          });
          const abandoned = yield* threads.getThreadProjection(threadId);
          assert.isNotOk(abandoned.thread.titleRegeneration);

          const pendingRequest = yield* armRegeneration({
            command: "command:title:arm:2",
            threadId,
          });
          yield* threads.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("command:title:arm:rename"),
            threadId,
            ...(action === "cancel" ? { regenerateTitle: false } : { title: manualTitle }),
          });
          const renamed = yield* threads.getThreadProjection(threadId);
          assert.equal(renamed.thread.title, manualTitle);
          assert.isNotOk(renamed.thread.titleRegeneration);
          if (maintenance)
            yield* dispatchUserMessage({
              command: "command:title:manual:maintenance",
              threadId,
              text: "/compact",
            });
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:manual:first-message"),
            threadId,
            messageId: MessageId.make("message:title:manual:first-message"),
            text: "Fix login",
            titleSeed: "Fix login",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
          const afterFirstMessage = yield* threads.getThreadProjection(threadId);
          assert.equal(afterFirstMessage.thread.title, manualTitle);
          assert.equal(afterFirstMessage.thread.titleRenamed, true);
          assert.isNotOk(afterFirstMessage.thread.titleRegeneration);
          assert.isFalse(
            (yield* outbox.listByCommandId(
              CommandId.make("command:title:manual:first-message"),
            )).some((effect) => effect.request.type === "thread-title.generate"),
          );
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          yield* service.execute({
            threadId,
            requestId: pendingRequest,
            kind: { type: "regenerate" },
          });
          assert.equal(harness.generateThreadTitle.mock.calls.length, 0);
          const lateCommand = {
            type: "thread.title.regeneration.complete" as const,
            commandId: CommandId.make("command:title:manual:late-complete"),
            requestId: firstRequest,
            threadId,
            title: "Late generated title",
          };
          yield* threads.dispatch(lateCommand);
          const replay = yield* threads.dispatch(lateCommand);
          assert.isTrue(replay.replayed);
          assert.isNotOk((yield* threads.getThreadProjection(threadId)).thread.titleRegeneration);
          assert.equal((yield* threads.getThreadProjection(threadId)).thread.title, manualTitle);
          const released = yield* armRegeneration({
            command: "command:title:explicit:release",
            threadId,
          });
          assert.equal((yield* threads.getThreadProjection(threadId)).thread.titleRenamed, false);
          yield* service.execute({ threadId, requestId: released, kind: { type: "regenerate" } });
          const regenerated = yield* threads.getThreadProjection(threadId);
          assert.equal(regenerated.thread.title, "Generated title");
          assert.isNotOk(regenerated.thread.titleRegeneration);
          assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
          const createdName = yield* createThread({
            command: "command:title:chosen:create",
            thread: "thread:title:chosen",
          });
          yield* dispatchUserMessage({
            command: "command:title:chosen:message",
            threadId: createdName,
            text: "Fix login",
            titleSeed: "Fix login",
          });
          assert.equal(
            (yield* threads.getThreadProjection(createdName)).thread.title,
            "Seed title",
          );
          const automatic = yield* createThread({
            command: "command:title:automatic:create",
            thread: "thread:title:automatic",
            title: "New thread",
          });
          yield* dispatchUserMessage({
            command: "command:title:automatic:first",
            threadId: automatic,
            text: "Fix login",
            titleSeed: "Fix login",
          });
          const seeded = yield* threads.getThreadProjection(automatic);
          assert.equal(seeded.thread.title, "Fix login");
          assert.isOk(seeded.thread.titleRegeneration);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect.each(["current", "legacy"] as const)(
    "forwards a generated title after checkpoint capture touches the thread (%s outbox)",
    (format) => {
      const providerSessionId = ProviderSessionId.make("session:title:checkpoint");
      const forwarded: string[] = [];
      const harness = makeHarness();
      const runtime: Pick<
        ProviderAdapter.ProviderAdapterSessionRuntime,
        "instanceId" | "providerSessionId" | "syncThreadTitle"
      > = {
        providerSessionId,
        instanceId: modelSelection.instanceId,
        syncThreadTitle: ({ appThread, isCurrent }) =>
          Effect.gen(function* () {
            if (yield* isCurrent) forwarded.push(appThread.title);
          }),
      };
      return Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        using _lookup = vi
          .spyOn(sessions, "get")
          .mockImplementation((id) =>
            id === providerSessionId
              ? Effect.succeedSome(runtime as ProviderAdapter.ProviderAdapterSessionRuntime)
              : Effect.succeedNone,
          );
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleService = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:checkpoint:create",
          thread: "thread:title:checkpoint",
          title: "New thread",
        });
        const requestId = CommandId.make("command:title:checkpoint:first");
        const seed = "Investigate the flaky login test";
        yield* dispatchUserMessage({ command: requestId, threadId, text: seed, titleSeed: seed });
        const projection = yield* threads.getThreadProjection(threadId);
        const [providerThread] = projection.providerThreads;
        const [run] = projection.runs;
        assert(providerThread && run);
        const capturedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:title:bound"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: capturedAt,
              payload: {
                ...providerThread,
                status: "idle",
                providerSessionId,
                nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
              },
            },
          ],
        });
        yield* TestClock.adjust("7 millis");
        const kind = {
          type: "initial" as const,
          messageId: MessageId.make(`${requestId}:message`),
        };
        yield* titleService.execute({ threadId, requestId, kind });
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`${requestId}:title-complete`),
        );
        const sync = effects.find((effect) => effect.request.type === "thread-title.sync")?.request;
        assert(sync?.type === "thread-title.sync");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:title:checkpoint-run"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: capturedAt,
              payload: { ...run, status: "completed", completedAt: capturedAt },
            },
          ],
        });
        const synchronize = titleService.synchronize(
          format === "current"
            ? { threadId, ...sync }
            : {
                threadId,
                title: sync.title,
                providerThreadId: sync.providerThreadId,
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              },
        );
        yield* synchronize;
        assert.deepEqual(forwarded, ["Generated title"]);

        const newerRequest = yield* armRegeneration({ command: "command:title:again", threadId });
        yield* titleService.execute({
          threadId,
          requestId: newerRequest,
          kind: { type: "regenerate" },
        });
        yield* synchronize;
        assert.deepEqual(forwarded, ["Generated title"]);

        const rename = (title: string) =>
          Effect.gen(function* () {
            const commandId = CommandId.make(`command:title:rename:${title}`);
            yield* threads.dispatch({ type: "thread.metadata.update", commandId, threadId, title });
            const requests = yield* outbox.listByCommandId(commandId);
            const request = requests.find(
              (entry) => entry.request.type === "thread-title.sync",
            )?.request;
            assert(request?.type === "thread-title.sync");
            return titleService.synchronize({ threadId, ...request });
          });
        // Accepting the displayed title manually invalidates the previous generated-title job.
        const accepted = yield* rename("Generated title");
        yield* accepted;
        const stale = yield* rename("First edit");
        const latest = yield* rename("Second edit");
        yield* stale;
        yield* synchronize;
        yield* latest;
        assert.deepEqual(forwarded, ["Generated title", "Generated title", "Second edit"]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each([
    { draft: "Fix this", result: "resolved" },
    { draft: "New Session", result: "resolved" },
    { draft: "Unknown issue", result: "resolved" },
    { draft: "Unknown issue", result: "unchanged" },
    { draft: "Unknown issue", result: "declined" },
    { draft: "Unknown issue", result: "after compact" },
    { draft: "Fix login", result: "already specific" },
  ])("uses the first reply once for unresolved drafts ($draft, $result)", ({ draft, result }) => {
    const harness = makeHarness({
      generateTitle: (input) =>
        Effect.succeed({
          title: input.previousTitle && result !== "unchanged" ? "Login redirect loop" : draft,
          needsRefinement: draft === "Unknown issue",
          declined: Boolean(input.previousTitle) && result === "declined",
        }),
    });
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const titles = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = yield* createThread({
        command: "title:late:create",
        thread: "title:late",
        title: "New thread",
      });
      if (result === "after compact") {
        yield* dispatchUserMessage({
          command: "title:compact",
          threadId,
          text: "/compact",
          titleSeed: "/compact",
        });
      }
      const requestId = CommandId.make("title:late:first");
      const seed = result === "already specific" ? draft : "Fix this";
      yield* dispatchUserMessage({ command: requestId, threadId, text: seed, titleSeed: seed });
      const run = (yield* threads.getThreadProjection(threadId)).runs.at(-1);
      assert(run);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "title:late:reply",
            makeMessage(threadId, MessageId.make("reply"), now, {
              runId: run.id,
              text: "I found a redirect loop in the login handler.",
            }),
          ),
          runEvent("title:late:completed", "run.updated", {
            ...run,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      yield* titles.execute({
        threadId,
        requestId,
        kind: { type: "initial", messageId: run.userMessageId },
      });
      const initial = (yield* threads.getThreadProjection(threadId)).thread;
      const pending = initial.titleRegeneration;
      if (result === "already specific") {
        assert.isNotOk(pending);
        assert.isUndefined(initial.titleRefinementMessageId);
        assert.equal(initial.title, seed);
        return;
      }
      assert(pending);
      const jobs = yield* outbox.listByCommandId(pending.requestId);
      const job = jobs.find((entry) => entry.request.type === "thread-title.generate")?.request;
      assert(job?.type === "thread-title.generate");
      yield* titles.execute({ threadId, requestId: pending.requestId, kind: job.kind });
      const final = (yield* threads.getThreadProjection(threadId)).thread;
      assert.equal(
        final.title,
        result === "declined" || result === "unchanged" ? draft : "Login redirect loop",
      );
      assert.isNotOk(final.titleRegeneration);
      assert.isUndefined(final.titleRefinementMessageId);
      const effects = yield* outbox.listByCommandId(
        CommandId.make(`${pending.requestId}:title-complete`),
      );
      const sync = effects.find((entry) => entry.request.type === "thread-title.sync")?.request;
      assert(sync?.type === "thread-title.sync");
      assert.equal(sync.title, final.title);
      assert.lengthOf(harness.generateThreadTitle.mock.calls, 2);
      const request = harness.generateThreadTitle.mock.calls[1]?.[0];
      assert(request);
      assert.include(request.message, "redirect loop");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      const fs = yield* FileSystem.FileSystem;
      const existingWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "title-worktree-" });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const cases = [
          { name: "removed", worktreePath: "/repo-worktrees/removed-by-cleanup", cwd: "/repo" },
          { name: "existing", worktreePath: existingWorktree, cwd: existingWorktree },
        ];
        for (const [index, testCase] of cases.entries()) {
          const threadId = yield* createThread({
            command: `command:title:landing:${testCase.name}:create`,
            thread: `thread:title:landing:${testCase.name}`,
            worktreePath: testCase.worktreePath,
          });
          const original = yield* threads.getThreadProjection(threadId);
          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:native-bound`),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: original.thread.updatedAt,
                payload: {
                  ...original.thread,
                  activeProviderThreadId: ProviderThreadId.make(`${threadId}:provider`),
                },
              },
            ],
          });
          yield* dispatchUserMessage({
            command: `command:title:landing:${testCase.name}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:landing:${testCase.name}:1`,
            threadId,
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const call = harness.generateThreadTitle.mock.calls[index]?.[0];
          assert.equal(call?.previousTitle, "Seed title");
          assert.equal(call?.cwd, testCase.cwd);
          assert.include(call?.message, "USER:\nInvestigate the flaky login test");
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Fresh title");
          assert.isNotOk(projection.thread.titleRegeneration);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const effects = yield* outbox.listByCommandId(
            CommandId.make(`${requestId}:title-complete`),
          );
          assert.deepEqual(
            effects.map((effect) => effect.request.type),
            ["provider-session.apply-thread-title", "thread-title.sync"],
          );
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "its first message", followUp: true }])(
    "titles a fork with $name from the source history up to the fork point",
    ({ followUp }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const { forkThreadId } = yield* forkSeededSource("thread:title:fork");
          const requestId = CommandId.make("command:title:fork:request");
          const messageId = MessageId.make("command:title:fork:request:message");
          if (followUp) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: requestId,
              threadId: forkThreadId,
              messageId,
              text: "Try SQLite instead",
              titleSeed: "Try SQLite instead",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* armRegeneration({ command: requestId, threadId: forkThreadId });
          }

          yield* titleRegeneration.execute({
            threadId: forkThreadId,
            requestId,
            kind: followUp ? { type: "initial", messageId } : { type: "regenerate" },
          });

          const call = harness.generateThreadTitle.mock.calls[0]?.[0];
          assert.equal(call?.message, followUp ? "Try SQLite instead" : "");
          assert.equal(call?.forkSource?.title, "Seed title");
          assert.include(call?.forkSource?.history, "Move session storage from Redis to Postgres");
          assert.include(call?.forkSource?.history, "Sessions now persist in the Postgres");
          assert.notInclude(call?.forkSource?.history, "Later work the fork never saw");
          assert.notInclude(call?.forkSource?.history, "Rolled back attempt");
          const fork = yield* threads.getThreadRecords(forkThreadId, []);
          assert.equal(fork.thread.title, "Generated title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("gives the title model the title of a thread the first message names by id", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const sourceThreadId = yield* createThread({
          command: "command:title:reference:source",
          thread: "02882a58-6774-4857-afe8-f16a56d6bfbe",
        });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:reference:rename"),
          threadId: sourceThreadId,
          title: "Fix checkout timeouts",
        });
        const threadId = yield* createThread({
          command: "command:title:reference:create",
          thread: "thread:title:reference",
        });
        yield* dispatchUserMessage({
          command: "command:title:reference:message",
          threadId,
          text: `${sourceThreadId} Continue this thread`,
        });
        const requestId = yield* armRegeneration({ command: "command:title:reference", threadId });
        const messageId = MessageId.make("command:title:reference:message:message");

        yield* titleRegeneration.execute({
          threadId,
          requestId,
          kind: { type: "initial", messageId },
        });

        const call = harness.generateThreadTitle.mock.calls[0]?.[0];
        assert.include(JSON.stringify(call), "Fix checkout timeouts");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("resolves the threads a hosted link or a chip names", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const sourceThreadId = yield* createThread({
          command: "command:title:link:source",
          thread: "mcp:02882a58-6774-4857-afe8-f16a56d6bfbe",
        });
        const link = hostedThreadLink({
          environmentId: EnvironmentId.make("environment-1"),
          threadId: sourceThreadId,
        });
        const chip = threadContextRecord(
          { environmentId: EnvironmentId.make("environment-1"), threadId: sourceThreadId },
          "Old title",
        );
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly text: string;
          readonly context?: OrchestrationMessageContext;
        }> = [
          { name: "link", text: `Continue ${link}` },
          {
            name: "chip",
            text: `Continue [Old title](${formatComposerContextHref("thread", chip.contextId)})`,
            context: { version: 1, records: [chip] },
          },
        ];
        for (const { name, ...message } of cases) {
          const command = `command:title:link:${name}`;
          const threadId = yield* createThread({ command, thread: `thread:title:link:${name}` });
          yield* dispatchUserMessage({ command: `${command}:message`, threadId, ...message });
          const requestId = yield* armRegeneration({ command: `${command}:arm`, threadId });
          yield* titleRegeneration.execute({
            threadId,
            requestId,
            kind: { type: "initial", messageId: MessageId.make(`${command}:message:message`) },
          });
          const call = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.deepEqual(call?.referencedThreadTitles, ["Seed title"], name);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the name an agent gave its fork, and replaces a fork's stand-in title", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { sourceThreadId, forkRunId } = yield* forkSeededSource("thread:title:named-fork");
        const seed = "Investigate storage cleanup";
        for (const [key, createdBy, title, expectedTitle] of [
          ["named by an agent", "agent", "Disk space audit", "Disk space audit"],
          ["forked in the app", "user", "Seed title fork", seed],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:named-fork:${key}`);
          yield* threads.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`command:title:named-fork:${key}`),
            sourceThreadId,
            targetThreadId: threadId,
            sourcePoint: { type: "run", runId: forkRunId },
            title,
            createdBy,
            creationSource: createdBy === "agent" ? "mcp" : "web",
          });
          const requestId = CommandId.make(`command:title:named-fork:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:named-fork:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            expectedTitle === seed,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears the marker and keeps the title when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail:
                "Codex CLI command failed: OpenAI Codex\nuser\nConversation text\nmodel unavailable\n",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "model unavailable",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when the title model declines", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Title withheld", declined: true }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:declined:create",
          thread: "thread:title:declined",
        });
        yield* dispatchUserMessage({
          command: "command:title:declined:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:declined:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          { title: thread.title, status: thread.lastTitleRegeneration?.status },
          { title: "Seed title", status: "failed" },
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries an initial title after a transient failure", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request timed out.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:timeout:create",
          thread: "thread:title:timeout",
        });
        yield* dispatchUserMessage({
          command: "command:title:timeout:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:timeout", threadId });
        const messageId = MessageId.make("command:title:timeout:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(["initial", "refinement"])(
    "clears a hung automatic title request within a minute (%s)",
    (step) =>
      Effect.gen(function* () {
        // Text generation runners give up on their own only after 180 seconds.
        const harness = makeHarness({
          generateTitle: () =>
            Effect.sleep("180 seconds").pipe(
              Effect.andThen(
                Effect.fail(
                  new TextGenerationError({
                    operation: "generateThreadTitle",
                    detail: "Codex CLI request timed out.",
                  }),
                ),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const threadId = yield* createThread({
            command: "command:title:hang:create",
            thread: "thread:title:hang",
          });
          yield* dispatchUserMessage({
            command: "command:title:hang:message",
            threadId,
            text: "Fix the flaky login test",
          });
          const requestId = yield* armRegeneration({ command: "command:title:hang", threadId });
          const messageId = MessageId.make("command:title:hang:message:message");

          const fiber = yield* Effect.forkChild(
            service.execute({
              threadId,
              requestId,
              kind:
                step === "initial"
                  ? { type: "initial", messageId }
                  : { type: "regenerate", automatic: true },
            }),
          );
          yield* TestClock.adjust("1 minute");
          const projection = yield* threads.getThreadProjection(threadId);
          yield* Fiber.interrupt(fiber);

          assert.isNotOk(projection.thread.titleRegeneration);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
