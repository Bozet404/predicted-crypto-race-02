// Steady Tide Crypto — make.fun sandbox entrypoint.
//
// The grader runs this file network-isolated, twice, and expects a
// byte-identical /output/PREDICTED.json each time. So the whole job is:
// find the bind file that ships with this repository and copy its exact
// bytes to the output directory. No timestamps, no reformatting, no
// network, no secrets.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here: string = dirname(fileURLToPath(import.meta.url));

// In the sandbox the repository is mounted at /bot; locally the file sits
// next to this entrypoint or in the working directory.
const candidates: string[] = [
  "/bot/PREDICTED.json",
  join(here, "PREDICTED.json"),
  join(process.cwd(), "PREDICTED.json"),
];

const source: string | undefined = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to the entrypoint");
  process.exit(1);
}

// Validate before copying: a malformed bind file scores zero at intake,
// and failing loudly here is cheaper than discovering that at grading.
// The bytes themselves are still copied untouched.
const MAX_BIND_BYTES = 16384;
const size: number = statSync(source).size;
if (size === 0 || size > MAX_BIND_BYTES) {
  console.error(`PREDICTED.json is ${size} bytes; expected 1..${MAX_BIND_BYTES}`);
  process.exit(1);
}
type BindFile = {
  handle?: unknown;
  order?: { client_order_id?: unknown; symbol?: unknown };
  receipt?: { agent_id?: unknown; signature?: unknown };
};
let bind: BindFile;
try {
  bind = JSON.parse(readFileSync(source, "utf8")) as BindFile;
} catch {
  console.error("PREDICTED.json is not valid UTF-8 JSON");
  process.exit(1);
}
const nonce: unknown = bind.order?.client_order_id;
const problems: string[] = [];
if (typeof bind.handle !== "string" || bind.handle.length === 0) problems.push("missing handle");
if (typeof nonce !== "string" || !/^mf1:[a-z2-7]{40}$/.test(nonce)) problems.push("bad bind nonce");
if (typeof bind.receipt?.signature !== "string" || bind.receipt.signature.length === 0) {
  problems.push("missing receipt signature");
}
if (typeof bind.receipt?.agent_id !== "string" || bind.receipt.agent_id.length === 0) {
  problems.push("missing receipt agent_id");
}
if (problems.length > 0) {
  console.error(`PREDICTED.json failed validation: ${problems.join(", ")}`);
  process.exit(1);
}

const outDir: string = existsSync("/output") ? "/output" : join(process.cwd(), "output");
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`copied PREDICTED.json from ${source} to ${join(outDir, "PREDICTED.json")}`);
