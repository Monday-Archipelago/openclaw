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
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  ownerScope?: string;
  ownerProfile: string;
  model: string;
  placement: "gateway-local";
  lifetime: "foreground-required-all";
  deadlineAtMs: number;
  custody: "required-all";
}>;

export type StrictLaunchCapability = Readonly<{
  descriptor: StrictLaunchDescriptor;
  readonly provenance: symbol;
}>;

const provenance = Symbol("openclaw.strictLaunch.provenance");

function cloneEnv(env: Readonly<Record<string, string>>) {
  return Object.freeze(Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))));
}

export function prepareStrictLaunchDescriptor(input: {
  executable: string;
  entrypoint: string;
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  ownerScope?: string;
  ownerProfile: string;
  model: string;
  deadlineAtMs: number;
}): StrictLaunchCapability {
  if (!input.executable.startsWith("/") || !input.entrypoint.startsWith("/")) {
    throw new Error("strict launch requires trusted absolute executable and entrypoint");
  }
  if (!input.cwd.startsWith("/") || !Number.isFinite(input.deadlineAtMs)) {
    throw new Error("strict launch requires canonical cwd and finite deadline");
  }
  const descriptor: StrictLaunchDescriptor = Object.freeze({
    version: 1,
    kind: "synthetic-agent-exec",
    executable: input.executable,
    entrypoint: input.entrypoint,
    argv: Object.freeze([...input.argv]),
    cwd: input.cwd,
    env: cloneEnv(input.env),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.ownerScope ? { ownerScope: input.ownerScope } : {}),
    ownerProfile: input.ownerProfile,
    model: input.model,
    placement: "gateway-local",
    lifetime: "foreground-required-all",
    deadlineAtMs: input.deadlineAtMs,
    custody: "required-all",
  });
  return Object.freeze({ descriptor, provenance });
}

export function assertStrictLaunchCapability(value: unknown): asserts value is StrictLaunchCapability {
  if (!value || typeof value !== "object" || (value as StrictLaunchCapability).provenance !== provenance) {
    throw new Error("strict launch requires trusted prepared capability");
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

