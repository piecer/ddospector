export type ConsoleFact = { text: string; url: string };
export type MetadataResponse = {
  order: number;
  url: string;
  method: string;
  status: number;
  code?: string;
};

export function unexpectedConsole(
  errors: readonly ConsoleFact[],
  responses: readonly MetadataResponse[],
  origin: string,
): ConsoleFact[] {
  return matchMetadataConsole(errors, responses, origin).unexpected;
}

// Return the actual responses paired with console records, not just URLs:
// consecutive busy reads can share a URL and still need distinct evidence.
export function matchMetadataConsole(
  errors: readonly ConsoleFact[],
  responses: readonly MetadataResponse[],
  origin: string,
) {
  const urls = new Set(
    ["runtime", "sessions", "tools/runtime", "tools/fence"].map(
      (path) => `${origin}/api/v1/chat/${path}`,
    ),
  );
  const recovered = responses.filter(
    (busy) =>
      urls.has(busy.url) &&
      busy.method === "GET" &&
      busy.status === 429 &&
      busy.code === "CHAT_BUSY" &&
      responses.some(
        (next) =>
          next.order > busy.order &&
          next.url === busy.url &&
          next.method === "GET" &&
          next.status === 200,
      ),
  );
  const matched = new Set<MetadataResponse>();
  const unexpected = errors.filter((error) => {
    if (
      error.text !==
      "Failed to load resource: the server responded with a status of 429 (Too Many Requests)"
    )
      return true;
    const index = recovered.findIndex((busy) => busy.url === error.url);
    if (index < 0) return true;
    matched.add(recovered.splice(index, 1)[0]);
    return false;
  });
  return { matched, unexpected };
}
