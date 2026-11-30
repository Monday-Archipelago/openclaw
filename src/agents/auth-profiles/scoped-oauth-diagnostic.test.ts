import { describe, expect, it, vi } from "vitest";
import { reportScopedOAuthBoundary, summarizeScopedOAuthRows } from "./scoped-oauth-diagnostic.js";
import type { OAuthCredential } from "./types.js";

describe("scoped OAuth admission diagnostics", () => {
  it("emits only bounded fixed boundary outcomes under explicit opt-in", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      vi.stubEnv("OPENCLAW_SCOPED_OAUTH_DIAGNOSTICS", "0");
      reportScopedOAuthBoundary("package-pin", "passed");
      expect(write).not.toHaveBeenCalled();
      vi.stubEnv("OPENCLAW_SCOPED_OAUTH_DIAGNOSTICS", "1");
      reportScopedOAuthBoundary("synthetic-private-label" as never, "passed");
      reportScopedOAuthBoundary("package-pin", "synthetic-private-outcome" as never);
      for (let i = 0; i < 8; i++) {
        reportScopedOAuthBoundary("package-pin", "unusable");
      }
      expect(write).toHaveBeenCalledTimes(4);
      for (const [line] of write.mock.calls) {
        expect(line).toBe(
          '[scoped-oauth-diagnostic] {"stage":"boundary","boundary":"package-pin","outcome":"unusable"}\n',
        );
      }
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("distinguishes missing flows from matching but copy-denied synthetic rows", () => {
    const oauth: OAuthCredential = {
      type: "oauth",
      provider: "openai",
      access: "synthetic-access",
      refresh: "synthetic-refresh",
      expires: 1_800_000_000_000,
      authFlow: "chatgpt-token-sharing",
    };
    const rows = {
      matching: oauth,
      denied: { ...oauth, copyToAgents: false },
      missing: { ...oauth, authFlow: undefined },
      foreign: { ...oauth, provider: "synthetic-provider" },
    };
    const summary = summarizeScopedOAuthRows(rows);
    expect(summary).toEqual({
      oauthRows: 4,
      openAiOAuthRows: 3,
      openAiMissingFlowRows: 1,
      matchingFlowRows: 2,
      recoveredFlowRows: 0,
      copyToAgentsDeniedRows: 1,
    });
    expect(JSON.stringify(summary)).not.toContain("synthetic");
  });
});
