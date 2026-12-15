import { expect, it, onTestFinished, vi } from "vitest";
import { runWithSpawnBroker } from "../src/process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../src/process/spawn-broker/host.js";
import { createProcessSupervisor } from "../src/process/supervisor/supervisor.js";
import type { SpawnInput } from "../src/process/supervisor/types.js";

// These source fixtures exercise transport only, never native custody qualification.
vi.mock("../src/process/supervisor/delegated-ipc-custody.js", () => ({
  assertDelegatedNativeCustody: () => {},
}));

const linuxNode = process.platform === "linux" && !process.versions.bun;

async function withBroker<T>(
  run: (broker: ReturnType<typeof createSpawnBrokerHost>) => Promise<T>,
): Promise<T> {
  const broker = createSpawnBrokerHost();
  vi.stubGlobal("WORKER_DEPLOY_BUILD", true);
  onTestFinished(() => vi.unstubAllGlobals());
  await broker.ready();
  onTestFinished(() => broker.close());
  return run(broker);
}

function echoAndWaitPayload(): string {
  return [
    'const fs = require("node:fs");',
    "const input = Buffer.alloc(64);",
    "const count = fs.readSync(9, input, 0, input.length, null);",
    'fs.writeSync(9, Buffer.concat([Buffer.from("echo:"), input.subarray(0, count)]));',
    "const wait = Buffer.alloc(1);",
    "try { fs.readSync(9, wait, 0, 1, null); } catch {}",
    "process.exit(0);",
  ].join(" ");
}

function supervisorInput(argv: string[], scopeKey: string): SpawnInput {
  return {
    mode: "child",
    argv,
    scopeKey,
    stdinMode: "pipe-closed",
    delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 9 }],
  };
}

it.skipIf(!linuxNode)(
  "supervisor caller receives endpoint and joins payload EOF cleanup",
  async () => {
    await withBroker(async (broker) => {
      const supervisor = createProcessSupervisor();
      const closeScope = supervisor.acquireScopeCleanup("delegated-e2e", {
        processTree: "required-all",
      });
      try {
        const run = await runWithSpawnBroker(broker, () =>
          supervisor.spawn(
            supervisorInput([process.execPath, "-e", echoAndWaitPayload()], "delegated-e2e"),
          ),
        );
        const endpoint = run.delegatedIpc?.[0];
        expect(endpoint?.fd).toBe(9);
        expect(endpoint?.stream).toBeDefined();
        const stream = endpoint!.stream;
        stream.setEncoding("utf8");
        let output = "";
        const echoed = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("supervisor echo timeout")), 5000);
          stream.on("data", (chunk) => {
            output += String(chunk);
            if (output === "echo:synthetic-ping") {
              clearTimeout(timer);
              resolve();
            }
          });
          stream.once("error", reject);
        });
        stream.write("synthetic-ping");
        await echoed;
        expect(run.pid).toBeDefined();
        stream.end();
        await expect(run.wait()).resolves.toMatchObject({ exitCode: 0 });
        await run.waitForExtinction!();
        await closeScope();
      } finally {
        await closeScope().catch(() => undefined);
      }
    });
  },
);

it.skipIf(!linuxNode)(
  "manual supervisor cancellation settles cleanup without survivors",
  async () => {
    await withBroker(async (broker) => {
      const supervisor = createProcessSupervisor();
      const closeScope = supervisor.acquireScopeCleanup("delegated-cancel", {
        processTree: "required-all",
      });
      const run = await runWithSpawnBroker(broker, () =>
        supervisor.spawn(
          supervisorInput(
            [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            "delegated-cancel",
          ),
        ),
      );
      expect(run.delegatedIpc?.[0]?.stream).toBeDefined();
      run.cancel("manual-cancel");
      await run.waitForExtinction!();
      await closeScope();
    });
  },
);

it("rejects delegated malformed endpoints before spawn", async () => {
  const supervisor = createProcessSupervisor();
  await expect(
    supervisor.spawn({
      mode: "child",
      argv: [process.execPath, "-e", ""],
      delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 32 }],
    }),
  ).rejects.toThrow();
});

it.skipIf(!linuxNode)("owner scope closure independently settles delegated cleanup", async () => {
  await withBroker(async (broker) => {
    const supervisor = createProcessSupervisor();
    const closeScope = supervisor.acquireScopeCleanup("delegated-owner-loss", {
      processTree: "required-all",
    });
    const run = await runWithSpawnBroker(broker, () =>
      supervisor.spawn(
        supervisorInput(
          [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          "delegated-owner-loss",
        ),
      ),
    );
    expect(typeof run.waitForExtinction).toBe("function");
    await closeScope();
    await run.waitForExtinction!();
    if (run.pid !== undefined) expect(() => process.kill(run.pid!, 0)).toThrow();
  });
});

it.skipIf(!linuxNode)("nonexistent delegated payload settles startup cleanup", async () => {
  await withBroker(async (broker) => {
    const supervisor = createProcessSupervisor();
    const closeScope = supervisor.acquireScopeCleanup("delegated-start-failure", {
      processTree: "required-all",
    });
    const run = await runWithSpawnBroker(broker, () =>
      supervisor.spawn(
        supervisorInput(["/definitely/missing/openclaw-payload"], "delegated-start-failure"),
      ),
    ).catch((error) => error);
    expect(run).toMatchObject({ code: "ENOENT" });
    await closeScope();
  });
});

it.skipIf(!linuxNode)(
  "rejects fd bound in valid service placement before payload launch",
  async () => {
    await withBroker(async (broker) => {
      const supervisor = createProcessSupervisor();
      const closeScope = supervisor.acquireScopeCleanup("delegated-fd-bound", {
        processTree: "required-all",
      });
      await expect(
        runWithSpawnBroker(broker, () =>
          supervisor.spawn({
            mode: "child",
            argv: [process.execPath, "-e", ""],
            scopeKey: "delegated-fd-bound",
            stdinMode: "pipe-closed",
            delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 32 }],
          }),
        ),
      ).rejects.toThrow("safe file descriptor");
      await closeScope();
    });
  },
);
