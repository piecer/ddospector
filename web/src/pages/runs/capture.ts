// Local observations only. This is not a retained Run or an Evidence v1 report.
import { sha256 } from "../../lib/sha256";
import { sampleCatalog } from "../evidence/catalog";
import type { Side } from "../evidence/types";

export const captureLimit = 8 * 1024 * 1024;
export const recordLimit = 65536;
export type MatchRange = { minimum: number; maximum: number };
export type Comparison = Awaited<ReturnType<typeof compareCaptures>>;

export function validRange({ minimum, maximum }: MatchRange) {
  return (
    Number.isInteger(minimum) &&
    Number.isInteger(maximum) &&
    minimum >= 0 &&
    minimum <= maximum &&
    maximum <= 100
  );
}

function parse(bytes: Uint8Array<ArrayBuffer>, side: Side, offsets?: bigint[]) {
  function requireData(ok: boolean, code: string) {
    if (!ok) throw Error(`${side}:${code}`);
  }
  requireData(bytes.length <= captureLimit, "LIMIT");
  requireData(bytes.length >= 24, "TRUNCATED");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const magic = view.getUint32(0);
  const little = magic === 0xd4c3b2a1 || magic === 0x4d3cb2a1;
  const nanos = magic === 0xa1b23c4d || magic === 0x4d3cb2a1;
  const u32 = (i: number) => view.getUint32(i, little);
  requireData(
    (little || nanos || magic === 0xa1b2c3d4) &&
      view.getUint16(4, little) === 2 &&
      view.getUint16(6, little) === 4 &&
      u32(20) === 1,
    "FORMAT",
  );
  const snap = u32(16);
  requireData(snap > 0, "FORMAT");
  const keys: (string | null)[] = [];
  const counts = new Map<string, number>();
  let tcp = 0,
    udp = 0,
    wireBytes = 0;
  let first: bigint | undefined,
    last: bigint | undefined,
    ordered = true;
  for (let pos = 24; pos < bytes.length;) {
    requireData(keys.length < recordLimit, "LIMIT");
    requireData(pos + 16 <= bytes.length, "TRUNCATED");
    const frac = u32(pos + 4),
      size = u32(pos + 8),
      original = u32(pos + 12);
    requireData(
      frac < (nanos ? 1e9 : 1e6) && size <= snap && size <= original && size >= 14,
      "MALFORMED",
    );
    requireData(size === original && pos + 16 + size <= bytes.length, "TRUNCATED");
    const time = BigInt(u32(pos)) * 1000000000n + BigInt(frac) * (nanos ? 1n : 1000n);
    if (last !== undefined && time < last) ordered = false;
    first ??= time;
    offsets?.push(time - first);
    last = time;
    wireBytes += size;
    const end = pos + 16 + size;
    let ip = pos + 16 + 14;
    pos = end;
    keys.push(null);
    // Skip unsupported records explicitly. A corrupt or cut record fails the whole file.
    let type = view.getUint16(ip - 2);
    while (type === 0x8100 || type === 0x88a8) {
      requireData(ip + 4 <= end, "MALFORMED");
      ip += 4;
      type = view.getUint16(ip - 2);
    }
    if (type !== 0x0800) continue;
    requireData(ip + 20 <= end && bytes[ip] >> 4 === 4, "MALFORMED");
    const payload = ip + (bytes[ip] & 15) * 4,
      stop = ip + view.getUint16(ip + 2);
    const fragment = view.getUint16(ip + 6);
    requireData(
      payload >= ip + 20 && payload <= stop && stop <= end && !(fragment & 0x8000),
      "MALFORMED",
    );
    if (fragment & 0x3fff) continue;
    const protocol = bytes[ip + 9];
    if (protocol === 6) {
      requireData(payload + 20 <= stop, "MALFORMED");
      const length = (bytes[payload + 12] >> 4) * 4;
      requireData(length >= 20 && payload + length <= stop, "MALFORMED");
      tcp++;
    } else if (protocol === 17) {
      requireData(
        payload + 8 <= stop && view.getUint16(payload + 4) === stop - payload,
        "MALFORMED",
      );
      udp++;
    } else continue;
    // Lossless binary keys stay in the worker. Ignore L2, IPv4 TTL and timestamps,
    // but keep addresses, protocol and every transport byte (including checksum).
    let key = String.fromCharCode(protocol, ...bytes.subarray(ip + 12, ip + 20));
    for (let i = payload; i < stop; i += 4096) {
      key += String.fromCharCode(...bytes.subarray(i, Math.min(stop, i + 4096)));
    }
    keys[keys.length - 1] = key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    keys,
    counts,
    stats: {
      size_bytes: bytes.length,
      wire_bytes: wireBytes,
      records: keys.length,
      tcp,
      udp,
      comparable: tcp + udp,
      excluded: keys.length - tcp - udp,
      first_timestamp_ns: first?.toString() ?? null,
      last_timestamp_ns: last?.toString() ?? null,
      timestamps_ordered: ordered,
    },
  };
}

// Consume each occurrence at most once. Examples use the original 1-based record numbers.
function difference(keys: (string | null)[], available: Map<string, number>) {
  let count = 0;
  const examples: number[] = [];
  keys.forEach((key, index) => {
    if (key === null) return;
    const left = available.get(key) ?? 0;
    if (left) available.set(key, left - 1);
    else {
      count++;
      if (examples.length < 10) examples.push(index + 1);
    }
  });
  return { count, examples };
}

export async function compareCaptures(
  ingress: Uint8Array<ArrayBuffer>,
  egress: Uint8Array<ArrayBuffer>,
  range: MatchRange,
) {
  if (!validRange(range)) throw Error("RANGE");
  const { minimum, maximum } = range;
  const a = parse(ingress, "ingress"),
    b = parse(egress, "egress");
  const before = difference(a.keys, b.counts),
    after = difference(b.keys, a.counts);
  const n = a.stats.comparable,
    matched = n - before.count;
  const [left, right] = await Promise.all([sha256(ingress), sha256(egress)]);
  const sample = sampleCatalog.find(
    (row) => row.ingress.sha256 === left && row.egress.sha256 === right,
  );
  // A non-empty capture with no comparable records is not an empty capture.
  const basis = n > 0 && (b.stats.records === 0 || b.stats.comparable > 0);
  return {
    kind: "local_pcap_comparison_v1",
    scope: "OBSERVED_RECORDS_ONLY",
    method: "IPV4_ENDPOINTS_PROTOCOL_TRANSPORT_BYTES_MULTISET",
    checksums_verified: false,
    sample_id: sample?.sample_id ?? null,
    coverage: sample?.coverage ?? "UNKNOWN",
    provenance: sample ? "SYNTHETIC" : "UNVERIFIED",
    identical_files: left === right,
    ingress: { ...a.stats, sha256: left, unmatched_examples: before.examples },
    egress: { ...b.stats, sha256: right, unmatched_examples: after.examples },
    matched,
    ingress_only: before.count,
    egress_only: after.count,
    match_basis_points: basis ? Math.floor((10000 * matched) / n) : null,
    range: { minimum, maximum },
    comparison: !basis
      ? "NO_BASIS"
      : minimum * n <= 100 * matched && 100 * matched <= maximum * n
        ? "WITHIN_RANGE"
        : "OUTSIDE_RANGE",
    scenario_evaluation: "NOT_EVALUATED",
    defense_verdict: null,
  } as const;
}

// Compare ordered match keys AND relative times; do not retain packet keys in reports.
export function sameIngressProfile(left: Uint8Array<ArrayBuffer>, right: Uint8Array<ArrayBuffer>) {
  const a: bigint[] = [],
    b: bigint[] = [];
  const before = parse(left, "ingress", a),
    after = parse(right, "ingress", b);
  return (
    before.keys.length > 0 &&
    before.keys.length === after.keys.length &&
    before.keys.every((key, i) => key !== null && key === after.keys[i] && a[i] === b[i])
  );
}
