import type {
  AuthProfileStore,
  captureScopedNativeCodexAccessForProfile,
} from "openclaw/plugin-sdk/agent-runtime";
import type { CodexLoginAccountParams } from "./protocol.js";

type CodexPreparedProfileSnapshotBase = {
  /** A runtime-only delegated proof must not be resolved as a persisted OAuth grant. */
  scopedOAuthDelegation?: true;
  secretFreeCacheKey: string;
  /** Genuine ChatGPT principal id; email/profile fallbacks are not authorization identity. */
  chatgptAccountId?: string;
};

export type CodexScopedNativeSnapshot = CodexPreparedProfileSnapshotBase & {
  inferenceAuth: "scoped-native";
  scopedOAuthDelegation: true;
  nativeAccess: ReturnType<typeof captureScopedNativeCodexAccessForProfile>;
  loginParams?: never;
  chatgptAccountId: string;
};

export type CodexAppServerPreparedAuthProfileSnapshot =
  | (CodexPreparedProfileSnapshotBase & {
      inferenceAuth?: "host-oauth";
      loginParams: CodexLoginAccountParams;
    })
  | CodexScopedNativeSnapshot;

export function getCodexScopedNativeSnapshot(
  prepared: CodexAppServerPreparedAuth | undefined,
): CodexScopedNativeSnapshot | undefined {
  return prepared?.kind === "profile" && prepared.snapshot?.inferenceAuth === "scoped-native"
    ? prepared.snapshot
    : undefined;
}

export type CodexAppServerPreparedAuth =
  | { kind: "api-key"; apiKey: string }
  | {
      kind: "profile";
      profileId: string;
      store: AuthProfileStore;
      snapshot?: CodexAppServerPreparedAuthProfileSnapshot;
    };

export type CodexAppServerResolvedPreparedAuth =
  | Extract<CodexAppServerPreparedAuth, { kind: "api-key" }>
  | (Extract<CodexAppServerPreparedAuth, { kind: "profile" }> & {
      snapshot: CodexAppServerPreparedAuthProfileSnapshot;
    });

export type CodexAppServerAuthRequirement = "api-key" | "environment-api-key" | "subscription";
export type CodexAppServerAuthHandoff = Readonly<{
  accessFingerprint: string;
  chatgptAccountId: string;
}>;
