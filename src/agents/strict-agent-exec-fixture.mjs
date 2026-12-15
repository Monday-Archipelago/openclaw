// Fixed synthetic A2.1 payload. It intentionally ignores argv and environment values.
// Stay under retained custody until the delegated IPC owner completes the echo.
import fs from "node:fs";
process.stdout.write("openclaw-strict-synthetic\n");
// The synthetic runtime reserves fd 9 explicitly; control and lineage own
// their own slots. Never assume the first extra fd belongs to this payload.
const fd = 9;
const request = Buffer.alloc(4);
let received = 0;
while (received < request.length) {
  const count = fs.readSync(fd, request, received, request.length - received, null);
  if (count === 0) {
    throw new Error("synthetic delegated IPC closed before the request completed");
  }
  received += count;
}
let written = 0;
while (written < request.length) {
  const count = fs.writeSync(fd, request, written, request.length - written);
  if (count === 0) {
    throw new Error("synthetic delegated IPC made no write progress");
  }
  written += count;
}
