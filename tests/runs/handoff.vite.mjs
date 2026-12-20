// No default API, environment files, HMR or write requests during observation.
const port = process.env.HANDOFF_API_PORT;
if (!/^[1-9][0-9]{0,4}$/.test(port ?? "") || Number(port) > 65535 || [5173, 5180].includes(Number(port))) {
  throw Error("Private API port required");
}
export default {
  envDir: false,
  cacheDir: "node_modules/.vite-handoff",
  server: {
    hmr: false,
    strictPort: true,
    host: "127.0.0.1",
    proxy: { "/api": { target: `http://127.0.0.1:${port}`, changeOrigin: false, followRedirects: false } },
  },
  plugins: [{ name: "read-only-handoff", configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.end();
        return;
      }
      // Browser routing sees only the first URL of a redirect chain. Intercept
      // both direct writeHead and implicit headers from the API proxy here.
      const writeHead = res.writeHead;
      res.writeHead = function (status, ...args) {
        if (status >= 300 && status < 400) {
          console.error("HANDOFF_REDIRECT_REFUSED");
          for (const key of this.getHeaderNames()) this.removeHeader(key);
          return writeHead.call(this, 502, "Bad Gateway", {
            "X-Handoff-Denied": "redirect",
            "Content-Type": "text/plain",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          });
        }
        return writeHead.call(this, status, ...args);
      };
      next();
    });
  } }],
};
