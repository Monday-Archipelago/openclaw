import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { recoverScopedOAuthAuthFlow } from "./scoped-oauth-classification.js";
import type { AuthProfileStore } from "./types.js";

export function scopedOAuthDiagnosticsEnabled(): boolean {
  return process.env.OPENCLAW_SCOPED_OAUTH_DIAGNOSTICS === "1";
}

/** Counts only normalized rows; never returns identifiers or credential material. */
export function summarizeScopedOAuthRows(profiles: AuthProfileStore["profiles"]) {
  let oauthRows = 0;
  let openAiOAuthRows = 0;
  let openAiMissingFlowRows = 0;
  let matchingFlowRows = 0;
  let recoveredFlowRows = 0;
  let copyToAgentsDeniedRows = 0;
  for (const row of Object.values(profiles)) {
    if (row.type !== "oauth") {
      continue;
    }
    oauthRows++;
    if (row.provider !== "openai") {
      continue;
    }
    openAiOAuthRows++;
    if (row.authFlow === undefined) {
      openAiMissingFlowRows++;
    }
    const recoveredAuthFlow = recoverScopedOAuthAuthFlow(row);
    if (row.authFlow === "chatgpt-token-sharing") {
      matchingFlowRows++;
    } else if (recoveredAuthFlow) {
      recoveredFlowRows++;
    }
    if (
      (row.authFlow === "chatgpt-token-sharing" || recoveredAuthFlow) &&
      row.copyToAgents === false
    ) {
      copyToAgentsDeniedRows++;
    }
  }
  return {
    oauthRows,
    openAiOAuthRows,
    openAiMissingFlowRows,
    matchingFlowRows,
    recoveredFlowRows,
    copyToAgentsDeniedRows,
  };
}

type AdmissionDiagnostic = {
  stage: "admission";
  ownership: "state-db" | "legacy-main";
  rows: ReturnType<typeof summarizeScopedOAuthRows> | null;
  physicalOwnerPresent: boolean | null;
  candidateMarkers: number;
};

export type ScopedOAuthRuntimeDiagnosticStage = "scope-entry" | "order" | "codex";

type RuntimeDiagnostic = {
  stage: ScopedOAuthRuntimeDiagnosticStage;
  mode: "none" | "env-only" | "agent-dir";
  scopePresent: boolean;
  scopeReadable: boolean | null;
  candidateMarkers: number | null;
  explicitOrderPresent: boolean | null;
  explicitOrderMatchesMarker: boolean | null;
  selectedProfilePresent: boolean | null;
  selectedProfileMatchesMarker: boolean | null;
  sameRuntimeModuleAsEntry: boolean | null;
};

// Fixed labels only: never accept a method, error message, stack, profile or URL.
const BOUNDARIES = [
  "unspecified",
  "authority",
  "expiry",
  "native-classification",
  "binding-proof",
  "projection",
  "generic-access",
  "native-capability",
  "readiness",
  "retirement",
  "handoff",
  "strict-route",
  "local-placement",
  "start-request",
  "package-pin",
  "start-context",
  "start-context-prepared",
  "start-context-legacy",
  "start-context-cold",
  "catalog-deferred",
  "model-auth-metadata",
  "acquisition",
  "initialize",
  "external-login",
  "ipc-effect",
  "ipc-initialize",
  "ipc-account-read",
  "ipc-config-read",
  "ipc-config-requirements",
  "ipc-skills-list",
  "ipc-thread-start",
  "ipc-thread-start-write",
  "ipc-thread-resume",
  "ipc-thread-fork",
  "ipc-thread-read",
  "ipc-thread-unsubscribe",
  "ipc-thread-inject",
  "ipc-turn-start",
  "ipc-turn-start-write",
  "ipc-turn-interrupt",
  "ipc-other-request",
  "ipc-policy-account",
  "ipc-policy-config-write",
  "ipc-policy-provider",
  "ipc-policy-config",
  "ipc-policy-thread-route",
  "ipc-policy-turn-route",
  "ipc-rpc-rejected",
  "ipc-local-rejected",
  "ipc-native-error",
  "ipc-account-mode",
  "ipc-turn-error",
  "ipc-decode",
  "ipc-echo",
  "ipc-transport",
  "inference-relay-path",
  "inference-relay-prepared",
  "inference-relay-authorization",
  "inference-relay-upstream",
  "inference-relay-401",
  "inference-relay-403",
  "inference-relay-websocket",
  "inference-relay-http-selected",
  "inference-relay-owner",
  "inference-relay-failure",
  "inference-relay-arrival",
  "refresh-callback",
  "inference-route",
] as const;
export type ScopedOAuthBoundary = (typeof BOUNDARIES)[number];

const OUTCOMES = [
  "passed",
  "missing",
  "unusable",
  "expired",
  "fenced",
  "stale",
  "key-domain-mismatch",
  "force-refresh",
] as const;
export type ScopedOAuthBoundaryOutcome = (typeof OUTCOMES)[number];

type BoundaryDiagnostic = {
  stage: "boundary";
  boundary: ScopedOAuthBoundary;
  outcome: ScopedOAuthBoundaryOutcome;
};

type Diagnostic = AdmissionDiagnostic | RuntimeDiagnostic | BoundaryDiagnostic;

export function reportScopedOAuthBoundary(
  boundary: ScopedOAuthBoundary,
  outcome: ScopedOAuthBoundaryOutcome,
): void {
  if (!BOUNDARIES.includes(boundary) || !OUTCOMES.includes(outcome)) {
    return;
  }
  reportScopedOAuthDiagnostic({ stage: "boundary", boundary, outcome });
}

function diagnosticState() {
  // Diagnostic metadata only: no scope, credential, identifier or store reference.
  return resolveGlobalSingleton(Symbol.for("openclaw.scopedOAuthDiagnostic.v1"), () => ({
    entryModule: undefined as symbol | undefined,
    counts: new Map<string, number>(),
  }));
}

export function observeScopedOAuthRuntimeModule(
  stage: ScopedOAuthRuntimeDiagnosticStage,
  moduleId: symbol,
): boolean | null {
  const state = diagnosticState();
  if (stage === "scope-entry") {
    state.entryModule = moduleId;
  }
  return state.entryModule === undefined ? null : state.entryModule === moduleId;
}

/** Explicit lab opt-in: at most 12 events per ordinary stage, 4 per fixed boundary. */
export function reportScopedOAuthDiagnostic(event: Diagnostic): void {
  if (!scopedOAuthDiagnosticsEnabled()) {
    return;
  }
  const { counts } = diagnosticState();
  const key = event.stage === "boundary" ? "boundary:" + event.boundary : event.stage;
  const count = counts.get(key) ?? 0;
  if (count >= (event.stage === "boundary" ? 4 : 12)) {
    return;
  }
  counts.set(key, count + 1);
  // Do not forward objects from auth stores, errors, or caller-provided messages.
  try {
    process.stderr.write(`[scoped-oauth-diagnostic] ${JSON.stringify(event)}\n`);
  } catch {
    // Diagnostics must not affect auth selection or failure handling.
  }
}
