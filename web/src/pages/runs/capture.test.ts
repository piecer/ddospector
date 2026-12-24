import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { captureLimit, compareCaptures, recordLimit } from "./capture";

const sample = (name: string, side = "ingress") =>
  new Uint8Array(readFileSync(`public/evidence-samples-v1/${name}-${side}.pcap`));
const ingress = sample("complete");
const header = ingress.slice(0, 24);
const first = ingress.slice(24, 128);
const records = (...rows: Uint8Array[]) => new Uint8Array(Buffer.concat([header, ...rows]));
const range = { minimum: 95, maximum: 100 };

describe("local capture comparison", () => {
  it.each([
    ["complete", 10, "WITHIN_RANGE", "COMPLETE_SYNTHETIC"],
    ["violation", 9, "OUTSIDE_RANGE", "COMPLETE_SYNTHETIC"],
    ["unknown", 9, "OUTSIDE_RANGE", "UNKNOWN"],
  ] as const)(
    "compares the actual %s files, independently of coverage",
    async (id, matched, comparison, coverage) => {
      const result = await compareCaptures(sample(id), sample(id, "egress"), range);
      expect(result).toMatchObject({
        matched,
        comparison,
        coverage,
        sample_id: id,
        ingress_only: 10 - matched,
        egress_only: 0,
        match_basis_points: 1000 * matched,
        ingress: { records: 10, tcp: 10, udp: 0 },
        egress: { records: matched },
        scenario_evaluation: "NOT_EVALUATED",
        defense_verdict: null,
      });
    },
  );

  it("counts duplicates once per occurrence and compares exact fractions before display rounding", async () => {
    const second = ingress.slice(128, 232);
    const result = await compareCaptures(
      records(first, first, second),
      records(first, second, second),
      { minimum: 0, maximum: 66 },
    );
    expect(result).toMatchObject({
      matched: 2,
      ingress_only: 1,
      egress_only: 1,
      match_basis_points: 6666,
      comparison: "OUTSIDE_RANGE",
      sample_id: null,
      coverage: "UNKNOWN",
    });
    expect(result.ingress.unmatched_examples).toEqual([2]);
    expect(result.egress.unmatched_examples).toEqual([3]);
  });

  it("compares a nonzero fraction above a zero ceiling even when displayed as 0.00%", async () => {
    const data = new Uint8Array(header.length + 10001 * first.length);
    data.set(header);
    for (let i = header.length; i < data.length; i += first.length) data.set(first, i);
    const result = await compareCaptures(data, records(first), { minimum: 0, maximum: 0 });
    expect(result).toMatchObject({
      matched: 1,
      match_basis_points: 0,
      comparison: "OUTSIDE_RANGE",
    });
  });

  it("distinguishes missing ingress, an empty egress and the same capture twice", async () => {
    expect(await compareCaptures(header, ingress, range)).toMatchObject({
      match_basis_points: null,
      comparison: "NO_BASIS",
    });
    expect(await compareCaptures(ingress, header, range)).toMatchObject({
      match_basis_points: 0,
      ingress_only: 10,
    });
    expect(await compareCaptures(ingress, ingress, range)).toMatchObject({
      matched: 10,
      identical_files: true,
      coverage: "UNKNOWN",
    });
  });

  it("rejects invalid bounds or truncated files instead of evaluating a valid prefix", async () => {
    await expect(compareCaptures(ingress, ingress, { minimum: 100, maximum: 99 })).rejects.toThrow(
      "RANGE",
    );
    await expect(compareCaptures(ingress, ingress.slice(0, -1), range)).rejects.toThrow(
      "egress:TRUNCATED",
    );
    await expect(compareCaptures(ingress, new Uint8Array(24), range)).rejects.toThrow(
      "egress:FORMAT",
    );
  });

  it("reads both record byte orders and time precisions without rounding timestamps", async () => {
    for (const little of [true, false])
      for (const nanos of [true, false]) {
        const data = records(first),
          v = new DataView(data.buffer);
        v.setUint32(0, nanos ? 0xa1b23c4d : 0xa1b2c3d4, little);
        v.setUint16(4, 2, little);
        v.setUint16(6, 4, little);
        v.setUint32(16, 65535, little);
        v.setUint32(20, 1, little);
        v.setUint32(24, 1700000000, little);
        v.setUint32(28, 1, little);
        v.setUint32(32, 88, little);
        v.setUint32(36, 88, little);
        const result = await compareCaptures(data, records(first), range);
        expect(result.ingress.first_timestamp_ns).toBe(
          nanos ? "1700000000000000001" : "1700000000000001000",
        );
        expect(result.matched).toBe(1);
        v.setUint32(28, nanos ? 1e9 : 1e6, little);
        await expect(compareCaptures(data, header, range)).rejects.toThrow("ingress:MALFORMED");
      }
  });

  it("ignores L2, VLAN, TTL and capture time but not endpoint or transport differences", async () => {
    const tag = new Uint8Array(
      Buffer.concat([first.slice(0, 28), new Uint8Array([0x81, 0, 0, 3]), first.slice(28)]),
    );
    tag[8] += 4;
    tag[12] += 4;
    tag[16] ^= 1;
    tag[42] ^= 1;
    const address = first.slice(),
      content = first.slice();
    address[42] ^= 1;
    content[content.length - 1] ^= 1;
    const result = await compareCaptures(
      records(first, first, first),
      records(tag, address, content),
      range,
    );
    expect(result).toMatchObject({ matched: 1, ingress_only: 2, egress_only: 2 });
  });

  it("keeps UDP, excludes other protocols and fragments, and rejects impossible lengths", async () => {
    const udp = first.slice(),
      other = first.slice(),
      fragment = first.slice();
    udp[39] = 17;
    new DataView(udp.buffer).setUint16(54, udp.length - 50);
    other[28] = 0x86;
    other[29] = 0xdd;
    fragment[36] = 0x20;
    const result = await compareCaptures(records(other, udp, fragment), records(udp), range);
    expect(result).toMatchObject({
      matched: 1,
      ingress: { udp: 1, tcp: 0, excluded: 2, comparable: 1 },
    });
    expect(await compareCaptures(ingress, records(other), range)).toMatchObject({
      match_basis_points: null,
      comparison: "NO_BASIS",
    });
    udp[55]--;
    await expect(compareCaptures(ingress, records(udp), range)).rejects.toThrow("egress:MALFORMED");
    const cut = first.slice();
    cut[12]++;
    await expect(compareCaptures(records(cut), header, range)).rejects.toThrow("ingress:TRUNCATED");
  });

  it("bounds both the file and record count, and retains only the first ten unmatched indices", async () => {
    const data = new Uint8Array(header.length + (recordLimit + 1) * first.length);
    data.set(header);
    for (let i = header.length; i < data.length; i += first.length) data.set(first, i);
    const full = await compareCaptures(data.subarray(0, data.length - first.length), header, range);
    expect(full.ingress_only).toBe(recordLimit);
    expect(full.ingress.unmatched_examples).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await expect(compareCaptures(header, data, range)).rejects.toThrow("egress:LIMIT");
    await expect(compareCaptures(new Uint8Array(captureLimit + 1), header, range)).rejects.toThrow(
      "ingress:LIMIT",
    );
  });
});
