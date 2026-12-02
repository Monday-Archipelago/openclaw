#!/usr/bin/env node

// Adapted from Monday-claw's source handoff, PR #4 comment 7262400883.
// Original experiment: comment 7262043124. The first --http-negotiation
// run failed before inference (PR #4 review 6152417429).
// Optional --http-negotiation exercises the pinned client's explicit 426
// handling before an authenticated HTTP inference. Still synthetic/loopback-only.
// Explicit Linux-only experiment; do not run against a live Gateway or user home.
// From the repository root, with the pinned dependency installed:
//   unshare --user --map-root-user --net sh -c 'ip link set lo up && node scripts/codex-0164-external-auth-fixture.mjs'
// Refuse to run with a non-loopback interface. No host auth environment is inherited.
// Requires Linux /proc, strace, ip, Node, and @openai/codex@0.164.0.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const PIN = "0.164.0";
const TIMEOUT_MS = 15_000;
const MAX_LINE = 8 * 1024 * 1024;

async function bounded(promise, ms = TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture deadline")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function assertLoopbackOnly() {
  const interfaces = (await readFile("/proc/net/dev", "utf8"))
    .split("\n")
    .filter((line) => line.includes(":"))
    .map((line) => line.split(":")[0].trim());
  if (interfaces.length !== 1 || interfaces[0] !== "lo") {
    throw new Error("fixture requires a disposable loopback-only network namespace");
  }
}

async function groupMembers(pgid) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
  const members = await Promise.all(
    pids.map(async (pid) => {
      try {
        const value = await readFile("/proc/" + pid + "/stat", "utf8");
        // comm is parenthesized and may include spaces or closing parentheses.
        const fields = value.slice(value.lastIndexOf(")") + 2).split(" ");
        return Number(fields[2]) === pgid ? Number(pid) : undefined;
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ESRCH") {
          return undefined;
        }
        throw error;
      }
    }),
  );
  return members.filter((pid) => pid !== undefined);
}

async function filesUnder(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    // Do not follow links to host files.
    const info = await lstat(path);
    if (info.isDirectory()) {
      files.push(...(await filesUnder(path)));
    } else if (info.isFile()) {
      files.push(path);
    } else if (info.isSymbolicLink()) {
      throw new Error("unexpected link in fixture home");
    }
  }
  return files;
}

function scanner(secrets) {
  let found = false;
  let tail = "";
  const max = Math.max(...secrets.map((value) => value.length));
  return {
    push(chunk) {
      const value = tail + chunk;
      found ||= secrets.some((secret) => value.includes(secret));
      tail = value.slice(-(max - 1));
    },
    found: () => found,
  };
}

async function main() {
  if (process.platform !== "linux") {
    throw new Error("fixture requires Linux");
  }
  await assertLoopbackOnly();
  const negotiateHttp = process.argv.slice(2).includes("--http-negotiation");
  // rust-v0.164.0 models-manager/models.json includes Sol, not the old mini
  // slug used in the original refresh-only experiment.
  const model = negotiateHttp ? "gpt-5.6-sol" : "gpt-5.1-codex-mini";
  const require = createRequire(new URL("../extensions/codex/package.json", import.meta.url));
  const codex = require.resolve("@openai/codex/bin/codex.js");
  const manifest = JSON.parse(await readFile(join(dirname(codex), "..", "package.json"), "utf8"));
  if (manifest.name !== "@openai/codex" || manifest.version !== PIN) {
    throw new Error("fixture requires the exact pinned Codex package");
  }

  const root = await mkdtemp(join(tmpdir(), "codex-external-auth-0164-"));
  const home = join(root, "home");
  const codexHome = join(root, "codex");
  const runtime = join(root, "runtime");
  const tracePath = join(root, "connect.trace");
  const accountId = "synthetic-workspace";
  const canary = "SYNTHETIC_EXTERNAL_AUTH_" + randomUUID();
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const accessToken = [
    b64({ alg: "none", typ: "JWT" }),
    b64({
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: "fixture@example.invalid",
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        chatgpt_plan_type: "pro",
        ...(negotiateHttp ? { chatgpt_user_id: "synthetic-user" } : {}),
      },
      fixture: canary,
    }),
    "fixture",
  ].join(".");
  const secrets = [accessToken, canary];
  const outputScan = scanner(secrets);
  const pending = new Map();
  let child;
  let closed;
  let closeResult;
  let nextId = 1;
  let stdoutBuffer = "";
  let refreshCount = 0;
  let refreshReason;
  let retiredOnRefresh = false;
  let protocolFailure = false;
  let localStubRequestCount = 0;
  let independentOauthRefreshObserved = false;
  let terminateTimer;
  const inferencePrefix = "/fixture/backend-api/codex";
  const inferencePath = inferencePrefix + "/responses";
  let negotiatedUpgrades = 0;
  let httpInferenceCount = 0;
  let exactNegotiatedAuthorization = false;
  let exactInferenceAuthorization = false;
  let negotiationViolation = false;
  let upgradeAttempts = 0;
  let otherHttpRequests = 0;
  let proxyConnectAttempts = 0;
  let startupRouteMatched = false;
  let accountReadMatched = false;
  let workspaceRoutingMatched = false;
  let workspaceDiscoveryRequests = 0;
  let exactDiscoveryAuthorization = false;
  let controlPlaneOtherRequests = 0;
  let controlPlaneViolation = false;
  let rpcFailureKind = "none";
  let threadStarted = false;
  let turnStarted = false;
  let negotiationRpcFailed = false;
  let negotiationPhase = "startup";
  const exactAuthorization = (req) =>
    req.headers.authorization === "Bearer " + accessToken &&
    req.headers["chatgpt-account-id"] === accountId;

  // Match the pinned app-server tests' workspace routing and config mocks.
  // Keep discovery on a different loopback origin from model inference:
  // native workspace resolution can replace the origin of a workspace-bound
  // provider, but must not replace the explicit, distinct local model relay.
  const controlPlane = negotiateHttp
    ? createServer((req, res) => {
        req.resume();
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        const json = (status, body) =>
          res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (
          req.method === "GET" &&
          (pathname === "/backend-api/wham/accounts/check" ||
            pathname === "/api/codex/accounts/check")
        ) {
          workspaceDiscoveryRequests++;
          if (!exactAuthorization(req)) {
            controlPlaneViolation = true;
            json(403, {});
            return;
          }
          exactDiscoveryAuthorization = true;
          json(200, {
            accounts: [
              {
                id: accountId,
                workspace_backend_origin: "https://chatgpt.com",
                account_routing_override: "NO_CONSTRAINT",
              },
            ],
          });
          return;
        }
        if (req.method === "GET" && pathname === "/backend-api/wham/config/bundle") {
          json(200, {});
          return;
        }
        if (req.method === "GET" && pathname === "/backend-api/wham/settings/user") {
          json(200, { commit_attribution_enabled: false });
          return;
        }
        controlPlaneOtherRequests++;
        independentOauthRefreshObserved ||= pathname.includes("oauth/token");
        res.writeHead(404).end();
      })
    : undefined;
  const server = createServer((req, res) => {
    localStubRequestCount += 1;
    independentOauthRefreshObserved ||= Boolean(req.url?.includes("oauth/token"));
    req.resume();
    if (negotiateHttp) {
      // Other native control-plane calls do not count as inference and must
      // not trigger a misleading unauthorized-refresh proof.
      if (req.url !== inferencePath) {
        otherHttpRequests++;
        res.writeHead(404).end();
        return;
      }
      httpInferenceCount++;
      exactInferenceAuthorization = exactAuthorization(req);
      if (
        req.method !== "POST" ||
        negotiatedUpgrades !== 1 ||
        httpInferenceCount !== 1 ||
        !exactInferenceAuthorization
      ) {
        negotiationViolation = true;
        res.writeHead(403).end();
        return;
      }
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "synthetic unauthorized" } }));
  });
  if (negotiateHttp) {
    // No proxy tunnels: this listener is a sink for attempted ancillary
    // native services, not a forward proxy. Count only fixed categories.
    server.on("connect", (_req, socket) => {
      proxyConnectAttempts++;
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () =>
        socket.destroy(),
      );
    });
    server.on("upgrade", (req, socket, head) => {
      upgradeAttempts++;
      // Deliberately no native upstream WS socket, even in this isolated fixture.
      if (
        req.url !== inferencePath ||
        req.method !== "GET" ||
        req.headers.upgrade?.toLowerCase() !== "websocket" ||
        head.length !== 0 ||
        negotiatedUpgrades !== 0 ||
        httpInferenceCount !== 0 ||
        !exactAuthorization(req)
      ) {
        negotiationViolation = true;
        socket.destroy();
        return;
      }
      negotiatedUpgrades++;
      exactNegotiatedAuthorization = true;
      const body = "Scoped native inference uses HTTP.";
      socket.end(
        "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: " +
          Buffer.byteLength(body) +
          "\r\n\r\n" +
          body,
        () => socket.destroy(),
      );
    });
  }

  function signalGroup(signal) {
    if (!child?.pid) {
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH") {
        protocolFailure = true;
      }
    }
  }

  function rejectPending() {
    for (const waiter of pending.values()) {
      waiter.reject(new Error("fixture transport closed"));
    }
    pending.clear();
  }

  function send(frame) {
    child.stdin.write(JSON.stringify(frame) + "\n");
  }

  async function request(method, params) {
    const id = nextId++;
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    try {
      send({ id, method, params });
      return await bounded(result);
    } finally {
      pending.delete(id);
    }
  }

  async function retireGroup() {
    if (!child?.pid) {
      return;
    }
    if (closeResult === undefined || (await groupMembers(child.pid)).length > 0) {
      signalGroup("SIGTERM");
    }
    if (closed) {
      try {
        await bounded(closed, 5_000);
      } catch {
        signalGroup("SIGKILL");
        await bounded(closed, 5_000);
      }
    }
    if ((await groupMembers(child.pid)).length > 0) {
      signalGroup("SIGKILL");
      const deadline = Date.now() + 5_000;
      while ((await groupMembers(child.pid)).length && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if ((await groupMembers(child.pid)).length > 0) {
      throw new Error("fixture process cleanup unconfirmed");
    }
  }

  try {
    await Promise.all([home, codexHome, runtime].map((path) => mkdir(path, { mode: 0o700 })));
    await bounded(
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("fixture server did not bind");
    }
    const baseUrl = "http://127.0.0.1:" + address.port;
    let controlPlaneUrl = baseUrl;
    if (controlPlane) {
      await bounded(
        new Promise((resolve, reject) => {
          controlPlane.once("error", reject);
          controlPlane.listen(0, "127.0.0.1", resolve);
        }),
      );
      const controlAddress = controlPlane.address();
      if (!controlAddress || typeof controlAddress === "string") {
        throw new Error("fixture control plane did not bind");
      }
      controlPlaneUrl = "http://127.0.0.1:" + controlAddress.port + "/backend-api";
    }
    child = spawn(
      "/usr/bin/strace",
      [
        "-f",
        "-qq",
        "-s",
        "65536",
        "-e",
        "trace=connect,execve,execveat",
        "-o",
        tracePath,
        process.execPath,
        codex,
        "app-server",
        "--stdio",
        "-c",
        "chatgpt_base_url=" + JSON.stringify(controlPlaneUrl),
        "-c",
        "model=" + JSON.stringify(model),
        ...(negotiateHttp
          ? [
              "-c",
              'model_provider="openai"',
              "-c",
              // ConfigToml::openai_base_url is the built-in provider
              // override; configure it before the runtime/model manager
              // is constructed, not via a per-thread session override.
              "openai_base_url=" + JSON.stringify(baseUrl + inferencePrefix),
              "-c",
              'cli_auth_credentials_store="ephemeral"',
            ]
          : ["-c", "features.responses_websockets=false"]),
        "-c",
        "features.skills=false",
        "-c",
        "analytics.enabled=false",
      ],
      {
        detached: true,
        cwd: root,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          CODEX_HOME: codexHome,
          TMPDIR: runtime,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          XDG_RUNTIME_DIR: runtime,
          HTTP_PROXY: baseUrl,
          HTTPS_PROXY: baseUrl,
          ALL_PROXY: baseUrl,
          NO_PROXY: "127.0.0.1,localhost",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    closed = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        closeResult = { code, signal };
        rejectPending();
        resolve(closeResult);
      });
    });
    child.on("error", () => {
      protocolFailure = true;
      rejectPending();
    });
    child.stdin.on("error", () => {
      if (!retiredOnRefresh) {
        protocolFailure = true;
      }
      rejectPending();
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const stderrScan = scanner(secrets);
    child.stderr.on("data", (chunk) => stderrScan.push(chunk));
    child.stdout.on("data", (chunk) => {
      // Scan the complete stream before consuming any JSON-RPC frames.
      outputScan.push(chunk);
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > MAX_LINE) {
        protocolFailure = true;
        signalGroup("SIGTERM");
        return;
      }
      for (;;) {
        const newline = stdoutBuffer.indexOf("\n");
        if (newline < 0) {
          break;
        }
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          protocolFailure = true;
          continue;
        }
        if (frame?.method === "account/chatgptAuthTokens/refresh" && frame.id !== undefined) {
          refreshCount += 1;
          refreshReason = frame.params?.reason === "unauthorized" ? "unauthorized" : "other";
          if (!retiredOnRefresh) {
            retiredOnRefresh = true;
            send({ id: frame.id, error: { code: -32603, message: "fixture denied refresh" } });
            // Match the original process experiment: denial plus immediate group retirement.
            terminateTimer = setTimeout(() => signalGroup("SIGTERM"), 100);
          }
          continue;
        }
        const waiter = pending.get(frame?.id);
        if (waiter) {
          pending.delete(frame.id);
          if (frame.error) {
            // Match only complete known source messages. Never retain or print
            // the native error, its data, or any dynamic message fragment.
            if (negotiateHttp) {
              switch (frame.error.message) {
                case "workspace routing discovery failed":
                  rpcFailureKind = "workspace-discovery";
                  break;
                case "selected workspace missing from routing discovery":
                  rpcFailureKind = "workspace-missing";
                  break;
                case "workspace routing discovery unauthorized (401)":
                  rpcFailureKind = "workspace-unauthorized";
                  break;
                case "workspace backend must use an HTTPS origin without credentials":
                  rpcFailureKind = "workspace-origin";
                  break;
                case "workspace routing discovery timed out":
                  rpcFailureKind = "workspace-timeout";
                  break;
                default:
                  rpcFailureKind = "other-rpc";
              }
            }
            waiter.reject(new Error("fixture RPC denied"));
          } else {
            waiter.resolve(frame.result);
          }
        }
      }
    });

    const initialize = await request("initialize", {
      clientInfo: { name: "openclaw-fixture", title: "OpenClaw fixture", version: "0" },
      capabilities: { experimentalApi: true },
    });
    const reportedVersion = /^[^/]+\/(\d+\.\d+\.\d+)(?:[\s(]|$)/u.exec(
      initialize?.userAgent ?? "",
    )?.[1];
    if (reportedVersion !== PIN) {
      throw new Error("fixture app-server version mismatch");
    }
    send({ method: "initialized", params: {} });
    await request("account/login/start", {
      type: "chatgptAuthTokens",
      accessToken,
      chatgptAccountId: accountId,
      chatgptPlanType: "pro",
    });

    const before = await groupMembers(child.pid);
    let argvLeak = false;
    for (const pid of before) {
      // Failure to inspect a live member is not successful leakage evidence.
      const argv = await readFile("/proc/" + pid + "/cmdline");
      argvLeak ||= secrets.some((secret) => argv.includes(secret));
    }

    try {
      if (negotiateHttp) {
        negotiationPhase = "config-read";
        const config = await request("config/read", { cwd: root, includeLayers: false });
        startupRouteMatched =
          config?.config?.openai_base_url === baseUrl + inferencePrefix &&
          config?.config?.chatgpt_base_url === controlPlaneUrl &&
          config?.config?.model_provider === "openai" &&
          config?.config?.model === model;
        if (!startupRouteMatched) {
          throw new Error("fixture startup route mismatch");
        }
        negotiationPhase = "account-read";
        const account = await request("account/read", { refreshToken: false });
        accountReadMatched =
          account?.account?.type === "chatgpt" && account?.requiresOpenaiAuth === true;
        workspaceRoutingMatched =
          account?.workspaceRouting?.chatgptAccountId === accountId &&
          account?.workspaceRouting?.backendOrigin === "https://chatgpt.com" &&
          account?.workspaceRouting?.accountRoutingOverride === "NO_CONSTRAINT";
        if (!accountReadMatched || !workspaceRoutingMatched) {
          throw new Error("fixture external auth not installed");
        }
      }
      negotiationPhase = "thread-start";
      const started = await request("thread/start", {
        cwd: root,
        model,
        ...(negotiateHttp ? { modelProvider: "openai" } : {}),
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
      });
      threadStarted = typeof started?.thread?.id === "string";
      if (!retiredOnRefresh && threadStarted) {
        negotiationPhase = "turn-start";
        await request("turn/start", {
          threadId: started.thread.id,
          input: [{ type: "text", text: "Return one synthetic word." }],
        });
        turnStarted = true;
        negotiationPhase = "await-refresh";
      }
    } catch (error) {
      if (!retiredOnRefresh) {
        if (!negotiateHttp) {
          throw error;
        }
        // Preserve cleanup and fixed-label evidence on an early RPC
        // failure. Never print the RPC error, config or private URL.
        negotiationRpcFailed = true;
      }
    }

    const deadline = Date.now() + 20_000;
    while (
      !negotiationRpcFailed &&
      !retiredOnRefresh &&
      closeResult === undefined &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (retiredOnRefresh) {
      // Prove the callback-triggered shutdown before any finally cleanup.
      await bounded(closed, 5_000);
    }
    const terminalDenialObserved = retiredOnRefresh && closeResult !== undefined;
    await retireGroup();
    const files = await filesUnder(root);
    let persistedCanary = false;
    for (const path of files) {
      const bytes = await readFile(path);
      persistedCanary ||= secrets.some((secret) => bytes.includes(secret));
    }
    const trace = await readFile(tracePath, "utf8");
    const nonLoopbackNetworkObserved = trace
      .split("\n")
      .filter((line) => line.includes("AF_INET"))
      .some(
        (line) =>
          !line.includes('inet_addr("127.0.0.1")') && !line.includes('inet_pton(AF_INET6, "::1"'),
      );
    const result = {
      appServerVersion: reportedVersion,
      refreshCallbackReached: refreshCount > 0,
      refreshCallbackCount: refreshCount,
      refreshReason: refreshReason ?? "none",
      terminalDenialObserved,
      localStubRequestCount,
      ...(negotiateHttp
        ? {
            negotiationPhase,
            negotiationRpcFailed,
            rpcFailureKind,
            startupRouteMatched,
            accountReadMatched,
            workspaceRoutingMatched,
            workspaceDiscoveryRequests,
            exactDiscoveryAuthorization,
            controlPlaneOtherRequests,
            controlPlaneViolation,
            threadStarted,
            turnStarted,
            upgradeAttempts,
            otherHttpRequests,
            proxyConnectAttempts,
            negotiatedUpgrades,
            httpInferenceCount,
            exactNegotiatedAuthorization,
            exactInferenceAuthorization,
            negotiationViolation,
          }
        : {}),
      independentOauthRefreshObserved,
      nonLoopbackNetworkObserved,
      traceObserved: trace.includes("connect("),
      tokenInArgv: argvLeak,
      tokenInChildOutput: outputScan.found() || stderrScan.found(),
      tokenPersistedUnderIsolatedHome: persistedCanary,
      childExited: closeResult !== undefined,
      descendantsGone: (await groupMembers(child.pid)).length === 0,
      authJsonPresent: files.some((path) => path.endsWith("/auth.json")),
      configTomlPresent: files.some((path) => path.endsWith("/config.toml")),
      protocolFailure,
    };
    console.log(JSON.stringify(result, null, 2));
    return (
      result.appServerVersion === PIN &&
      result.refreshCallbackReached &&
      result.refreshCallbackCount === 1 &&
      result.refreshReason === "unauthorized" &&
      result.terminalDenialObserved &&
      result.localStubRequestCount > 0 &&
      (!negotiateHttp ||
        (startupRouteMatched &&
          accountReadMatched &&
          workspaceRoutingMatched &&
          workspaceDiscoveryRequests > 0 &&
          exactDiscoveryAuthorization &&
          !controlPlaneViolation &&
          threadStarted &&
          !negotiationRpcFailed &&
          upgradeAttempts === 1 &&
          negotiatedUpgrades === 1 &&
          httpInferenceCount === 1 &&
          exactNegotiatedAuthorization &&
          exactInferenceAuthorization &&
          !negotiationViolation)) &&
      result.traceObserved &&
      !result.independentOauthRefreshObserved &&
      !result.nonLoopbackNetworkObserved &&
      !result.tokenInArgv &&
      !result.tokenInChildOutput &&
      !result.tokenPersistedUnderIsolatedHome &&
      result.childExited &&
      result.descendantsGone &&
      !result.authJsonPresent &&
      !result.configTomlPresent &&
      !result.protocolFailure
    );
  } finally {
    clearTimeout(terminateTimer);
    rejectPending();
    try {
      await retireGroup();
    } finally {
      for (const listener of [server, controlPlane]) {
        if (!listener) {
          continue;
        }
        listener.closeAllConnections();
        if (listener.listening) {
          await bounded(new Promise((resolve) => listener.close(resolve)), 5_000);
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  }
}

try {
  if (!(await main())) {
    process.exitCode = 1;
  }
} catch {
  // Never print raw RPC, trace, stderr, token or machine-local path on failure.
  console.error(JSON.stringify({ fixtureCompleted: false }));
  process.exitCode = 1;
}
