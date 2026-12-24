// Build the standalone file from the same React screen, worker and six public samples.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { sampleCatalog } from "./src/pages/evidence/catalog.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
const target = process.argv[2];
if (process.argv.length !== 3 || !target.endsWith(".html"))
  throw Error("Usage: node web/build-capture.mjs <new-output.html>");
const embedded = {};
for (const sample of sampleCatalog) {
  for (const side of ["ingress", "egress"]) {
    const { filename: name, sha256, size_bytes } = sample[side];
    if (!/^(complete|violation|unknown)-(ingress|egress)\.pcap$/.test(name))
      throw Error("Invalid sample name");
    const path = join(root, "public/evidence-samples-v1", name);
    const info = lstatSync(path);
    if (!info.isFile() || info.size !== size_bytes) throw Error("Invalid sample file");
    const bytes = readFileSync(path);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw Error("Invalid sample digest");
    embedded[name] = bytes.toString("base64");
  }
}
// Reject untrusted input before loading build plugins or creating an output.
const { build } = await import("vite");
const { default: react } = await import("@vitejs/plugin-react");
const result = await build({
  root,
  configFile: false,
  envDir: false,
  publicDir: false,
  plugins: [react()],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    __CAPTURE_SAMPLES__: JSON.stringify(embedded),
  },
  build: {
    write: false,
    minify: true,
    lib: { entry: join(root, "src/capture-portable.tsx"), name: "CaptureTrial", formats: ["iife"] },
  },
});
const output = [result].flat().flatMap((bundle) => bundle.output);
const script = output.find((item) => item.type === "chunk")?.code;
const style = output.find((item) => item.fileName.endsWith(".css"))?.source;
if (
  output.length !== 2 ||
  !script ||
  typeof style !== "string" ||
  /<\/script/i.test(script) ||
  /<\/style/i.test(style)
)
  throw Error("Standalone output must contain one script and one stylesheet");
const hash = (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; worker-src blob:; script-src ${hash(script)}; style-src ${hash(style)}`;
const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DDoSpector · PCAP</title><style>${style}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
writeFileSync(resolve(target), html, { flag: "wx", mode: 0o600 });
console.log(`Created ${resolve(target)}`);
