// Lab-only packaging helper. It builds no runtime worker and runs no proof.
// Usage: node scripts/build-a21-diagnostic.mjs <exact-head> <entry-in-src/agents> <entry-sha256>
// The entry must be separately reviewed; the runtime/worker must be built
// from the same clean checkout using the repository's native build recipe.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const agents = path.join(root, "src", "agents");
const [expectedHead, entryArg, expectedEntryHash] = process.argv.slice(2);
const isSha = (value, length) =>
  typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
if (!isSha(expectedHead, 40) || !entryArg || !isSha(expectedEntryHash, 64)) {
  throw new Error("expected exact commit, entry path and entry SHA-256");
}
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
function assertCheckout() {
  if (git("rev-parse", "HEAD") !== expectedHead || git("status", "--porcelain", "-uno")) {
    throw new Error("expected clean tracked source at exact reviewed HEAD");
  }
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const entry = await realpath(path.resolve(root, entryArg));
if (path.dirname(entry) !== agents || !entry.endsWith(".ts")) {
  throw new Error("diagnostic entry must be a TypeScript file directly in src/agents");
}
assertCheckout();
if (sha256(await readFile(entry)) !== expectedEntryHash) {
  throw new Error("diagnostic entry hash mismatch");
}

// Using the JS API avoids shell/SSH quoting entirely. The emitted bundle
// stays beside the fixed synthetic fixture so import.meta.url is meaningful.
const banner = 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);';
const output = path.join(agents, ".a21-diagnostic-" + randomUUID() + ".mjs");
const result = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["@resvg/resvg-js", "@resvg/resvg-js-linux-x64-gnu"],
  banner: { js: banner },
  outfile: output,
  write: false,
});
const artifact = result.outputFiles.find((file) => file.path === output);
if (!artifact || !Buffer.from(artifact.contents).subarray(0, Buffer.byteLength(banner)).equals(Buffer.from(banner))) {
  throw new Error("emitted banner bytes differ from literal source");
}
assertCheckout();
if (sha256(await readFile(entry)) !== expectedEntryHash) {
  throw new Error("diagnostic entry changed during packaging");
}
await writeFile(output, artifact.contents, { flag: "wx" });
execFileSync(process.execPath, ["--check", output], { cwd: root, stdio: "inherit" });
console.log(JSON.stringify({
  head: expectedHead,
  entry,
  entrySha256: expectedEntryHash,
  output,
  outputSha256: sha256(artifact.contents),
  syntax: "pass",
}, null, 2));
