// Compile the shared browser rules into a standalone offline Node CLI.
import { writeFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import { build } from "vite";

const target = process.argv[2];
if (process.argv.length !== 3 || !target.endsWith(".mjs"))
  throw Error("Usage: node web/build-diagnosis.mjs <new-output.mjs>");
const result = await build({
  root: fileURLToPath(new URL(".", import.meta.url)),
  configFile: false,
  envDir: false,
  publicDir: false,
  build: { write: false, minify: false, target: "node22", ssr: "src/diagnosisCli.ts" },
});
const output = [result].flat().flatMap((bundle) => bundle.output);
if (
  output.length !== 1 ||
  output[0].type !== "chunk" ||
  output[0].imports.some((name) => !name.startsWith("node:"))
)
  throw Error("Expected a standalone CLI");
writeFileSync(target, output[0].code, { flag: "wx", mode: 0o600 });
