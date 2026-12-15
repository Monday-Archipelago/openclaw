import { describe, expect, it } from "vitest";
import {
  assertStrictLaunchCapability,
  assertStrictLaunchMatches,
  prepareStrictLaunchDescriptor,
} from "./bash-tools.exec-strict-launch.js";

function fixture(deadlineAtMs = Date.now() + 60_000) {
  return prepareStrictLaunchDescriptor({
    executable: "/opt/openclaw/bin/node",
    entrypoint: "/opt/openclaw/bin/openclaw-agent-exec",
    argv: ["--synthetic", "echo"],
    cwd: "/tmp/openclaw-strict",
    env: { PATH: "/opt/openclaw/bin", OPENCLAW_STRICT: "1" },
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    runId: "run-1",
    ownerScope: "scope-1",
    ownerProfile: "main",
    model: "synthetic-model",
    deadlineAtMs,
  });
}

describe("strict launch binding", () => {
  it("creates a frozen trusted snapshot and accepts the exact binding", () => {
    const capability = fixture();
    expect(Object.isFrozen(capability.descriptor)).toBe(true);
    expect(Object.isFrozen(capability.descriptor.argv)).toBe(true);
    expect(Object.isFrozen(capability.descriptor.env)).toBe(true);
    expect(() => assertStrictLaunchCapability(capability)).not.toThrow();
    expect(() => assertStrictLaunchMatches(capability, capability.descriptor)).not.toThrow();
  });

  it.each([
    ["argv", { argv: ["--synthetic", "different"] }],
    ["cwd", { cwd: "/tmp/other" }],
    ["env", { env: { PATH: "/usr/bin", OPENCLAW_STRICT: "1" } }],
    ["owner", { ownerProfile: "other" }],
  ])("rejects %s drift", (_name, change) => {
    const capability = fixture();
    expect(() =>
      assertStrictLaunchMatches(capability, { ...capability.descriptor, ...change }),
    ).toThrow("binding drifted");
  });

  it("rejects expiry, forged capabilities, and untrusted paths", () => {
    expect(() => assertStrictLaunchCapability({})).toThrow("trusted prepared capability");
    expect(() =>
      prepareStrictLaunchDescriptor({
        ...fixture().descriptor,
        executable: "node",
      }),
    ).toThrow("absolute");
    const expired = fixture(Date.now() - 1);
    expect(() => assertStrictLaunchMatches(expired, expired.descriptor)).toThrow("expired");
  });
});

