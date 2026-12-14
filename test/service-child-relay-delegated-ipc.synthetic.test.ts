import { expect, it, onTestFinished, vi } from "vitest";
import { createSpawnBrokerHost } from "../src/process/spawn-broker/host.js";
import { runWithSpawnBroker } from "../src/process/spawn-broker/context.js";
import { createServiceChildRelayAdapter } from "../src/process/supervisor/service-child-relay-host.js";

const linuxNode = process.platform === "linux" && !process.versions.bun;

function delegatedPayload(): string {
  return [
    "const fs = require(\"node:fs\");",
    "const input = Buffer.alloc(64);",
    "const count = fs.readSync(9, input, 0, input.length, null);",
    "fs.writeSync(9, Buffer.concat([Buffer.from(\"echo:\"), input.subarray(0, count)]));",
    "process.exit(0);",
  ].join(" ");
}

async function startWithRealBroker<T extends Parameters<typeof createServiceChildRelayAdapter>[0]>(
  params: T,
) {
  const broker = createSpawnBrokerHost();
  vi.stubGlobal("WORKER_DEPLOY_BUILD", true);
  onTestFinished(() => vi.unstubAllGlobals());
  await broker.ready();
  onTestFinished(() => broker.close());
  return await runWithSpawnBroker(broker, () => createServiceChildRelayAdapter(params));
}

it.skipIf(!linuxNode)("broker service-anchor control has a clean receipt and extinction", async () => {
  const { adapter, ready } = await startWithRealBroker({
    command: process.execPath,
    args: ["-e", "process.stdout.write(\"control\")"],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  let primaryError: unknown;
  try {
    await ready;
    await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
    await adapter.waitForExtinction();
    expect(adapter.confirmExtinction()).toBe(true);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      adapter.kill("SIGKILL");
      await adapter.waitForExtinction();
      adapter.dispose();
    } catch (error) {
      if (primaryError === undefined) throw error;
    }
  }
});

it.skipIf(!linuxNode)(
  "moves a delegated duplex endpoint through broker, relay, and native anchor",
  async () => {
    const payload = delegatedPayload();
    expect(() => new Function(payload)).not.toThrow();
    const { adapter, ready } = await startWithRealBroker({
      command: process.execPath,
      args: ["-e", payload],
      stdinMode: "pipe-closed",
      delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 9 }],
      oomScoreWrapperSelected: false,
    });
    const endpoint = adapter.delegatedIpc[0];
    expect(endpoint).toBeDefined();
    expect(endpoint?.fd).toBe(9);
    expect(endpoint?.stream).toBeDefined();
    const stream = endpoint!.stream;
    let primaryError: unknown;
    try {
      await ready;
      const echoed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("delegated echo timed out"));
        }, 5000);
        const onData = (chunk: string | Buffer) => {
          if (String(chunk) === "echo:synthetic-ping") {
            cleanup();
            resolve();
          }
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          clearTimeout(timer);
          stream.off("data", onData);
          stream.off("error", onError);
        };
        stream.setEncoding("utf8");
        stream.on("data", onData);
        stream.once("error", onError);
      });
      stream.write("synthetic-ping");
      await echoed;
      stream.end();
      await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
      await adapter.waitForExtinction();
      expect(adapter.confirmExtinction()).toBe(true);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      try {
        adapter.kill("SIGKILL");
        await adapter.waitForExtinction();
        adapter.dispose();
      } catch (error) {
        if (primaryError === undefined) throw error;
      }
    }
  },
);
