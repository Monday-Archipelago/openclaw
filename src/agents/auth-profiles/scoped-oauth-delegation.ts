import { fingerprintAuthProfileCredential } from "../execution-auth-binding.js";
import { recordModelFallbackStop } from "../model-fallback-stop.js";
import { resolveTokenExpiryState } from "./credential-state.js";
import { isOAuthRefreshFence } from "./oauth-refresh-marker.js";
import {
  classifyScopedNativeCodex,
  type ScopedNativeCodexRouting,
} from "./scoped-native-codex-classification.js";
import { recoverScopedOAuthAuthFlow } from "./scoped-oauth-classification.js";
import { reportScopedOAuthBoundary, type ScopedOAuthBoundary } from "./scoped-oauth-diagnostic.js";
import type { OAuthCredential } from "./types.js";

export type ScopedOAuthDelegationReason =
  | "missing"
  | "unusable"
  | "expired"
  | "fenced"
  | "stale"
  | "key-domain-mismatch"
  | "force-refresh";

export class ScopedOAuthDelegationError extends Error {
  readonly code = "SCOPED_OAUTH_DELEGATION" as const;

  constructor(
    readonly reason: ScopedOAuthDelegationReason,
    boundary: ScopedOAuthBoundary = "unspecified",
  ) {
    super(
      "Gateway-owned OAuth delegation is unavailable; refresh the sign-in through its owner or retry. No credential was changed.",
    );
    this.name = "ScopedOAuthDelegationError";
    reportScopedOAuthBoundary(boundary, reason);
    recordModelFallbackStop(this);
  }
}

/** Trusted scope owner supplies a retained, synchronous, read-only assertion.
 * It must check the exact live Gateway and captured credential generation/fence.
 * No store reader/writer or credential may be returned through this interface.
 */
export type ScopedOAuthAuthorityAssertion = () =>
  | "current"
  | "stale"
  | "fenced"
  | "key-domain-mismatch";

/** Separate from persisted credentials; the access secret is not an enumerable field. */
class ScopedOAuthAccessProjection {
  readonly mode = "oauth" as const;
  readonly #access: string;

  constructor(
    readonly profileId: string,
    readonly provider: string,
    access: string,
    readonly expires: number,
    readonly authFlow: string | undefined,
    readonly accountId: string | undefined,
    readonly authFingerprint: string,
  ) {
    this.#access = access;
    Object.freeze(this);
  }

  get access(): string {
    return this.#access;
  }
}

export type { ScopedOAuthAccessProjection };

const scopeBrand: unique symbol = Symbol("scoped-oauth-delegation");

/** Opaque, process-local runtime capability. Serialization cannot preserve it. */
export type ScopedOAuthDelegation = { readonly [scopeBrand]: true };

export type ScopedOAuthCandidateMetadata = Readonly<{
  profileId: string;
  provider: string;
  authFlow?: string;
  route?: "native-codex";
}>;

type CandidateRoute = {
  provider: string;
  authFlow?: string;
  route?: "native-codex";
};

type Candidate = CandidateRoute &
  (
    | { reason: ScopedOAuthDelegationReason }
    | {
        projection: ScopedOAuthAccessProjection;
        assertCurrent: ScopedOAuthAuthorityAssertion;
        nativeRouting?: ScopedNativeCodexRouting;
      }
  );

const scopes = new WeakMap<ScopedOAuthDelegation, ReadonlyMap<string, Candidate>>();
const scopeRetirements = new WeakMap<ScopedOAuthDelegation, () => Promise<void>>();
const closingScopes = new WeakMap<ScopedOAuthDelegation, Promise<void>>();

function assertAuthority(assertCurrent: ScopedOAuthAuthorityAssertion): void {
  let status: ReturnType<ScopedOAuthAuthorityAssertion>;
  try {
    status = assertCurrent();
  } catch {
    // Never propagate a store/owner diagnostic, which could contain secrets.
    throw new ScopedOAuthDelegationError("stale", "authority");
  }
  switch (status) {
    case "current":
      return;
    case "fenced":
    case "key-domain-mismatch":
      throw new ScopedOAuthDelegationError(status, "authority");
    default:
      throw new ScopedOAuthDelegationError("stale", "authority");
  }
}

function assertExpiry(expires: number): void {
  const state = resolveTokenExpiryState(expires);
  if (state !== "valid") {
    throw new ScopedOAuthDelegationError(state === "expired" ? "expired" : "unusable", "expiry");
  }
}

/** Admit canonical OAuth rows in the binding consumer's process/key domain.
 * Rejected rows retain only a non-secret candidate marker and denial reason.
 * The caller must not capture the canonical row or a writable handle in its assertion.
 */
export function createScopedOAuthDelegation(
  candidates: readonly {
    profileId: string;
    provider: string;
    credential?: OAuthCredential & { setup?: unknown };
    /** A canonical shared-store owner must choose this; never an ordinary resolver. */
    route?: "native-codex";
    assertCurrent: ScopedOAuthAuthorityAssertion;
  }[],
): ScopedOAuthDelegation {
  const entries = new Map<string, Candidate>();
  for (const { profileId, provider, credential, route, assertCurrent } of candidates) {
    const recoveredAuthFlow = credential ? recoverScopedOAuthAuthFlow(credential) : undefined;
    const authFlow = credential?.authFlow ?? recoveredAuthFlow;
    const metadata = { provider, authFlow, ...(route ? { route } : {}) };
    if (entries.has(profileId)) {
      entries.set(profileId, { ...metadata, reason: "unusable" });
      continue;
    }
    try {
      assertAuthority(assertCurrent);
      if (!credential) {
        throw new ScopedOAuthDelegationError("missing");
      }
      if (credential.type !== "oauth" || credential.provider !== provider || credential.setup) {
        throw new ScopedOAuthDelegationError("unusable");
      }
      if (isOAuthRefreshFence(credential)) {
        throw new ScopedOAuthDelegationError("fenced");
      }
      if (typeof credential.access !== "string" || !credential.access.trim()) {
        throw new ScopedOAuthDelegationError("unusable");
      }
      assertExpiry(credential.expires);
      // Keep denied markers, including expiry/fence, distinct from valid projections.
      // Classification is derived internally, never accepted from a caller.
      const nativeRouting =
        route === "native-codex" && credential.setup === undefined
          ? classifyScopedNativeCodex({ ...credential, setup: undefined })
          : undefined;
      if (route === "native-codex" && !nativeRouting) {
        throw new ScopedOAuthDelegationError("unusable", "native-classification");
      }
      if (nativeRouting) {
        reportScopedOAuthBoundary("native-classification", "passed");
      }
      const proof = fingerprintAuthProfileCredential({ profileId, credential });
      if (!proof) {
        throw new ScopedOAuthDelegationError("unusable", "binding-proof");
      }
      const projection = new ScopedOAuthAccessProjection(
        profileId,
        provider,
        credential.access,
        nativeRouting?.expires ?? credential.expires,
        authFlow,
        // A recovered SIWC accountId identifies the grant, not the inference workspace.
        recoveredAuthFlow ? undefined : credential.accountId,
        proof,
      );
      entries.set(profileId, { ...metadata, projection, assertCurrent, nativeRouting });
      if (nativeRouting) {
        reportScopedOAuthBoundary("projection", "passed");
      }
    } catch (error) {
      entries.set(profileId, {
        ...metadata,
        reason: error instanceof ScopedOAuthDelegationError ? error.reason : "unusable",
      });
    }
  }
  const scope: ScopedOAuthDelegation = Object.freeze({ [scopeBrand]: true as const });
  scopes.set(scope, entries);
  return scope;
}

/**
 * Reserve the one exclusive child retirement for this scope before starting it.
 * The callback must join even a pending startup and must not retain a bearer.
 * A second reservation cannot replace the original lifetime owner.
 */
export function registerScopedOAuthRetirement(
  scope: ScopedOAuthDelegation,
  selection: { profileId: string; provider: string },
  retire: () => Promise<void>,
): void {
  requireCurrentProjection(scope, selection);
  if (scopeRetirements.has(scope)) {
    throw new ScopedOAuthDelegationError("unusable", "retirement");
  }
  scopeRetirements.set(scope, retire);
}

/** Revoke access synchronously, then join the dedicated physical child cleanup. */
export function closeScopedOAuthDelegation(scope: ScopedOAuthDelegation): Promise<void> {
  const existing = closingScopes.get(scope);
  if (existing) {
    return existing;
  }
  scopes.delete(scope);
  const retire = scopeRetirements.get(scope);
  scopeRetirements.delete(scope);
  const closing = Promise.resolve()
    .then(() => retire?.())
    .catch(() => {
      // A cleanup error can contain transport diagnostics. Do not expose it.
      throw new ScopedOAuthDelegationError("unusable");
    });
  closingScopes.set(scope, closing);
  return closing;
}

function readScope(scope: ScopedOAuthDelegation): ReadonlyMap<string, Candidate> {
  const entries = scopes.get(scope);
  if (!entries) {
    throw new ScopedOAuthDelegationError("key-domain-mismatch");
  }
  return entries;
}

/** Check before the ordinary missing-profile branch; rejected candidates still match. */
export function hasScopedOAuthCandidate(scope: ScopedOAuthDelegation, profileId: string): boolean {
  return readScope(scope).has(profileId);
}

/** Non-secret selection metadata, including rejected candidates. */
export function listScopedOAuthCandidates(
  scope: ScopedOAuthDelegation,
): ScopedOAuthCandidateMetadata[] {
  return [...readScope(scope)].map(([profileId, { provider, authFlow, route }]) => ({
    profileId,
    provider,
    authFlow,
    ...(route ? { route } : {}),
  }));
}

function requireCurrentProjection(
  scope: ScopedOAuthDelegation,
  selection: { profileId: string; provider: string; forceRefresh?: boolean },
): ScopedOAuthAccessProjection {
  const candidate = readScope(scope).get(selection.profileId);
  if (!candidate || candidate.provider !== selection.provider) {
    throw new ScopedOAuthDelegationError("missing");
  }
  if ("reason" in candidate) {
    throw new ScopedOAuthDelegationError(candidate.reason, "projection");
  }
  // Check the retained authority even on a forced-refresh/auth-error retry.
  assertAuthority(candidate.assertCurrent);
  assertExpiry(candidate.projection.expires);
  if (selection.forceRefresh) {
    throw new ScopedOAuthDelegationError("force-refresh", "projection");
  }
  return candidate.projection;
}

/** Call at every credential handoff. An already dispatched request cannot be revoked. */
export function resolveScopedOAuthAccess(
  scope: ScopedOAuthDelegation,
  selection: { profileId: string; provider: string; forceRefresh?: boolean },
): ScopedOAuthAccessProjection {
  const projection = requireCurrentProjection(scope, selection);
  if (readScope(scope).get(selection.profileId)?.route === "native-codex") {
    // Never release a native subscription bearer through the generic OAuth resolver.
    throw new ScopedOAuthDelegationError("unusable", "generic-access");
  }
  return projection;
}

type ScopedNativeSelection = { profileId: string; provider: string };

/**
 * Route-specific capability, never a reconstructed OAuth credential. A native
 * subscription transport must verify its physical route before invoking the
 * wire accessor. The accessor itself revalidates the captured scope on every call.
 * A request already dispatched cannot be revoked.
 */
export function captureScopedNativeCodexAccess(
  scope: ScopedOAuthDelegation,
  selection: ScopedNativeSelection,
) {
  const resolve = () => {
    const projection = requireCurrentProjection(scope, selection);
    const candidate = readScope(scope).get(selection.profileId);
    if (!candidate || "reason" in candidate || !candidate.nativeRouting) {
      throw new ScopedOAuthDelegationError("unusable", "native-capability");
    }
    return { projection, routing: candidate.nativeRouting };
  };
  const { projection, routing } = resolve();
  return Object.freeze({
    routing,
    authFingerprint: projection.authFingerprint,
    assertCurrent: () => {
      resolve();
    },
    // Only the dedicated native transport calls this at its admitted physical write.
    readAccessAtWrite: () => resolve().projection.access,
    // Let the dedicated client reject accidental token echoes without taking
    // another bearer copy or retaining it in a diagnostic redaction registry.
    containsAccess: (text: string) => text.includes(resolve().projection.access),
    matchesNativeAuthorization: (
      authorization: string | undefined,
      accountId: string | undefined,
    ) => {
      const { projection, routing } = resolve();
      return authorization === `Bearer ${projection.access}` && accountId === routing.accountId;
    },
    reserveRetirement: (retire: () => Promise<void>) =>
      registerScopedOAuthRetirement(scope, selection, retire),
  });
}

/** Revalidate at successful-run binding, without a durable OAuth row or ID token. */
export function resolveScopedOAuthBindingProof(
  scope: ScopedOAuthDelegation,
  selection: { profileId: string; provider: string },
): string {
  return requireCurrentProjection(scope, selection).authFingerprint;
}
