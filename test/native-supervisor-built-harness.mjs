import { readdirSync, readlinkSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
const root = resolve(import.meta.dirname, ".."), dist = join(root, "dist"), payload = resolve(root, "test/fixtures/native-delegated-payload.cjs");
async function loadSupervisor() {
  const names = readdirSync(dist).filter((n) => /^supervisor-[A-Za-z0-9_-]+\.mjs$/.test(n));
  const matches = [];
  for (const name of names) {
    const m = await import(new URL(name, "file://" + dist + "/"));
    if (typeof m.getProcessSupervisor === "function") matches.push({ name, m });
  }
  if (matches.length !== 1) throw new Error("expected one supervisor artifact: " + matches.map((x) => x.name));
  return matches[0];
}
function links(pid) {
  const d = "/proc/" + pid + "/fd";
  if (!existsSync(d)) return [];
  return readdirSync(d).map((fd) => {
    try {
      return { fd, link: readlinkSync(join(d, fd)) };
    } catch {
      return { fd, link: "<unreadable>" };
    }
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const artifact = await loadSupervisor(), supervisor = artifact.m.getProcessSupervisor(), closeScope = supervisor.acquireScopeCleanup("native-a1-built", { processTree: "required-all" });
let run;
let output = "";
let delegatedClosed = false, delegatedEnded = false, delegatedError;
try {
  run = await supervisor.spawn({ mode: "child", argv: [process.execPath, payload], cwd: root, scopeKey: "native-a1-built", stdinMode: "pipe-closed", delegatedIpc: [{ role: "delegated", direction: "duplex", fd: 9 }], onStdoutRaw: (c) => {
    output += c.toString("utf8");
  } });
  if (typeof run.waitForExtinction !== "function") throw new Error("missing native extinction receipt");
  const rootPid = run.memoryRootPid, payloadPid = run.pid;
  if (!rootPid || !payloadPid) throw new Error("missing native custody pid receipt");
  const ep = run.delegatedIpc?.[0];
  if (!ep?.stream) throw new Error("missing delegated endpoint");
  const stream = ep.stream;
  stream.setEncoding("utf8");
  let delegated = "";
  stream.on("data", (c) => {
    delegated += String(c);
  });
  stream.once("end", () => {
    delegatedEnded = true;
  });
  stream.once("close", () => {
    delegatedClosed = true;
  });
  stream.on("error", (error) => {
    delegatedError = error;
  });
  stream.write("synthetic-ping");
  const end = Date.now() + 8e3;
  while (Date.now() < end && (!delegated.includes("echo:synthetic-ping") || !output.includes("PAYLOAD_PID=") || !output.includes("GRANDCHILD_PID=") || !output.includes("PAYLOAD_CLOSED") || !output.includes("GRANDCHILD_ALIVE") || !delegatedEnded)) await wait(25);
  const pl = output.match(/PAYLOAD_PID=(\d+) SOCKET=(\S+)/), gl = output.match(/GRANDCHILD_PID=(\d+)/);
  if (!delegated.includes("echo:synthetic-ping")) throw new Error("delegated echo missing: " + delegated);
  if (!pl || Number(pl[1]) !== payloadPid) throw new Error("payload marker missing: " + output);
  if (!gl) throw new Error("grandchild marker missing: " + output);
  const grandchildPid = Number(gl[1]);
  if (!output.includes("PAYLOAD_CLOSED")) throw new Error("payload close marker missing: " + output);
  if (!output.includes("GRANDCHILD_ALIVE")) throw new Error("grandchild alive marker missing: " + output);
  if (output.includes("GRANDCHILD_INHERITED")) throw new Error("grandchild inherited delegated fd marker: " + output);
  if (!delegatedEnded) throw new Error("host endpoint did not observe readable EOF");
  if (!existsSync("/proc/" + payloadPid) || !existsSync("/proc/" + rootPid) || !existsSync("/proc/" + grandchildPid)) throw new Error("payload/root/grandchild not alive");
  const socketLink = pl[2], payloadLinks = links(payloadPid), rootLinks = links(rootPid), grandchildLinks = links(grandchildPid);
  for (const [name, row] of [["payload", payloadLinks], ["root", rootLinks], ["grandchild", grandchildLinks]]) if (row.some((x) => x.link === socketLink)) throw new Error(name + " retained delegated socket inode: " + JSON.stringify(row));
  if (delegatedError) throw delegatedError;
  if (!delegatedClosed) throw new Error("host endpoint did not observe close before cancellation");
  run.cancel("manual-cancel");
  const extinctionReceipt = await run.waitForExtinction();
  await closeScope();
  if ([payloadPid, rootPid, grandchildPid].some((pid) => existsSync("/proc/" + pid))) throw new Error("descendant extinction incomplete");
  console.log(JSON.stringify({ artifact: artifact.name, payloadPid, rootPid, grandchildPid, delegated, delegatedClosed, extinctionReceipt, socketLink, payloadFdLinks: payloadLinks, rootFdLinks: rootLinks, grandchildFdLinks: grandchildLinks, extinct: true }));
} finally {
  if (run) {
    try {
      run.cancel("manual-cancel");
    } catch {
    }
    try {
      await run.waitForExtinction?.();
    } catch {
    }
  }
  try {
    await closeScope();
  } catch {
  }
  try {
    await supervisor.shutdown();
  } catch {
  }
}
