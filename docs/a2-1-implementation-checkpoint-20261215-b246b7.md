# A2.1 implementation checkpoint — 2026-12-15

## Revision

Clean worktree based on `e40ad30ed5b28e4ceb96d36ab603485709bc9dd0` / `archipelago/a1-chat-corrections`.
Implementation commit: `b246b7cec7a23d1858c60c595598168da54cef2a`.

## Implemented bounded slice

- Added a host-local, frozen `StrictLaunchDescriptor` and non-serializable provenance capability.
- Bound executable/entrypoint, ordered argv, cwd, effective env snapshot, session/run/owner scope, owner profile/model, gateway-local placement, foreground required-all lifetime, deadline, and custody.
- Added exact binding/expiry checks and wired the descriptor through approval registration and committed authorization.
- Strict mode rejects bypass, PTY, durable, unsupported placement, and legacy standing-grant consumption. Ordinary exec has no strict descriptor and is unchanged.
- Added synthetic unit coverage for immutability, exact match, drift, expiry, forged capability, and untrusted paths.

## Verification

- `git diff --check`: passed.
- Prettier/Vitest/TypeScript were not runnable: this clean checkout has no `node_modules` toolchain and `pnpm` is unavailable.
- No native A1/A2 transport proof was run in this phase.

## Explicit remaining boundary

The strict descriptor is now carried into existing approval authority, but direct structured payload argv construction, final `runExecProcess` structured spawn, required-all async followup custody, and A1 endpoint delivery remain unimplemented and must be added/qualified before A2.1 acceptance. Do not claim a positive native or end-to-end strict launch from this checkpoint.

## Next step

Parent independently reviews exact diff and either coordinates the next bounded integration patch or records the concrete runtime/schema blocker. A2.2/B/C, credentials, inference, production, merge, and release remain out of scope.
