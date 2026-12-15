"use strict";
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const input = Buffer.alloc(64);
const count = fs.readSync(9, input, 0, input.length, null);
const socketLink = fs.readlinkSync("/proc/self/fd/9");
fs.writeSync(9, Buffer.concat([Buffer.from("echo:"), input.subarray(0, count)]));
const code = "const fs=require('node:fs');const expected=process.argv[1];console.log('GRANDCHILD_PID='+process.pid);const links=fs.readdirSync('/proc/self/fd').map((fd)=>{try{return fs.readlinkSync('/proc/self/fd/'+fd)}catch{return ''}});console.log(links.includes(expected)?'GRANDCHILD_INHERITED':'GRANDCHILD_ABSENT');console.log('GRANDCHILD_ALIVE');setInterval(()=>{},1000);";
const child = spawn(process.execPath, ["-e", code, socketLink], { stdio: ["ignore", "pipe", "inherit"] });
child.stdout.pipe(process.stdout);
console.log("PAYLOAD_PID=" + process.pid + " SOCKET=" + socketLink);
fs.closeSync(9);
console.log("PAYLOAD_CLOSED");
setInterval(() => {
}, 1e3);
