import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { History } from "./ProjectHistory";
import { append, createProject, type Project } from "./project";
import { compareCaptures } from "./capture";
import { collect, defaults } from "./telemetry";
import { Diagnosis } from "./Diagnosis.tsx";
import { diagnose } from "./diagnosis";

async function historyWithMetrics(observations: [number, number, number][]) {
  const range = { minimum: 95, maximum: 100 };
  const scenario = { name: "서비스", version: 1, limits: defaults, range };
  let project: Project = { ...createProject("비교"), scenarios: [scenario] };
  for (const [time, latency, cpu] of observations) {
    const file = (side: string) => {
      const data = readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
      for (let pos = 24; pos < data.length; pos += 16 + data.readUInt32LE(pos + 8))
        data.writeUInt32LE(time, pos);
      return new Uint8Array(data);
    };
    const pair = await compareCaptures(file("ingress"), file("egress"), range);
    const encode = (text: string) => new TextEncoder().encode(text);
    project = append(project, 0, {
      ...pair,
      compared_at: new Date(time * 1000).toISOString(),
      observations: await collect(pair, defaults, {
        events: encode(`timestamp_ms,event\n${time * 1000},DETECT`),
        service: encode(`timestamp_ms,ok,latency_ms\n${time * 1000},1,${latency}`),
        resources: encode(`timestamp_ms,cpu_pct,memory_pct\n${time * 1000},${cpu},60`),
      }),
    });
  }
  return diagnose(project);
}

it("distinguishes recurrence from a single return in the selected summary and links all three trials", async () => {
  const report = await historyWithMetrics([
    [100, 650, 40],
    [120, 300, 40],
    [140, 525, 40],
  ]);
  const t = (_en: string, ko: string) => ko;
  const view = render(<Diagnosis report={report} index={2} t={t} />);
  const trend = screen.getByRole("region", { name: "세 번의 관측 추적" });
  expect(trend).toHaveTextContent("요약 기준 · 재이탈");
  expect(trend).toHaveTextContent("#1 → #2 → #3");
  expect(trend).toHaveTextContent("성공 응답 p95 · 650 ms → 300 ms → 525 ms");
  expect(trend).toHaveTextContent("재이탈 구간의 서비스·장비 기록을 대조하세요");
  view.rerender(<Diagnosis report={report} index={1} t={t} />);
  expect(screen.queryByRole("region", { name: "세 번의 관측 추적" })).toBeNull();
});

it("names both directions of an in-band trade-off without claiming a recovery", async () => {
  const report = await historyWithMetrics([
    [100, 400, 50],
    [120, 300, 60],
  ]);
  render(<Diagnosis report={report} index={1} t={(_en, ko) => ko} />);
  const r = screen.getByRole("region", { name: "방어 진단" });
  expect(r).toHaveTextContent("개선·악화 동시 관측");
  expect(r).toHaveTextContent("개선 항목 · 성공 응답 p95");
  expect(r).toHaveTextContent("악화 항목 · CPU 최대");
  expect(r).not.toHaveTextContent("기준 복귀");
});

it("keeps findings, evidence and retest limits bound to each selected trial and print view", async () => {
  const range = { minimum: 95, maximum: 100 };
  const scenario = { name: "서비스", version: 1, limits: defaults, range };
  let project: Project = { ...createProject("대조"), scenarios: [scenario] };
  for (const id of ["violation", "complete"]) {
    const file = (side: string) =>
      new Uint8Array(readFileSync(`public/evidence-samples-v1/${id}-${side}.pcap`));
    const pair = await compareCaptures(file("ingress"), file("egress"), range);
    project = append(project, 0, {
      ...pair,
      observations: await collect(pair, defaults, "example"),
      compared_at: "2026-01-01T00:00:00.000Z",
    });
  }
  const props = {
    project,
    preview: false,
    disabled: false,
    show: () => {},
    t: (_en: string, ko: string) => ko,
  };
  const { rerender } = render(<History {...props} />);
  const review = () => screen.getByRole("region", { name: "방어 진단" });
  expect(review()).toHaveTextContent("효과 판단 보류");
  expect(review()).toHaveTextContent("합성 자료");
  fireEvent.click(screen.getByRole("button", { name: "이전 시험" }));
  expect(review()).toHaveTextContent("75.00%");
  expect(review()).toHaveTextContent("기준 이탈 4");
  expect(review()).toHaveTextContent("근거 부족 0");
  expect(review()).toHaveTextContent("합성 PCAP");
  expect(review()).not.toHaveTextContent("SYNTHETIC/SYNTHETIC");
  expect(review()).toHaveTextContent("상한 초과");
  expect(review()).toHaveTextContent("≥ 99%");
  expect(review()).toHaveTextContent("같은 구간");
  expect(review()).toHaveTextContent(project.records[0].observations!.service.sha256!.slice(0, 12));
  expect(review()).toHaveTextContent("측정 실패 시각");
  rerender(<History {...props} preview t={(en) => en} />);
  expect(screen.getAllByRole("region", { name: "Defense diagnostics" })).toHaveLength(2);
  expect(screen.getByText(/Check failed probe timestamps/)).toBeVisible();
});
