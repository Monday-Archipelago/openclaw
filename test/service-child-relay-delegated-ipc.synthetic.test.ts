import { expect, it } from "vitest";
import { createServiceChildRelayAdapter } from "../src/process/supervisor/service-child-relay-host.js";

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "moves a delegated duplex endpoint through broker, relay, and native anchor",
  async () => {
    const { adapter, ready } = await createServiceChildRelayAdapter({
      command: process.execPath,
      args: [
        "-e",
        [
          "const net = require(node:net);",
          "const socket = new net.Socket({ fd: 9, readable: true, writable: true });",
          "socket.on(data, (chunk) => socket.end(Buffer.concat([Buffer.from(echo:), chunk])));",
          "socket.on(close, () => process.exit(0));",
        ].join(" "),
      ],
      stdinMode: "pipe-closed",
      delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 9 }],
      oomScoreWrapperSelected: false,
    });
    const endpoint = adapter.delegatedIpc[0];
    expect(endpoint).toBeDefined();
    expect(endpoint?.fd).toBe(9);
    expect(endpoint?.stream).toBeDefined();
    let output = "";
    endpoint?.stream.setEncoding("utf8");
    endpoint?.stream.on("data", (chunk) => {
      output += chunk;
    });
    try {
      await ready;
      endpoint?.stream.write("synthetic-ping");
      await new Promise<void>((resolve, reject) => {
        const check = () => (output === "echo:synthetic-ping" ? resolve() : setImmediate(check));
        endpoint?.stream.once("error", reject);
        check();
      });
      expect(output).toBe("echo:synthetic-ping");
      adapter.kill("SIGKILL");
      await adapter.waitForExtinction();
      expect(adapter.confirmExtinction()).toBe(true);
      expect(adapter.confirmExtinction()).toBe(true);
    } finally {
      adapter.kill("SIGKILL");
      await adapter.waitForExtinction();
      expect(adapter.confirmExtinction()).toBe(true);
      adapter.dispose();
    }
  },
);
