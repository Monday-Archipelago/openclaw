// Fixed synthetic A2.1 payload. It intentionally ignores argv and environment values.
// Stay under retained custody until the delegated IPC owner completes the echo.
import fs from "node:fs";
process.stdout.write("openclaw-strict-synthetic\n");
const request = Buffer.alloc(4);
fs.readSync(3, request, 0, request.length, null);
fs.writeSync(3, request);
