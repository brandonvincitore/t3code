import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionAccessError } from "@t3tools/provider-core/server/errors";
import { ProviderThreadId, type OrchestrationV2ProviderThread } from "@t3tools/contracts";
import { makeKiroNativeHistory } from "./nativeHistory.ts";
import type * as Digest from "effect/crypto/Digest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  type ModelSelection,
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { KiroSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import { makeKiroNativeTitles } from "./nativeTitle.ts";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  KIRO_AGENT_CONFIG_ID,
  KIRO_AUTOPILOT_CONFIG_ID,
  KIRO_APPROVE_FOR_ME_CONFIG_ID,
  kiroContentCollectionConfig,
  kiroNativeAuto,
  kiroClientCapabilities,
  validateKiroRuntimePolicy,
  KIRO_EFFORT_CONFIG_ID,
  KIRO_MODEL_CONFIG_ID,
  kiroApprovalOptions,
  kiroAutopilotValue,
  kiroPermissionDisposition,
  makeKiroAcpRuntime,
} from "./acpSupport.ts";
import { kiroConfigModels, kiroModelCapabilities } from "./models.ts";
import { makeKiroSecretStorage } from "./secretStorage.ts";
import { makeKiroMcpSupport } from "./mcp.ts";
import { type KiroConfigurations, recordKiroConfiguration } from "./configuration.ts";
import {
  type KiroSkills,
  kiroSkillCommandText,
  makeKiroSkills,
  recordKiroSkills,
} from "./skills.ts";

import { makeKiroWorkflowSupport } from "./workflows.ts";
import { readKiroCredits } from "./creditSummary.ts";
import { registerKiroQuestionExtensions } from "./questions.ts";

export const KIRO_PROVIDER = ProviderDriverKind.make("kiro");
/** T3's slug for "Kiro default", and Kiro's documented default model id. */
const KIRO_DEFAULT_MODEL = "default";
const KIRO_COMPACT_METHOD = "_kiro/session/compact";
const KIRO_STEER_METHOD = "_session/steer";
const KIRO_FALLBACK_DEFAULT_MODEL = "auto";
const DEFAULT_KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({});

/**
 * Kiro windows: https://kiro.dev/docs/models/; exact GPT windows come from the CLI catalog.
 * DeepSeek and MiniMax values were read from kiro-cli 3.1.0.
 */
const KIRO_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-5.6-sol": 986_000,
  "gpt-5.6-terra": 986_000,
  "gpt-5.6-luna": 986_000,
  "claude-fable-5.1": 1_000_000,
  "claude-opus-5.5": 1_000_000,
  "claude-sonnet-5.5": 1_000_000,
  "claude-haiku-5.5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-4.8": 1_000_000,
  "claude-opus-4.7": 1_000_000,
  "claude-opus-4.6": 1_000_000,
  "claude-opus-4.5": 200_000,
  "claude-sonnet-5": 1_000_000,
  "claude-sonnet-4.6": 1_000_000,
  "claude-sonnet-4.5": 200_000,
  "claude-sonnet-4.0": 200_000,
  "claude-haiku-4.5": 200_000,
  "kimi-k3": 1_000_000,
  "deepseek-3.2": 164_000,
  "minimax-m2.5": 196_000,
  "glm-5": 200_000,
  "minimax-m2.1": 196_000,
  "qwen3-coder-next": 256_000,
};

export function kiroModelContextWindow(selection: ModelSelection): number | undefined {
  const model = selection.model.trim();
  return Object.hasOwn(KIRO_MODEL_CONTEXT_WINDOWS, model)
    ? KIRO_MODEL_CONTEXT_WINDOWS[model]
    : undefined;
}

const KiroContextPercentage = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const decodeKiroSessionContextUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    contextUsage: Schema.Struct({
      usagePercentage: KiroContextPercentage,
      summarizationThreshold: Schema.optional(KiroContextPercentage),
      truncationThreshold: Schema.optional(KiroContextPercentage),
    }),
  }),
);
const decodeKiroLiveContextUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({
      contextUsage: Schema.Struct({ usagePercentage: KiroContextPercentage }),
    }),
  }),
);

function kiroContextUsageSnapshot(input: {
  readonly selection: ModelSelection;
  readonly session: AcpSessionRuntime.AcpSessionRuntimeStartResult;
  readonly usagePercentage: number;
}): ThreadTokenUsageSnapshot | null {
  const maxTokens = kiroModelContextWindow(input.selection);
  if (maxTokens === undefined) return null;
  const metadata = Option.getOrUndefined(
    decodeKiroSessionContextUsage(input.session.sessionSetupResult._meta),
  );
  const threshold = metadata?.contextUsage.summarizationThreshold;
  return {
    usedTokens: Math.round((input.usagePercentage / 100) * maxTokens),
    maxTokens,
    ...(threshold === undefined || threshold <= 0
      ? {}
      : {
          compactsAutomatically: true,
          autoCompactThreshold: Math.round((threshold / 100) * maxTokens),
        }),
  };
}

export function kiroContextUsageFromSession(input: {
  readonly selection: ModelSelection;
  readonly session: AcpSessionRuntime.AcpSessionRuntimeStartResult;
}): ThreadTokenUsageSnapshot | null | undefined {
  const modelOption = findKiroModelOption(input.session.sessionSetupResult.configOptions ?? []);
  const loadedModel = (
    modelOption?.type === "select"
      ? modelOption.currentValue
      : input.session.sessionSetupResult.models?.currentModelId
  )?.trim();
  // Kiro's load can name no model, which says nothing against the reading T3 already saved.
  if (!loadedModel) return undefined;
  const metadata = Option.getOrUndefined(
    decodeKiroSessionContextUsage(input.session.sessionSetupResult._meta),
  );
  if (metadata === undefined || loadedModel !== input.selection.model.trim()) return null;
  return kiroContextUsageSnapshot({
    ...input,
    usagePercentage: metadata.contextUsage.usagePercentage,
  });
}

export function kiroContextUsageFromSessionUpdate(input: {
  readonly selection: ModelSelection;
  readonly session: AcpSessionRuntime.AcpSessionRuntimeStartResult;
  readonly notification: EffectAcpSchema.SessionNotification;
}): ThreadTokenUsageSnapshot | null | undefined {
  if (input.notification.update.sessionUpdate !== "session_info_update") return undefined;
  const metadata = Option.getOrUndefined(
    decodeKiroLiveContextUsage(input.notification.update._meta),
  );
  if (metadata === undefined) return undefined;
  return kiroContextUsageSnapshot({
    selection: input.selection,
    session: input.session,
    usagePercentage: metadata.kiro.contextUsage.usagePercentage,
  });
}

const KiroProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  // Kiro 2.27 and later fork at a turn's prompt (`_meta.kiro.messageId`); see kiroForkFromTurn.
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: true,
    canForkFromTurn: true,
  },
  // `_session/steer` waits for the running tool, then Kiro reads the message at its next step.
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    // `_session/steer` takes a string, so a message with images restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const KiroCompactResult = Schema.Struct({ success: Schema.Boolean });
const decodeKiroCompactResult = Schema.decodeUnknownOption(KiroCompactResult);

const decodeKiroExtensionMethods = Schema.decodeUnknownOption(
  Schema.Struct({ kiro: Schema.Struct({ extensionMethods: Schema.Array(Schema.String) }) }),
);

/**
 * Kiro answers a `/compact` prompt as chat, so T3 compacts with Kiro's own request,
 * on deployments whose `initialize` result lists it among Kiro's extension methods.
 */
const kiroCompactSession = {
  supported: (
    initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
  ) =>
    Option.exists(decodeKiroExtensionMethods(initializeResult.agentCapabilities?._meta), (meta) =>
      meta.kiro.extensionMethods.includes(KIRO_COMPACT_METHOD),
    ),
  compact: (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"], sessionId: string) =>
    runtime.request(KIRO_COMPACT_METHOD, { sessionId }).pipe(
      Effect.flatMap((result) =>
        Option.exists(decodeKiroCompactResult(result), (decoded) => decoded.success)
          ? Effect.void
          : Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: "Kiro could not compact the conversation.",
                method: KIRO_COMPACT_METHOD,
                data: result,
              }),
            ),
      ),
    ),
};

const KiroSteerResult = Schema.Struct({ queued: Schema.Literal(true), messageId: Schema.String });
const decodeKiroSteerResult = Schema.decodeUnknownOption(KiroSteerResult);
const KiroSteeringInjected = Schema.Struct({
  kiro: Schema.Struct({ kind: Schema.Literal("steering_injected"), messageId: Schema.String }),
});
const decodeKiroSteeringInjected = Schema.decodeUnknownOption(KiroSteeringInjected);

/** Kiro queues a steer, then reports `steering_injected` with its id once the model reads it. */
const kiroSteering = {
  send: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    sessionId: string,
    text: string,
  ) =>
    runtime.request(KIRO_STEER_METHOD, { sessionId, message: text }).pipe(
      Effect.flatMap((result) =>
        Option.match(decodeKiroSteerResult(result), {
          onSome: (decoded) => Effect.succeed(decoded.messageId),
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: "Kiro did not queue the steering message.",
                method: KIRO_STEER_METHOD,
                data: result,
              }),
            ),
        }),
      ),
    ),
  injectedSteerId: (notification: EffectAcpSchema.SessionNotification) =>
    notification.update.sessionUpdate === "session_info_update"
      ? Option.getOrUndefined(decodeKiroSteeringInjected(notification.update._meta))?.kiro.messageId
      : undefined,
};

const decodeKiroForkCapability = Schema.decodeUnknownOption(
  Schema.Struct({ kiro: Schema.Struct({ messageId: Schema.Literal(true) }) }),
);
const decodeKiroUserMessageId = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({
      kind: Schema.Literal("user_message_id_assigned"),
      userMessageId: Schema.String,
    }),
  }),
);

/**
 * Kiro assigns each prompt a `userMessageId`, and `session/fork` with that id keeps the
 * session up to and including the reply to that prompt.
 */
const kiroForkFromTurn = {
  supported: (
    initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
  ) =>
    Option.isSome(
      decodeKiroForkCapability(
        initializeResult.agentCapabilities?.sessionCapabilities?.fork?._meta,
      ),
    ),
  nativeTurnId: (notification: EffectAcpSchema.SessionNotification) =>
    notification.update.sessionUpdate === "session_info_update"
      ? Option.getOrUndefined(decodeKiroUserMessageId(notification.update._meta))?.kiro
          .userMessageId
      : undefined,
  forkMeta: (messageId: string) => ({ kiro: { messageId } }),
};

export interface KiroAdapterV2Options {
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: KiroSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  /**
   * Kiro's id for "Kiro default" (the provider snapshot's `--list-models`
   * default). Absent, it is `auto`.
   */
  readonly defaultModel?: Effect.Effect<string>;
  /** Where the adapter records the skills Kiro sessions advertise; the driver publishes them. */
  readonly skills?: KiroSkills;
  readonly configurations?: KiroConfigurations;
  readonly mcp?: Effect.Success<ReturnType<typeof makeKiroMcpSupport>>;
  /** Replaces the `kiro-cli` launch (replay tests). Kiro's session setup still applies. */
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

/** Kiro's `model` option once it advertises one. */
const findKiroModelOption = (configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) =>
  configOptions.find((option) => option.id === KIRO_MODEL_CONFIG_ID || option.category === "model");

/**
 * Kiro selects models only through its `model` config option; "default" is
 * Kiro's own default. The write goes to `model` even before Kiro advertises it,
 * and for unlisted ids: Kiro fails the next prompt on a model it can't use.
 */
const applyKiroModel = Effect.fn("KiroAdapterV2.applyKiroModel")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  modelSelection: ModelSelection,
  defaultModel: Effect.Effect<string>,
  agentSwitched: boolean,
) {
  const config = yield* runtime.getConfigOptions;
  const modelOption = findKiroModelOption(config);
  const current = modelOption?.type === "select" ? modelOption.currentValue : undefined;
  const selected = modelSelection.model.trim();
  const isDefault = selected.length === 0 || selected === KIRO_DEFAULT_MODEL;
  const wantsEffort =
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") !== undefined;
  const requested = isDefault ? yield* defaultModel : selected;
  // Reassert a concrete default only to unlock a requested effort on Kiro versions
  // that advertise it after a model write. An untouched default keeps Kiro's choice.
  if (
    isDefault &&
    modelOption?.type !== "select" &&
    !agentSwitched &&
    (!wantsEffort || requested === KIRO_FALLBACK_DEFAULT_MODEL)
  ) {
    return current;
  }
  if (requested === current) {
    const effort = kiroConfigModels(config).find((model) => model.value === requested)?.effort;
    const supportsEffort =
      effort === undefined
        ? (kiroModelCapabilities(requested).optionDescriptors?.length ?? 0) > 0
        : effort !== null;
    if (
      !wantsEffort ||
      !supportsEffort ||
      config.some((option) => option.id === KIRO_EFFORT_CONFIG_ID)
    ) {
      return current;
    }
  }
  yield* runtime.setConfigOption(modelOption?.id ?? KIRO_MODEL_CONFIG_ID, requested, {
    allowUnlistedValue: true,
    resendCurrentValue: requested === current,
  });
  return requested;
});

/**
 * Bound on waiting for Kiro to advertise the model T3 just wrote. Kiro 2.27.0
 * sent it 40-90 ms after the write's result.
 */
const KIRO_MODEL_ADVERT_BOUND = "2 seconds";

/**
 * Writes the thread's effort to Kiro's `effortLevel` once Kiro advertises the
 * written model, since Kiro ignores the option before then and resets it on a
 * model change. Levels the model doesn't offer are not sent. A rejected write
 * or no advert within the bound keeps Kiro's level rather than failing the turn.
 */
const applyKiroEffort = Effect.fn("KiroAdapterV2.applyKiroEffort")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  modelSelection: ModelSelection,
  appliedModel: string | undefined,
) {
  const requested = getModelSelectionStringOptionValue(modelSelection, "reasoningEffort");
  if (requested === undefined) return;
  const advertised = yield* runtime.configOptionChanges.pipe(
    Stream.filter((configOptions) => {
      const modelOption = findKiroModelOption(configOptions);
      return (
        appliedModel === undefined ||
        (modelOption?.type === "select" && modelOption.currentValue === appliedModel)
      );
    }),
    Stream.runHead,
    Effect.timeoutOption(KIRO_MODEL_ADVERT_BOUND),
    Effect.map(Option.flatten),
  );
  if (Option.isNone(advertised)) {
    return yield* Effect.logWarning("Kiro did not advertise the model's reasoning effort", {
      waitedForWrittenModel: appliedModel !== undefined,
    });
  }
  const effortOption = advertised.value.find((option) => option.id === KIRO_EFFORT_CONFIG_ID);
  if (effortOption?.type !== "select" || !selectValues(effortOption).includes(requested)) {
    return;
  }
  yield* runtime.setConfigOption(KIRO_EFFORT_CONFIG_ID, requested).pipe(
    Effect.catchTags({
      // `requested` is one of the levels Kiro just advertised, so it is safe to log.
      AcpRequestError: (error) =>
        Effect.logWarning("Kiro rejected the reasoning effort", {
          value: requested,
          code: error.code,
        }),
    }),
  );
});

/**
 * Selects the thread's Kiro agent and reports whether a switch went out. It runs
 * before the model write, because switching applies the agent's own model. An
 * agent the session doesn't list is skipped: Kiro would accept it and not switch.
 */
const applyKiroAgent = Effect.fn("KiroAdapterV2.applyKiroAgent")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  modelSelection: ModelSelection,
) {
  const requested = getModelSelectionStringOptionValue(modelSelection, KIRO_AGENT_CONFIG_ID);
  if (requested === undefined) return false;
  const agentOption = (yield* runtime.getConfigOptions).find(
    (option) => option.id === KIRO_AGENT_CONFIG_ID,
  );
  if (agentOption?.type !== "select" || agentOption.currentValue === requested) return false;
  if (!selectValues(agentOption).includes(requested)) {
    yield* Effect.logWarning("Kiro does not list the thread's agent", {
      listedAgents: selectValues(agentOption).length,
    });
    return false;
  }
  yield* runtime.setConfigOption(KIRO_AGENT_CONFIG_ID, requested);
  return true;
});

const applyKiroModelSelection =
  (defaultModel: Effect.Effect<string>): NonNullable<AcpAdapterV2Flavor["applyModelSelection"]> =>
  ({ runtime, modelSelection }) =>
    applyKiroAgent(runtime, modelSelection).pipe(
      Effect.flatMap((agentSwitched) =>
        applyKiroModel(runtime, modelSelection, defaultModel, agentSwitched),
      ),
      Effect.tap((appliedModel) => applyKiroEffort(runtime, modelSelection, appliedModel)),
      Effect.tap(() => applyKiroReflection(runtime, modelSelection)),
    );

const applyKiroReflection = Effect.fn("KiroAdapterV2.applyReflection")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  modelSelection: ModelSelection,
) {
  const requested = getModelSelectionStringOptionValue(modelSelection, "memoryReflection");
  if (requested !== "on" && requested !== "off") return;
  const option = (yield* runtime.getConfigOptions).find(
    (option) => option.id === "memoryReflection",
  );
  if (
    option?.type !== "select" ||
    !selectValues(option).includes(requested) ||
    option.currentValue === requested
  )
    return;
  yield* runtime.setConfigOption("memoryReflection", requested);
});

function selectValues(
  option: Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>,
): ReadonlyArray<string> {
  return option.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
  );
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/**
 * Evidence that Kiro started the current prompt, so Stop's `session/cancel` is
 * honored: a `turn_start` info update or output only a running prompt produces.
 * Kiro doesn't promise `turn_start`, so Stop gives up after KIRO_CANCEL_HOLD_BOUND.
 */
function isKiroPromptActivity(update: EffectAcpSchema.SessionUpdate): boolean {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_message":
    case "agent_thought_chunk":
    case "agent_thought":
    case "tool_call":
    case "tool_call_update":
    case "tool_call_content_chunk":
    case "plan_update":
      return true;
    case "session_info_update": {
      const kiro = update._meta?.kiro;
      return (
        typeof kiro === "object" && kiro !== null && "kind" in kiro && kiro.kind === "turn_start"
      );
    }
    default:
      return false;
  }
}

/** Past the 0-0.5 s window where TinBane saw cancels dropped, and the 1.5 s cancel they saw honored. */
const KIRO_CANCEL_HOLD_BOUND = "2 seconds";

/**
 * Kiro 2.31 fetches an Identity Center account's cloud config as a tool call
 * of its own around session start (reported by @hstern), which can land inside
 * the user's turn. Only the call carries this id; its updates name the call.
 */
const KIRO_CLOUD_CONFIG_TOOL_ID = "fetch_cloud_config";

/** Drops Kiro's cloud-config tool call and every update that follows it. */
function makeKiroCloudConfigFilter() {
  const running = new Set<string>();
  return (notification: EffectAcpSchema.SessionNotification): boolean => {
    const { update } = notification;
    if (
      update.sessionUpdate !== "tool_call" &&
      update.sessionUpdate !== "tool_call_update" &&
      update.sessionUpdate !== "tool_call_content_chunk"
    ) {
      return false;
    }
    const key = `${notification.sessionId}\n${update.toolCallId}`;
    const kiro = update._meta?.kiro;
    const toolId =
      typeof kiro === "object" && kiro !== null && "toolId" in kiro ? kiro.toolId : null;
    if (toolId === KIRO_CLOUD_CONFIG_TOOL_ID) running.add(key);
    else if (!running.has(key)) return false;
    if ("status" in update && (update.status === "completed" || update.status === "failed")) {
      running.delete(key);
    }
    return true;
  };
}

const KIRO_STEERING_NOTE = "[STEERING steer-";
const decodeKiroSteeringInfo = Schema.decodeUnknownOption(
  Schema.Struct({ kiro: Schema.Struct({ kind: Schema.String }) }),
);

/** Length of the longest end of `text` that could still grow into the steering note. */
function steeringNotePrefixLength(text: string): number {
  for (let length = Math.min(text.length, KIRO_STEERING_NOTE.length - 1); length > 0; length -= 1) {
    if (KIRO_STEERING_NOTE.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

/**
 * After an injected steer, Kiro's model ends its reply with a `[STEERING steer-…: …]`
 * note meant for Kiro's own UI. This drops it from the streamed text, holding back a
 * chunk end that may be the start of the note until the next chunk shows otherwise,
 * or a tool call, another non-text update or the steer's end releases it.
 */
function makeKiroSteeringNoteFilter() {
  const sessions = new Map<string, { held: string; inNote: boolean }>();
  const releaseHeld = (sessionId: string): ReadonlyArray<EffectAcpSchema.SessionNotification> => {
    const state = sessions.get(sessionId);
    if (state === undefined || state.held === "") return [];
    const text = state.held;
    state.held = "";
    return [
      {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    ];
  };
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): ReadonlyArray<EffectAcpSchema.SessionNotification> => {
    const { update } = notification;
    if (update.sessionUpdate === "session_info_update") {
      const kind = Option.getOrUndefined(decodeKiroSteeringInfo(update._meta))?.kiro.kind;
      if (kind !== "steering_injected" && kind !== "steering_cleared") return [notification];
      const released = releaseHeld(notification.sessionId);
      if (kind === "steering_injected") {
        sessions.set(notification.sessionId, { held: "", inNote: false });
      } else sessions.delete(notification.sessionId);
      return [...released, notification];
    }
    const state = sessions.get(notification.sessionId);
    if (state === undefined) return [notification];
    if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
      return [...releaseHeld(notification.sessionId), notification];
    }
    let pending = state.held + update.content.text;
    let visible = "";
    state.held = "";
    while (pending.length > 0) {
      if (state.inNote) {
        const end = pending.indexOf("]");
        if (end < 0) break;
        pending = pending.slice(end + 1);
        state.inNote = false;
        continue;
      }
      const start = pending.indexOf(KIRO_STEERING_NOTE);
      if (start >= 0) {
        visible += pending.slice(0, start).trimEnd();
        pending = pending.slice(start + KIRO_STEERING_NOTE.length);
        state.inNote = true;
        continue;
      }
      const held = steeringNotePrefixLength(pending);
      visible += pending.slice(0, pending.length - held);
      state.held = pending.slice(pending.length - held);
      break;
    }
    return [
      {
        ...notification,
        update: { ...update, content: { ...update.content, text: visible } },
      },
    ];
  };
}

const decodeKiroAgentSubtask = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({ agentSubtaskId: Schema.String, kind: Schema.optionalKey(Schema.String) }),
  }),
);
const decodeKiroSubagentInput = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, prompt: Schema.String }),
);

/**
 * Kiro runs sub-agents inside the parent's session: frames from an
 * `invoke_sub_agent` call carry `_meta.kiro.agentSubtaskId`, and routing them
 * to that id as their session gives the shared adapter the child to project.
 */
function normalizeKiroSessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const { update } = notification;
  const subtask = decodeKiroAgentSubtask("_meta" in update ? update._meta : undefined);
  return Option.isSome(subtask) && subtask.value.kiro.kind !== "agent-subtask"
    ? { ...notification, sessionId: subtask.value.kiro.agentSubtaskId }
    : notification;
}

/** The `invoke_sub_agent` call; it completes with the sub-agent's final response. */
function extractKiroSubagentUpdate(tool: AcpToolCallState): AcpAdapterV2SubagentUpdate | undefined {
  const subtask = decodeKiroAgentSubtask(tool.data.meta);
  if (Option.isNone(subtask) || subtask.value.kiro.kind !== "agent-subtask") return undefined;
  const input = decodeKiroSubagentInput(tool.data.rawInput);
  const status =
    tool.status === "failed" ? "failed" : tool.status === "completed" ? "completed" : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: subtask.value.kiro.agentSubtaskId,
    prompt: Option.isSome(input) ? input.value.prompt : (tool.title ?? "Kiro sub-agent"),
    title: Option.isSome(input) ? input.value.name : null,
    model: null,
    status,
    result: typeof tool.data.rawOutput === "string" ? tool.data.rawOutput : null,
  };
}

/**
 * Kiro's prompt errors carry a message meant for the user (live 2.27: -32000
 * "The model 'x' is not available. Please select a different model and try
 * again. (Request ID: …)"). Show it instead of the generic failure text;
 * makeProviderFailure bounds and redacts it.
 */
function kiroPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

function makeKiroAcpAdapterFlavor(
  options: KiroAdapterV2Options,
  secretStorage: Effect.Success<ReturnType<typeof makeKiroSecretStorage>>,
  skills: KiroSkills,
  nativeTitles: Effect.Success<ReturnType<typeof makeKiroNativeTitles>>,
  rememberRuntime: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<AcpSessionRuntime.AcpSessionRuntime["Service"], never, Scope.Scope>,
  beforePrompt: NonNullable<AcpAdapterV2Flavor["beforePrompt"]>,
  readProcessIdentity: ProviderHost.ProviderHost["Service"]["readProcessIdentity"],
  ensureProcessIdentity: ProviderHost.ProviderHost["Service"]["ensureProcessIdentity"],
): AcpAdapterV2Flavor {
  const makeNativeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeKiroAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        nativeAuto: kiroNativeAuto(runtimePolicy),
        environment: { ...options.environment, ...processEnvironment },
        readProcessIdentity,
      });
    });
  // Not `registerExtensions`: a replacement runtime (rollback, failed resume) wires that after `start()`.
  const makeRuntime = (input: AcpAdapterV2RuntimeInput) =>
    validateKiroRuntimePolicy(input.runtimePolicy).pipe(
      Effect.andThen(
        ensureProcessIdentity.pipe(
          Effect.mapError(
            (cause) => new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
          ),
        ),
      ),
      Effect.andThen(
        makeNativeRuntime({
          ...input,
          processEnvironment: {
            ...input.processEnvironment,
            KIRO_TRUST_CLASSIFIER_MODE: kiroNativeAuto(input.runtimePolicy) ? "enforce" : "off",
          },
          clientCapabilities: kiroClientCapabilities(input.clientCapabilities),
        }),
      ),
      Effect.flatMap((runtime) => rememberRuntime(runtime, input)),
      Effect.tap((runtime) =>
        nativeTitles.bindRuntime(
          runtime,
          { ...options.environment, ...input.processEnvironment },
          input.cwd,
        ),
      ),
      Effect.tap(secretStorage.installHandlers),
      Effect.tap((runtime) => options.mcp?.installHandlers(runtime) ?? Effect.void),
    );
  const stripSteeringNote = makeKiroSteeringNoteFilter();
  const workflows = makeKiroWorkflowSupport();
  return {
    driver: KIRO_PROVIDER,
    threadInUse: (cause) =>
      isAcpRequestError(cause) &&
      typeof cause.data === "object" &&
      cause.data !== null &&
      "t3NativeLeasePresent" in cause.data &&
      cause.data.t3NativeLeasePresent === true,
    runtimeHarness: "Kiro",
    beforePrompt,
    capabilities: KiroProviderCapabilitiesV2,
    initializeThreadTitle: nativeTitles.initialize,
    syncGeneratedTitle: nativeTitles.synchronize,
    observeThreadTitle: nativeTitles.observe,
    getModelContextWindow: kiroModelContextWindow,
    contextUsageFromSession: kiroContextUsageFromSession,
    contextUsageFromSessionUpdate: kiroContextUsageFromSessionUpdate,
    isCompactionComplete: (notification) =>
      notification.update.sessionUpdate === "session_info_update" &&
      typeof notification.update._meta?.kiro === "object" &&
      notification.update._meta.kiro !== null &&
      "kind" in notification.update._meta.kiro &&
      notification.update._meta.kiro.kind === "summarization_completed",

    supportsNativeWorkflows: true,
    enablePostSettleContinuation: true,
    promptMeta: (turn) => ({ kiro: { userMessageTag: turn.message.messageId } }),
    nativeTurnUpdate: (notification) => {
      const metadata = "_meta" in notification.update ? notification.update._meta?.kiro : undefined;
      if (typeof metadata !== "object" || metadata === null) return;
      if ("replay" in metadata && metadata.replay === true) return { replay: true };
      if (
        !("executionId" in metadata) ||
        typeof metadata.executionId !== "string" ||
        !("turnId" in metadata) ||
        typeof metadata.turnId !== "string" ||
        metadata.executionId.length === 0 ||
        metadata.turnId.length === 0 ||
        metadata.executionId.length > 128 ||
        metadata.turnId.length > 128
      )
        return;
      const id = JSON.stringify([metadata.executionId, metadata.turnId]);
      if (notification.update.sessionUpdate !== "session_info_update" || !("kind" in metadata))
        return { id };
      if (metadata.kind === "turn_completion" && "promptTurnSummaries" in metadata) {
        const credits = readKiroCredits(metadata.promptTurnSummaries);
        if (credits === null) return { id };
        const requestIds =
          "requestIds" in metadata &&
          Array.isArray(metadata.requestIds) &&
          metadata.requestIds.length <= 128 &&
          metadata.requestIds.every(
            (requestId): requestId is string =>
              typeof requestId === "string" &&
              requestId.trim().length > 0 &&
              requestId === requestId.trim() &&
              requestId.length <= 256,
          )
            ? metadata.requestIds
            : undefined;
        return {
          id,
          turnCreditUsage: {
            credits,
            usageScope: "main_agent",
            coverage: "observed",
            source: "providerReported",
            nativeSessionId: notification.sessionId,
            nativeTurnId: id,
            ...(requestIds === undefined ? {} : { requestIds }),
          },
        };
      }
      if (
        metadata.kind === "turn_start" &&
        "boundarySource" in metadata &&
        metadata.boundarySource === "observed"
      )
        return {
          id,
          boundary: "start",
          ...("userMessageTag" in metadata && typeof metadata.userMessageTag === "string"
            ? { messageId: metadata.userMessageTag }
            : {}),
        };
      if (
        metadata.kind === "turn_end" &&
        "stopReason" in metadata &&
        "boundarySource" in metadata &&
        metadata.boundarySource === "observed"
      ) {
        const reason = metadata.stopReason;
        const stopReason =
          reason === "end_turn" ||
          reason === "cancelled" ||
          reason === "max_tokens" ||
          reason === "max_turn_requests" ||
          reason === "refusal"
            ? reason
            : "error";
        return { id, boundary: "end", stopReason };
      }
      return { id };
    },
    registerExtensions: (context) =>
      workflows
        .registerExtensions(context)
        .pipe(
          Effect.andThen(options.mcp?.registerExtensions(context) ?? Effect.void),
          Effect.andThen(registerKiroQuestionExtensions(context)),
        ),
    consumeSessionUpdate: workflows.consumeSessionUpdate,
    stopTask: workflows.stopTask,
    // Kiro V3 loads the user's hooks only when the client opts in. `v2` makes
    // Kiro run them itself; `enabled` alone hands them to the client as
    // `_kiro/hooks/*` requests, which T3 does not answer. Kiro keeps MCP OAuth
    // credentials only through `secretStorage` (see makeKiroSecretStorage).
    clientCapabilitiesMeta: {
      kiro: {
        hooks: { enabled: true, v2: true },
        secretStorage: true,
        openExternalUrl: true,
        userInput: true,
        approveForMeOption: true,
      },
    },
    makeRuntime,
    runtimePolicyKey: (policy) => String(kiroNativeAuto(policy)),
    validateRuntimePolicy: validateKiroRuntimePolicy,
    promptFailure: kiroPromptFailure,
    ignoreSessionUpdate: makeKiroCloudConfigFilter(),
    normalizeSessionUpdate: (notification) =>
      stripSteeringNote(normalizeKiroSessionUpdate(notification)),
    extractSubagentUpdate: extractKiroSubagentUpdate,
    onAvailableCommandsUpdate: (commands, context) =>
      recordKiroSkills(skills, commands, context.cwd),
    onSessionConfigurationUpdate: (configuration, mode, model, context) =>
      options.configurations === undefined
        ? Effect.void
        : recordKiroConfiguration(options.configurations, context.cwd, configuration, mode, model),
    rewriteUserText: (text, input) =>
      kiroSkillCommandText(skills, text, input.runtimePolicy.cwd ?? process.cwd()),
    // See applyKiroModelSelection: `model` arrives after session/new.
    modelOptionArrivesLate: true,
    applyModelSelection: applyKiroModelSelection(
      options.defaultModel ?? Effect.succeed(KIRO_FALLBACK_DEFAULT_MODEL),
    ),
    // The generic option loop runs after the model write, and an agent write
    // there would put the agent's own model back.
    ownedModelOptionIds: [
      "reasoningEffort",
      KIRO_AGENT_CONFIG_ID,
      KIRO_APPROVE_FOR_ME_CONFIG_ID,
      "memoryReflection",
      "contentCollection",
    ],
    // With Autopilot off (Supervised) Kiro asks the user to accept a turn's
    // changes before it ends. T3's runtime policy answers its per-tool prompts
    // either way, and a runtime-mode change reopens the session to reapply it.
    sessionConfigForPolicy: (policy, configOptions) => [
      ...kiroContentCollectionConfig(options.settings, configOptions),
      { id: KIRO_AUTOPILOT_CONFIG_ID, value: kiroAutopilotValue(policy) },
      ...(kiroNativeAuto(policy)
        ? [
            {
              id: KIRO_APPROVE_FOR_ME_CONFIG_ID,
              value:
                configOptions.find((option) => option.id === KIRO_APPROVE_FOR_ME_CONFIG_ID)
                  ?.type === "select"
                  ? "on"
                  : true,
              required: true,
            },
          ]
        : []),
    ],
    // See isKiroPromptActivity: Kiro 2.27.1 can drop a cancel sent just after
    // `session/prompt` and run the turn to completion.
    cancelAfterPromptStarts: { isStart: isKiroPromptActivity, bound: KIRO_CANCEL_HOLD_BOUND },
    permissionDisposition: kiroPermissionDisposition,
    approvalOptions: kiroApprovalOptions,
    compactSession: kiroCompactSession,
    steering: kiroSteering,
    forkFromTurn: kiroForkFromTurn,
    // Kiro V3 advertises `promptCapabilities.image`; the shared adapter reads it.
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeKiroAdapterV2 = Effect.fn("makeKiroAdapterV2")(function* (
  input: KiroAdapterV2Options,
) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  // A server started from another agent's shell can inherit that thread's bridge credentials.
  const options = sessions.builtInEnabled
    ? input
    : {
        ...input,
        environment: Object.fromEntries(
          Object.entries(input.environment).filter(
            ([name]) => !name.toUpperCase().startsWith("T3_ACP_MCP_"),
          ),
        ),
      };
  const secretStorage = yield* makeKiroSecretStorage(options.environment, options.instanceId);
  const host = yield* ProviderHost.ProviderHost;
  const history = yield* makeKiroNativeHistory(options.environment, {
    instanceId: options.instanceId,
    settings: options.settings,
    ...(host.decodeNativeHistoryArchive === undefined
      ? {}
      : { decodeArchive: host.decodeNativeHistoryArchive }),
  });
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  type RuntimeOwner = { runtime: Runtime; input: AcpAdapterV2RuntimeInput };
  const runtimes = new Map<string, Set<RuntimeOwner>>();
  const transitions = new Set<string>();
  const requestError = (cause: ProviderSessionAccessError) =>
    new EffectAcpErrors.AcpRequestError({
      code: -32001,
      errorMessage: cause.message,
      data: {
        t3SessionAccess: { reason: cause.reason },
        ...(["held", "unknown", "active"].includes(cause.reason)
          ? { t3NativeLeasePresent: true }
          : {}),
      },
    });
  const ownsLeaseProcess = (
    nativeId: string,
    except?: Runtime,
    found?: (owner: RuntimeOwner) => void,
  ) =>
    Effect.fn("KiroHistory.ownsLeaseProcess")(function* (
      pid: number,
      parentPid: number,
      acquiredAt: string,
    ) {
      for (const owner of runtimes.get(nativeId) ?? []) {
        if (
          owner.runtime !== except &&
          owner.runtime.ownsProcess &&
          (yield* owner.runtime.ownsProcess(pid, parentPid, acquiredAt))
        ) {
          found?.(owner);
          return true;
        }
      }
      return false;
    });
  const checkAccess = Effect.fn("KiroSessionAccess.admit")(function* (
    operation: "preflight" | "activate" | "write" | "fork-source",
    cwd: string,
    nativeId: string | undefined,
    runtime?: Runtime,
    requireOwned = false,
    expectedRoot?: string,
  ) {
    yield* host.ensureProcessIdentity;
    if (nativeId === undefined) return yield* history.checkAccess({ cwd, operation: "activate" });
    const access = {
      cwd,
      nativeId,
      operation: operation === "preflight" ? ("activate" as const) : operation,
      requireOwned,
      ...(expectedRoot === undefined ? {} : { expectedRoot }),
      ...(host.readProcessPresence === undefined
        ? {}
        : { readProcessPresence: host.readProcessPresence }),
      ...(operation === "preflight" || operation === "fork-source"
        ? { ownsProcess: ownsLeaseProcess(nativeId) }
        : runtime?.ownsProcess === undefined
          ? {}
          : { ownsProcess: runtime.ownsProcess }),
    };
    return yield* history.checkAccess(access).pipe(
      Effect.catchTags({
        ProviderSessionAccessError: Effect.fn("KiroSessionAccess.handoff")(function* (cause) {
          if (
            operation !== "activate" ||
            runtime === undefined ||
            (cause.reason !== "held" && cause.reason !== "unknown")
          )
            return yield* cause;
          let owner: RuntimeOwner | undefined;
          const ownerProof = yield* history.checkAccess({
            ...access,
            requireOwned: true,
            ownsProcess: ownsLeaseProcess(nativeId, runtime, (current) => {
              owner = current;
            }),
          });
          if (
            owner?.input.relinquishSession === undefined ||
            !(yield* owner.input.relinquishSession(nativeId))
          )
            return yield* new ProviderSessionAccessError({ reason: "active" });
          const released = yield* history.checkAccess({
            ...access,
            ...(ownerProof.rootIdentity === undefined
              ? {}
              : { expectedRoot: ownerProof.rootIdentity }),
          });
          return { ...released, state: "released" as const, requiresLease: true };
        }),
      }),
    );
  });
  const rememberRuntime = Effect.fn("KiroHistory.rememberRuntime")(function* (
    runtime: Runtime,
    input: AcpAdapterV2RuntimeInput,
  ) {
    let activeId = input.resumeSessionId;
    const owner = { runtime, input };
    const ids = new Set<string>();
    const forget = (nativeId: string) => {
      ids.delete(nativeId);
      const bound = runtimes.get(nativeId);
      bound?.delete(owner);
      if (bound?.size === 0) runtimes.delete(nativeId);
    };
    const remember = (started: AcpSessionRuntime.AcpSessionRuntimeStartResult) => {
      activeId = started.sessionId;
      ids.add(started.sessionId);
      const bound = runtimes.get(started.sessionId) ?? new Set<RuntimeOwner>();
      bound.add(owner);
      runtimes.set(started.sessionId, bound);
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const id of ids) forget(id);
      }),
    );
    const activate = Effect.fn("KiroSessionAccess.activate")(function* (
      operation: "activate" | "fork-source",
      nativeId: string | undefined,
      inputForFork: Parameters<Runtime["forkSession"]>[1],
      effect: Effect.Effect<
        AcpSessionRuntime.AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >,
    ) {
      const run = Effect.gen(function* () {
        const access = yield* checkAccess(operation, input.cwd, nativeId, runtime).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderSessionAccessError"
              ? requestError(cause)
              : new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
          ),
        );
        let started = yield* effect;
        let verified = yield* checkAccess(
          "write",
          input.cwd,
          started.sessionId,
          runtime,
          operation === "activate" && access.requiresLease,
          access.rootIdentity,
        ).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProviderSessionAccessError"
              ? requestError(cause)
              : new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
          ),
        );
        if (operation === "fork-source" && access.requiresLease && verified.state === "absent") {
          if (started.initializeResult.agentCapabilities?.loadSession !== true)
            return yield* requestError(new ProviderSessionAccessError({ reason: "unknown" }));
          started = yield* runtime.loadSession(started.sessionId, inputForFork);
          verified = yield* checkAccess(
            "write",
            input.cwd,
            started.sessionId,
            runtime,
            true,
            access.rootIdentity,
          ).pipe(
            Effect.mapError((cause) =>
              cause._tag === "ProviderSessionAccessError"
                ? requestError(cause)
                : new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
            ),
          );
        }
        remember(started);
        return started;
      });
      if (nativeId === undefined) return yield* run;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          if (transitions.has(nativeId)) return false;
          transitions.add(nativeId);
          return true;
        }),
        (acquired) =>
          acquired
            ? run
            : Effect.fail(requestError(new ProviderSessionAccessError({ reason: "locked" }))),
        (acquired) =>
          Effect.sync(() => {
            if (acquired) transitions.delete(nativeId);
          }),
      );
    });
    const beforeWrite = (nativeId = activeId) =>
      nativeId === undefined
        ? Effect.fail(requestError(new ProviderSessionAccessError({ reason: "unknown" })))
        : checkAccess("write", input.cwd, nativeId, runtime).pipe(
            Effect.asVoid,
            Effect.mapError((cause) =>
              cause._tag === "ProviderSessionAccessError"
                ? requestError(cause)
                : new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
            ),
          );
    return {
      ...runtime,
      start: () => activate("activate", activeId, undefined, runtime.start()),
      loadSession: (id, options) =>
        activate("activate", id, options, runtime.loadSession(id, options)),
      resumeSession: (id, options) =>
        activate("activate", id, options, runtime.resumeSession(id, options)),
      forkSession: (id, options, meta) =>
        activate("fork-source", id, options, runtime.forkSession(id, options, meta)),
      setMode: (modeId) => beforeWrite().pipe(Effect.andThen(runtime.setMode(modeId))),
      setSessionModel: (modelId, meta) =>
        beforeWrite().pipe(Effect.andThen(runtime.setSessionModel(modelId, meta))),
      setModel: (modelId) => beforeWrite().pipe(Effect.andThen(runtime.setModel(modelId))),
      setConfigOption: (id, value, options) =>
        beforeWrite().pipe(Effect.andThen(runtime.setConfigOption(id, value, options))),
      request: (method, payload) => {
        if (
          method !== KIRO_STEER_METHOD &&
          method !== KIRO_COMPACT_METHOD &&
          method !== "_kiro/session/rename"
        )
          return runtime.request(method, payload);
        const nativeId =
          typeof payload === "object" &&
          payload !== null &&
          "sessionId" in payload &&
          typeof payload.sessionId === "string"
            ? payload.sessionId
            : activeId;
        return beforeWrite(nativeId).pipe(Effect.andThen(runtime.request(method, payload)));
      },
      closeSession: (id) =>
        runtime.closeSession(id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const closedId = id ?? activeId;
              if (closedId !== undefined) forget(closedId);
              if (activeId === closedId) activeId = undefined;
            }),
          ),
        ),
    } satisfies Runtime;
  });
  const admit = Effect.fn("KiroHistory.admitWrite")(function* (
    cwd: string,
    nativeId: string,
    providerThreadId: ProviderThreadId,
  ) {
    yield* checkAccess("preflight", cwd, nativeId).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ProviderSessionAccessError" &&
        ["held", "unknown", "active"].includes(cause.reason)
          ? new ProviderAdapter.ProviderAdapterThreadInUseError({
              driver: KIRO_PROVIDER,
              providerThreadId,
              detail: cause.message,
              cause,
            })
          : new ProviderAdapter.ProviderAdapterProtocolError({
              driver: KIRO_PROVIDER,
              detail: "Native conversation access could not be established",
              cause,
            }),
      ),
    );
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeKiroAcpAdapterFlavor(
      options,
      secretStorage,
      options.skills ?? (yield* makeKiroSkills()),
      yield* makeKiroNativeTitles(options.instanceId),
      rememberRuntime,
      ({ runtime, cwd, sessionId }) =>
        checkAccess("write", cwd, sessionId, runtime).pipe(
          Effect.asVoid,
          Effect.mapError((cause) =>
            cause._tag === "ProviderSessionAccessError"
              ? requestError(cause)
              : new EffectAcpErrors.AcpSpawnError({ command: "kiro-cli", cause }),
          ),
        ),
      host.readProcessIdentity,
      host.ensureProcessIdentity,
    ),
    selfInvocation: options.selfInvocation,
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
  return {
    ...adapter,
    nativeHistory: { capture: history.capture },
    openSession: Effect.fn("KiroHistory.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      yield* host.ensureProcessIdentity.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: KIRO_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      if (input.initialNativeThreadId === undefined)
        yield* checkAccess("preflight", input.runtimePolicy.cwd ?? process.cwd(), undefined).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: KIRO_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      if (input.initialNativeThreadId)
        yield* admit(
          input.runtimePolicy.cwd ?? process.cwd(),
          input.initialNativeThreadId,
          ProviderThreadId.make(input.initialNativeThreadId),
        );
      const session = yield* adapter.openSession(input);
      const admitThread = (
        thread: OrchestrationV2ProviderThread,
        cwd = input.runtimePolicy.cwd ?? process.cwd(),
      ) =>
        thread.nativeThreadRef?.nativeId
          ? admit(cwd, thread.nativeThreadRef.nativeId, thread.id)
          : Effect.void;
      return {
        ...session,
        resumeThread: Effect.fn("KiroHistory.resumeThread")(function* (
          target: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
        ) {
          yield* admitThread(target.providerThread, target.runtimePolicy?.cwd ?? undefined);
          return yield* session.resumeThread(target);
        }),
        startTurn: Effect.fn("KiroHistory.startTurn")(function* (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
        ) {
          yield* admitThread(turn.providerThread, turn.runtimePolicy.cwd ?? undefined).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: KIRO_PROVIDER,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                  cause: new ProviderAdapter.ProviderAdapterTurnPreparationError({
                    driver: KIRO_PROVIDER,
                    cause,
                  }),
                }),
            ),
          );
          return yield* session.startTurn(turn);
        }),
      } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
    }),
  } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
});

export type KiroAdapterV2DriverEnv =
  | Digest.Digest
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

/** `defaultModel` reads Kiro's id for "Kiro default" from the provider snapshot. */
export const makeKiroAdapterV2Driver = (
  defaultModel: Effect.Effect<string>,
  skills: KiroSkills,
  configurations?: KiroConfigurations,
  mcp?: Effect.Success<ReturnType<typeof makeKiroMcpSupport>>,
): ProviderAdapterDriver<KiroSettings, KiroAdapterV2DriverEnv> => ({
  driverKind: KIRO_PROVIDER,
  configSchema: KiroSettings,
  defaultConfig: (): KiroSettings => DEFAULT_KIRO_SETTINGS,
  create: Effect.fn("KiroAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<KiroSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeKiroAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        continuationRequests,
        defaultModel,
        skills,
        ...(configurations === undefined ? {} : { configurations }),
        ...(mcp === undefined ? {} : { mcp }),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: KIRO_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: KIRO_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Kiro ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
