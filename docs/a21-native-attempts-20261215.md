# A2 input-drift diagnosis and bounded Aspire acceptance — 2026-12-15

Admission: parent-supplied fresh gate 5h=52%, week=32% (Green); one bounded phase.
Target: Aspire only, checkout `/home/monday/.openclaw-lab-builds/a21-corrective-20261215`.

## Diagnosis

The descriptor fixture was exact: `cwd=/tmp`, `argv=[process.execPath, strict-agent-exec-fixture.mjs]`, and synthetic env `{OPENCLAW_STRICT:"1",PATH:"/usr/bin"}`. The runtime's `prepareHostExecSpawn` mutated that env by adding `OPENCLAW_EXEC_SCRIPT=openclaw-strict-synthetic` and replaced the exact argv with a bash carrier:

`/bin/bash --noprofile --norc -c 'eval "unset OPENCLAW_EXEC_SCRIPT; ${OPENCLAW_EXEC_SCRIPT}"'`.

This was the cause of `strict launch input binding drifted`; it was producer-side shell-carrier preparation, not descriptor/env sanitization and not a kernel prerequisite.

## Narrow correction

For a trusted `strictLaunch`, `prepareSpawnSpec` now validates the requested cwd/env directly and returns the descriptor's already-bound child argv/env/cwd. Strict descriptors no longer pass through the ordinary shell carrier. Ordinary exec preparation is unchanged. Source SHA-256:

`src/agents/bash-tools.exec-runtime.ts` — `e2fd75887d9cfff3b19697f50306d38b6e9462b56df7dc97010f24ba24e03542`.

## Commands and receipts

- Field capture: `prepareHostExecSpawn({command:"openclaw-strict-synthetic", workdir:"/tmp", env:{OPENCLAW_STRICT:"1",PATH:"/usr/bin"}, usePty:false})` via bounded transient SSH unit `a21-drift-inspect3-20261215`.
- Synced corrected runtime by `scp` unit `a21-sync-runtime-20261215`.
- Bundled the loader-free harness with esbuild, excluding optional `@resvg/resvg-js`, unit `a21-bundle-harness-esm3-20261215`.
- Positive A2 attempt, `NODE_PATH=.../node_modules node /tmp/a21-a2-runtime-harness-20261215.mjs`, unit `a21-a2-run-fixed5-20261215`: input drift cleared; native spawn reached custody, then failed closed with `service child cleanup identity lost: custody owner exited without kernel descendant extinction`.
- Expiry-negative run, unit `a21-a2-expiry-run-20261215`: printed `A2_STRICT_EXPIRY_FAIL_CLOSED`; afterward the fixture cleanup called unsupported `broker.stop` and exited 1. The expiry assertion itself passed; no positive result is claimed.

Harness source: `/home/monday/.openclaw/workspace/a21-a2-runtime-harness.ts`, SHA-256 `4a00fc08dbaca55ad60463cfe7337841663340d1d555ac6b78b2c5f7336f0289`.

## Boundary status

- Input binding: **pass after correction**.
- Expired launch fail-closed: **pass assertion** (cleanup defect separately recorded).
- Native IPC echo/closure/extinction: **not proven**; custody extinction remains the blocker.
- No production, credentials, inference, merge, push, or accepted-A1 broad change.

Next safe step: repair only the lab harness cleanup/owner-lifetime setup or use the supported native custody receipt recipe, then rerun one fresh-gated bounded proof.

## Matching A2 worker phase — 19:45 gate

One fresh bounded lab phase was admitted (Aspire only; CPUQuota 70%, MemoryMax 3G, RuntimeMaxSec 120s). The A2 checkout was pinned before the phase to `378e8e944033e0251a6fa6719dd61ae2dafcc512` at `/home/monday/.openclaw-lab-builds/a21-corrective-20261215`.

- Narrow loader-free build command on Aspire: `node_modules/.bin/esbuild src/process/spawn-broker/worker.ts --bundle --platform=node --format=esm --sourcemap=external --outfile=dist/process/spawn-broker/worker.js`
- Build exit: **0**. Artifact `dist/process/spawn-broker/worker.js`, SHA-256 `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`. This is the current A2 worker, not the accepted A1 artifact.
- Exactly one positive proof was attempted with a derived harness bound to that worker and the supported `broker.close()` cleanup API. Derived harness SHA-256: `42b7a9e0abd57cf67cb492690b8dbdf24f2159b5cdfae26b6fd9a036bd85cdd3`.
- Proof exit: **1 before runtime entry**. Node ESM failed to resolve `@openclaw/fs-safe` from `/tmp/a21-a2-runtime-harness-matching-20261215.mjs` (`ERR_MODULE_NOT_FOUND`); `NODE_PATH` is not an ESM package-resolution fix. No custody, echo, closure, PID, cgroup, or extinction evidence was produced.

No source files or accepted A1 artifacts were changed. A2 native IPC/custody acceptance remains **unproven**; this attempt is not a failure of the A2 custody boundary. Exact next step, under a new fresh gate: run the same derived harness from inside the A2 checkout (or bundle its external dependencies) so ESM resolves the pinned dependency tree, then make one fresh-gated positive proof attempt.

## Follow-up custody diagnosis — 19:39 gate

Fresh admission was 5h=50%, week=32%. A1's accepted direct supervisor recipe uses an inline child that blocks on fd 3, echoes the owner payload, then the owner destroys the endpoint and awaits `run.wait()` before releasing required-all scope. The A2 harness initially diverged in three concrete ways:

1. bundled entrypoint resolved to `/tmp/strict-agent-exec-fixture.mjs`, which was absent;
2. the fixture wrote stdout and exited immediately instead of remaining under custody for fd-3 echo;
3. the A2 owner never wrote/read `handle.delegatedIpc[0].stream` before awaiting `handle.promise`.

The fixture was staged (`sha256=07305ad8c31d1bdfd2a2394c883fd1db2729370c59a02e7d21f517f089e625e3`) and changed to fd-3 echo; the owner-side echo/closure was added and the harness was rebundled. The final staged run still failed with the same full native error:

`service child cleanup identity lost: custody owner exited without kernel descendant extinction`

The A1 worker identity is `9f049d63dac3ef87f3c30e8d35e39a9320ef017d1a7f7c9178d8ff25adaf6842`; no A2 worker exists. Aspire process inventory showed no leftover A2 workers after failure. Thus the missing fixture/owner handshake were real harness defects but not the remaining custody cause. A2 positive echo/extinction remains unproven; no A1 boundary was changed. Next command should instrument the A2 `runExecProcess` managed-run path to print the actual delegated fd, relay/anchor/command PIDs, `retainNativeCustody`, `executionScopeKey`, and cgroup before endpoint close, then compare those fields to the direct A1 `supervisor.spawn` receipt.

## Matching-worker proof follow-up — fresh 19:49 gate

A fresh single-stage gate was used on Aspire. The matching worker remained pinned to A2 checkout HEAD `378e8e944033e0251a6fa6719dd61ae2dafcc512`:

- Worker artifact: `dist/process/spawn-broker/worker.js`, SHA-256 `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`.
- Runtime source SHA-256: `e2fd75887d9cfff3b19697f50306d38b6e9462b56df7dc97010f24ba24e03542`.
- Derived harness was staged inside the A2 checkout after preflight verified all external `@openclaw/*` imports resolved and `strict-agent-exec-fixture.mjs` was present. Harness SHA-256: `42b7a9e0abd57cf67cb492690b8dbdf24f2159b5cdfae26b6fd9a036bd85cdd3`.
- Exactly one actual proof command was run from the checkout. Exit **1** before native custody, with stack: `assertStrictLaunchInputs` → `prepareSpawnSpec` → `runExecProcess`; error `strict launch input binding drifted` at bundled harness line 178838. No `A2_STRICT_NATIVE_POSITIVE`, delegated echo, closure, PID, cgroup, or extinction receipt was emitted.
- Post-run inventory found no A2 proof process or matching worker left behind. Existing unrelated candidate workers were not touched.

This is a stale-bundle/input-binding blocker, not evidence against the custody boundary. A2 acceptance remains **unproven**. Exact next step: under a new gate, rebuild the harness bundle from the pinned corrected A2 runtime (or run an equivalent source-faithful loader-free harness) before one further positive attempt; do not reuse this stale bundle.

## Source-faithful rebuild stage — fresh 19:50 gate

A single bounded rebuild stage was attempted on Aspire from the current corrected A2 checkout HEAD `378e8e944033e0251a6fa6719dd61ae2dafcc512`. The current harness source was synced as `/tmp/a21-current-entry.ts`, with only lab-derived substitutions: matching A2 `workerUrl` and supported `broker.close()` cleanup. No production or A1 files changed.

Manifest before execution:

- `src/agents/bash-tools.exec-runtime.ts` SHA-256 `e2fd75887d9cfff3b19697f50306d38b6e9462b56df7dc97010f24ba24e03542`
- `src/process/spawn-broker/host.ts` SHA-256 `971a7339e42f4b9ffac248e993101077583bb7eac5e93ebe3f44b126e7fe299b`
- `src/process/spawn-broker/worker.ts` SHA-256 `5cebac6aa3183b8f99ce78566bfc1925375ca8708a36730d3f4e37a978a36cd6`
- `src/agents/strict-agent-exec-fixture.mjs` SHA-256 `07305ad8c31d1bdfd2a2394c883fd1db2729370c59a02e7d21f517f089e625e3`
- Derived entry SHA-256 `31d6c7fac70f7658d7d502b8c85a39528ed8a918002001fb1aa46e07f0afa3f5`
- Existing matching worker SHA-256 `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`, path `dist/process/spawn-broker/worker.js`

The exact loader-free esbuild command was:
`node_modules/.bin/esbuild /tmp/a21-current-entry.ts --bundle --platform=node --format=esm --outfile=src/agents/a21-a2-runtime-harness-current.mjs`

Build exit: **1**. esbuild failed before producing an output because the complete harness transitively imports optional `@resvg/resvg-js-linux-x64-gnu/resvgjs.linux-x64-gnu.node`, and no `.node` loader is configured. The prior stale bundle was not reused. No native proof was run in this stage; no stdout positive marker or custody/extinction evidence exists.

A2 acceptance remains **unproven**. Exact next step: under a new gate, use a narrowly loader-free entry that excludes the optional resvg dependency (or externalizes it without changing the exercised runtime), then inspect the emitted bundle and make one proof attempt.

## Externalized complete rebuild and single proof — fresh 19:52 gate

The bounded phase externalized only optional resvg packages; no runtime validator or source behavior was altered.

Build command:
`node_modules/.bin/esbuild /tmp/a21-current-entry.ts --bundle --platform=node --format=esm --external:@resvg/resvg-js --external:@resvg/resvg-js-linux-x64-gnu --outfile=src/agents/a21-a2-runtime-harness-current.mjs`

Build exit: **0**. The complete bundle was emitted at
`/home/monday/.openclaw-lab-builds/a21-corrective-20261215/src/agents/a21-a2-runtime-harness-current.mjs`, SHA-256 `701a2837b672393c6a42cdb05d8acc977b5586b549bae9e5df57279c67c203d0` (85.4 MB). Preflight confirmed the matching worker URL was embedded at bundle line 2204754, the current strict input-binding guard was present, and `@openclaw/fs-safe` plus `@openclaw/normalization-core` resolved from the checkout. Worker SHA-256 remained `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`.

Exactly one proof command was run:
`cd /home/monday/.openclaw-lab-builds/a21-corrective-20261215 && node src/agents/a21-a2-runtime-harness-current.mjs`

Proof exit: **1** before broker startup. Full error: `Error: Dynamic require of "fs" is not supported` from the esbuild ESM dynamic-require shim, through bundled `dotenv` / `src/infra/dotenv-global-core.ts`; no positive marker, IPC echo, custody, closure, PID, cgroup, or extinction evidence was emitted.

A2 acceptance remains **unproven**. Exact next step: under a new gate, rebuild with a loader-free format/runtime strategy that preserves Node built-in imports (for example externalize the relevant Node/ dotenv boundary rather than using this ESM dynamic-require shim), then make one proof attempt.

## createRequire banner phase — fresh 19:53 gate

Source and worker provenance remained unchanged: runtime SHA-256 `e2fd75887d9cfff3b19697f50306d38b6e9462b56df7dc97010f24ba24e03542`, worker source SHA-256 `5cebac6aa3183b8f99ce78566bfc1925375ca8708a36730d3f4e37a978a36cd6`, worker artifact SHA-256 `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`, derived entry SHA-256 `31d6c7fac70f7658d7d502b8c85a39528ed8a918002001fb1aa46e07f0afa3f5`.

Packaging command externalized optional resvg and added a Node `createRequire` banner; build exit **0**. Emitted harness: `src/agents/a21-a2-runtime-harness-current.mjs`, SHA-256 `4b79d3420538b26bebcf9bc878e209fcce06653b3305352abec62a4e2d4d827e`. Preflight showed the banner and matching A2 worker URL in the bundle.

Exactly one proof command ran from the A2 checkout. Exit **1** before runtime entry. The banner contained literal backslashes (`import { createRequire } from \\"node:module\\"`) due shell escaping, producing `SyntaxError: Invalid or unexpected token` at bundle line 1. No broker startup, IPC, custody, closure, PID, cgroup, or extinction evidence was emitted.

A2 acceptance remains **unproven**. Exact next step: under a new gate, emit the banner without shell-escape bytes (or use an equivalent externalized Node/dotenv strategy), verify the first bundle bytes syntactically, then make one proof attempt.

## esbuild API banner phase — fresh 19:54 gate

A packaging script using the esbuild JavaScript API was staged on Aspire, with the intended literal banner `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`. Source and worker manifest remained unchanged: runtime `e2fd75887d9cfff3b19697f50306d38b6e9462b56df7dc97010f24ba24e03542`, worker source `5cebac6aa3183b8f99ce78566bfc1925375ca8708a36730d3f4e37a978a36cd6`, worker artifact `cfeb0d9aaf49da7212d431388e846a6ee47974c25066d013fbadc5289738eff8`, entry `31d6c7fac70f7658d7d502b8c85a39528ed8a918002001fb1aa46e07f0afa3f5`.

The API build exited **0**, but mandatory packaging preflight `node --check src/agents/a21-a2-runtime-harness-current.mjs` exited **1**. The emitted bundle remained SHA-256 `4b79d3420538b26bebcf9bc878e209fcce06653b3305352abec62a4e2d4d827e` and began with literal backslash-escaped quotes: `import { createRequire } from \\"node:module\\"; ...`. No native proof was run because syntax preflight failed; native proof attempt count for this stage is zero.

A2 acceptance remains **unproven**. Exact next step: correct the API script/file staging so its banner bytes are verified before build output, then run `node --check`; only after that should one fresh-gated native proof be attempted.
