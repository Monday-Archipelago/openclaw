import {
  resolveOpenAICodexAccessTokenExpiry,
  resolveOpenAICodexNativeWorkspace,
} from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { resolveTokenExpiryState } from "./credential-state.js";
import { isOAuthRefreshFence } from "./oauth-refresh-marker.js";
import type { AuthProfileCredential } from "./types.js";

export type ScopedNativeCodexRouting = Readonly<{
  kind: "native-codex";
  accountId: string;
  expires: number;
  chatgptPlanType?: string;
}>;

/**
 * Credential-side evidence only. The caller must establish canonical shared
 * state-db ownership, live Gateway generation and the pinned subscription
 * route independently. Never use this as a general OAuth admission predicate.
 * No persisted authFlow is inferred or changed.
 */
export function classifyScopedNativeCodex(
  credential: AuthProfileCredential,
  now = Date.now(),
): ScopedNativeCodexRouting | undefined {
  if (
    credential.type !== "oauth" ||
    credential.provider !== "openai" ||
    credential.authFlow !== undefined ||
    credential.issuer !== undefined ||
    credential.tokenEndpoint !== undefined ||
    credential.deviceAuthorizationEndpoint !== undefined ||
    credential.clientId !== undefined ||
    credential.authorizationScope !== undefined ||
    credential.grantedScope !== undefined ||
    credential.enterpriseUrl !== undefined ||
    credential.projectId !== undefined ||
    credential.oauthRef !== undefined ||
    credential.setup !== undefined ||
    credential.copyToAgents === false ||
    isOAuthRefreshFence(credential) ||
    typeof credential.access !== "string" ||
    !credential.access.trim() ||
    resolveTokenExpiryState(credential.expires, now) !== "valid"
  ) {
    return undefined;
  }
  const workspace = resolveOpenAICodexNativeWorkspace({
    access: credential.access,
    accountId: credential.accountId,
  });
  if (!workspace) {
    return undefined;
  }
  // JWT metadata can only shorten the canonical owner's lifetime, never extend it.
  const tokenExpiry = resolveOpenAICodexAccessTokenExpiry(credential.access);
  if (tokenExpiry === undefined || resolveTokenExpiryState(tokenExpiry, now) !== "valid") {
    return undefined;
  }
  return Object.freeze({
    kind: "native-codex",
    ...workspace,
    expires: Math.min(credential.expires, tokenExpiry),
  });
}
