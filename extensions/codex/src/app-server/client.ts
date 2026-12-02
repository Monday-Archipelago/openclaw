import { randomUUID } from "node:crypto";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  reportScopedOAuthBoundary,
  ScopedOAuthDelegationError,
} from "openclaw/plugin-sdk/agent-runtime";
import { coerceErrorMessage, toStringifiedError } from "openclaw/plugin-sdk/error-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import type { CodexCatalogPreviewCache } from "../session-catalog-native-projection.js";
import {
  closeCodexCatalogClientSource,
  codexCatalogSourceForClient,
} from "../session-catalog-source.js";
import type { CodexScopedNativeSnapshot } from "./auth-types.js";
import type { CodexClientRequestAttempt } from "./client-catalog-response.js";
import { CodexCatalogWorker, codexCatalogRequestId } from "./client-catalog-worker.js";
import {
  appendBoundedTail,
  buildCodexAppServerExitError,
  logCodexAppServerParseFailure,
  observeCodexAppServerStderr,
} from "./client-diagnostics.js";
import {
  buildCodexAppServerInitializeParams,
  assertSupportedCodexAppServerVersion,
  buildCodexAppServerRuntimeIdentity,
  createCodexInitializeDiagnostics,
} from "./client-initialize.js";
import { redactCodexAppServerLinePreview } from "./client-line-preview.js";
import { CodexAppServerMessageDecoder } from "./client-message-decoder.js";
import {
  listenCodexAppServerLines,
  createCodexAppServerMessageWriter,
  readCodexCatalogDecodeRoute,
  type CodexCatalogDecodeRoute,
} from "./client-message-frames.js";
import {
  CodexAppServerNotifications,
  type CodexServerNotificationHandler,
} from "./client-notifications.js";
import { dispatchCodexAppServerResponse } from "./client-response.js";
import type { CodexAppServerStartOptions } from "./config-contracts.js";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import {
  type CodexAppServerRequestMethod,
  type CodexAppServerRequestParams,
  type CodexAppServerRequestResult,
  type CodexLoginAccountParams,
  isJsonObject,
  isRpcResponse,
  type CodexServerNotification,
  type JsonValue,
  type RpcMessage,
  type RpcRequest,
} from "./protocol.js";
import { dispatchCodexRequestAttempt } from "./request-admission.js";
import { createCodexRequestAttempt, remainingCodexRequestTime } from "./request-attempt.js";
import type { CodexRequestWaiterFinished } from "./request-observation.js";
import {
  isCodexAppServerOverloadError,
  CodexAppServerLocalRequestCancellationError,
  CodexAppServerRpcError,
} from "./rpc-error.js";
import { CodexServerRequests, type CodexServerRequestHandler } from "./server-requests.js";
import { getCodexAppServerRegisteredTransportIdentity } from "./transport-process-registration.js";
import { createStdioTransport } from "./transport-stdio.js";
import { createWebSocketTransport } from "./transport-websocket.js";
import {
  closeCodexAppServerTransport,
  closeCodexAppServerTransportAndWait,
  hasCodexAppServerNaturalExit,
  type CodexAppServerCloseResult,
  type CodexAppServerTransport,
} from "./transport.js";

/** Map only known protocol methods to fixed diagnostics; never forward a wire method string. */
function scopedNativeEffectBoundary(
  method: string,
): Parameters<typeof reportScopedOAuthBoundary>[0] {
  switch (method) {
    case "initialize":
      return "ipc-initialize";
    case "account/read":
      return "ipc-account-read";
    case "config/read":
      return "ipc-config-read";
    case "configRequirements/read":
      return "ipc-config-requirements";
    case "skills/list":
      return "ipc-skills-list";
    case "thread/start":
      return "ipc-thread-start";
    case "thread/resume":
      return "ipc-thread-resume";
    case "thread/fork":
      return "ipc-thread-fork";
    case "thread/read":
      return "ipc-thread-read";
    case "thread/unsubscribe":
      return "ipc-thread-unsubscribe";
    case "thread/inject_items":
      return "ipc-thread-inject";
    case "turn/start":
      return "ipc-turn-start";
    case "turn/interrupt":
      return "ipc-turn-interrupt";
    default:
      return "ipc-other-request";
  }
}

const CODEX_APP_SERVER_STDERR_TAIL_MAX = 2_000;
const CODEX_APP_SERVER_OVERLOAD_MAX_RETRIES = 3;
const CODEX_APP_SERVER_OVERLOAD_RETRY_BASE_MS = 50;

export {
  getCodexAppServerClientInstanceId,
  resolveCodexAppServerClientInstanceId,
} from "./client-diagnostics.js";

type RequestOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  /** Prepare authority asynchronously, retaining it only through synchronous wire admission. */
  withCurrent?: (write: () => void) => Promise<void>;
  catalogPreview?: true;
  catalogPreviewCache?: CodexCatalogPreviewCache;
  catalogRows?: number;
  attemptWaiterFinished?: CodexRequestWaiterFinished;
  onIngressRejected?: () => void;
};

export { CodexAppServerRpcError } from "./rpc-error.js";

export { isCodexAppServerOverloadError } from "./rpc-error.js";

export function isCodexAppServerRequestTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED" &&
    "reason" in error &&
    error.reason === "timed out"
  );
}

export { isCodexAppServerBrokenPipeError } from "./client-diagnostics.js";

class CodexAppServerIndeterminateTransportError extends Error {
  readonly code = "CODEX_APP_SERVER_REQUEST_TRANSPORT_INDETERMINATE";
  readonly mayHaveWritten = true;

  constructor(method: string, cause: Error) {
    super(`${method} transport failed after request write: ${cause.message}`, { cause });
    this.name = "CodexAppServerIndeterminateTransportError";
  }
}

/** True when a local cancellation can leave an app-server request in flight. */
export function isCodexAppServerIndeterminateRequestCancellationError(
  error: unknown,
): error is Error & { code: "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED"; mayHaveWritten: true } {
  return hasRequestWriteState(error, "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED", true);
}

/** True when local cancellation happened before a request write was attempted. */
export function isCodexAppServerPrewriteRequestCancellationError(
  error: unknown,
): error is Error & { code: "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED"; mayHaveWritten: false } {
  return hasRequestWriteState(error, "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED", false);
}

/** True when transport failure cannot prove a written request stopped running. */
export function isCodexAppServerIndeterminateTransportError(error: unknown): error is Error & {
  code: "CODEX_APP_SERVER_REQUEST_TRANSPORT_INDETERMINATE";
  mayHaveWritten: true;
} {
  return hasRequestWriteState(error, "CODEX_APP_SERVER_REQUEST_TRANSPORT_INDETERMINATE", true);
}

function hasRequestWriteState(error: unknown, code: string, written: boolean): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === code &&
    "mayHaveWritten" in error &&
    error.mayHaveWritten === written
  );
}

/** Runtime identity returned by the Codex app-server initialize handshake. */
export type CodexAppServerRuntimeIdentity = ReturnType<typeof buildCodexAppServerRuntimeIdentity>;
export { isUnsupportedCodexAppServerVersionError } from "./client-initialize.js";

export class CodexAppServerClient {
  private readonly instanceId = randomUUID();
  private readonly child: CodexAppServerTransport;
  private readonly closeMessageReader: () => void;
  private readonly decoder = new CodexAppServerMessageDecoder((value, error, fragments) => {
    if (this.scopedNativeAcquisition) {
      reportScopedOAuthBoundary("ipc-decode", "unusable");
      this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
      return;
    }
    logCodexAppServerParseFailure(value, error, fragments);
  });
  private readonly catalogWorker = new CodexCatalogWorker();
  private catalogWorkerClosed: Promise<void> | undefined;
  private serverRequestsClosed: Promise<void> | undefined;
  private readonly pending = new Map<number | string, CodexClientRequestAttempt>();
  private readonly serverRequests = new CodexServerRequests((response) => {
    if (this.scopedNativeAcquisition) {
      try {
        this.assertScopedNativeAuthority();
      } catch {
        // Retirement already rejected all pending requests; no late server reply.
        return;
      }
    }
    this.writeMessage(response);
  });
  private readonly notificationDispatch = new CodexAppServerNotifications();
  private readonly closeHandlers = new Set<(client: CodexAppServerClient) => void>();
  private nextId = 1;
  private initialized = false;
  private readonly initializeDiagnostics = createCodexInitializeDiagnostics();
  private initializeObservation: ReturnType<typeof this.initializeDiagnostics.begin> | undefined;
  private modelCatalogRevision = 0;
  private closed = false;
  private transportExited = false;
  private nativeExecutionObserved = false;
  private closeError: Error | undefined;
  private runtimeIdentity: CodexAppServerRuntimeIdentity | undefined;
  private stderrTail = "";
  private readonly privateTransportSecrets = new Set<string>();
  private privateStderrPending = "";
  // Set only for the dedicated external-auth client; ordinary clients are unchanged.
  private scopedExternalAuthAuthority?: () => void;
  private scopedNativeAcquisition?: CodexScopedNativeSnapshot["nativeAccess"];
  private scopedNativeRoute?: string;

  /** Only the exclusive, scope-reserved managed acquisition binds this client. */
  bindScopedNativeAcquisition(access: CodexScopedNativeSnapshot["nativeAccess"]): void {
    if (this.scopedNativeAcquisition || this.initialized || this.closed) {
      throw this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
    }
    access.assertCurrent();
    this.scopedNativeAcquisition = access;
  }

  isScopedNativeAcquisition(access: CodexScopedNativeSnapshot["nativeAccess"]): boolean {
    return !this.closed && this.scopedNativeAcquisition === access;
  }

  assertScopedNativeAuthority(): void {
    if (!this.scopedNativeAcquisition) {
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    try {
      this.scopedNativeAcquisition.assertCurrent();
      if (this.closed) {
        throw this.closeError;
      }
    } catch (error) {
      throw this.retireScopedExternalAuth(error);
    }
  }

  denyScopedNativeInference(): never {
    throw this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
  }

  bindScopedNativeInferenceRoute(url: string): void {
    this.assertScopedNativeAuthority();
    const parsed = new URL(url);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      (this.scopedNativeRoute && this.scopedNativeRoute !== url)
    ) {
      throw this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
    }
    this.scopedNativeRoute = url;
  }

  private rejectScopedNativeEcho(value: string): boolean {
    if (!this.scopedNativeAcquisition) {
      return false;
    }
    try {
      this.assertScopedNativeAuthority();
      if (!this.scopedNativeAcquisition.containsAccess(value)) {
        return false;
      }
      reportScopedOAuthBoundary("ipc-echo", "unusable");
    } catch {
      // Authority loss is terminal even during unsolicited native output.
    }
    this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
    return true;
  }

  private constructor(child: CodexAppServerTransport) {
    this.child = child;
    const closeTransportFailure = (error: Error) => {
      if (this.scopedNativeAcquisition && !this.closed) {
        reportScopedOAuthBoundary("ipc-transport", "unusable");
      }
      this.closeWithError(error);
    };
    this.closeMessageReader = listenCodexAppServerLines(
      child.stdout,
      (line) => {
        if (this.scopedNativeAcquisition && this.rejectScopedNativeEcho(line.toString("utf8"))) {
          return;
        }
        const route =
          this.catalogWorker.continuation ??
          (this.decoder.hasPending ? undefined : readCodexCatalogDecodeRoute(line));
        if (route) {
          return this.decodeCatalogLine(line, route);
        }
        return this.handleParsedMessage(this.decoder.parse(line.toString("utf8")));
      },
      (error) => closeTransportFailure(toStringifiedError(error)),
    );
    child.stdout.on("error", (error) => closeTransportFailure(toStringifiedError(error)));
    observeCodexAppServerStderr(child.stderr, (chunk) => {
      // Scoped external auth never exports raw native stderr/diagnostics.
      if (this.scopedNativeAcquisition) {
        return "";
      }
      const text = this.redactPrivateStderr(chunk);
      this.stderrTail = appendBoundedTail(this.stderrTail, text, CODEX_APP_SERVER_STDERR_TAIL_MAX);
      return text;
    });
    child.once("error", (error) => closeTransportFailure(toStringifiedError(error)));
    child.once("exit", (code, signal) => {
      this.transportExited = true;
      closeTransportFailure(
        child.startupFailure?.error ?? buildCodexAppServerExitError(code, signal, this.stderrTail),
      );
    });
    // Guard against unhandled EPIPE / write-after-close errors on the stdin
    // stream. When the child process terminates abruptly the pipe can break
    // before the "exit" event fires, so a pending writeMessage() produces an
    // asynchronous error on stdin that would otherwise crash the gateway.
    child.stdin.on?.("error", (error) => closeTransportFailure(toStringifiedError(error)));
  }

  static async start(
    options?: Partial<CodexAppServerStartOptions>,
    assertCurrent?: () => void | Promise<void>,
  ): Promise<CodexAppServerClient> {
    const defaults = resolveCodexAppServerRuntimeOptions().start;
    const startOptions = {
      ...defaults,
      ...options,
      headers: options?.headers ?? defaults.headers,
    };
    if (startOptions.transport === "stdio" && startOptions.commandSource === "managed") {
      throw new Error("Managed Codex app-server start options must be resolved before spawn.");
    }
    if (startOptions.transport === "websocket" || startOptions.transport === "unix") {
      await assertCurrent?.();
      return new CodexAppServerClient(createWebSocketTransport(startOptions));
    }
    // The spawn callback runs synchronously before registration; initialization
    // stays blocked until registration finishes, without losing startup errors.
    let client!: CodexAppServerClient;
    try {
      await createStdioTransport(startOptions, process.env, assertCurrent, (child) => {
        client = new CodexAppServerClient(child);
      });
      return client;
    } catch (error) {
      await assertCurrent?.();
      if (client?.transportExited && hasCodexAppServerNaturalExit(client.child)) {
        throw (
          client.child.startupFailure?.error ??
          buildCodexAppServerExitError(
            client.child.exitCode,
            client.child.signalCode,
            client.stderrTail,
          )
        );
      }
      // Cleanup must not turn a live-child registration refusal into
      // a retryable exit. Keep the refusal and its bounded, redacted diagnostics.
      const stderr = client?.getStderrDiagnostic();
      throw stderr
        ? new Error(`${coerceErrorMessage(error)}; stderr=${JSON.stringify(stderr)}`, {
            cause: error,
          })
        : error;
    }
  }

  static fromTransportForTests(child: CodexAppServerTransport): CodexAppServerClient {
    return new CodexAppServerClient(child);
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const observation = this.initializeDiagnostics.begin();
    this.initializeObservation = observation;
    let succeeded = false;
    try {
      // The handshake identifies the exact app-server process we will keep using,
      // which matters when callers override the binary or app-server args.
      const response = await this.request(
        "initialize",
        buildCodexAppServerInitializeParams(),
      ).catch(async (error: unknown) => {
        if (this.closed && this.child.startupFailure) {
          await closeCodexAppServerTransportAndWait(this.child, { drainStdio: true });
          throw this.child.startupFailure.error ?? error;
        }
        throw error;
      });
      this.child.startupFailure?.complete();
      observation.boundary("version-validation");
      const serverVersion = assertSupportedCodexAppServerVersion(response);
      this.runtimeIdentity = buildCodexAppServerRuntimeIdentity(response, serverVersion);
      observation.boundary("initialized-notification");
      this.notify("initialized");
      this.initialized = true;
      observation.boundary("ready");
      succeeded = true;
    } finally {
      observation.finish(succeeded);
    }
  }

  getInitializeDiagnostic(beforeClientClose = false) {
    return this.initializeDiagnostics.snapshot(this.closed, beforeClientClose);
  }

  /** Outstanding methods across this physical client, including peer turns; never arguments. */
  getPendingRequestMethods(): string[] {
    return [...new Set([...this.pending.values()].map(({ method }) => method))].toSorted();
  }

  getServerVersion(): string | undefined {
    return this.runtimeIdentity?.serverVersion;
  }

  getRuntimeIdentity(): CodexAppServerRuntimeIdentity | undefined {
    return this.runtimeIdentity ? { ...this.runtimeIdentity } : undefined;
  }

  /** Returns a bounded, redacted stderr diagnostic from the app-server process. */
  getStderrDiagnostic(): string | undefined {
    return redactCodexAppServerLinePreview(this.stderrTail) || undefined;
  }

  /** Returns the terminal transport error that closed this physical client. */
  getCloseError(): Error | undefined {
    return this.closeError;
  }

  /** Stable generation id for this exact physical client instance. */
  getInstanceId(): string {
    return this.instanceId;
  }

  /** Account/config observations become stale before a mutation can enter the wire. */
  getModelCatalogRevision(): number {
    return this.modelCatalogRevision;
  }

  /** Returns the local transport PID for scoped child-process cleanup, when available. */
  getTransportPid(): number | undefined {
    return this.child.pid;
  }

  getRegisteredTransportIdentity() {
    return getCodexAppServerRegisteredTransportIdentity(this.child);
  }

  request<M extends CodexAppServerRequestMethod>(
    method: M,
    params: CodexAppServerRequestParams<M>,
    options?: RequestOptions,
  ): Promise<CodexAppServerRequestResult<M>>;
  request<T = JsonValue | undefined>(
    method: string,
    params?: unknown,
    options?: RequestOptions,
  ): Promise<T>;
  request<T = JsonValue | undefined>(
    method: string,
    params?: unknown,
    optionsInput?: RequestOptions,
  ): Promise<T> {
    const options = optionsInput ?? {};
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("codex app-server client is closed"));
    }
    if (options.signal?.aborted) {
      if (this.scopedNativeAcquisition) {
        return Promise.reject(
          this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect")),
        );
      }
      return Promise.reject(
        new CodexAppServerLocalRequestCancellationError(
          method,
          "aborted",
          false,
          options.signal?.reason,
        ),
      );
    }
    if (this.scopedExternalAuthAuthority) {
      return this.requestScopedEffect<T>(method, params, options);
    }
    if (this.scopedNativeAcquisition) {
      if (method !== "initialize") {
        return Promise.reject(
          this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect")),
        );
      }
      return this.requestScopedEffect<T>(method, params, options);
    }
    return this.requestWithOverloadRetry<T>(method, params, options);
  }

  /**
   * Single external-auth attempt. The builder owns no prepared bearer snapshot:
   * it runs only inside the admitted synchronous writer. Once entered this
   * physical client cannot relogin, retry or return to ordinary auth.
   * The scope owner must still join physical process cleanup at scope exit.
   */
  async requestScopedExternalAuth(
    buildParams: () => Extract<CodexLoginAccountParams, { type: "chatgptAuthTokens" }>,
    options: Pick<RequestOptions, "timeoutMs" | "signal" | "withCurrent"> & {
      assertCurrent: () => void;
    },
  ): Promise<void> {
    if (this.scopedExternalAuthAuthority) {
      throw this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
    }
    this.scopedExternalAuthAuthority = options.assertCurrent;
    try {
      await this.requestOnce("account/login/start", undefined, options, 1, undefined, () => {
        try {
          return buildParams();
        } catch (error) {
          throw error instanceof ScopedOAuthDelegationError
            ? error
            : new ScopedOAuthDelegationError("unusable", "ipc-effect");
        }
      });
      this.assertScopedExternalAuthCurrent();
    } catch (error) {
      throw this.retireScopedExternalAuth(error);
    }
  }

  private retireScopedExternalAuth(error: unknown): ScopedOAuthDelegationError {
    const cause = error instanceof Error ? error.cause : undefined;
    // Never propagate a server error or transport diagnostic that may echo material.
    const denied =
      error instanceof ScopedOAuthDelegationError
        ? error
        : cause instanceof ScopedOAuthDelegationError
          ? cause
          : new ScopedOAuthDelegationError("unusable", "ipc-effect");
    this.closeWithError(denied);
    return denied;
  }

  private assertScopedExternalAuthCurrent(): void {
    try {
      this.scopedNativeAcquisition?.assertCurrent();
      this.scopedExternalAuthAuthority?.();
    } catch (error) {
      throw this.retireScopedExternalAuth(error);
    }
  }

  private async requestScopedEffect<T>(
    method: string,
    params: unknown,
    options: RequestOptions,
  ): Promise<T> {
    const boundary = scopedNativeEffectBoundary(method);
    try {
      if (method === "account/login/start" || method === "account/logout") {
        if (this.scopedNativeAcquisition) {
          reportScopedOAuthBoundary("ipc-policy-account", "unusable");
        }
        throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
      }
      this.assertScopedExternalAuthCurrent();
      if (this.scopedNativeAcquisition) {
        this.assertScopedNativeRequestRoute(method, params);
      }
      const result = await this.requestOnce<T>(
        method,
        params,
        {
          ...options,
          assertCurrent: () => {
            options.assertCurrent?.();
            this.assertScopedExternalAuthCurrent();
            if (this.scopedNativeAcquisition) {
              this.assertScopedNativeRequestRoute(method, params);
            }
          },
        },
        1,
      );
      this.assertScopedExternalAuthCurrent();
      if (this.scopedNativeAcquisition) {
        reportScopedOAuthBoundary(boundary, "passed");
      }
      return result;
    } catch (error) {
      if (this.scopedNativeAcquisition) {
        reportScopedOAuthBoundary(boundary, "unusable");
        if (error instanceof CodexAppServerRpcError) {
          reportScopedOAuthBoundary("ipc-rpc-rejected", "unusable");
        } else if (!(error instanceof ScopedOAuthDelegationError) && !this.closed) {
          reportScopedOAuthBoundary("ipc-local-rejected", "unusable");
        }
      }
      throw this.retireScopedExternalAuth(error);
    }
  }

  private assertScopedNativeRequestRoute(method: string, params: unknown): void {
    const value = isJsonObject(params) ? params : {};
    if (method === "config/value/write" || method === "config/batchWrite") {
      reportScopedOAuthBoundary("ipc-policy-config-write", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    if (
      (method === "account/read" && value.refreshToken === true) ||
      (method.startsWith("account/") &&
        method !== "account/read" &&
        method !== "account/rateLimits/read")
    ) {
      reportScopedOAuthBoundary("ipc-policy-account", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    if (value.modelProvider != null && value.modelProvider !== "openai") {
      reportScopedOAuthBoundary("ipc-policy-provider", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    const config = isJsonObject(value.config) ? value.config : {};
    if (
      (config.model_provider != null && config.model_provider !== "openai") ||
      (config.model_providers != null &&
        (!isJsonObject(config.model_providers) ||
          Object.keys(config.model_providers).length > 0)) ||
      (config.chatgpt_base_url != null &&
        (typeof config.chatgpt_base_url !== "string" ||
          config.chatgpt_base_url.replace(/\/+$/u, "") !== "https://chatgpt.com/backend-api")) ||
      (config.openai_base_url != null && config.openai_base_url !== this.scopedNativeRoute) ||
      Object.keys(config).some((key) => key.startsWith("model_providers.")) ||
      config["features.respect_system_proxy"] === true ||
      config["features.responses_websockets"] === true ||
      (isJsonObject(config.features) &&
        (config.features.respect_system_proxy === true ||
          config.features.responses_websockets === true))
    ) {
      reportScopedOAuthBoundary("ipc-policy-config", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    if (
      ["thread/start", "thread/resume", "thread/fork"].includes(method) &&
      (!this.scopedNativeRoute || config.openai_base_url !== this.scopedNativeRoute)
    ) {
      reportScopedOAuthBoundary("ipc-policy-thread-route", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    if (method.startsWith("turn/") && !this.scopedNativeRoute) {
      reportScopedOAuthBoundary("ipc-policy-turn-route", "unusable");
      throw new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
  }

  private async requestWithOverloadRetry<T>(
    method: string,
    params: unknown,
    options: RequestOptions,
  ): Promise<T> {
    const deadline =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? performance.now() + options.timeoutMs
        : undefined;
    for (let retry = 0; ; retry += 1) {
      const remainingTimeoutMs = remainingCodexRequestTime(method, options.signal, deadline);
      try {
        return await this.requestOnce<T>(
          method,
          params,
          {
            ...options,
            ...(remainingTimeoutMs !== undefined ? { timeoutMs: remainingTimeoutMs } : {}),
          },
          retry + 1,
          deadline,
        );
      } catch (error) {
        // Codex emits -32001 only when ingress rejects a request before enqueue,
        // so retrying mutating methods cannot duplicate server-side work.
        if (
          !isCodexAppServerOverloadError(error) ||
          retry >= CODEX_APP_SERVER_OVERLOAD_MAX_RETRIES
        ) {
          throw error;
        }
        const backoffMs = Math.round(
          CODEX_APP_SERVER_OVERLOAD_RETRY_BASE_MS * 2 ** retry * (0.75 + Math.random() * 0.5),
        );
        await this.waitForOverloadRetry(method, backoffMs, deadline, options.signal);
      }
    }
  }

  private async waitForOverloadRetry(
    method: string,
    backoffMs: number,
    deadline: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const remainingMs = remainingCodexRequestTime(method, signal, deadline);
    const delayMs = remainingMs === undefined ? backoffMs : Math.min(backoffMs, remainingMs);
    try {
      await sleepWithAbort(delayMs, signal, { ref: false });
    } catch (error) {
      remainingCodexRequestTime(method, signal);
      throw error;
    }
  }

  private requestOnce<T>(
    method: string,
    params: unknown,
    options: RequestOptions,
    overloadAttemptOrdinal: number,
    deadline?: number,
    buildParamsAtWrite?: () => JsonValue,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error("codex app-server client is closed"));
    }
    const id = codexCatalogRequestId(method, params, this.nextId++, options.catalogPreview);
    if (
      method === "account/login/start" ||
      method === "account/logout" ||
      method === "config/value/write" ||
      method === "config/batchWrite"
    ) {
      this.modelCatalogRevision += 1;
    }
    const message: RpcRequest = { id, method, params: params as JsonValue | undefined };
    const initialize =
      method === "initialize"
        ? this.initializeObservation?.attempt(overloadAttemptOrdinal)
        : undefined;
    const attempt: CodexClientRequestAttempt = createCodexRequestAttempt({
      method,
      observe: initialize?.observe,
      ...(method === "thread/list"
        ? { diagnosticIdentity: { clientInstanceId: this.instanceId, rpcId: id } }
        : {}),
      onIngressRejected: options.onIngressRejected,
      onSettled: () => {
        if (this.pending.get(id) === attempt) {
          this.pending.delete(id);
        }
      },
      cancellationError: (reason, written, cause) =>
        new CodexAppServerLocalRequestCancellationError(method, reason, written, cause),
      localError: (error, written) =>
        written &&
        !isCodexAppServerIndeterminateRequestCancellationError(error) &&
        !isCodexAppServerIndeterminateTransportError(error)
          ? new CodexAppServerIndeterminateTransportError(method, error)
          : error,
    });
    this.pending.set(id, attempt);
    if (options.catalogPreview) {
      attempt.catalogProjection = {
        preview: options.catalogPreviewCache,
        remainingRows: options.catalogRows,
      };
    }
    // Stateful ownership assertions remain pre-write checks.
    const result = attempt.wait<T>({
      ...options,
      overloadAttemptOrdinal,
    });
    dispatchCodexRequestAttempt(
      attempt,
      options,
      () => {
        if (this.closed) {
          throw this.closeError ?? new Error("codex app-server client is closed");
        }
        remainingCodexRequestTime(method, options.signal, deadline);
      },
      () => {
        this.writeMessage(
          buildParamsAtWrite ? { ...message, params: buildParamsAtWrite() } : message,
          (error) => attempt.failLocal(error),
          () => {
            attempt.markWritten();
            if (this.scopedNativeAcquisition) {
              if (method === "thread/start") {
                reportScopedOAuthBoundary("ipc-thread-start-write", "passed");
              } else if (method === "turn/start") {
                reportScopedOAuthBoundary("ipc-turn-start-write", "passed");
              }
            }
          },
          initialize?.writeResult,
        );
      },
    );
    return result;
  }

  notify(method: string, params?: JsonValue): void {
    this.assertScopedExternalAuthCurrent();
    this.writeMessage({ method, params });
  }

  addRequestHandler(handler: CodexServerRequestHandler): () => void {
    this.serverRequests.handlers.add(handler);
    return () => this.serverRequests.handlers.delete(handler);
  }

  addNotificationHandler(handler: CodexServerNotificationHandler): () => void {
    return this.notificationDispatch.addHandler(handler);
  }

  addCloseHandler(handler: (client: CodexAppServerClient) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Registers a handler for physical transport exit and returns its disposer. */
  addTransportExitHandler(handler: (client: CodexAppServerClient) => void): () => void {
    if (this.transportExited) {
      handler(this);
      return () => undefined;
    }
    const onExit = () => handler(this);
    this.child.once("exit", onExit);
    return () => this.child.off?.("exit", onExit);
  }

  close(): void {
    this.closeWithError(new Error("codex app-server client is closed"));
  }

  async closeAndWait(options?: {
    exitTimeoutMs?: number;
    forceKillDelayMs?: number;
  }): Promise<CodexAppServerCloseResult> {
    this.markClosed(new Error("codex app-server client is closed"));
    const [result] = await Promise.all([
      closeCodexAppServerTransportAndWait(this.child, {
        ...options,
        gracefulExit:
          !this.scopedNativeAcquisition && Boolean(this.child.pid) && !this.nativeExecutionObserved,
      }),
      this.waitForCloseWork(),
    ]);
    // Codex can discard terminal handles before OS cleanup. Later ancestry
    // containment cannot discharge a command whose descendants already reparented.
    if (this.nativeExecutionObserved) {
      return { ...result, cleanup: "uncertain" };
    }
    if (result.cleanup === "terminated") {
      embeddedAgentLog.warn("Codex app-server required forced shutdown; process cleanup confirmed");
    }
    return result;
  }

  /** Joins local settlement already started by close without changing transport policy. */
  async waitForCloseWork(): Promise<void> {
    // Refresh settlement must finish even if catalog cleanup has failed.
    await this.serverRequestsClosed;
    await this.catalogWorkerClosed;
  }

  private readonly writeMessage = createCodexAppServerMessageWriter({
    getTransport: () => this.child,
    isClosed: () => this.closed,
    onNativeExecution: () => {
      this.nativeExecutionObserved = true;
    },
    sanitizeError: (error) =>
      this.scopedNativeAcquisition
        ? new ScopedOAuthDelegationError("unusable", "ipc-effect")
        : error,
  });

  /** Protect private loopback route capabilities before native diagnostics can mention them. */
  protectPrivateTransportSecret(secret: string): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret) || this.privateTransportSecrets.size >= 8) {
      if (!this.privateTransportSecrets.has(secret)) {
        throw new Error("Invalid private Codex transport capability");
      }
    }
    this.privateTransportSecrets.add(secret);
  }

  private redactPrivateStderr(chunk: string): string {
    let text = this.privateStderrPending + chunk;
    for (const secret of this.privateTransportSecrets) {
      text = text.replaceAll(secret, "[REDACTED]");
    }
    let held = 0;
    // A capability can span arbitrary pipe chunks. Retain only a possible token prefix.
    for (const secret of this.privateTransportSecrets) {
      for (let length = 1; length < secret.length; length++) {
        if (text.endsWith(secret.slice(0, length))) {
          held = Math.max(held, length);
        }
      }
    }
    this.privateStderrPending = held ? text.slice(-held) : "";
    return held ? text.slice(0, -held) : text;
  }

  private handleParsedMessage(parsed: unknown, previewStates?: (boolean | undefined)[]): void {
    if (this.closed || !parsed || typeof parsed !== "object") {
      return;
    }
    if (this.scopedNativeAcquisition && this.rejectScopedNativeEcho(JSON.stringify(parsed) ?? "")) {
      return;
    }
    const message = parsed as RpcMessage;
    if (isRpcResponse(message)) {
      this.nativeExecutionObserved =
        dispatchCodexAppServerResponse(
          message,
          this.pending,
          codexCatalogSourceForClient(this),
          previewStates,
        ) || this.nativeExecutionObserved;
      return;
    }
    if (!("method" in message)) {
      return;
    }
    if ("id" in message && message.id !== undefined) {
      if (
        (this.scopedExternalAuthAuthority || this.scopedNativeAcquisition) &&
        message.method === "account/chatgptAuthTokens/refresh"
      ) {
        // Denial alone can trigger another callback. Retire admission synchronously
        // before the ordinary refresh handler can see this request.
        const denied = new ScopedOAuthDelegationError("force-refresh", "refresh-callback");
        try {
          this.writeMessage({
            id: message.id,
            error: { code: -32603, message: denied.message },
          });
        } finally {
          this.retireScopedExternalAuth(denied);
        }
        return;
      }
      if (this.scopedNativeAcquisition) {
        try {
          this.assertScopedNativeAuthority();
        } catch {
          return;
        }
      }
      void this.serverRequests.handle({
        id: message.id,
        method: message.method,
        params: message.params,
      });
      return;
    }
    this.handleNotification({
      method: message.method,
      params: message.params,
    });
  }

  private async decodeCatalogLine(line: Buffer, route: CodexCatalogDecodeRoute): Promise<void> {
    const decoded = await this.catalogWorker.decode(line, route, this.pending);
    if (!decoded || this.closed) {
      return;
    }
    if (this.scopedNativeAcquisition && (decoded.failures.length || decoded.projectionError)) {
      reportScopedOAuthBoundary("ipc-decode", "unusable");
      this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
      return;
    }
    for (const failure of decoded.failures) {
      logCodexAppServerParseFailure(failure.value, failure.error, failure.fragmentCount);
    }
    if (decoded.projectionError) {
      this.pending.get(decoded.projectionError.id)?.reject(decoded.projectionError.error, false);
    } else if (decoded.message) {
      this.handleParsedMessage(decoded.message, decoded.previewStates);
    }
  }

  private handleNotification(notification: CodexServerNotification): void {
    const params = notification.params;
    if (
      this.scopedNativeAcquisition &&
      (notification.method === "error" ||
        (this.scopedExternalAuthAuthority &&
          notification.method === "account/updated" &&
          isJsonObject(params) &&
          params.authMode !== "chatgpt" &&
          params.authMode !== "chatgptAuthTokens") ||
        (notification.method === "turn/completed" &&
          isJsonObject(params) &&
          isJsonObject(params.turn) &&
          params.turn.error != null))
    ) {
      reportScopedOAuthBoundary(
        notification.method === "error"
          ? "ipc-native-error"
          : notification.method === "account/updated"
            ? "ipc-account-mode"
            : "ipc-turn-error",
        "unusable",
      );
      this.retireScopedExternalAuth(new ScopedOAuthDelegationError("unusable", "ipc-effect"));
      return;
    }
    if (notification.method === "serverRequest/resolved") {
      this.serverRequests.resolve(params);
    }
    if (
      notification.method === "item/commandExecution/outputDelta" ||
      notification.method === "item/commandExecution/terminalInteraction" ||
      (isJsonObject(params) &&
        ((isJsonObject(params.item) && params.item.type === "commandExecution") ||
          (isJsonObject(params.turn) &&
            Array.isArray(params.turn.items) &&
            params.turn.items.some(
              (item) => isJsonObject(item) && item.type === "commandExecution",
            ))))
    ) {
      this.nativeExecutionObserved = true;
    }
    if (notification.method === "account/updated") {
      this.modelCatalogRevision += 1;
    }
    this.notificationDispatch.dispatch(notification);
  }

  private closeWithError(error: Error): void {
    if (this.scopedNativeAcquisition && !(error instanceof ScopedOAuthDelegationError)) {
      error = new ScopedOAuthDelegationError("unusable", "ipc-effect");
    }
    if (this.markClosed(error)) {
      closeCodexAppServerTransport(this.child, {
        drainStdio: !this.initialized && this.child.startupFailure !== undefined,
        gracefulExit:
          !this.scopedNativeAcquisition &&
          !this.scopedExternalAuthAuthority &&
          Boolean(this.child.pid) &&
          !this.nativeExecutionObserved,
      });
    }
  }

  private markClosed(error: Error): boolean {
    if (this.closed) {
      return false;
    }
    this.initializeDiagnostics.closing();
    this.closed = true;
    closeCodexCatalogClientSource(this);
    this.closeError = error;
    this.closeMessageReader();
    this.decoder.clear();
    this.catalogWorkerClosed = this.catalogWorker.close(error);
    void this.catalogWorkerClosed?.catch((closeError: unknown) => {
      embeddedAgentLog.warn("codex catalog worker shutdown failed", { error: closeError });
    });
    this.serverRequestsClosed = this.serverRequests.close(error);
    for (const pending of this.pending.values()) {
      pending.close(error);
    }
    this.pending.clear();
    for (const handler of this.closeHandlers) {
      try {
        handler(this);
      } catch (closeError) {
        embeddedAgentLog.warn("codex app-server close handler failed", { error: closeError });
      }
    }
    return true;
  }
}

const CODEX_APP_SERVER_APPROVAL_REQUEST_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

export function isCodexAppServerApprovalRequest(method: string): boolean {
  return CODEX_APP_SERVER_APPROVAL_REQUEST_METHODS.has(method);
}
