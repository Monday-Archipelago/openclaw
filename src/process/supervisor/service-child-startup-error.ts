import { serializeBrokerError, type BrokerError } from "../spawn-broker/protocol.js";

type RetirementFailures = {
  delegated?: Error;
  lineage?: Error;
};

export type ServiceChildStartupErrorDetails = BrokerError & {
  primaryError?: BrokerError;
  retirementErrors?: {
    delegated?: BrokerError;
    lineage?: BrokerError;
  };
};

function boundedText(value: string | undefined, limit: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return value.length <= limit ? value : value.slice(0, limit - 1) + "…";
}

function boundedError(error: Error): BrokerError {
  const detail = serializeBrokerError(error);
  return {
    message: boundedText(detail.message, 2048) ?? "Unknown error",
    code: boundedText(detail.code, 128),
    errno: typeof detail.errno === "number" && Number.isFinite(detail.errno)
      ? detail.errno
      : undefined,
    syscall: boundedText(detail.syscall, 128),
    path: boundedText(detail.path, 4096),
  };
}

/**
 * Startup failures may also fail to retire two owned descriptor roles.
 * Preserve their individual errno metadata without serializing arbitrary
 * AggregateError/cause graphs or changing the ordinary broker error contract.
 */
export function serializeServiceChildStartupError(
  primary: Error,
  failures: RetirementFailures,
): ServiceChildStartupErrorDetails {
  if (!failures.delegated && !failures.lineage) {
    return serializeBrokerError(primary);
  }

  const primaryError = boundedError(primary);
  const retirementErrors = {
    ...(failures.delegated && { delegated: boundedError(failures.delegated) }),
    ...(failures.lineage && { lineage: boundedError(failures.lineage) }),
  };
  const messages = [primaryError.message];
  if (retirementErrors.delegated) {
    messages.push("delegated fd retirement: " + retirementErrors.delegated.message);
  }
  if (retirementErrors.lineage) {
    messages.push("lineage fd retirement: " + retirementErrors.lineage.message);
  }
  return {
    ...primaryError,
    message: messages.join("; "),
    primaryError,
    retirementErrors,
  };
}
