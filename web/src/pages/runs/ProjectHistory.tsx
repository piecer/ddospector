import { useState } from "react";
import { diagnose } from "./diagnosis";
import { Diagnosis } from "./Diagnosis.tsx";
import { Badge, Button, Field, Notice } from "../../components/ui";
import { canonical } from "../scenarios/json";
import { changeRecord, changeTargets, changeTime, validReference } from "./changeRecord";
import { metrics, summary, type Metric } from "./projectSummary";
import { type Scenario, type Project } from "./project";

type T = (en: string, ko: string) => string;
type Summary = ReturnType<typeof summary>;
type Result = Summary["results"][number];
export const titleOf = (s: Scenario) => `${s.name} · v${s.version}`;
function labels(t: T) {
  return {
    match: t("PCAP match", "PCAP 일치율"),
    detection: t("Detection offset", "첫 탐지 시차"),
    availability: t("Probe success", "점검 성공률"),
    latency: t("p95 response", "응답 p95"),
    cpu: t("Peak CPU", "CPU 최대"),
    memory: t("Peak memory", "메모리 최대"),
  };
}
const format = (k: Metric, n: number | null) =>
  n === null ? "—" : k === "detection" || k === "latency" ? `${n} ms` : `${(n / 100).toFixed(2)}%`;
function rules(s: Scenario) {
  const l = s.limits;
  return {
    match: `${s.range.minimum}–${s.range.maximum}%`,
    detection: `≤ ${l?.detection_ms} ms`,
    availability: `≥ ${l?.availability_pct}%`,
    latency: `≤ ${l?.latency_ms} ms`,
    cpu: `≤ ${l?.cpu_pct}%`,
    memory: `≤ ${l?.memory_pct}%`,
  };
}
export function Criteria({ s, t }: { s: Scenario; t: T }) {
  const names = labels(t),
    bounds = rules(s);
  return (
    <div className="project-criteria">
      {s.server && (
        <span className="project-source">
          {t("Server reference", "서버 참조")} · {s.server.id} · v{s.server.version} · SHA-256 {s.server.digest}
        </span>
      )}
      {metrics
        .filter((k) => k === "match" || s.limits)
        .map((k) => (
          <span key={k}>
            {names[k]} {bounds[k]}
          </span>
        ))}
      <span>
        {s.limits
          ? `${t("After ingress", "유입 종료 후 추가")} ${s.limits.tail_ms} ms`
          : t("PCAP only", "PCAP 단독")}
      </span>
    </div>
  );
}
function source(r: Result, t: T) {
  const pc = r.sample_id
    ? `${t("Synthetic PCAP", "합성 PCAP")} (${r.sample_id})`
    : t("Unverified PCAP", "미검증 PCAP");
  return !r.observations
    ? pc
    : `${pc} · ${r.observations.provenance === "SYNTHETIC" ? t("Synthetic observations", "합성 관측") : t("Unverified CSV", "미검증 CSV")}`;
}
function ComparisonTable({ data, row, t }: { data: Summary; row: Result; t: T }) {
  const names = labels(t),
    bounds = rules(data.scenarios[row.scenario]);
  const before = row.previous === null ? null : data.results[row.previous - 1];
  const statuses = {
    WITHIN: t("Within", "기준 이내"),
    OUTSIDE: t("Outside", "기준 이탈"),
    UNKNOWN: t("Unknown", "미확인"),
    NA: "—",
  };
  const changes = {
    IMPROVED: t("Improved", "개선"),
    WORSENED: t("Worsened", "악화"),
    UNCHANGED: t("Unchanged", "유지"),
    UNKNOWN: t("Not comparable", "비교 불가"),
  };
  return (
    <div className="project-metrics">
      <div className="metric-headers">
        <strong>{t("Measure", "항목")}</strong>
        <span>{t("Criteria", "기준")}</span>
        <span>{t("Previous → current", "이전 → 현재")}</span>
        <span>{t("Status", "대조")}</span>
        <span>{t("Change", "변화")}</span>
      </div>
      {metrics
        .filter((k) => row.criteria[k] !== "NA")
        .map((k) => (
          <div key={k}>
            <strong>{names[k]}</strong>
            <span>{bounds[k]}</span>
            <span>
              {before ? `${format(k, before.values[k])} → ` : ""}
              {format(k, row.values[k])}
            </span>
            <Badge
              tone={
                row.criteria[k] === "WITHIN"
                  ? "info"
                  : row.criteria[k] === "OUTSIDE"
                    ? "danger"
                    : "warning"
              }
            >
              {statuses[row.criteria[k]]}
            </Badge>
            <span className={`change-${row.changes[k]}`}>
              {before ? changes[row.changes[k]] : t("Baseline", "최초 기록")}
            </span>
          </div>
        ))}
    </div>
  );
}
function Numbers({ row, t }: { row: Result; t: T }) {
  const o = row.observations;
  return (
    <>
      <p>
        {source(row, t)} · {t("Match / ingress / egress", "일치 / 유입 / 유출")} {row.matched} /{" "}
        {row.ingress.comparable} / {row.egress.comparable} · {t("Excluded", "제외")}{" "}
        {row.ingress.records - row.ingress.comparable} /{" "}
        {row.egress.records - row.egress.comparable}
      </p>
      {row.ingress.sha256 === row.egress.sha256 && (
        <p>{t("Identical captures", "동일한 캡처 파일")}</p>
      )}
      {o && (
        <p>
          {t("Observation window", "관측 구간")} · {new Date(o.start_ms).toISOString()} →{" "}
          {new Date(o.end_ms).toISOString()} · {t("Detections / block events", "탐지 / 차단 기록")}{" "}
          {o.events.included ? `${o.detections} / ${o.events.included - o.detections}` : "—"} ·{" "}
          {t("Successful probes", "성공 점검")}{" "}
          {o.service.included ? `${o.successes} / ${o.service.included}` : "—"} ·{" "}
          {t("Mean CPU / memory", "평균 CPU / 메모리")} {format("cpu", o.mean_cpu_bp)} /{" "}
          {format("memory", o.mean_memory_bp)}
        </p>
      )}
    </>
  );
}
function Warning({ t }: { t: T }) {
  return (
    <p className="capture-note">
      {t(
        "Unverified local summaries, not a defense verdict. Compared with the last recorded trial of the same scenario version and source types. Closer to the PCAP band, higher probe success and lower delays or peaks are favorable. No comparison for missing metrics. Check the input windows and sampling conditions.",
        "원본을 재검증하지 않은 로컬 요약이며 방어 판정이 아닙니다. 같은 시나리오 버전·출처 유형의 직전 기록이 있을 때만 비교합니다. PCAP은 목표 범위에 가까울수록, 점검 성공률은 높을수록, 시차·지연·자원 최댓값은 낮을수록 개선입니다. 누락값은 비교하지 않습니다. 시험 구간과 표본 조건을 확인하세요.",
      )}
    </p>
  );
}
type Send = (text: string, filename: string) => void;

function ChangeRecordForm({
  report,
  index,
  t,
  disabled,
  send,
}: {
  report: ReturnType<typeof diagnose>;
  index: number;
  t: T;
  disabled: boolean;
  send: Send;
}) {
  const [reference, setReference] = useState("");
  const [time, setTime] = useState("");
  const [selection, select] = useState("");
  const [failed, setFailed] = useState(false);
  const trial = report.trials[index];
  const targets = changeTargets(report, index);
  if (!trial.window || !targets.length) return null;
  const end = trial.window[1];
  const applied = changeTime(time, end);
  const metric = selection || targets[0].metric;
  const valid = applied !== null && validReference(reference);
  const names = labels(t);
  function save() {
    if (!valid || disabled) return;
    try {
      const record = changeRecord(report, index, metric, reference, applied);
      send(canonical(record) + "\n", "change.json");
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <details className="project-server">
      <summary>{t("Create change record", "조치 기록 만들기")}</summary>
      <fieldset disabled={disabled} onChange={() => setFailed(false)}>
        <p>
          #{trial.sequence} · {t("Measurement ended", "관측 종료")} {end} (
          {new Date(end).toISOString()})
        </p>
        <Field label={t("Affected metric", "조치 대상 지표")}>
          <select value={metric} onChange={(e) => select(e.target.value)}>
            {targets.map((f) => (
              <option key={f.metric} value={f.metric}>
                {names[f.metric]} · {format(f.metric, f.value)}
              </option>
            ))}
          </select>
        </Field>
        <div className="project-pair">
          <Field
            label={t("Change reference", "조치 번호")}
            hint={t("Non-sensitive ID, e.g. CHG-72", "비민감 번호 예: CHG-72")}
          >
            <input
              value={reference}
              autoComplete="off"
              placeholder="CHG-72"
              aria-invalid={!!reference && !validReference(reference)}
              onChange={(e) => setReference(e.target.value)}
            />
          </Field>
          <Field
            label={t("Applied at (UTC epoch ms)", "적용 시각 (UTC epoch ms)")}
            hint={
              applied === null
                ? t(
                    "After this window and before the next measurement",
                    "관측 종료 후, 재측정 시작 전의 정수 밀리초",
                  )
                : new Date(applied).toISOString()
            }
          >
            <input
              value={time}
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={!!time && applied === null}
              onChange={(e) => setTime(e.target.value)}
            />
          </Field>
        </div>
        <p>
          {t(
            "Keep change.json separately. Run --verify-change with the three original sets. This statement is not an approval or proof of cause.",
            "프로젝트에 저장되지 않습니다. change.json을 따로 보관하고 원본 세 세트와 함께 --verify-change로 대조하세요. 이 기록은 승인이나 원인 증명이 아닙니다.",
          )}
        </p>
        {failed && (
          <Notice tone="danger">
            {t("Could not export the record.", "조치 기록을 내보내지 못했습니다.")}
          </Notice>
        )}
        <div className="button-row">
          <Button disabled={!valid || disabled} onClick={save}>
            {t("Download change record", "조치 기록 다운로드")}
          </Button>
        </div>
      </fieldset>
    </details>
  );
}

export function History({
  project,
  t,
  preview,
  show,
  send,
  disabled,
}: {
  project: Project;
  t: T;
  preview: boolean;
  show: (value: boolean) => void;
  send: Send;
  disabled: boolean;
}) {
  const [filter, setFilter] = useState("all"),
    [view, setView] = useState<number>();
  const diagnosis = diagnose(project);
  const data = summary(project),
    counts = data.criterion_counts;
  const filtered = data.results.filter((r) => filter === "all" || String(r.scenario) === filter);
  const row = filtered.find((r) => r.sequence === view) ?? filtered.at(-1);
  const item = (r: Result) =>
    `#${r.sequence} · ${titleOf(project.scenarios[r.scenario])} · ${r.compared_at}`;
  const deltaTitle = (r: Result) =>
    r.previous === null ? `#${r.sequence}` : `#${r.previous} → #${r.sequence}`;
  if (preview)
    return (
      <article className="project-review">
        <div className="button-row">
          <Button onClick={() => show(false)}>{t("Back to history", "이력으로 돌아가기")}</Button>
          <Button variant="primary" onClick={() => window.print()}>
            {t("Print project / Save PDF", "프로젝트 인쇄 / PDF 저장")}
          </Button>
        </div>
        <h2>
          DDoSpector · {t("Project report", "프로젝트 보고서")} · {project.name}
        </h2>
        <p>
          {t("Recorded trials", "기록한 시험")} {data.results.length} ·{" "}
          {t(
            "Across all trials: within / outside / unknown / not applied",
            "전체 기록의 항목 수: 기준 이내 / 이탈 / 미확인 / 미적용",
          )}{" "}
          {counts.WITHIN} / {counts.OUTSIDE} / {counts.UNKNOWN} / {counts.NA}
        </p>
        <Warning t={t} />
        {data.scenarios.map((s, i) => {
          const rows = data.results.filter((r) => r.scenario === i);
          return (
            <section key={i}>
              <h3>
                {titleOf(s)} · {rows.length} {t("trials", "건")}
              </h3>
              <Criteria s={s} t={t} />
              {rows.map((r) => (
                <div className="project-item" key={r.sequence}>
                  <h4>
                    {deltaTitle(r)} · {t("Compared at", "비교 시각")} {r.compared_at}
                  </h4>
                  <Numbers row={r} t={t} />
                  <ComparisonTable data={data} row={r} t={t} />
                  <Diagnosis report={diagnosis} index={r.sequence - 1} t={t} />
                </div>
              ))}
            </section>
          );
        })}
      </article>
    );
  return (
    <section className="project-history">
      <div className="button-row">
        <h3>
          {t("Trial history", "시험 이력")} · {data.results.length}
        </h3>
        <Button disabled={disabled} onClick={() => show(true)}>
          {t("Preview project report", "프로젝트 보고서 보기")}
        </Button>
      </div>
      <div className="project-pair">
        <Field label={t("History filter", "이력 필터")}>
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setView(undefined);
            }}
          >
            <option value="all">{t("All versions", "전체 버전")}</option>
            {data.scenarios.map((s, i) => (
              <option key={i} value={i}>
                {titleOf(s)}
              </option>
            ))}
          </select>
        </Field>
        {row ? (
          <Field label={t("Recorded trial", "조회할 시험")}>
            <select value={row.sequence} onChange={(e) => setView(Number(e.target.value))}>
              {filtered
                .slice()
                .reverse()
                .map((r) => (
                  <option value={r.sequence} key={r.sequence}>
                    #{r.sequence} · {r.compared_at.slice(0, 19).replace("T", " ")} UTC
                  </option>
                ))}
            </select>
          </Field>
        ) : (
          <p>{t("No trials in this version.", "이 버전의 기록이 없습니다.")}</p>
        )}
      </div>
      {row && (
        <section aria-label={t("Trend comparison", "변화 비교")}>
          <div className="button-row">
            <Button
              disabled={row === filtered[0]}
              onClick={() => setView(filtered[filtered.indexOf(row) - 1]?.sequence)}
            >
              {t("Previous trial", "이전 시험")}
            </Button>
            <Button
              disabled={row === filtered.at(-1)}
              onClick={() => setView(filtered[filtered.indexOf(row) + 1]?.sequence)}
            >
              {t("Next trial", "다음 시험")}
            </Button>
            <span>{item(row)}</span>
          </div>
          <h4>
            {t("Trend comparison", "변화 비교")} · {deltaTitle(row)}
          </h4>
          <Numbers row={row} t={t} />
          <ComparisonTable data={data} row={row} t={t} />
          <Diagnosis report={diagnosis} index={row.sequence - 1} t={t} />
          {!project.scenarios[row.scenario].server && (
            <ChangeRecordForm
              key={row.sequence}
              report={diagnosis}
              index={row.sequence - 1}
              t={t}
              disabled={disabled}
              send={send}
            />
          )}
          <details>
            <summary>{t("Input digests and counts", "입력 지문 및 집계")}</summary>
            <pre>{JSON.stringify(row, null, 2)}</pre>
          </details>
          <Warning t={t} />
        </section>
      )}
    </section>
  );
}
