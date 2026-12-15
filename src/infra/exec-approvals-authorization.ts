import type { ExecAuthorizationCommitInput } from "./exec-approvals-contracts.js";
import { commitExecAuthorizations } from "./exec-approvals-store.js";
import { assertStrictLaunchDescriptor } from "../agents/bash-tools.exec-strict-launch.js";

export type { ExecApprovalUsageAuthorization } from "./exec-approvals-contracts.js";

export async function commitExecAuthorizationLocked(
  input: ExecAuthorizationCommitInput,
): Promise<() => void> {
  if (input.authorization.strictLaunch) {
    assertStrictLaunchDescriptor(input.authorization.strictLaunch);
  }
  return commitExecAuthorizations(input);
}
