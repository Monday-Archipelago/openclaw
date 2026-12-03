import { describe, expect, it } from "vitest";
import { createFailedOAuthRefreshFence, createOAuthRefreshFence } from "./oauth-refresh-marker.js";
import { coercePersistedAuthProfileStore } from "./persisted-store.js";
import {
  classifyScopedNativeCodex,
  hasScopedNativeCodexCandidateShape,
} from "./scoped-native-codex-classification.js";
import type { OAuthCredential } from "./types.js";

const now = 1_800_000_000_000;
const profileId = "openai:synthetic-native";
const accountId = "synthetic-workspace";

function access(claim: unknown = accountId, exp: unknown = now / 1000 + 60): string {
  return [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        exp,
        "https://api.openai.com/auth": {
          chatgpt_account_id: claim,
          chatgpt_plan_type: "synthetic-plan",
        },
      }),
    ).toString("base64url"),
    "synthetic-signature",
  ].join(".");
}

function row(overrides: Partial<OAuthCredential> = {}): OAuthCredential {
  return {
    type: "oauth",
    provider: "openai",
    access: access(),
    refresh: "synthetic-refresh",
    expires: now + 120_000,
    email: "synthetic@example.invalid",
    accountId,
    ...overrides,
  };
}

describe("scoped native Codex credential-side evidence", () => {
  it("classifies a canonical migrated native row without rewriting its flow or credential", () => {
    const canonical = coercePersistedAuthProfileStore({
      version: 1,
      profiles: { [profileId]: row() },
    })!.profiles[profileId];
    const before = structuredClone(canonical);
    const routing = classifyScopedNativeCodex(canonical, now);
    expect(routing).toEqual({
      kind: "native-codex",
      accountId,
      chatgptPlanType: "synthetic-plan",
      expires: now + 60_000,
    });
    expect(Object.isFrozen(routing)).toBe(true);
    expect(JSON.stringify(routing)).not.toContain("synthetic-refresh");
    expect(JSON.stringify(routing)).not.toContain("synthetic-signature");
    expect(canonical).toEqual(before);
  });

  it.each<Partial<OAuthCredential>>([
    { provider: "another-provider" },
    { authFlow: "chatgpt-token-sharing" },
    { authFlow: "chatgpt-identity" },
    { authFlow: "foreign" },
    { issuer: "https://auth.openai.com" },
    { clientId: "synthetic-client" },
    { tokenEndpoint: "https://example.invalid/token" },
    { deviceAuthorizationEndpoint: "https://example.invalid/device" },
    { authorizationScope: "resource.invoke" },
    { grantedScope: "resource.invoke chatgpt.tokens.use.direct" },
    { enterpriseUrl: "https://example.invalid" },
    { projectId: "synthetic-project" },
    {
      oauthRef: {
        source: "openclaw-credentials",
        provider: "openai-codex",
        id: "0123456789abcdef0123456789abcdef",
      },
    },
    { copyToAgents: false },
    { accountId: undefined },
    { accountId: "wrong-workspace" },
    { access: access("wrong-workspace") },
    { access: access(null) },
    { access: access(" synthetic-workspace ") },
    { access: "opaque-synthetic-access" },
    { access: "" },
    { access: access(accountId, 1) },
    { access: access(accountId, null) },
    { expires: now },
    { expires: Number.NaN },
  ])("rejects ambiguous, conflicting or expired evidence %#", (overrides) => {
    expect(classifyScopedNativeCodex(row(overrides), now)).toBeUndefined();
  });

  it("rejects static credentials and inactive setup", () => {
    expect(
      classifyScopedNativeCodex({ type: "api_key", provider: "openai", key: "synthetic" }, now),
    ).toBeUndefined();
    expect(
      classifyScopedNativeCodex(
        {
          ...row(),
          setup: { replacement: true, modelRef: "openai/synthetic", configJson: "{}" },
        },
        now,
      ),
    ).toBeUndefined();
  });

  it("keeps expired and fenced native rows as denied selection markers", () => {
    const expired = row({ expires: now });
    const pending = createOAuthRefreshFence({ profileId, credential: row() });
    for (const candidate of [expired, pending, createFailedOAuthRefreshFence(pending)]) {
      expect(hasScopedNativeCodexCandidateShape(candidate)).toBe(true);
      expect(classifyScopedNativeCodex(candidate, now)).toBeUndefined();
    }
    expect(hasScopedNativeCodexCandidateShape(row({ authFlow: "chatgpt-token-sharing" }))).toBe(
      false,
    );
  });

  it("never extends canonical expiry and rejects both refresh fence states", () => {
    expect(classifyScopedNativeCodex(row({ expires: now + 1 }), now)?.expires).toBe(now + 1);
    const pending = createOAuthRefreshFence({ profileId, credential: row() });
    expect(classifyScopedNativeCodex(pending, now)).toBeUndefined();
    expect(classifyScopedNativeCodex(createFailedOAuthRefreshFence(pending), now)).toBeUndefined();
  });
});
