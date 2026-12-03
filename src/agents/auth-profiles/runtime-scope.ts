import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import { resolveDatabasePathKey } from "../../infra/sqlite-worker-identity.js";
import type { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  captureScopedNativeCodexAccess,
  listScopedOAuthCandidates,
  registerScopedOAuthRetirement,
  resolveScopedOAuthAccess,
  ScopedOAuthDelegationError,
  type ScopedOAuthDelegation,
} from "./scoped-oauth-delegation.js";
import {
  observeScopedOAuthRuntimeModule,
  reportScopedOAuthDiagnostic,
  scopedOAuthDiagnosticsEnabled,
  type ScopedOAuthRuntimeDiagnosticStage,
} from "./scoped-oauth-diagnostic.js";
import type { AuthProfileStore } from "./types.js";

type AuthProfileRuntimeMode =
  | { kind: "env-only" }
  | {
      kind: "agent-dir";
      agentDir: string;
      sharedStore?: AuthProfileStore;
      env: NodeJS.ProcessEnv;
      oauthDelegation?: ScopedOAuthDelegation;
    };

export const authProfileRuntimeMode = new AsyncLocalStorage<AuthProfileRuntimeMode>();

const diagnosticRuntimeModule = Symbol("scoped-oauth-runtime-module");

/** Observe the host and packaged consumer without changing selection or scope ownership. */
export function reportScopedOAuthRuntimeDiagnostic(
  stage: ScopedOAuthRuntimeDiagnosticStage,
  selection?: { explicitOrder?: readonly string[]; selectedProfile?: string },
): void {
  if (!scopedOAuthDiagnosticsEnabled()) {
    return;
  }
  const mode = authProfileRuntimeMode.getStore();
  const scope = mode?.kind === "agent-dir" ? mode.oauthDelegation : undefined;
  let candidates: ReturnType<typeof listScopedOAuthCandidates> | undefined = scope ? undefined : [];
  if (scope) {
    try {
      candidates = listScopedOAuthCandidates(scope);
    } catch {
      // A foreign/retired capability is a diagnostic fact, not a fallback authorization.
    }
  }
  const explicitOrder = selection?.explicitOrder;
  const selectedProfile = selection?.selectedProfile;
  reportScopedOAuthDiagnostic({
    stage,
    mode: mode?.kind ?? "none",
    scopePresent: Boolean(scope),
    scopeReadable: scope ? candidates !== undefined : null,
    candidateMarkers: candidates?.length ?? null,
    explicitOrderPresent: stage === "order" ? explicitOrder !== undefined : null,
    explicitOrderMatchesMarker:
      explicitOrder && candidates
        ? candidates.some((candidate) => explicitOrder.includes(candidate.profileId))
        : null,
    selectedProfilePresent: stage === "codex" ? Boolean(selectedProfile) : null,
    selectedProfileMatchesMarker:
      selectedProfile && candidates
        ? candidates.some((candidate) => candidate.profileId === selectedProfile)
        : null,
    sameRuntimeModuleAsEntry: observeScopedOAuthRuntimeModule(stage, diagnosticRuntimeModule),
  });
}

export function getScopedOAuthDelegation(): ScopedOAuthDelegation | undefined {
  const mode = authProfileRuntimeMode.getStore();
  return mode?.kind === "agent-dir" ? mode.oauthDelegation : undefined;
}

export function getScopedOAuthCandidates() {
  const scope = getScopedOAuthDelegation();
  return scope ? listScopedOAuthCandidates(scope) : [];
}

export function getScopedOAuthCandidate(profileId: string | undefined) {
  return profileId
    ? getScopedOAuthCandidates().find((entry) => entry.profileId === profileId)
    : undefined;
}

/** Resolve only a marked candidate, before any persisted credential or fallback path. */
export function captureScopedOAuthAccessForProfile(profileId: string) {
  const candidate = getScopedOAuthCandidate(profileId);
  const scope = getScopedOAuthDelegation();
  return scope && candidate
    ? (forceRefresh = false) => resolveScopedOAuthAccess(scope, { ...candidate, forceRefresh })
    : undefined;
}

export function resolveScopedOAuthAccessForProfile(profileId: string, forceRefresh = false) {
  return captureScopedOAuthAccessForProfile(profileId)?.(forceRefresh);
}

/** Native-only capability; generic scoped bearer resolution denies native candidates. */
export function captureScopedNativeCodexAccessForProfile(profileId: string) {
  const scope = getScopedOAuthDelegation();
  const candidate = getScopedOAuthCandidate(profileId);
  if (!scope || candidate?.route !== "native-codex") {
    throw new ScopedOAuthDelegationError("unusable", "native-capability");
  }
  return captureScopedNativeCodexAccess(scope, candidate);
}

/** Capture the lexical scope, not ambient ALS in a later process callback. */
export function registerScopedOAuthRetirementForProfile(
  profileId: string,
  retire: () => Promise<void>,
): void {
  const candidate = getScopedOAuthCandidate(profileId);
  const scope = getScopedOAuthDelegation();
  if (!scope || !candidate) {
    throw new ScopedOAuthDelegationError("missing");
  }
  registerScopedOAuthRetirement(scope, candidate, retire);
}

type WorkerAuthProfileWrites = {
  env: NodeJS.ProcessEnv;
  assertOwner: (env: NodeJS.ProcessEnv) => void;
  run: <T>(operation: () => T | Promise<T>) => Promise<T>;
  runSync: <T>(databasePath: string, operation: () => T) => T;
};

const workerAuthProfileWrites = resolveGlobalSingleton(
  Symbol.for("openclaw.workerAuthProfileWrites"),
  () => new AsyncLocalStorage<WorkerAuthProfileWrites>(),
);

/** The request's work owner admits writes and closes this adapter after settlement. */
export function withWorkerAuthProfileWrites<T>(
  env: NodeJS.ProcessEnv,
  work: AsyncWorkScope,
  run: () => T,
): T {
  if (isMainThread) {
    throw new Error("Native auth writes require a worker-owned request");
  }
  const ownedEnv = cloneEnvWithPlatformSemantics(env);
  const stateDir = path.resolve(resolveStateDir(ownedEnv));
  const databasePath = resolveOpenClawStateSqlitePath(ownedEnv);
  const canonicalPath = resolveDatabasePathKey(databasePath);
  return workerAuthProfileWrites.run(
    {
      env: ownedEnv,
      assertOwner: (currentEnv) => {
        if (path.resolve(resolveStateDir(currentEnv)) !== stateDir) {
          throw new Error("Native auth write differs from its worker state owner");
        }
      },
      // Closing still admits an OAuth claim's settlement; closed work rejects retained callers.
      // The refresh owner separately retains its native section before publishing the claim.
      run: (operation) => work.track(operation),
      runSync: (currentPath, operation) => {
        if (currentPath !== databasePath && currentPath !== canonicalPath) {
          throw new Error("Native auth write differs from its worker state owner");
        }
        return work.run(operation);
      },
    },
    run,
  );
}

export function getWorkerAuthProfileWrites(): WorkerAuthProfileWrites | undefined {
  return workerAuthProfileWrites.getStore();
}

export function assertPersonalAuthProfileRuntime(): void {
  if (authProfileRuntimeMode.getStore()) {
    throw new Error("Personal model accounts are unavailable in an isolated auth-store scope.");
  }
}
