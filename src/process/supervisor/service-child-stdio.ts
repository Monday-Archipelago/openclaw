import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import type { DelegatedIpcEndpoint, ResolvedDelegatedIpcEndpoint } from "./types.js";

const MAX_DELEGATED_IPC_FD = 32;

export function validateStdioFd(fd: number, label: string): void {
  if (!Number.isSafeInteger(fd) || fd < 3 || fd >= MAX_DELEGATED_IPC_FD) {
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

export function reserveStdioEntryAt(stdio: SpawnStdioEntry[], fd: number): number {
  validateStdioFd(fd, "delegated IPC fd");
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
  const seen = new Set<number>();
  return (endpoints ?? []).map((endpoint) => {
    if (endpoint.role !== "delegated") {
      throw new Error("Unsupported delegated IPC endpoint role");
    }
    if (endpoint.direction !== "duplex") {
      throw new Error("Only duplex delegated IPC endpoints are supported");
    }
    if (
      inheritExisting &&
      endpoint.fd !== undefined &&
      stdio[endpoint.fd] !== undefined &&
      stdio[endpoint.fd] !== "ignore"
    ) {
      throw new Error("delegated IPC fd " + endpoint.fd + " collides with an existing transport");
    }
    const fd =
      endpoint.fd === undefined
        ? reserveStdioEntry(stdio, "pipe")
        : inheritExisting
          ? (validateStdioFd(endpoint.fd, "delegated IPC fd"),
            setStdioEntry(stdio, endpoint.fd, endpoint.fd),
            endpoint.fd)
          : reserveStdioEntryAt(stdio, endpoint.fd);
    if (seen.has(fd)) {
      throw new Error("Duplicate delegated IPC endpoint fd " + fd);
    }
    seen.add(fd);
    return { ...endpoint, fd };
  });
}
