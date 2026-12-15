import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import type { DelegatedIpcEndpoint, ResolvedDelegatedIpcEndpoint } from "./types.js";

const MAX_DELEGATED_IPC_FD = 32;

export function validateStdioFd(fd: number, label: string): void {
  if (!Number.isSafeInteger(fd) || fd < 3) {
    throw new Error(label + " must be a safe file descriptor greater than 2");
  }
}

export function setStdioEntry(stdio: SpawnStdioEntry[], fd: number, value: SpawnStdioEntry): void {
  validateStdioFd(fd, "stdio fd");
  while (stdio.length <= fd) {
    stdio.push("ignore");
  }
  stdio[fd] = value;
}

function validateDelegatedIpcFd(fd: number): void {
  validateStdioFd(fd, "delegated IPC fd");
  if (fd >= MAX_DELEGATED_IPC_FD) {
    throw new Error("delegated IPC fd must be a safe file descriptor below 32");
  }
}

export function reserveStdioEntryAt(stdio: SpawnStdioEntry[], fd: number): number {
  validateDelegatedIpcFd(fd);
  if (stdio[fd] !== undefined && stdio[fd] !== "ignore") {
    throw new Error("delegated IPC fd " + fd + " collides with an existing transport");
  }
  setStdioEntry(stdio, fd, "pipe");
  return fd;
}

export function reserveStdioEntry(stdio: SpawnStdioEntry[], value: SpawnStdioEntry): number {
  let fd = 3;
  while (stdio[fd] !== undefined && stdio[fd] !== "ignore") {
    fd += 1;
  }
  setStdioEntry(stdio, fd, value);
  return fd;
}
export function reserveDelegatedIpcEntries(
  stdio: SpawnStdioEntry[],
  endpoints: readonly DelegatedIpcEndpoint[] | undefined,
  inheritExisting = false,
): ResolvedDelegatedIpcEndpoint[] {
  if ((endpoints?.length ?? 0) > 1) {
    throw new Error("Only one delegated IPC endpoint is supported");
  }
  return (endpoints ?? []).map((endpoint) => {
    if (endpoint.role !== "delegated") {
      throw new Error("Unsupported delegated IPC endpoint role");
    }
    if (endpoint.direction !== "duplex") {
      throw new Error("Only duplex delegated IPC endpoints are supported");
    }
    if (inheritExisting && endpoint.fd === undefined) {
      throw new Error("Inherited delegated IPC requires a resolved fd");
    }
    let fd = endpoint.fd;
    if (fd === undefined) {
      fd = 3;
      while (fd < MAX_DELEGATED_IPC_FD && stdio[fd] !== undefined && stdio[fd] !== "ignore") {
        fd += 1;
      }
    }
    validateDelegatedIpcFd(fd);
    if (stdio[fd] !== undefined && stdio[fd] !== "ignore") {
      throw new Error("delegated IPC fd " + fd + " collides with an existing transport");
    }
    setStdioEntry(stdio, fd, inheritExisting ? fd : "pipe");
    return { role: "delegated", direction: "duplex", fd };
  });
}

/** Validate physical inherited descriptor identity before mapping it at either hop. */
export function validateInheritedDelegatedIpc(
  endpoints: readonly DelegatedIpcEndpoint[] | undefined,
  occupiedFds: readonly (number | undefined)[],
): void {
  if (!endpoints?.length) {
    return;
  }
  // The scratch table is bounded by the delegated fd limit, not by lineage fds.
  const stdio: SpawnStdioEntry[] = ["ignore", "ignore", "ignore"];
  for (const fd of occupiedFds) {
    if (fd !== undefined && fd >= 3 && fd < MAX_DELEGATED_IPC_FD) {
      setStdioEntry(stdio, fd, fd);
    }
  }
  reserveDelegatedIpcEntries(stdio, endpoints, true);
}
