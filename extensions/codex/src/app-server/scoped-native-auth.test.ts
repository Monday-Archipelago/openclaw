import { ScopedOAuthDelegationError } from "openclaw/plugin-sdk/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareCodexAppServerAuthBinding } from "./auth-binding.js";
import {
  applyCodexAppServerAuthProfile,
  resolveCodexAppServerPreparedAuthHandoff,
} from "./auth-bridge.js";
import { getCodexScopedNativeSnapshot } from "./auth-types.js";
import type { CodexAppServerStartOptions } from "./config-contracts.js";
import * as nativeStart from "./scoped-native-start.js";
import { assertScopedNativeStartRequest } from "./scoped-native-start.js";
import { resolveCodexAppServerClientStartContext } from "./shared-client-start-context.js";
import { getLeasedSharedCodexAppServerClient } from "./shared-client.js";
import { createClientHarness, waitForHarnessRequest } from "./test-support.js";

const delegated = vi.hoisted(() => ({ get: vi.fn(), capture: vi.fn() }));
vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>()),
  getScopedOAuthCandidate: delegated.get,
  captureScopedNativeCodexAccessForProfile: delegated.capture,
}));

const profileId = "openai:synthetic-native";
const accountId = "synthetic-workspace";
const bearer = "synthetic-native-access";
const store = { version: 1 as const, profiles: {} };
const start: CodexAppServerStartOptions = {
  transport: "stdio",
  command: "codex",
  commandSource: "managed",
  args: ["app-server"],
  homeScope: "agent",
  headers: {},
};
const handoffParams = {
  authRequirement: "subscription" as const,
  homeScope: "agent" as const,
  authProfileId: profileId,
  authProfileStore: store,
  subscriptionProfileRequiredError: "required",
  subscriptionProfileUnusableError: "unusable",
};

function capability() {
  let current = true;
  const assertCurrent = () => {
    if (!current) {
      throw new ScopedOAuthDelegationError("stale");
    }
  };
  const access = {
    routing: { kind: "native-codex" as const, accountId, expires: Date.now() + 60_000 },
    authFingerprint: "synthetic-keyed-proof",
    assertCurrent,
    readAccessAtWrite: vi.fn(() => {
      assertCurrent();
      return bearer;
    }),
    containsAccess: (text: string) => text.includes(bearer),
    matchesNativeAuthorization: (authorization: string | undefined, account: string | undefined) =>
      authorization === "Bearer " + bearer && account === accountId,
    reserveRetirement: vi.fn(),
  };
  delegated.get.mockImplementation((id) =>
    id === profileId ? { profileId, provider: "openai", route: "native-codex" } : undefined,
  );
  delegated.capture.mockReturnValue(access);
  return {
    access,
    revoke: () => {
      current = false;
    },
  };
}

async function prepare() {
  const handoff = await resolveCodexAppServerPreparedAuthHandoff(handoffParams);
  const prepared = handoff.preparedAuth;
  const snapshot = getCodexScopedNativeSnapshot(prepared);
  if (prepared?.kind !== "profile" || !snapshot) {
    throw new Error("expected native snapshot");
  }
  return { ...prepared, snapshot };
}

async function initialize(h: ReturnType<typeof createClientHarness>) {
  const ready = h.client.initialize();
  const message = JSON.parse(await h.waitForWrite(0));
  expect(message.method).toBe("initialize");
  h.send({ id: message.id, result: { userAgent: "codex/0.164.0 (test)" } });
  await ready;
}

describe("native scoped auth integration boundaries", () => {
  afterEach(() => vi.resetAllMocks());

  it("prepares a secret-free binding and rejects generic or pooled routes", async () => {
    const { access } = capability();
    const prepared = await prepare();
    expect(prepared.snapshot.nativeAccess).toBe(access);
    expect(prepared.snapshot).not.toHaveProperty("loginParams");
    expect(JSON.stringify(prepared)).not.toContain(bearer);
    expect(
      await prepareCodexAppServerAuthBinding({
        authProfileId: profileId,
        authProfileStore: store,
        agentDir: "/synthetic",
        config: {},
      }),
    ).toMatchObject({ fingerprint: access.authFingerprint });
    expect(access.readAccessAtWrite).not.toHaveBeenCalled();
    for (const overrides of [
      { homeScope: "user" as const },
      { requirePreparedAuth: true },
      { authRequirement: "api-key" as const },
    ]) {
      await expect(
        resolveCodexAppServerPreparedAuthHandoff({
          ...handoffParams,
          ...overrides,
        }),
      ).rejects.toMatchObject({ code: "SCOPED_OAUTH_DELEGATION" });
    }
    await expect(
      getLeasedSharedCodexAppServerClient({
        preparedAuth: prepared,
        authRequirement: "subscription",
        startOptions: start,
      }),
    ).rejects.toMatchObject({ code: "SCOPED_OAUTH_DELEGATION" });
    expect(access.readAccessAtWrite).not.toHaveBeenCalled();
  });

  it("rejects cold or mismatched native start context without consuming the capability", async () => {
    const { access } = capability();
    const preparedAuth = await prepare();
    const opts = {
      preparedAuth,
      authRequirement: "subscription" as const,
      startOptions: start,
      agentDir: "/synthetic",
    };
    for (const [options, home] of [
      [{ authProfileId: profileId, startOptions: start, agentDir: "/synthetic" }, undefined],
      [opts, undefined],
      [{ ...opts, authProfileId: profileId }, "/synthetic/private"],
      [{ ...opts, authBindingFingerprint: "wrong-proof" }, "/synthetic/private"],
    ] as const) {
      await expect(
        resolveCodexAppServerClientStartContext(options, performance.now(), home),
      ).rejects.toMatchObject({ code: "SCOPED_OAUTH_DELEGATION", reason: "unusable" });
    }
    expect(access.readAccessAtWrite).not.toHaveBeenCalled();
    expect(access.reserveRetirement).not.toHaveBeenCalled();
  });

  it("admits the prepared strict start context with an exact binding and no bearer read", async () => {
    const { access } = capability();
    const preparedAuth = await prepare();
    const root = "/synthetic/private";
    const resolvedStart = {
      ...start,
      commandSource: "resolved-managed" as const,
      managedCommandOrder: "package-only" as const,
      codexHome: root + "/codex",
    };
    // Package resolution is separately tested; exercise the production start
    // context with the same handoff and binding used by the strict attempt.
    const resolve = vi
      .spyOn(nativeStart, "resolveScopedNativeStart")
      .mockResolvedValue(resolvedStart);
    try {
      const context = await resolveCodexAppServerClientStartContext(
        {
          preparedAuth,
          authRequirement: "subscription",
          authBindingFingerprint: access.authFingerprint,
          startOptions: start,
          agentDir: "/synthetic",
        },
        performance.now(),
        root,
      );
      expect(resolve).toHaveBeenCalledExactlyOnceWith(start, root);
      expect(context).toMatchObject({
        authProfileId: profileId,
        authRequirement: "subscription",
        usesNativeAuth: false,
        startOptions: resolvedStart,
      });
      expect(getCodexScopedNativeSnapshot(context.preparedAuth)?.nativeAccess).toBe(access);
      expect(JSON.stringify(context)).not.toContain(bearer);
      expect(access.readAccessAtWrite).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });

  it("reads only at dedicated login, verifies subscription, and terminates refresh", async () => {
    const { access } = capability();
    const preparedAuth = await prepare();
    const h = createClientHarness();
    try {
      await expect(
        applyCodexAppServerAuthProfile({
          client: h.client,
          preparedAuth,
          authRequirement: "subscription",
          startOptions: start,
        }),
      ).rejects.toMatchObject({ code: "SCOPED_OAUTH_DELEGATION" });
      expect(access.readAccessAtWrite).not.toHaveBeenCalled();
      h.client.bindScopedNativeAcquisition(access);
      await initialize(h);
      const applied = applyCodexAppServerAuthProfile({
        client: h.client,
        preparedAuth,
        authRequirement: "subscription",
        startOptions: start,
      });
      const login = await waitForHarnessRequest(h, "account/login/start");
      expect(login.params).toEqual({
        type: "chatgptAuthTokens",
        accessToken: bearer,
        chatgptAccountId: accountId,
        chatgptPlanType: null,
      });
      h.send({ id: login.id, result: { type: "chatgptAuthTokens" } });
      const account = await waitForHarnessRequest(h, "account/read");
      expect(account.params).toEqual({ refreshToken: false });
      h.send({
        id: account.id,
        result: { account: { type: "chatgpt", email: null, planType: "pro" } },
      });
      expect(await applied).toBeUndefined();
      expect(access.readAccessAtWrite).toHaveBeenCalledTimes(1);
      h.send({
        id: "refresh",
        method: "account/chatgptAuthTokens/refresh",
        params: { reason: "unauthorized", previousAccountId: accountId },
      });
      await vi.waitFor(() =>
        expect(h.client.getCloseError()).toMatchObject({
          code: "SCOPED_OAUTH_DELEGATION",
          reason: "force-refresh",
        }),
      );
      expect(access.readAccessAtWrite).toHaveBeenCalledTimes(1);
    } finally {
      h.client.close();
    }
  });

  it("does not materialize a revoked capability at delayed physical login", async () => {
    const { access, revoke } = capability();
    const preparedAuth = await prepare();
    const h = createClientHarness();
    try {
      h.client.bindScopedNativeAcquisition(access);
      await initialize(h);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const applied = applyCodexAppServerAuthProfile({
        client: h.client,
        preparedAuth,
        authRequirement: "subscription",
        startOptions: start,
        assertCurrentAsync: () => gate,
      });
      const denied = expect(applied).rejects.toMatchObject({ code: "SCOPED_OAUTH_DELEGATION" });
      revoke();
      release();
      await denied;
      expect(access.readAccessAtWrite).not.toHaveBeenCalled();
      expect(h.writes.some((line) => line.includes("account/login/start"))).toBe(false);
    } finally {
      h.client.close();
    }
  });

  it("rejects launch overrides before any physical startup", () => {
    expect(() => assertScopedNativeStartRequest(start)).not.toThrow();
    for (const override of [
      { command: "/synthetic/custom" },
      { homeScope: "user" as const },
      { url: "https://example.invalid" },
      { args: ["app-server", "-c", 'openai_base_url="https://example.invalid"'] },
      { env: { OPENAI_API_KEY: "synthetic" } },
    ]) {
      expect(() => assertScopedNativeStartRequest({ ...start, ...override })).toThrow(
        expect.objectContaining({ code: "SCOPED_OAUTH_DELEGATION" }),
      );
    }
  });
});
