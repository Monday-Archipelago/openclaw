import { describe, expect, it } from "vitest";
import {
  assertStrictLaunchCapability,
  assertStrictLaunchApproval,
  assertStrictLaunchInputs,
  assertStrictLaunchMatches,
  assertStrictLaunchWireSummary,
  bindStrictLaunchApproval,
  consumeStrictLaunchCapability,
  prepareStrictLaunchDescriptor,
  strictLaunchWireSummary,
} from "./bash-tools.exec-strict-launch.js";
const syntheticArgv = () => [
  process.execPath,
  new URL("./strict-agent-exec-fixture.mjs", import.meta.url).pathname,
];

function fixture(deadlineAtMs = Date.now() + 60_000) {
  return prepareStrictLaunchDescriptor({
    argv: syntheticArgv().slice(0, 2),
    cwd: "/tmp/openclaw-strict",
    env: { PATH: "/usr/bin", OPENCLAW_STRICT: "1" },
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
    expect(() =>
      assertStrictLaunchInputs(capability, {
        command: "openclaw-strict-synthetic",
        cwd: capability.descriptor.cwd,
        env: capability.descriptor.env,
      }),
    ).not.toThrow();
  });

  it.each([
    ["argv", { argv: ["--synthetic", "different"] }],
    ["cwd", { cwd: "/tmp/other" }],
    ["env", { env: { PATH: "/usr/bin", OPENCLAW_STRICT: "drifted" } }],
    ["owner", { ownerProfile: "other" }],
  ])("rejects %s drift", (_name, change) => {
    const capability = fixture();
    expect(() =>
      assertStrictLaunchMatches(capability, { ...capability.descriptor, ...change }),
    ).toThrow("binding drifted");
  });

  it("rejects expiry, forged capabilities, and untrusted entrypoints", () => {
    expect(() => assertStrictLaunchCapability({})).toThrow("trusted prepared capability");
    expect(() =>
      prepareStrictLaunchDescriptor({
        ...fixture().descriptor,
        argv: ["node", syntheticArgv()[1]],
      }),
    ).toThrow("installed synthetic entrypoint");
    const expired = fixture(Date.now() - 1);
    expect(() => assertStrictLaunchMatches(expired, expired.descriptor)).toThrow("expired");
  });

  it("accepts only the redacted approval summary and rejects forged digest or shape", () => {
    const summary = strictLaunchWireSummary(fixture().descriptor);
    expect(summary).not.toHaveProperty("env");
    expect(summary.envDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(() => assertStrictLaunchWireSummary(summary)).not.toThrow();
    expect(() => assertStrictLaunchWireSummary({ ...summary, envDigest: "forged" })).toThrow(
      "not an approved operation",
    );
    expect(() => assertStrictLaunchWireSummary({ ...summary, env: { PATH: "/usr/bin" } })).toThrow(
      "not an approved operation",
    );
  });

  it("binds an approval id once and rejects replay or swap", () => {
    const capability = fixture();
    bindStrictLaunchApproval(capability, "approval-1");
    expect(() => assertStrictLaunchApproval(capability, "approval-1")).not.toThrow();
    expect(() => bindStrictLaunchApproval(capability, "approval-2")).toThrow("cannot be replaced");
    expect(() => assertStrictLaunchApproval(capability, "approval-2")).toThrow(
      "missing or replayed",
    );
  });

  it("retires the server-record binding when the operation is consumed", () => {
    const capability = fixture();
    bindStrictLaunchApproval(capability, "approval-consumed");
    consumeStrictLaunchCapability(capability);
    expect(() => assertStrictLaunchApproval(capability, "approval-consumed")).toThrow(
      "missing or replayed",
    );
  });
});
