import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  captureDiagnosticToolExecutionAwaiting,
  recordDiagnosticToolExecutionDeadline,
} from "../infra/diagnostic-tool-execution-liveness.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import {
  resolveExecApprovalAllowedDecisions,
  type ExecApprovalDecision,
} from "../infra/exec-approvals.js";
import {
  execRequestAbortSignal,
  retainExecRequestProcess,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import { findPathKey, mergePathPrepend } from "../infra/path-prepend.js";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../process/gateway-work-admission.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context-state.js";
import { withChildProcessOperation } from "../process/spawn-diagnostics.js";
import type { SpawnInitiation } from "../process/spawn-initiation.js";
import { getProcessSupervisor, type ManagedRun } from "../process/supervisor/index.js";
import type { SpawnInput, TerminationReason } from "../process/supervisor/types.js";
import type {
  SecretEgressProcessGrant,
  SecretEgressSentinelBinding,
} from "../secrets/egress-proxy/proxy-server.js";
import { registerSecretEgressProxyProcess } from "../secrets/egress-proxy/registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { formatFencedCodeBlock } from "../shared/markdown-code.js";
import {
  normalizeDeliveryContext,
  type DeliveryContext,
} from "../utils/delivery-context.shared.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import { createProcessSessionId } from "./bash-process-id.js";
import type { ProcessSession } from "./bash-process-registry.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  markCancellationRequested,
  resolveProcessCleanupMs,
  waitForExecSession,
} from "./bash-process-registry.js";
import { settleHostExecDescendants } from "./bash-tools.exec-descendants.js";
import { emitExecProcessCompleted } from "./bash-tools.exec-diagnostics.js";
import { prepareHostExecSpawn, resolveExecLaunchEnv } from "./bash-tools.exec-host-spawn.js";
import { createExecLaunchLifecycle } from "./bash-tools.exec-launch.js";
import {
  armExecStallNotice,
  maybeNotifyOnExit,
  prepareExecExitNotification,
} from "./bash-tools.exec-notify.js";
import {
  buildExecExitOutcome,
  buildExecRuntimeErrorOutcome,
  buildStoppedRunExit,
  EXEC_OUTPUT_FILE_MAX_BYTES,
  joinExecFailureOutput,
  type ExecProcessOutcome,
  renderExecUpdateText,
} from "./bash-tools.exec-output.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { settleExecProcessExit } from "./bash-tools.exec-settlement.js";
import {
  assertStrictLaunchCapability,
  assertStrictLaunchInputs,
  assertStrictLaunchMatches,
  consumeStrictLaunchCapability,
  type StrictLaunchCapability,
} from "./bash-tools.exec-strict-launch.js";
import type { DurableExecOptions } from "./bash-tools.exec-types.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import { chunkString, clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import type { ExecApprovalTransport } from "./exec-approval-transport.js";
import { captureAgentCleanupScope, recordAgentCleanupFailure } from "./run-cleanup-timeout.js";
import { isAgentRunRestartAbortReason } from "./run-termination.js";
import type { AgentToolResult } from "./runtime/index.js";
import { openPrivateTempFileStream, type SpillOwner } from "./sessions/tools/private-temp-file.js";
import { createStreamingBinaryOutputSanitizer } from "./shell-utils.js";
import {
  getGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
export { applyPathPrepend, normalizePathPrepend } from "../infra/path-prepend.js";

function resolveExecTimeoutMs(timeoutSec: number | null | undefined): number | undefined {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    return undefined;
  }
  return resolveSafeTimeoutDelayMs(timeoutSec * 1000);
}

export const DEFAULT_MAX_OUTPUT = clampWithDefault(
  readEnvInt("OPENCLAW_BASH_MAX_OUTPUT_CHARS", "PI_BASH_MAX_OUTPUT_CHARS"),
  200_000,
  1_000,
  200_000,
);
export const DEFAULT_PENDING_MAX_OUTPUT = clampWithDefault(
  readEnvInt("OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS"),
  30_000,
  1_000,
  200_000,
);
export const DEFAULT_PATH =
  process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DEFAULT_APPROVAL_RUNNING_NOTICE_MS = 10_000;
const APPROVAL_SLUG_LENGTH = 8;

export type ExecProcessHandle = {
  session: ProcessSession;
  startedAt: number;
  pid?: number;
  delegatedIpc?: ManagedRun["delegatedIpc"];
  promise: Promise<ExecProcessOutcome>;
  kill: () => void;
  disableUpdates: () => void;
};

export function applyShellPath(env: Record<string, string>, shellPath?: string | null) {
  if (!shellPath) {
    return;
  }
  const entries = normalizeStringEntries(shellPath.split(path.delimiter));
  if (entries.length === 0) {
    return;
  }
  const pathKey = findPathKey(env);
  const merged = mergePathPrepend(env[pathKey], entries);
  if (merged) {
    env[pathKey] = merged;
  }
}

export function createApprovalSlug(id: string) {
  return id.slice(0, APPROVAL_SLUG_LENGTH);
}

export function buildApprovalPendingMessage(params: {
  warningText?: string;
  approvalSlug: string;
  approvalId: string;
  allowedDecisions?: readonly ExecApprovalDecision[];
  command: string;
  cwd: string | undefined;
  host: "gateway" | "node";
  nodeId?: string;
  processContinuationAvailable?: boolean;
}) {
  const commandBlock = formatFencedCodeBlock(params.command, "sh");
  const lines: string[] = [];
  const allowedDecisions = params.allowedDecisions ?? resolveExecApprovalAllowedDecisions();
  const decisionText = allowedDecisions.join("|");
  const warningText = params.warningText?.trim();
  if (warningText) {
    lines.push(warningText, "");
  }
  lines.push(`Approval required (id ${params.approvalSlug}, full ${params.approvalId}).`);
  lines.push(`Host: ${params.host}`);
  if (params.nodeId) {
    lines.push(`Node: ${params.nodeId}`);
  }
  lines.push(`CWD: ${params.cwd ?? "(node default)"}`);
  lines.push("Command:");
  lines.push(commandBlock);
  lines.push("Mode: foreground (interactive approvals available).");
  if (params.processContinuationAvailable !== false) {
    lines.push(
      allowedDecisions.includes("allow-always")
        ? "Background mode requires pre-approved policy (allow-always or ask=off)."
        : "Background mode requires an effective policy that allows pre-approval (for example ask=off).",
    );
  }
  lines.push(`Reply with: /approve ${params.approvalSlug} ${decisionText}`);
  if (!allowedDecisions.includes("allow-always")) {
    lines.push("Allow Always is unavailable for this command.");
  }
  lines.push("If the short code is ambiguous, use the full id in /approve.");
  return lines.join("\n");
}

export function resolveApprovalRunningNoticeMs(value?: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_APPROVAL_RUNNING_NOTICE_MS;
  }
  if (value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

export async function runExecProcess({
  startupSignal: initialStartupSignal,
  onUpdate: initialOnUpdate,
  beforeSpawn,
  approvalTransport,
  assertCurrent: initialAssertCurrent,
  initiateSpawn: initialInitiateSpawn,
  releaseSpawn: initialReleaseSpawn,
  onSettledBeforeNotify: initialOnSettledBeforeNotify,
  ...opts
}: {
  command: string;
  title?: string;
  spillOwner?: SpillOwner;
  durable?: DurableExecOptions;
  sessionId?: string;
  execCommand?: string;
  approvalTransport?: ExecApprovalTransport;
  workdir: string;
  env: Record<string, string>;
  secretEgressBindings?: readonly SecretEgressSentinelBinding[];
  githubProfileDir?: string;
  pathPrepend?: string[];
  sandbox?: BashSandboxConfig;
  workerMemoryBoundary?: "sandbox";
  containerWorkdir?: string | null;
  usePty: boolean;
  warnings: string[];
  maxOutput: number;
  pendingMaxOutput: number;
  cleanupMs?: number;
  notifyOnExit: boolean;
  subagentSession?: boolean;
  sessionsYieldAvailable?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  requestOwners?: readonly ExecRequestOwner[];
  scopeKey?: string;
  sessionKey?: string;
  startedByRunId?: string;
  runtimePolicySessionKey?: string;
  agentId?: string;
  eventRouting?: EventSessionRoutingPolicy;
  notifyDeliveryContext?: DeliveryContext;
  timeoutSec: number | null;
  deadlineSource?: "default" | "explicit";
  processContinuationAvailable?: boolean;
  independentService?: boolean;
  accessLossOwners?: readonly ExecRequestOwner[];
  startupSignal?: AbortSignal;
  onUpdate?: (partialResult: AgentToolResult<ExecToolDetails>) => void;
  onSettledBeforeNotify?: (outcome: ExecProcessOutcome) => void | Promise<void>;
  beforeSpawn?: () => Promise<AgentToolResult<ExecToolDetails> | undefined>;
  assertCurrent?: () => void;
  initiateSpawn?: SpawnInitiation;
  releaseSpawn?: (reason?: "retry") => void;
  strictLaunch?: StrictLaunchCapability;
}): Promise<ExecProcessHandle> {
  const processOwners = opts.requestOwners ?? opts.accessLossOwners;
  const requestSignal = execRequestAbortSignal(processOwners);
  const startupSignal =
    requestSignal && initialStartupSignal
      ? AbortSignal.any([requestSignal, initialStartupSignal])
      : (requestSignal ?? initialStartupSignal);
  startupSignal?.throwIfAborted();
  const operatorAuthority = getGatewayToolCallerIdentity()?.operatorAuthority;
  const operatorSignal = operatorAuthority?.signal;
  let releaseOperatorAuthority: (() => void) | undefined;
  const startedAt = Date.now();
  const timeoutMs = opts.strictLaunch
    ? Math.min(
        resolveExecTimeoutMs(opts.timeoutSec) ?? Number.POSITIVE_INFINITY,
        Math.max(1, opts.strictLaunch.descriptor.deadlineAtMs - Date.now()),
      )
    : resolveExecTimeoutMs(opts.timeoutSec);
  if (timeoutMs !== undefined) {
    recordDiagnosticToolExecutionDeadline(startedAt + timeoutMs);
  }
  let phase: "preparing" | "running" = "preparing";
  const deadlineSource = timeoutMs === undefined ? "none" : (opts.deadlineSource ?? "explicit");
  captureDiagnosticToolExecutionAwaiting()(() => [{ kind: "exec", phase, deadlineSource }]);
  const sessionId = createProcessSessionId();
  const execCommand = opts.execCommand ?? opts.command;
  const diagnosticTarget = opts.sandbox ? "sandbox" : "host";
  const supervisor = getProcessSupervisor();
  const broker = getSpawnBroker();
  const withCleanupScope = captureAgentCleanupScope();
  const runInProcessContext = <T>(run: () => T): T =>
    runInDetachedAsyncContext(() => runWithSpawnBroker(broker, () => withCleanupScope(run)));
  const launchAdmission = captureGatewayRootWorkAdmissionContinuationScope();
  const { context: gatewayContext, resolveGatewayContext } =
    getPluginRuntimeGatewayRequestScope() ?? {};
  const resolveNotificationContext = resolveGatewayContext ?? (() => gatewayContext);
  const shellRuntimeEnv: Record<string, string> = {
    ...opts.env,
    ...(opts.strictLaunch ? {} : { OPENCLAW_SHELL: "exec" }),
  };

  const session: ProcessSession = createProcessSession(
    withExecRequestOwners(
      {
        id: sessionId,
        command: opts.command,
        title: opts.title,
        scopeKey: opts.scopeKey,
        sessionKey: opts.sessionKey,
        startedByRunId: opts.startedByRunId,
        sandboxContainerName: opts.sandbox?.containerName,
        cleanupMs: resolveProcessCleanupMs(opts.cleanupMs),
        agentId: opts.agentId,
        eventRouting: opts.eventRouting,
        notifyDeliveryContext: normalizeDeliveryContext(opts.notifyDeliveryContext),
        notifyOnExit: opts.notifyOnExit,
        notifyOnExitEmptySuccess: opts.notifyOnExitEmptySuccess === true,
        exitNotified: false,
        startedAt,
        cwd: opts.workdir,
        maxOutputChars: opts.maxOutput,
        pendingMaxOutputChars: opts.pendingMaxOutput,
        totalOutputChars: 0,
        pendingStdoutChars: 0,
        pendingStderrChars: 0,
        pendingOutputDropped: false,
        exited: false,
        truncated: false,
        backgrounded: false,
        ...(opts.independentService ? { independentService: true as const } : {}),
        accessLossOwners: opts.accessLossOwners,
        cursorKeyMode: opts.usePty ? "unknown" : "normal",
        bracketedPasteEnabled: opts.usePty ? false : undefined,
      },
      opts.requestOwners,
    ),
  );
  withoutGatewayToolCallerIdentity(() => addSession(session));
  const settled = runInDetachedAsyncContext(() => waitForExecSession(session));
  const restartSettled =
    opts.durable && processOwners?.length
      ? runInDetachedAsyncContext(() => createDeferredCore())
      : undefined;
  if (processOwners?.length) {
    retainExecRequestProcess(processOwners, settled, restartSettled?.promise);
  }

  const notificationTarget = prepareExecExitNotification(
    session,
    opts.subagentSession === true,
    opts.sessionsYieldAvailable === true,
    opts.runtimePolicySessionKey,
  );
  if (notificationTarget) {
    await notificationTarget;
  }

  let onUpdate = initialOnUpdate && AsyncLocalStorage.bind(initialOnUpdate);
  let assertPolicyCurrent = initialAssertCurrent;
  if (approvalTransport) {
    const assertBefore = initialAssertCurrent;
    const transport = approvalTransport;
    assertPolicyCurrent = () => {
      assertBefore?.();
      transport.assertExecution({
        command: opts.command,
        execCommand,
        cwd: opts.workdir,
        env: opts.env,
        pty: opts.usePty,
      });
    };
  }
  let onSettledBeforeNotify = initialOnSettledBeforeNotify;

  const emitUpdate = () => {
    if (!onUpdate || session.backgrounded || session.exited) {
      return;
    }
    const tailText = session.tail;
    onUpdate({
      content: [
        {
          type: "text",
          text: renderExecUpdateText({
            tailText: tailText || session.aggregated,
            warnings: opts.warnings,
          }),
        },
      ],
      details: {
        status: "running",
        sessionId,
        pid: session.pid ?? undefined,
        startedAt,
        cwd: session.cwd,
        tail: tailText,
      },
    });
  };

  const sanitizeStdout = createStreamingBinaryOutputSanitizer((sequence) => {
    if (sequence === "\x1bc") {
      session.cursorKeyMode = "normal";
      if (session.bracketedPasteEnabled !== undefined) {
        session.bracketedPasteEnabled = false;
      }
    } else if (sequence === "?1h" || sequence === "?1l") {
      session.cursorKeyMode = sequence === "?1h" ? "application" : "normal";
    } else if (
      session.bracketedPasteEnabled !== undefined &&
      /^\?(?:\d+;)*2004(?:;\d+)*[hl]$/.test(sequence)
    ) {
      session.bracketedPasteEnabled = sequence.endsWith("h");
    } else if (usingPty && (sequence === "6n" || sequence === "?6n")) {
      managedRun?.stdin?.write("\x1b[1;1R");
    }
  });
  const sanitizeStderr = createStreamingBinaryOutputSanitizer();

  const handleOutput =
    (stream: "stdout" | "stderr", sanitize: (data: string) => string) => (data: string) => {
      for (const chunk of chunkString(sanitize(data))) {
        appendOutput(session, stream, chunk);
        emitUpdate();
      }
    };

  let sandboxFinalizeToken: unknown;
  let assertSandboxCurrent: (() => void) | undefined;
  let prepareSandboxCurrent: (() => Promise<void>) | undefined;
  let sandboxPrepared = false;
  let terminateSandboxProcess: (() => Promise<void>) | undefined;
  let sandboxTermination: Promise<{ error: unknown } | undefined> | undefined;
  let secretEgressGrant: SecretEgressProcessGrant | undefined;
  const beginSandboxTermination = () => {
    const terminate = terminateSandboxProcess;
    if (!terminate || sandboxTermination || session.exited) {
      return;
    }
    sandboxTermination = runInProcessContext(async () => {
      try {
        await terminate();
        return undefined;
      } catch (error) {
        return { error };
      }
    });
  };
  const finalizeSandboxExec = async (params: {
    status: "completed" | "failed";
    exitCode: number | null;
    timedOut: boolean;
  }) => {
    if (!sandboxPrepared || !opts.sandbox?.finalizeExec) {
      return;
    }
    await opts.sandbox.finalizeExec({
      ...params,
      token: sandboxFinalizeToken,
    });
  };
  const runtimeErrorOutcome = (error: unknown) =>
    buildExecRuntimeErrorOutcome({
      error,
      aggregated: session.aggregated.trim(),
      durationMs: Date.now() - startedAt,
    });
  const finalizeAndSettleSession = async (
    outcome: ExecProcessOutcome,
    stopFailure?: unknown,
  ): Promise<ExecProcessOutcome> => {
    secretEgressGrant?.revoke();
    let finalOutcome = outcome;
    session.finalizing = true;
    try {
      if (!opts.sandbox && managedRun?.waitForExtinction) {
        finalOutcome = await settleHostExecDescendants(session, managedRun, outcome, opts.warnings);
      }
      if (outcome.exitReason !== "exit") {
        beginSandboxTermination();
      }
      await sandboxTermination;
      const [artifacts] = await Promise.allSettled([
        finalizeSandboxExec({
          status: outcome.status,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
        }),
      ]);
      const termination = sandboxTermination ? await sandboxTermination : undefined;
      const errors = [
        ...(stopFailure === undefined ? [] : [stopFailure]),
        ...(termination ? [termination.error] : []),
      ];
      if (artifacts.status === "rejected") {
        errors.push(artifacts.reason);
      }
      if (errors.length > 0) {
        const message = errors.map((error) => formatErrorMessage(error)).join("\n");
        throw new AggregateError(errors, message);
      }
    } catch (error) {
      session.finalizationFailed = true;
      recordAgentCleanupFailure();
      const detail = redactToolPayloadText(formatErrorMessage(error));
      if (outcome.status === "completed") {
        finalOutcome = runtimeErrorOutcome(detail);
      } else {
        finalOutcome = {
          ...outcome,
          message: joinExecFailureOutput(outcome.message, detail),
          reason: joinExecFailureOutput(outcome.reason, detail),
        };
        const owner = opts.sessionKey ? `, agent session ${opts.sessionKey}` : "";
        logWarn(
          `exec: finalization after process failure failed (${detail}); process session ${sessionId}${owner}.`,
        );
      }
      appendOutput(session, "stderr", `\n${detail}\n`);
      finalOutcome.aggregated = session.aggregated.trim();
    } finally {
      finalOutcome = await settleExecProcessExit({
        session,
        outcome: finalOutcome,
        onSettledBeforeNotify,
        notifyOnExit: (settledSession, status) =>
          maybeNotifyOnExit(
            settledSession,
            status,
            opts.subagentSession === true,
            resolveNotificationContext,
          ),
        failureOutcome: runtimeErrorOutcome,
      });
    }
    return finalOutcome;
  };

  const prepareSpawnSpec = async () => {
    if (opts.sandbox) {
      if (!opts.sandbox.buildExecSpec) {
        throw new Error("sandbox backend does not provide buildExecSpec");
      }
      const cleanup = opts.sandbox.prepareProcessCleanup?.(shellRuntimeEnv);
      terminateSandboxProcess = cleanup?.terminate.bind(cleanup);
      const backendExecSpec = await opts.sandbox.buildExecSpec({
        command: execCommand,
        workdir: opts.containerWorkdir ?? opts.sandbox.containerWorkdir,
        env: cleanup?.env ?? shellRuntimeEnv,
        usePty: opts.usePty,
      });
      sandboxFinalizeToken = backendExecSpec.finalizeToken;
      assertSandboxCurrent = backendExecSpec.assertCurrent;
      prepareSandboxCurrent = backendExecSpec.prepareCurrent;
      sandboxPrepared = true;
      return {
        mode: "child" as const,
        argv: backendExecSpec.argv,
        env: backendExecSpec.env,
        cwd: backendExecSpec.cwd,
        stdinMode: backendExecSpec.stdinMode,
      };
    }
    if (opts.strictLaunch) {
      // A trusted strict descriptor is already the final child specification.
      // Passing it through shell-carrier preparation would add OPENCLAW_EXEC_SCRIPT
      // and replace the exact argv with a shell wrapper before binding validation.
      assertStrictLaunchInputs(opts.strictLaunch, {
        command: opts.command,
        cwd: opts.workdir,
        env: shellRuntimeEnv,
      });
      return {
        mode: "child" as const,
        argv: [...opts.strictLaunch.descriptor.argv],
        env: { ...opts.strictLaunch.descriptor.env },
        cwd: opts.strictLaunch.descriptor.cwd,
        stdinMode: "pipe-closed" as const,
      };
    }
    return await prepareHostExecSpawn({ ...opts, env: shellRuntimeEnv });
  };

  let durable: DurableExecOptions | undefined;
  let managedRun: ManagedRun | null = null;
  let releaseStrictScope: (() => Promise<void>) | undefined;
  let cancelReason: TerminationReason | undefined;
  const onRequestCancelled = () => {
    if (durable && isAgentRunRestartAbortReason(requestSignal?.reason)) {
      return;
    }
    session.requestCancelled = true;
    markCancellationRequested(session);
    onUpdate = undefined;
    if (managedRun) {
      managedRun.cancel("manual-cancel");
    } else {
      supervisor.cancel(sessionId, "manual-cancel");
    }
    beginSandboxTermination();
  };
  requestSignal?.addEventListener("abort", onRequestCancelled, { once: true });
  if (requestSignal?.aborted) {
    onRequestCancelled();
  }
  const launchLifecycle = createExecLaunchLifecycle(initialInitiateSpawn, initialReleaseSpawn);
  const onOperatorRevoked = () => managedRun?.cancel("manual-cancel");
  const releaseExecutionContext = () => {
    onSettledBeforeNotify = undefined;
    operatorSignal?.removeEventListener("abort", onOperatorRevoked);
    releaseOperatorAuthority?.();
    releaseOperatorAuthority = undefined;
    requestSignal?.removeEventListener("abort", onRequestCancelled);
  };
  let usingPty = opts.usePty && !opts.sandbox;
  const emitCompleted = (outcome: ExecProcessOutcome) =>
    emitExecProcessCompleted({
      command: opts.command,
      mode: usingPty ? "pty" : "child",
      outcome,
      sessionKey: opts.sessionKey,
      target: diagnosticTarget,
    });
  const spawn = async (input: SpawnInput) => {
    const assertHostPolicyCurrent = () => assertPolicyCurrent?.();
    const assertCurrent = () => {
      startupSignal?.throwIfAborted();
      operatorSignal?.throwIfAborted();
      assertSandboxCurrent?.();
    };
    assertCurrent();
    assertHostPolicyCurrent();
    const grant = opts.secretEgressBindings
      ? await registerSecretEgressProxyProcess(opts.secretEgressBindings)
      : undefined;
    secretEgressGrant = grant;
    const run = async () => {
      if (durable) {
        const { startDurableExecProcess } = await import("./bash-process-durable.js");
        return await startDurableExecProcess(
          session,
          {
            ...input,
            env: resolveExecLaunchEnv(input.env, false),
            assertCurrent,
            beforeSpawn: assertHostPolicyCurrent,
            initiateSpawn: launchLifecycle.wrap(assertCurrent, assertHostPolicyCurrent),
          },
          durable,
          opts.spillOwner,
        );
      }
      return await withChildProcessOperation("agent.exec", () =>
        supervisor.spawn({
          ...input,
          env: resolveExecLaunchEnv(input.env, Boolean(opts.sandbox), grant?.env),
          onCancel: (reason) => {
            cancelReason ??= reason;
            beginSandboxTermination();
            grant?.revoke();
          },
          assertCurrent,
          ...(input.mode === "child" && prepareSandboxCurrent
            ? { prepareTargetSpawn: async () => prepareSandboxCurrent?.() }
            : {}),
          beforeSpawn: assertHostPolicyCurrent,
          initiateSpawn: launchLifecycle.wrap(assertCurrent, assertHostPolicyCurrent),
        }),
      );
    };
    try {
      return await runInProcessContext(() => (launchAdmission ? launchAdmission.run(run) : run()));
    } catch (error) {
      grant?.revoke();
      throw error;
    }
  };

  try {
    releaseOperatorAuthority = operatorAuthority?.retain?.();
    if (opts.durable) {
      const { canStartDurableExecProcess } = await import("./bash-process-durable.js");
      durable = (await canStartDurableExecProcess(session, shellRuntimeEnv))
        ? opts.durable
        : undefined;
    }
    if (!opts.sandbox && !durable) {
      session.outputFile = await runInDetachedAsyncContext(() =>
        openPrivateTempFileStream("openclaw-exec", EXEC_OUTPUT_FILE_MAX_BYTES, {
          owner: opts.spillOwner,
        }),
      );
    }
    let spawnSpec = await prepareSpawnSpec();
    if (opts.strictLaunch) {
      assertStrictLaunchCapability(opts.strictLaunch);
      if (opts.sandbox || opts.usePty || opts.durable || spawnSpec.mode !== "child") {
        throw new Error("strict launch supports only a local foreground child");
      }
      if (opts.scopeKey !== opts.strictLaunch.descriptor.ownerScope) {
        throw new Error("strict launch owner scope does not match the process scope");
      }
      if (Date.now() >= opts.strictLaunch.descriptor.deadlineAtMs) {
        throw new Error("strict launch deadline expired before initiation");
      }
      const actualCwd = spawnSpec.cwd ?? opts.workdir;
      const actualEnv = { ...spawnSpec.env } as Record<string, string>;
      assertStrictLaunchInputs(opts.strictLaunch, {
        command: opts.command,
        cwd: actualCwd,
        env: actualEnv,
      });
      const strictSpawnSpec: Extract<SpawnInput, { mode: "child" }> = {
        mode: "child",
        argv: [...spawnSpec.argv],
        env: actualEnv as NodeJS.ProcessEnv,
        cwd: actualCwd,
        stdinMode: "pipe-closed" as const,
      };
      spawnSpec = strictSpawnSpec;
      assertStrictLaunchMatches(opts.strictLaunch, {
        ...opts.strictLaunch.descriptor,
        argv: strictSpawnSpec.argv,
        cwd: strictSpawnSpec.cwd ?? opts.workdir,
        env: strictSpawnSpec.env as Record<string, string>,
      });
    }
    usingPty = spawnSpec.mode === "pty";
    let launchTimeoutMs = opts.strictLaunch
      ? Math.min(
          timeoutMs ?? Number.POSITIVE_INFINITY,
          opts.strictLaunch.descriptor.deadlineAtMs - Date.now(),
        )
      : timeoutMs;
    if (opts.strictLaunch && (!Number.isFinite(launchTimeoutMs) || launchTimeoutMs <= 0)) {
      throw new Error("strict launch deadline expired before spawn");
    }
    let spawnBase = {
      executionIntent: "agent-tool" as const,
      executionScopeKey: opts.strictLaunch
        ? opts.strictLaunch.descriptor.ownerScope
        : (opts.sessionKey ?? opts.scopeKey),
      runId: sessionId,
      ...(opts.sandbox ? { cleanupOwnership: "external" as const, exactEnv: true as const } : {}),
      scopeKey: opts.strictLaunch ? opts.strictLaunch.descriptor.ownerScope : opts.scopeKey,
      cwd: spawnSpec.cwd ?? opts.workdir,
      env: spawnSpec.env,
      ...(opts.strictLaunch ? { exactEnv: true as const } : {}),
      timeoutMs: launchTimeoutMs,
      workerMemoryBoundary: opts.workerMemoryBoundary,
      captureOutput: false,
      onStdout: handleOutput("stdout", sanitizeStdout),
      onStderr: handleOutput("stderr", sanitizeStderr),
    };
    startupSignal?.throwIfAborted();
    await launchLifecycle.prepare(beforeSpawn);
    if (opts.strictLaunch) {
      assertStrictLaunchCapability(opts.strictLaunch);
      startupSignal?.throwIfAborted();
      if (opts.scopeKey !== opts.strictLaunch.descriptor.ownerScope) {
        throw new Error("strict launch owner scope changed before spawn");
      }
      const actualCwd = spawnSpec.cwd ?? opts.workdir;
      const actualEnv = { ...spawnSpec.env } as Record<string, string>;
      assertStrictLaunchInputs(opts.strictLaunch, {
        command: opts.command,
        cwd: actualCwd,
        env: actualEnv,
      });
      assertStrictLaunchMatches(opts.strictLaunch, {
        ...opts.strictLaunch.descriptor,
        argv: [...spawnSpec.argv],
        cwd: actualCwd,
        env: actualEnv,
      });
      launchTimeoutMs = Math.min(
        timeoutMs ?? Number.POSITIVE_INFINITY,
        opts.strictLaunch.descriptor.deadlineAtMs - Date.now(),
      );
      if (!Number.isFinite(launchTimeoutMs) || launchTimeoutMs <= 0) {
        throw new Error("strict launch deadline expired after preparation");
      }
      spawnBase = { ...spawnBase, timeoutMs: launchTimeoutMs };
      consumeStrictLaunchCapability(opts.strictLaunch);
      releaseStrictScope = supervisor.acquireScopeCleanup(opts.strictLaunch.descriptor.ownerScope, {
        processTree: "required-all",
      });
    }
    if (spawnSpec.mode === "pty") {
      try {
        managedRun = await spawn({
          ...spawnBase,
          mode: "pty",
          argv: spawnSpec.argv,
        });
      } catch (err) {
        if (launchLifecycle.initiated) {
          launchLifecycle.release();
          throw err;
        }
        launchLifecycle.release("retry");
        startupSignal?.throwIfAborted();
        const warning = `Warning: PTY spawn failed (${String(err)}); retrying without PTY for \`${opts.command}\`.`;
        logWarn(
          `exec: PTY spawn failed (${String(err)}); retrying without PTY for "${opts.command}".`,
        );
        opts.warnings.push(warning);
        usingPty = false;
        session.bracketedPasteEnabled = undefined;
        await launchLifecycle.prepare(beforeSpawn);
      }
    }
    if (!managedRun) {
      managedRun = await spawn({
        ...spawnBase,
        mode: "child",
        argv: spawnSpec.argv,
        stdinMode: spawnSpec.stdinMode,
        ...(opts.sandbox || opts.strictLaunch ? {} : { releaseOnRootExit: true as const }),
        ...(opts.strictLaunch
          ? { delegatedIpc: [{ role: "delegated", direction: "duplex" as const, fd: 9 }] }
          : {}),
      });
    }
    if (durable && requestSignal?.aborted) {
      onRequestCancelled();
    }
    operatorSignal?.addEventListener("abort", onOperatorRevoked, { once: true });
    if (operatorSignal?.aborted) {
      onOperatorRevoked();
    }
  } catch (error) {
    await releaseStrictScope?.();
    releaseStrictScope = undefined;
    launchLifecycle.release();
    onUpdate = undefined;
    const outcome = await finalizeAndSettleSession(runtimeErrorOutcome(error)).finally(
      releaseExecutionContext,
    );
    emitCompleted(outcome);
    throw error;
  } finally {
    if (restartSettled) {
      if (durable) {
        restartSettled.resolve();
      } else {
        runInDetachedAsyncContext(() => void settled.then(restartSettled.resolve));
      }
    }
    launchAdmission?.release();
    launchLifecycle.dispose();
    assertPolicyCurrent = undefined;
    assertSandboxCurrent = undefined;
    prepareSandboxCurrent = undefined;
  }
  session.processActivity = managedRun.activity;
  if (session.notifySessionTarget) {
    runInProcessContext(() => armExecStallNotice(session, opts.subagentSession === true));
  }
  phase = "running";
  recordDiagnosticToolExecutionDeadline(managedRun.activity.deadlineAtMs);
  session.stdin = managedRun.stdin;
  session.pid = managedRun.pid;

  const startedRun = managedRun;
  const promise = runInProcessContext(async (): Promise<ExecProcessOutcome> => {
    try {
      let outcome: ExecProcessOutcome;
      let stopFailure: unknown;
      try {
        const exit = await startedRun.wait().catch((error: unknown) => {
          if (!cancelReason || cancelReason === "manual-cancel") {
            throw error;
          }
          stopFailure = error;
          return buildStoppedRunExit(cancelReason, Date.now() - startedAt);
        });
        outcome = buildExecExitOutcome({
          exit,
          aggregated: session.aggregated.trim(),
          durationMs: Date.now() - startedAt,
          timeoutSec: opts.timeoutSec,
          processContinuationAvailable: opts.processContinuationAvailable !== false,
        });
      } catch (error) {
        outcome = runtimeErrorOutcome(error);
      } finally {
        onUpdate = undefined;
      }
      const finalOutcome = await finalizeAndSettleSession(outcome, stopFailure);
      emitCompleted(finalOutcome);
      return finalOutcome;
    } finally {
      await releaseStrictScope?.();
      releaseStrictScope = undefined;
      releaseExecutionContext();
    }
  });

  return {
    session,
    startedAt,
    pid: session.pid ?? undefined,
    ...(managedRun?.delegatedIpc ? { delegatedIpc: managedRun.delegatedIpc } : {}),
    promise,
    kill: () => managedRun?.cancel("manual-cancel"),
    disableUpdates: () => {
      onUpdate = undefined;
    },
  };
}
