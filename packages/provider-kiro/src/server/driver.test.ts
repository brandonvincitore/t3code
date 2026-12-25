import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { KiroSettings } from "../settings.ts";
import {
  buildKiroAcpSpawnInput,
  kiroApprovalPresentation,
  kiroContentCollectionConfig,
  kiroProcessEnvironment,
  kiroSessionMeta,
  kiroWorkflowSessionMeta,
  validateKiroRuntimePolicy,
} from "./acpSupport.ts";
import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import { buildInitialKiroProviderSnapshot, kiroAuthFromWhoami } from "./status.ts";

const decodeKiroSettings = Schema.decodeEffect(KiroSettings);

const decodeSettings = Schema.decodeUnknownSync(KiroSettings);

describe("KiroDriver", () => {
  it("removes inherited T3 bridge and Pi credentials from the Kiro process environment", () => {
    const environment = {
      KIRO_HOME: "/kiro",
      APPROVED_TOKEN: "keep",
      t3_acp_mcp_authorization: "old",
      T3_ACP_MCP_CALL: "old",
      T3_MCP_BEARER_TOKEN: "old",
      T3_MCP_URL: "old",
      T3_PI_MCP_EXTENSION_PATH: "old",
    };
    assert.deepEqual(kiroProcessEnvironment(environment, false), {
      KIRO_HOME: "/kiro",
      APPROVED_TOKEN: "keep",
    });
    assert.strictEqual(kiroProcessEnvironment(environment, true), environment);
  });

  it("launches the V3 ACP engine with CLI-owned auth from the configured binary", () => {
    assert.deepEqual(buildKiroAcpSpawnInput(decodeSettings({}), "/work"), {
      command: "kiro-cli",
      args: ["acp", "--agent-engine=v3", "--auth-method=cli"],
      cwd: "/work",
      env: { KIRO_TRUST_CLASSIFIER_MODE: "off" },
    });
    const custom = buildKiroAcpSpawnInput(
      decodeSettings({ binaryPath: "/opt/kiro/bin/kiro-cli" }),
      "/work",
      { KIRO_API_KEY: "ksk_test" },
    );
    assert.equal(custom.command, "/opt/kiro/bin/kiro-cli");
    assert.deepEqual(custom.args, ["acp", "--agent-engine=v3", "--auth-method=cli"]);
    assert.deepEqual(custom.env, { KIRO_API_KEY: "ksk_test", KIRO_TRUST_CLASSIFIER_MODE: "off" });
    assert.equal(
      buildKiroAcpSpawnInput(undefined, "/work", {
        KIRO_TRUST_CLASSIFIER_MODE: "enforce",
        KIRO_HOME: "/isolated",
      }).env?.KIRO_TRUST_CLASSIFIER_MODE,
      "off",
    );
    assert.deepEqual(
      kiroWorkflowSessionMeta({
        kiro: { extensionMethods: ["_kiro/workflow/new", "_kiro/workflow/cancel"] },
      }),
      { kiro: { settings: { workflows: { enabled: true } } } },
    );
    const workflowCapabilities = {
      kiro: {
        extensionMethods: ["_kiro/workflow/new", "_kiro/workflow/cancel", "_kiro/memory/list"],
      },
    };
    for (const memoryMode of ["disabled", "read_only", "read_write"] as const) {
      assert.deepEqual(kiroSessionMeta(workflowCapabilities, decodeSettings({ memoryMode })), {
        kiro: { settings: { workflows: { enabled: true }, memory: { mode: memoryMode } } },
      });
      assert.isUndefined(kiroSessionMeta(undefined, decodeSettings({ memoryMode })));
    }
    assert.deepEqual(
      kiroSessionMeta(workflowCapabilities, decodeSettings({ memoryMode: "default" })),
      {
        kiro: { settings: { workflows: { enabled: true } } },
      },
    );
    const collection = {
      id: "contentCollection",
      name: "Content collection",
      type: "select" as const,
      currentValue: "disabled",
      options: [
        { value: "enabled", name: "Enabled" },
        { value: "disabled", name: "Disabled" },
      ],
    };
    assert.deepEqual(kiroContentCollectionConfig(decodeSettings({}), [collection]), []);
    for (const value of ["enabled", "disabled"] as const) {
      const settings = decodeSettings({ contentCollection: value });
      assert.deepEqual(kiroContentCollectionConfig(settings, [collection]), [
        { id: "contentCollection", value },
      ]);
      assert.deepEqual(kiroContentCollectionConfig(settings, []), []);
      assert.deepEqual(kiroContentCollectionConfig(settings, [{ ...collection, options: [] }]), []);
      assert.deepEqual(
        kiroContentCollectionConfig(settings, [
          { id: "contentCollection", name: "Changed type", type: "boolean", currentValue: false },
        ]),
        [],
      );
    }
    assert.isUndefined(kiroWorkflowSessionMeta(undefined));
    assert.isUndefined(
      kiroWorkflowSessionMeta({ kiro: { extensionMethods: ["_kiro/workflow/new"] } }),
    );
  });

  it.effect("rejects native Auto restrictions before process startup", () =>
    Effect.gen(function* () {
      for (const overrides of [
        { approvalPolicy: "on-request" },
        { approvalPolicy: "never" },
        { sandboxPolicy: { type: "readOnly" } },
        { sandboxPolicy: { type: "workspaceWrite" } },
        { maxRuntimeMode: "approval-required" as const },
        { maxRuntimeMode: "auto-accept-edits" as const },
        { interactionMode: "plan" },
      ]) {
        const error = yield* validateKiroRuntimePolicy({ runtimeMode: "auto", ...overrides }).pipe(
          Effect.flip,
        );
        assert.include(error.message, "cannot enforce");
      }
      for (const runtimeMode of ["approval-required", "full-access"] as const) {
        yield* validateKiroRuntimePolicy({ runtimeMode, sandboxPolicy: { type: "readOnly" } });
      }
      yield* validateKiroRuntimePolicy({ runtimeMode: "auto", maxRuntimeMode: "auto" });
      const env = { KIRO_TRUST_CLASSIFIER_MODE: "enforce", KIRO_HOME: "/isolated" };
      const spawned = buildKiroAcpSpawnInput(undefined, "/work", env, true);
      assert.equal(spawned.env?.KIRO_TRUST_CLASSIFIER_MODE, "enforce");
      assert.equal(spawned.env?.KIRO_HOME, "/isolated");
      assert.equal(
        buildKiroAcpSpawnInput(undefined, "/work", env).env?.KIRO_TRUST_CLASSIFIER_MODE,
        "off",
      );
      assert.deepEqual(env, { KIRO_TRUST_CLASSIFIER_MODE: "enforce", KIRO_HOME: "/isolated" });
    }),
  );

  it.effect("reports that Kiro cannot generate application text", () =>
    Effect.gen(function* () {
      const settings = yield* decodeKiroSettings({ enabled: true });
      const snapshot = yield* buildInitialKiroProviderSnapshot(settings);
      assert.strictEqual(snapshot.supportsTextGeneration, false);
    }),
  );

  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });
});
