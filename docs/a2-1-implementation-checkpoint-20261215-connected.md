# A2.1 connected strict synthetic checkpoint

Date: 2026-12-15 (Europe/Moscow)
Base: `42dcc5644ee7c67b6c22daf1e34d32d518f79690`

## Implemented

- Replaced serialized `provenance` with host-local `WeakMap` identity and one-shot consumption.
- Restricted preparation to the fixed installed `scripts/tsx.mjs` entrypoint, current Node executable, and required session/run/scope ownership fields.
- Removed the unconditional strict-launch rejection from `createExecTool`.
- Rechecked strict cwd/env/session/run/scope binding at the gateway admission boundary before existing approval registration and commit.
- Connected strict launches to the existing supervisor spawn path with the fixed argv/env, `exactEnv`, one delegated duplex A1 endpoint, no `releaseOnRootExit`, and `required-all` scope cleanup.
- Applied the descriptor deadline to the physical supervisor timeout and preserved the existing final `assertCurrent`/revalidation lifecycle.
- Explicit worker approval transports are denied as an unsupported route because their wire schema cannot carry the structured binding; gateway RPC/noninteractive routes retain the existing authority path.

## Verification

- `git diff --check`: PASS.
- Formatter/type/test commands were not runnable in this checkout: `pnpm` and local `node_modules/.bin/{prettier,tsgo,vitest}` are absent. No dependency install or network fetch was performed.
- No native credential, inference, production, deployment, merge, or GitHub publication was performed.

## Remaining

Independent parent review must verify the exact connected path and available toolchain, including positive noninteractive and gateway-RPC explicit approval execution, denial/replay/final-mutation/owner-loss cases, and actual native A1 endpoint evidence. Worker transport remains explicitly denied. A2.1 is not accepted by this checkpoint.

## Repair phase delta

- Explicit async approval now passes the strict capability into `runExecProcess`; it can no longer silently downgrade to ordinary shell execution.
- Replaced the generic `scripts/tsx.mjs` target with the fixed `strict-agent-exec-fixture.mjs`; argv is exactly executable plus fixture, and env is exactly `OPENCLAW_STRICT=1` plus `/usr/bin` PATH.
- Added non-tautological input checks for command, cwd, and env before replacing the ordinary spawn specification.
- Added a closed RPC `strictLaunch` summary carrying no env values (only an env digest), plus descriptor validation in authoritative commit.

Repair follow-up: strict async approval now acquires an independent Gateway admission lease before waiting, runs approval wait and process settlement under that lease, and releases it after follow-up. The authoritative handler rejects untrusted strict requests and retains the safe strict summary (no env values). The authorization kernel now requires a strict receipt linking approval id, decision class, attempt, session/run, and owner scope; auto-review/fallback sources fail closed, and approval IDs are globally single-owner within the host process. Added connected untrusted-handler and approval-binding regressions. Positive trusted end-to-end execution and server-side comparison of a committed descriptor against the retained approval record still require independent remote verification; this checkpoint does not claim A2.1 acceptance.
