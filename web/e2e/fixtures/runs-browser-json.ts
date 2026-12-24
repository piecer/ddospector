import { expect, type Page, type Response } from "@playwright/test";

// Chromium can discard the CDP body after the application drains its stream.
// Arm before the click: clone only the next exact same-origin reads/writes,
// without replaying requests, substituting responses or waiting on the clone.
export async function observeBrowserJSON(page: Page, keys: string[]) {
  const samples = await page.evaluateHandle((keys) => {
    type Sample = { url: string; status: number; raw: string };
    const pending = new Set(keys);
    const bodies = new Map<string, Promise<Sample | null>>();
    const send = window.fetch;
    window.fetch = (input, init) => {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : String(input), location.href);
      const method = init?.method ?? request?.method ?? "GET";
      const key = `${method} ${url.pathname}${url.search}`;
      const response = send.call(window, input, init);
      if (url.origin === location.origin && pending.delete(key)) {
        bodies.set(key, response.then(async (reply) => ({
          url: reply.url,
          status: reply.status,
          raw: await reply.clone().text(),
        })).catch(() => null));
        if (!pending.size) window.fetch = send;
      }
      return response;
    };
    return bodies;
  }, keys);
  const pending = new Set(keys);
  return async <T = unknown>(response: Response): Promise<T> => {
    const url = new URL(response.url());
    const key = `${response.request().method()} ${url.pathname}${url.search}`;
    expect(url.origin).toBe("http://127.0.0.1:5175");
    expect(pending.delete(key), key).toBe(true);
    const sample = await samples.evaluate((bodies, key) => bodies.get(key), key);
    if (!pending.size) await samples.dispose();
    if (!sample) throw Error(`Missing browser response for ${key}`);
    expect(sample.url).toBe(response.url());
    expect(sample.status).toBe(response.status());
    return JSON.parse(sample.raw);
  };
}
