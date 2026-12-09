import type * as EffectAcpSchema from "effect-acp/compat";
import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts";
import type { KiroSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpApprovalPresentation } from "@t3tools/provider-acp/server/adapter";
import {
  extractPermissionFilePaths,
  type AcpPermissionRequest,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

/**
 * Kiro's default engine is a v2 server this driver does not speak, so V3 is
 * requested. `--auth-method=cli` keeps access tokens inside Kiro. V3 rejects the
 * v2 launch flags; mode and model are set per session with `session/set_config_option`.
 */
const KIRO_ACP_ARGS = ["acp", "--agent-engine=v3", "--auth-method=cli"] as const;

/**
 * Kiro's `autopilot` session option. Off (Supervised), Kiro also asks the user
 * to review a turn's file changes before it ends. Sessions start "on", so T3
 * sets it from the thread's runtime mode.
 */
export const KIRO_AUTOPILOT_CONFIG_ID = "autopilot";
export const KIRO_APPROVE_FOR_ME_CONFIG_ID = "approveForMe";

/** Kiro's model session option (`configId: "model"` in the V3 migration guide). */
export const KIRO_MODEL_CONFIG_ID = "model";

/**
 * Kiro's reasoning effort session option (`configId: "effortLevel"` in the V3
 * migration guide). Kiro advertises it only while a model with effort runs.
 */
export const KIRO_EFFORT_CONFIG_ID = "effortLevel";

/**
 * Kiro's agent session option. Kiro V3 offers its agents (the bundled ones,
 * `~/.kiro/agents`, and the workspace's `.kiro/agents`) as the choices of its
 * `mode` select, and the thread's choice is stored under the same id.
 */
export const KIRO_AGENT_CONFIG_ID = "mode";

/**
 * Auto selects native Approve for Me; availability is verified in the foreground session.
 */
export const KIRO_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
  "auto",
] as const satisfies ReadonlyArray<RuntimeMode>;

/**
 * Autopilot is on only for an unrestricted Full access thread. An explicit
 * approval or sandbox override keeps Kiro Supervised, so its end-of-turn
 * review still reaches the user and every tool prompt reaches T3's policy
 * check (the same rule as Grok's `grokLaunchRuntimeMode`).
 */
export function kiroAutopilotValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): "on" | "off" {
  return policy.runtimeMode === "full-access" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
    ? "on"
    : "off";
}

type KiroAcpRuntimeSettings = Pick<KiroSettings, "binaryPath"> &
  Partial<Pick<KiroSettings, "memoryMode">>;

const decodeWorkflowMethods = Schema.decodeUnknownOption(
  Schema.Struct({ kiro: Schema.Struct({ extensionMethods: Schema.Array(Schema.String) }) }),
);

export function kiroWorkflowSessionMeta(capabilities: unknown) {
  const methods = Option.getOrUndefined(decodeWorkflowMethods(capabilities))?.kiro.extensionMethods;
  return methods?.includes("_kiro/workflow/new") && methods.includes("_kiro/workflow/cancel")
    ? { kiro: { settings: { workflows: { enabled: true } } } }
    : undefined;
}

export function kiroSessionMeta(
  capabilities: unknown,
  settings: KiroAcpRuntimeSettings | null | undefined,
) {
  const workflowSettings = kiroWorkflowSessionMeta(capabilities)?.kiro.settings;
  const methods = Option.getOrUndefined(decodeWorkflowMethods(capabilities))?.kiro.extensionMethods;
  const memoryMode = settings?.memoryMode;
  const memory =
    memoryMode !== undefined && memoryMode !== "default" && methods?.includes("_kiro/memory/list")
      ? { mode: memoryMode }
      : undefined;
  return workflowSettings === undefined && memory === undefined
    ? undefined
    : { kiro: { settings: { ...workflowSettings, ...(memory === undefined ? {} : { memory }) } } };
}

export function kiroContentCollectionConfig(
  settings: KiroSettings,
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const value = settings.contentCollection;
  const option = configOptions.find((option) => option.id === "contentCollection");
  if (value === "default" || option?.type !== "select") return [];
  const choices = option.options.flatMap((choice) =>
    "value" in choice ? [choice.value] : choice.options.map((entry) => entry.value),
  );
  return choices.includes(value) ? [{ id: "contentCollection", value }] : [];
}

// A T3 server launched inside another agent's shell can inherit credentials for a different host.
export function kiroProcessEnvironment(
  environment: NodeJS.ProcessEnv,
  builtInMcpEnabled: boolean,
): NodeJS.ProcessEnv {
  if (builtInMcpEnabled) return environment;
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => {
      const key = name.toUpperCase();
      return (
        !key.startsWith("T3_ACP_MCP_") &&
        key !== "T3_MCP_URL" &&
        key !== "T3_MCP_BEARER_TOKEN" &&
        key !== "T3_PI_MCP_EXTENSION_PATH"
      );
    }),
  );
}

export function buildKiroAcpSpawnInput(
  settings: KiroAcpRuntimeSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
  nativeAuto = false,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: settings?.binaryPath || "kiro-cli",
    args: [...KIRO_ACP_ARGS],
    cwd,
    env: { ...environment, KIRO_TRUST_CLASSIFIER_MODE: nativeAuto ? "enforce" : "off" },
  };
}

/**
 * Approval choices a Kiro permission request can honor; V3's options are
 * authoritative. Its `allow_always` saves a consent rule for the workspace or
 * wider, so it is offered, as "Always allow", only without a one-time choice.
 */
export function kiroApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once")
      ? [{ decision: "accept", label: "Allow once" } as const]
      : has("allow_always")
        ? [{ decision: "acceptForSession", label: "Always allow" } as const]
        : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

/**
 * T3's answer to a Kiro permission request. A policy approval may only use
 * Kiro's `allow_once`: its `allow_always` saves a consent rule for the whole
 * workspace or wider, which would outlive the thread. When Kiro offers no
 * one-time choice, the request goes to the user instead of persisting a grant.
 */
export function kiroPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition !== "deny" && policy.runtimeMode === "auto"
    ? "ask"
    : disposition === "allow" && !offersOnce
      ? "ask"
      : disposition;
}

/**
 * Surfaces Kiro's `_meta.kiro.files` on end-of-turn "Review changes" cards and falls back to
 * `_meta.kiro.consent.resource` when a consent request arrives without tracked tool paths.
 */
export function kiroApprovalPresentation(
  request: EffectAcpSchema.RequestPermissionRequest,
  parsed: AcpPermissionRequest,
): AcpApprovalPresentation | undefined {
  const kiro = unknownRecord(unknownRecord(request._meta)?.kiro);
  if (kiro === undefined) return undefined;

  if (kiro.type === "turn_approval") {
    const files: Array<string> = [];
    const seen = new Set<string>();
    if (Array.isArray(kiro.files)) {
      for (const entry of kiro.files) {
        const path = typeof entry === "string" ? entry : unknownRecord(entry)?.path;
        if (typeof path !== "string" || path.trim().length === 0) continue;
        const key = path.startsWith("file://") ? path.slice("file://".length) : path;
        if (seen.has(key)) continue;
        seen.add(key);
        files.push(path);
      }
    }
    return {
      requestKind: "file-change",
      ...(files.length > 0 ? { prompt: files.join("\n") } : {}),
    };
  }

  const consent = unknownRecord(kiro.consent);
  const resource = consent?.resource;
  if (typeof resource !== "string" || resource.trim().length === 0) return undefined;
  const capability =
    typeof consent?.capability === "string"
      ? consent.capability
      : typeof kiro.toolId === "string"
        ? kiro.toolId
        : undefined;
  const requestKind =
    parsed.kind !== "unknown"
      ? undefined
      : capability === "fs_write"
        ? ("file-change" as const)
        : capability === "fs_read"
          ? ("file-read" as const)
          : undefined;
  const hasSubjectCommand =
    request.subject?.type === "command" &&
    typeof request.subject.command === "string" &&
    request.subject.command.trim().length > 0;
  const hasStructuredDetail =
    hasSubjectCommand ||
    parsed.toolCall?.command !== undefined ||
    ((parsed.kind === "read" ||
      parsed.kind === "edit" ||
      parsed.kind === "delete" ||
      parsed.kind === "move") &&
      extractPermissionFilePaths(request.toolCall).length > 0);
  const prompt = hasStructuredDetail
    ? undefined
    : requestKind === "file-read" || parsed.kind === "read"
      ? `Read ${resource}`
      : resource;
  if (requestKind === undefined && prompt === undefined) return undefined;
  return {
    ...(requestKind === undefined ? {} : { requestKind }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

export interface KiroAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: KiroAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly nativeAuto?: boolean;
  readonly inheritEnvironment?: false;
}

export function kiroClientCapabilities(
  capabilities: EffectAcpSchema.ClientCapabilities | undefined,
) {
  const kiro = capabilities?._meta?.kiro;
  return {
    ...capabilities,
    _meta: {
      ...capabilities?._meta,
      kiro: {
        ...(typeof kiro === "object" && kiro !== null && !Array.isArray(kiro) ? kiro : {}),
        approveForMeOption: true,
      },
    },
    session: {
      ...capabilities?.session,
      configOptions: { boolean: {}, ...capabilities?.session?.configOptions },
    },
  };
}

export const makeKiroAcpRuntime = Effect.fn("KiroAcpSupport.makeKiroAcpRuntime")(function* (
  input: KiroAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, nativeAuto, inheritEnvironment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      observeProcessIdentity: true,
      // ACP sessions do not inherit the CLI's workflow feature setting.
      sessionMeta: (initialized) => kiroSessionMeta(initialized.agentCapabilities?._meta, settings),
      clientCapabilities: kiroClientCapabilities(runtimeOptions.clientCapabilities),
      spawn: {
        ...buildKiroAcpSpawnInput(settings, input.cwd, environment, nativeAuto),
        ...(inheritEnvironment === false ? { extendEnv: false } : {}),
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

export function kiroNativeAuto(
  policy: Pick<AcpRuntimePolicy, "runtimeMode" | "approvalPolicy" | "sandboxPolicy"> & {
    readonly maxRuntimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: string;
  },
): boolean {
  return policy.runtimeMode === "auto";
}

export const validateKiroRuntimePolicy = Effect.fn("KiroAcpSupport.validateRuntimePolicy")(
  function* (policy: Parameters<typeof kiroNativeAuto>[0]) {
    if (
      kiroNativeAuto(policy) &&
      (policy.approvalPolicy !== undefined ||
        policy.sandboxPolicy !== undefined ||
        policy.interactionMode === "plan" ||
        (policy.maxRuntimeMode !== undefined &&
          policy.maxRuntimeMode !== "auto" &&
          policy.maxRuntimeMode !== "full-access"))
    ) {
      return yield* new AcpSessionRuntime.AcpSessionConfigError({
        configId: KIRO_APPROVE_FOR_ME_CONFIG_ID,
        reason: "restricted",
      });
    }
  },
);
