/**
 * Delegated IPC has no process-group fallback in production. Source-level
 * transport fixtures may mock this assertion, but callers cannot opt out.
 */
export function assertDelegatedNativeCustody(retainNativeCustody: boolean): void {
  if (!retainNativeCustody) {
    throw new Error("Delegated IPC requires retained Linux native custody");
  }
}
