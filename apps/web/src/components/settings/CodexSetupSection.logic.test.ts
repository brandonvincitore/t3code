import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { describe, expect, it } from "vite-plus/test";

import {
  codexNeedsInstall,
  codexSetupRefused,
  settleAuthorizationPage,
  settleProviderInstall,
} from "./CodexSetupSection.logic";

const install = (overrides: Partial<ProviderInstallState>) =>
  ({
    driver: "codex",
    operationId: "op-1",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: "0.2.0",
    installedVersion: "0.1.0",
    canRemove: true,
    message: null,
    ...overrides,
  }) as ProviderInstallState;

const auth = (overrides: Partial<ProviderAuthState>) =>
  ({
    instanceId: "codex",
    phase: "starting",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  }) as ProviderAuthState;

describe("settleProviderInstall", () => {
  it("settles on the started operation's terminal phase", () => {
    const started = install({ operationId: "op-2" });
    expect(
      settleProviderInstall(
        started,
        install({ operationId: "op-2", phase: "succeeded", installedVersion: "0.2.0" }),
      ),
    ).toBe(true);
    expect(settleProviderInstall(started, install({ operationId: "op-2", phase: "failed" }))).toBe(
      false,
    );
    expect(
      settleProviderInstall(started, install({ operationId: "op-2", phase: "cancelled" })),
    ).toBe(false);
  });

  it("settles immediately when start reused an existing runtime", () => {
    expect(settleProviderInstall(install({ operationId: null, phase: "succeeded" }), null)).toBe(
      true,
    );
    expect(
      settleProviderInstall(
        install({ operationId: null, phase: "idle", installedVersion: null }),
        null,
      ),
    ).toBe(false);
  });
});

describe("settleAuthorizationPage", () => {
  it("waits for its own flow to reach the browser step", () => {
    expect(settleAuthorizationPage(null, "flow-1")).toBeUndefined();
    expect(settleAuthorizationPage(auth({ phase: "starting" }), "flow-1")).toBeUndefined();
    expect(
      settleAuthorizationPage(auth({ phase: "waiting", authorizationUrl: "https://a" }), "flow-1"),
    ).toBe("https://a");
    expect(
      settleAuthorizationPage(
        auth({
          phase: "waiting",
          authorizationUrl: "https://a",
          interaction: {
            type: "browser",
            id: "interaction-1",
            url: "https://b",
            requiresConsent: false,
          } as ProviderAuthState["interaction"],
        }),
        "flow-1",
      ),
    ).toBe("https://b");
  });
});

describe("codexNeedsInstall", () => {
  it.each([
    { installed: false, updateAvailable: false, canInstall: true, expected: true },
    { installed: true, updateAvailable: true, canInstall: true, expected: true },
    { installed: true, updateAvailable: false, canInstall: true, expected: false },
    // A policy can refuse installs; sign-in still runs on the installed runtime.
    { installed: true, updateAvailable: true, canInstall: false, expected: false },
  ])("is $expected for $installed, $updateAvailable, $canInstall", ({ expected, ...input }) => {
    expect(codexNeedsInstall(input)).toBe(expected);
  });
});

describe("codexSetupRefused", () => {
  it.each([
    { installedVersion: null, canInstall: false, refused: true },
    { installedVersion: null, canInstall: true, refused: false },
    { installedVersion: "1.0.0", canInstall: false, refused: false },
  ])("is $refused for $installedVersion, canInstall $canInstall", (input) => {
    expect(codexSetupRefused({ installedVersion: input.installedVersion }, input.canInstall)).toBe(
      input.refused,
    );
  });

  it("waits for the install state and provider before refusing", () => {
    expect(codexSetupRefused(null, false)).toBe(false);
    expect(codexSetupRefused({ installedVersion: null }, undefined)).toBe(false);
  });
});
