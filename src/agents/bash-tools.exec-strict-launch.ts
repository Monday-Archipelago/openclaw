import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

/** Internal, non-serializable description of the supported delegated launch. */
export type StrictLaunchDescriptor = Readonly<{
  version: 1;
  kind: "synthetic-agent-exec";
  executable: string;
  entrypoint: string;
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  sessionId: string;
  sessionKey: string;
  runId: string;
  ownerScope: string;
  ownerProfile: string;
  model: string;
  placement: "gateway-local";
  lifetime: "foreground-required-all";
  deadlineAtMs: number;
  custody: "required-all";
}>;

export type StrictLaunchCapability = Readonly<{
  descriptor: StrictLaunchDescriptor;
}>;

/** Safe approval-RPC projection; environment values never cross this boundary. */
export type StrictLaunchWireSummary = Readonly<
  Omit<StrictLaunchDescriptor, "env"> & { envDigest: string }
>;

const prepared = new WeakMap<
  object,
  { descriptor: StrictLaunchDescriptor; consumed: boolean; approvalId?: string }
>();
const approvalOwners = new Map<string, object>();
const SYNTHETIC_EXECUTABLE = process.execPath;
const SYNTHETIC_ENTRYPOINT = fileURLToPath(
  new URL("./strict-agent-exec-fixture.mjs", import.meta.url),
);
const SYNTHETIC_ENV = Object.freeze({ OPENCLAW_STRICT: "1", PATH: "/usr/bin" });
const SYNTHETIC_COMMAND = "openclaw-strict-synthetic";

function cloneEnv(env: Readonly<Record<string, string>>) {
  return Object.freeze(
    Object.fromEntries(Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b))),
  );
}

export function strictLaunchWireSummary(
  descriptor: StrictLaunchDescriptor,
): StrictLaunchWireSummary {
  const { env: _env, ...safeDescriptor } = descriptor;
  return {
    ...safeDescriptor,
    envDigest: createHash("sha256")
      .update(JSON.stringify(Object.entries(descriptor.env).toSorted()))
      .digest("hex"),
  };
}

export function strictLaunchWireSummaryDigest(summary: StrictLaunchWireSummary): string {
  return createHash("sha256")
    .update(JSON.stringify(Object.entries(summary).toSorted(([a], [b]) => a.localeCompare(b))))
    .digest("hex");
}

export function assertStrictLaunchWireSummary(
  value: unknown,
): asserts value is StrictLaunchWireSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("strict launch approval summary is not an approved operation");
  }
  const summary = value as Partial<StrictLaunchWireSummary>;
  if (
    Object.hasOwn(summary, "env") ||
    summary.version !== 1 ||
    summary.kind !== "synthetic-agent-exec" ||
    summary.executable !== SYNTHETIC_EXECUTABLE ||
    summary.entrypoint !== SYNTHETIC_ENTRYPOINT ||
    !Array.isArray(summary.argv) ||
    summary.argv.length !== 2 ||
    summary.argv[0] !== SYNTHETIC_EXECUTABLE ||
    summary.argv[1] !== SYNTHETIC_ENTRYPOINT ||
    typeof summary.cwd !== "string" ||
    !summary.cwd.startsWith("/") ||
    typeof summary.envDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(summary.envDigest) ||
    typeof summary.sessionId !== "string" ||
    !summary.sessionId ||
    typeof summary.sessionKey !== "string" ||
    !summary.sessionKey ||
    typeof summary.runId !== "string" ||
    !summary.runId ||
    typeof summary.ownerScope !== "string" ||
    !summary.ownerScope ||
    typeof summary.ownerProfile !== "string" ||
    !summary.ownerProfile ||
    typeof summary.model !== "string" ||
    !summary.model ||
    summary.placement !== "gateway-local" ||
    summary.lifetime !== "foreground-required-all" ||
    typeof summary.deadlineAtMs !== "number" ||
    !Number.isFinite(summary.deadlineAtMs) ||
    summary.custody !== "required-all"
  ) {
    throw new Error("strict launch approval summary is not an approved operation");
  }
}

export function prepareStrictLaunchDescriptor(input: {
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  sessionId: string;
  sessionKey: string;
  runId: string;
  ownerScope: string;
  ownerProfile: string;
  model: string;
  deadlineAtMs: number;
}): StrictLaunchCapability {
  if (!input.cwd.startsWith("/") || !Number.isFinite(input.deadlineAtMs)) {
    throw new Error("strict launch requires canonical cwd and finite deadline");
  }
  if (
    !input.ownerScope ||
    input.argv.length < 2 ||
    input.argv[0] !== SYNTHETIC_EXECUTABLE ||
    input.argv[1] !== SYNTHETIC_ENTRYPOINT ||
    input.argv.length !== 2 ||
    !isDeepStrictEqual(cloneEnv(input.env), SYNTHETIC_ENV)
  ) {
    throw new Error("strict launch requires the installed synthetic entrypoint and owner scope");
  }
  const descriptor: StrictLaunchDescriptor = Object.freeze({
    version: 1,
    kind: "synthetic-agent-exec",
    executable: SYNTHETIC_EXECUTABLE,
    entrypoint: SYNTHETIC_ENTRYPOINT,
    argv: Object.freeze([...input.argv]),
    cwd: input.cwd,
    env: cloneEnv(input.env),
    sessionId: input.sessionId,
    sessionKey: input.sessionKey,
    runId: input.runId,
    ownerScope: input.ownerScope,
    ownerProfile: input.ownerProfile,
    model: input.model,
    placement: "gateway-local",
    lifetime: "foreground-required-all",
    deadlineAtMs: input.deadlineAtMs,
    custody: "required-all",
  });
  const capability = Object.freeze({ descriptor });
  prepared.set(capability, { descriptor, consumed: false });
  return capability;
}

export function assertStrictLaunchCapability(
  value: unknown,
): asserts value is StrictLaunchCapability {
  if (!value || typeof value !== "object" || !prepared.has(value)) {
    throw new Error("strict launch requires trusted prepared capability");
  }
}

export function consumeStrictLaunchCapability(value: StrictLaunchCapability): void {
  assertStrictLaunchCapability(value);
  const state = prepared.get(value)!;
  if (state.consumed) {
    throw new Error("strict launch capability was already consumed");
  }
  state.consumed = true;
  if (state.approvalId) {
    approvalOwners.delete(state.approvalId);
  }
}

export function assertStrictLaunchDescriptor(descriptor: StrictLaunchDescriptor): void {
  if (
    descriptor.version !== 1 ||
    descriptor.kind !== "synthetic-agent-exec" ||
    descriptor.executable !== SYNTHETIC_EXECUTABLE ||
    descriptor.entrypoint !== SYNTHETIC_ENTRYPOINT ||
    descriptor.argv.length !== 2 ||
    descriptor.argv[0] !== SYNTHETIC_EXECUTABLE ||
    descriptor.argv[1] !== SYNTHETIC_ENTRYPOINT ||
    !isDeepStrictEqual(descriptor.env, SYNTHETIC_ENV) ||
    !descriptor.sessionId ||
    !descriptor.sessionKey ||
    !descriptor.runId ||
    !descriptor.ownerScope ||
    descriptor.placement !== "gateway-local" ||
    descriptor.lifetime !== "foreground-required-all" ||
    descriptor.custody !== "required-all" ||
    !Number.isFinite(descriptor.deadlineAtMs)
  ) {
    throw new Error("strict launch descriptor is not an approved synthetic operation");
  }
}

export function assertStrictLaunchInputs(
  capability: StrictLaunchCapability,
  actual: { cwd: string; env: Readonly<Record<string, string>>; command: string },
): void {
  assertStrictLaunchCapability(capability);
  if (
    actual.command !== SYNTHETIC_COMMAND ||
    actual.cwd !== capability.descriptor.cwd ||
    !isDeepStrictEqual(actual.env, capability.descriptor.env)
  ) {
    throw new Error("strict launch input binding drifted");
  }
}

export function bindStrictLaunchApproval(value: StrictLaunchCapability, approvalId: string): void {
  assertStrictLaunchCapability(value);
  const state = prepared.get(value)!;
  if (state.approvalId && state.approvalId !== approvalId) {
    throw new Error("strict launch approval binding cannot be replaced");
  }
  const existing = approvalOwners.get(approvalId);
  if (existing && existing !== value) {
    throw new Error("strict launch approval id is already bound to another operation");
  }
  approvalOwners.set(approvalId, value);
  state.approvalId = approvalId;
}

export function assertStrictLaunchApproval(
  value: StrictLaunchCapability,
  approvalId: string,
): void {
  assertStrictLaunchCapability(value);
  if (prepared.get(value)?.consumed) {
    throw new Error("strict launch approval binding is missing or replayed");
  }
  if (prepared.get(value)?.approvalId !== approvalId || approvalOwners.get(approvalId) !== value) {
    throw new Error("strict launch approval binding is missing or replayed");
  }
}

export function assertStrictLaunchMatches(
  capability: StrictLaunchCapability,
  actual: StrictLaunchDescriptor,
  now = Date.now(),
): void {
  assertStrictLaunchCapability(capability);
  if (capability.descriptor.deadlineAtMs <= now) {
    throw new Error("strict launch authorization expired");
  }
  if (!isDeepStrictEqual(capability.descriptor, actual)) {
    throw new Error("strict launch authorization binding drifted");
  }
}
