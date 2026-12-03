import { readFile } from "node:fs/promises";
import path from "node:path";
import { ScopedOAuthDelegationError } from "openclaw/plugin-sdk/agent-runtime";
import type { CodexAppServerStartOptions } from "./config-contracts.js";
import {
  resolveManagedCodexAppServerStartOptions,
  resolvePackagedCodexNativeCommand,
} from "./managed-binary.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

export const SCOPED_NATIVE_CODEX_VERSION = "0.164.0";

const SAFE_START_ARGS = [
  ["app-server"],
  ["app-server", "--stdio"],
  ["app-server", "--listen", "stdio://"],
];

export function assertScopedNativeStartRequest(start: CodexAppServerStartOptions): void {
  if (
    start.transport !== "stdio" ||
    start.homeScope !== "agent" ||
    start.commandSource !== "managed" ||
    start.command !== "codex" ||
    (start.managedCommandOrder &&
      start.managedCommandOrder !== "package-only" &&
      start.managedCommandOrder !== "package-first") ||
    start.url ||
    start.authToken ||
    Object.keys(start.headers).length ||
    start.codexHome ||
    start.env?.CODEX_HOME ||
    start.managedFallbackCommandPaths?.length ||
    !SAFE_START_ARGS.some(
      (args) => args.length === start.args.length && args.every((arg, i) => arg === start.args[i]),
    )
  ) {
    throw new ScopedOAuthDelegationError("unusable", "start-request");
  }
  // Explicit route/credential overrides are not silently converted to native auth.
  if (
    Object.keys(start.env ?? {}).some((key) =>
      /^(?:CODEX|CHATGPT|OPENAI)_(?:.*(?:TOKEN|API_KEY|BASE_URL|AUTH|ENDPOINT|PROXY|BIN|ARGS))/iu.test(
        key,
      ),
    )
  ) {
    throw new ScopedOAuthDelegationError("unusable", "start-request");
  }
}

/** Only a scope owner with a newly created disposable home calls this. */
export async function resolveScopedNativeStart(
  requested: CodexAppServerStartOptions,
  root: string,
): Promise<CodexAppServerStartOptions> {
  assertScopedNativeStartRequest(requested);
  if (CODEX_APP_SERVER_VERSION !== SCOPED_NATIVE_CODEX_VERSION) {
    throw new ScopedOAuthDelegationError("unusable", "start-request");
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: process.env.LANG ?? "C.UTF-8",
    HOME: root,
    CODEX_HOME: path.join(root, "codex"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_RUNTIME_DIR: path.join(root, "runtime"),
    TMPDIR: path.join(root, "tmp"),
  };
  const kept = new Set(Object.keys(env).map((key) => key.toUpperCase()));
  const clearEnv = [
    ...new Set([...(requested.clearEnv ?? []), ...Object.keys(process.env)]),
  ].filter((key) => !kept.has(key.toUpperCase()));
  const resolved = await resolveManagedCodexAppServerStartOptions(
    {
      transport: "stdio",
      homeScope: "agent",
      command: "codex",
      commandSource: "managed",
      managedCommandOrder: "package-only",
      args: [
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        'cli_auth_credentials_store="ephemeral"',
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        "features.responses_websockets=false",
      ],
      headers: {},
      cwd: root,
      codexHome: env.CODEX_HOME,
      env,
      clearEnv,
    },
    { preferInstalled: false },
  );
  await assertResolvedScopedNativeStart(resolved);
  return resolved;
}

export async function assertResolvedScopedNativeStart(
  start: CodexAppServerStartOptions,
): Promise<void> {
  if (
    start.transport !== "stdio" ||
    start.homeScope !== "agent" ||
    start.commandSource !== "resolved-managed" ||
    start.managedCommandOrder !== "package-only" ||
    start.managedFallbackCommandPaths?.length ||
    !resolvePackagedCodexNativeCommand(start.command)
  ) {
    throw new ScopedOAuthDelegationError("unusable", "package-pin");
  }
  try {
    const manifest = JSON.parse(
      await readFile(path.join(path.dirname(start.command), "..", "package.json"), "utf8"),
    );
    if (manifest.name !== "@openai/codex" || manifest.version !== SCOPED_NATIVE_CODEX_VERSION) {
      throw new Error("wrong package");
    }
  } catch {
    throw new ScopedOAuthDelegationError("unusable", "package-pin");
  }
}
