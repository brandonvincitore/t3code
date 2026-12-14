// oxlint-disable effecttsgo/global-date -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it } from "vite-plus/test";
import type { UsageSource } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import {
  formatCredits,
  formatCreditUsage,
  formatTokens,
  isCreditsOnly,
  makeWindow,
  usageSourceMessages,
} from "./usageFormat.ts";

it("formats credit quantities with locale separators and the credit unit", () => {
  expect(formatCredits(1, "en", mFallback)).toBe("1 credit");
  expect(formatCredits(1234.5, "de", mFallback)).toBe("1.234,5 credits");
  expect(formatCredits(0.009, "de", mFallback)).toBe("<0,01 credits");
});

function malformedSource(count: number, overrides: Partial<UsageSource> = {}): UsageSource {
  return {
    fingerprint: {
      hostId: "demo-host",
      provider: "codex",
      resolvedHomePath: "/demo/codex",
      volumeId: "demo-volume",
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: count,
    distinctSessions: 1,
    message: `${count} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`,
    ...overrides,
  };
}

describe("usage source messages", () => {
  it("combines different skipped-record counts into one warning", () => {
    const codex = malformedSource(1);
    const claude = malformedSource(11, {
      fingerprint: { ...codex.fingerprint, provider: "claude", resolvedHomePath: "/demo/claude" },
    });

    expect(usageSourceMessages([codex, claude])).toEqual([
      "12 malformed or inconsistent usage record(s) were skipped; usage may be incomplete.",
    ]);
  });
});

describe("token formatting", () => {
  it("uses the app language's decimal separator and keeps English unchanged", () => {
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n))).toEqual([
      "1.50K",
      "1.25M",
      "12.3K",
      "1M",
    ]);
    expect([1_500, 1_250_000, 12_300, 999_999].map((n) => formatTokens(n, "de"))).toEqual([
      "1,50K",
      "1,25M",
      "12,3K",
      "1M",
    ]);
  });
});

describe("hourly usage formatting", () => {
  it("builds an exact minute-aligned 24-hour request", () => {
    const window = makeWindow(1, new Date("2026-08-11T12:37:42.123Z"), "hour");

    expect(window.resolution).toBe("hour");
    expect(window.sinceTime).toBe("2026-08-10T12:37:00.000Z");
    expect(window.untilTime).toBe("2026-08-11T12:37:00.000Z");
  });
});

describe("credit formatting", () => {
  it("distinguishes small positive amounts from reported zero", () => {
    expect(formatCredits(0)).toBe("0 credits");
    expect(formatCredits(0.000_001)).toBe("<0.01 credits");
    expect(formatCredits(0.009)).toBe("<0.01 credits");
    expect(formatCredits(0.01)).toBe("0.01 credits");
    expect(formatCredits(1)).toBe("1 credit");
    expect(formatCredits(1.234)).toBe("1.23 credits");
    expect(formatCreditUsage({ credits: 0, records: 1 })).toBe("0 credits");
    expect(formatCreditUsage({ credits: 2.5, records: 3, creditsUnavailableRecords: 2 })).toBe(
      "2.5 credits observed",
    );
    expect(formatCreditUsage({ credits: 0, records: 2, creditsUnavailableRecords: 1 })).toBe(
      "0 credits observed",
    );
    expect(formatCreditUsage({ credits: 0, records: 1, creditsUnavailableRecords: 1 })).toBe(
      "Credits unavailable",
    );
    expect(isCreditsOnly({ provider: "kiro", credits: 0, totalTokens: 0, costUsd: 0 })).toBe(true);
  });
});
