// Opt-in regression for the verifier itself. All three listeners are disposable
// loopback sockets. Even the unprotected control can only reach our own sink.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { createServer as createVite } from "vite";

const servers = [];
async function listen(handler) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  assert(![5173, 5180, 5175, 5182].includes(port));
  return port;
}

let vite, browser;
let received = 0;
try {
  const sink = await listen((_, res) => {
    received++;
    res.writeHead(200, { "Content-Type": "text/plain" }).end("control reached");
  });
  const location = `http://127.0.0.1:${sink}/control`;
  const api = await listen((_, res) => {
    res.statusCode = 307;
    res.setHeader("Location", location);
    res.end("proxy redirect");
  });
  process.env.HANDOFF_API_PORT = String(api);
  const { default: config } = await import("../../tests/runs/handoff.vite.mjs");
  vite = await createVite({ ...config, configFile: false, logLevel: "error",
    plugins: [...config.plugins, { name: "owned-redirect-fixture", configureServer(server) {
      server.middlewares.use("/runs", (_, res) => {
        res.writeHead(302, { Location: location }).end("page redirect");
      });
    } }],
  });
  // Bind the actual Vite server ourselves; do not pick up a default port.
  const web = vite.httpServer;
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  const { port } = web.address();
  assert(![5173, 5180, 5175, 5182].includes(port));
  const origin = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({ channel: "chromium", headless: true });
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.route("**/*", route => new URL(route.request().url()).origin === origin &&
    route.request().method() === "GET" ? route.continue() : route.abort());
  const statuses = [];
  for (const path of ["/runs", "/api/control"]) {
    const response = await page.goto(origin + path, { timeout: 5000 });
    statuses.push([response.status(), response.headers()["x-handoff-denied"] ?? null]);
  }
  console.log(JSON.stringify({ statuses, received }));
  assert.equal(received, 0, "redirect reached second owned listener");
  assert.deepEqual(statuses, [[502, "redirect"], [502, "redirect"]]);
} finally {
  try { await browser?.close(); }
  finally {
    try { await vite?.close(); }
    finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
  }
}
