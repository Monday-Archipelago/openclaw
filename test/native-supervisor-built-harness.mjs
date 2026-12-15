import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getProcessSupervisor } from "../dist/supervisor-Cy5J5YEv.mjs";

const root = resolve(import.meta.dirname, "..");
const payload = resolve(root, "test/fixtures/native-delegated-payload.cjs");
const supervisor = getProcessSupervisor();
const closeScope = supervisor.acquireScopeCleanup("native-a1-built", {
  processTree: "required-all",
});
const run = await supervisor.spawn({
  mode: "child",
  argv: [process.execPath, payload],
  cwd: root,
  scopeKey: "native-a1-built",
  stdinMode: "pipe-closed",
  delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 9 }],
});
if (typeof run.waitForExtinction !== "function") throw new Error("missing extinction completion");
const rootPid = run.memoryRootPid;
console.log(JSON.stringify({ pid: run.pid, rootPid, endpoint: Boolean(run.delegatedIpc) }));
if (!rootPid) throw new Error("missing native custody root pid");
const endpoint = run.delegatedIpc?.[0];
if (!endpoint.stream) throw new Error("missing delegated endpoint");
const stream = endpoint.stream;
stream.setEncoding("utf8");
let output = "";
let closed = false;
stream.on("data", (chunk) => {
  output += String(chunk);
});
stream.once("close", () => {
  closed = true;
});
stream.write("synthetic-ping");
const deadline = Date.now() + 8000;
while (
  Date.now() < deadline &&
  (!output.includes("echo:synthetic-ping") ||
    !output.includes("CLOSED") ||
    !output.includes("ABSENT") ||
    !closed)
)
  await new Promise((resolve) => setTimeout(resolve, 25));
if (!output.includes("echo:synthetic-ping")) throw new Error("native echo missing: " + output);
if (!output.includes("CLOSED")) throw new Error("payload close marker missing: " + output);
if (!output.includes("ABSENT")) throw new Error("grandchild inherited delegated fd: " + output);
if (!closed) throw new Error("host endpoint did not observe EOF before cancellation");
if (existsSync("/proc/" + rootPid + "/fd/9")) throw new Error("anchor retained delegated fd 9");
run.cancel("manual-cancel");
await run.waitForExtinction();
await closeScope();
try {
  process.kill(rootPid, 0);
  throw new Error("native custody root survived extinction");
} catch (error) {
  if (error instanceof Error && !String(error.message).includes("ESRCH")) throw error;
}
await supervisor.shutdown();
console.log(
  JSON.stringify({
    rootPid,
    payloadPid: run.pid,
    output,
    closed,
    anchorFd9: "absent",
    grandchildFd9: "absent",
  }),
);
