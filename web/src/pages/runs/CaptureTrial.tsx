import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, ArrowRightLeft, FileCheck2, ShieldCheck } from "lucide-react";
import { Badge, Button, Field, Notice, PageHeader, Panel } from "../../components/ui";
import type { Locale } from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import { loadSample } from "../evidence/client";
import { download } from "../evidence/export";
import type { Side } from "../evidence/types";
import { captureLimit, validRange, type Comparison } from "./capture";
import TrialWorker from "./capture.worker?worker&inline";
import type { TrialInput, TrialOutput } from "./capture.worker";
import { channels, csvLimit, headers, type Channel, type Observations } from "./telemetry";
import {
  logError,
  newOptions,
  ObservationFields,
  ObservationReport,
  selectedLimits,
} from "./TrialObservations";
import "./capture.css";
import { ProjectDesk } from "./ProjectDesk";
import { Diagnosis } from "./Diagnosis.tsx";
import { ReviewHistory } from "./ReviewHistory";
import { diagnoseEntry } from "./diagnosis";
import type { Settings } from "./project";

type Source = NonNullable<Comparison["sample_id"]> | "files";
type Entry = Comparison & { compared_at: string; observations?: Observations };
const sides = ["ingress", "egress"] as const;
const percent = (r: Comparison) =>
  r.match_basis_points === null ? "—" : `${(r.match_basis_points / 100).toFixed(2)}%`;

function initialLanguage(): Locale {
  const lang = new URLSearchParams(location.search).get("lang");
  if (lang === "ko" || lang === "en") return lang;
  return navigator.language.startsWith("ko") ? "ko" : "en";
}

function failureText(code: string, locale: Locale) {
  const t = (en: string, ko: string) => choose(locale, en, ko);
  const reason = logError(code, t);
  if (reason) return reason;
  const [side, issue] = code.split(":");
  const prefix =
    side === "ingress"
      ? t("Ingress: ", "유입: ")
      : side === "egress"
        ? t("Egress: ", "유출: ")
        : "";
  switch (issue ?? side) {
    case "LIMIT":
      return (
        prefix +
        t(
          "Limit exceeded: 8 MiB or 65,536 records per file.",
          "파일당 8 MiB 또는 65,536개 레코드 한도를 초과했습니다.",
        )
      );
    case "TRUNCATED":
      return (
        prefix +
        t(
          "Incomplete file or shortened packet. Use a full capture.",
          "파일이나 패킷이 잘렸습니다. 전체 길이로 캡처한 파일을 선택하세요.",
        )
      );
    case "FORMAT":
      return (
        prefix +
        t(
          "Use classic Ethernet PCAP 2.4, not PCAPNG.",
          "PCAPNG가 아닌 Ethernet PCAP 2.4로 내보내세요.",
        )
      );
    case "MALFORMED":
      return (
        prefix +
        t(
          "Invalid packet length or timestamp. No partial result was used.",
          "패킷 길이 또는 시각이 잘못됐습니다. 일부만 비교하지 않았습니다.",
        )
      );
    case "SAMPLE":
      return t(
        "Sample unavailable or integrity check failed. Try local files.",
        "샘플을 불러오거나 무결성을 확인할 수 없습니다. 내 파일을 사용해 보세요.",
      );
    case "DOWNLOAD":
      return t(
        "Download failed. Check your browser permissions.",
        "다운로드하지 못했습니다. 브라우저 권한을 확인하세요.",
      );
    case "TIMEOUT":
      return t(
        "Comparison timed out. Select a shorter capture window.",
        "비교 시간이 초과됐습니다. 더 짧은 구간을 선택하세요.",
      );
    default:
      return (
        prefix +
        t(
          "Unable to read or compare the files. Check the files and worker permissions.",
          "파일과 브라우저의 작업자 실행 권한을 확인하세요.",
        )
      );
  }
}

export function CaptureTrial({ samples = loadSample }: { samples?: typeof loadSample }) {
  const localServer = samples === loadSample && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)
    && ["http:", "https:"].includes(location.protocol);
  const [locale, setLocale] = useState(initialLanguage);
  const t = (en: string, ko: string) => choose(locale, en, ko);
  const [source, setSource] = useState<Source>("complete");
  const [files, setFiles] = useState<Partial<Record<Side, File>>>({});
  const [options, setOptions] = useState(newOptions);
  const [pairEpoch, setPairEpoch] = useState(0);
  const limits = selectedLimits(options);
  const missing = options.enabled && source === "files" && !channels.some((k) => options.files[k]);
  const blocked =
    options.enabled &&
    (!limits || missing || channels.some((k) => (options.files[k]?.size ?? 0) > csvLimit));
  const [low, setLow] = useState("95"),
    [high, setHigh] = useState("100");
  const [recent, setRecent] = useState<Entry[]>([]);
  const [report, setReport] = useState<Entry>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [viewHistory, setViewHistory] = useState(false);
  const [projectActions, setProjectActions] = useState<HTMLDivElement | null>(null);
  const inputSource = useRef<HTMLSelectElement>(null);
  const active = useRef<AbortController | null>(null);
  const release = useRef<(() => void) | null>(null);
  const range = { minimum: Number(low), maximum: Number(high) };
  const ready = /^\d{1,3}$/.test(low) && /^\d{1,3}$/.test(high) && validRange(range);
  const oversize = source === "files" && sides.find((s) => (files[s]?.size ?? 0) > captureLimit);
  const title = viewHistory
    ? t("Review history", "검토 이력")
    : t("Compare PCAP files", "PCAP 비교 시험");
  const label = (side: Side) =>
    side === "ingress" ? t("Ingress PCAP", "유입 PCAP") : t("Egress PCAP", "유출 PCAP");
  const sourceNames = {
    files: t("My files · ingress and egress", "내 파일 · 유입 및 유출"),
    complete: t("Sample A · complete pair", "샘플 A · 전체 일치"),
    violation: t("Sample B · one missing record", "샘플 B · 레코드 1개 누락"),
    unknown: t("Sample C · coverage unknown", "샘플 C · 수집 범위 불명"),
  };
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = `${title} · DDoSpector`;
  }, [locale, title]);
  useEffect(
    () => () => {
      active.current?.abort();
      release.current?.();
    },
    [],
  );

  function invalidate() {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setReport(undefined);
    setError("");
  }
  function clear() {
    invalidate();
    release.current?.();
    setRecent([]);
    setFiles({});
    setOptions(newOptions());
    setSource("complete");
    setLow("95");
    setHigh("100");
  }
  function applySettings(settings: Settings, clearFiles: boolean) {
    invalidate();
    setLow(String(settings.range.minimum));
    setHigh(String(settings.range.maximum));
    const next = newOptions();
    if (settings.limits) {
      next.enabled = true;
      if (!clearFiles) next.files = options.files;
      for (const k of Object.keys(next.limits) as (keyof typeof next.limits)[])
        next.limits[k] = String(settings.limits[k]);
    }
    setOptions(next);
  }
  function template(channel: Channel) {
    try {
      release.current?.();
      release.current = download(
        headers[channel] + "\r\n",
        "text/csv;charset=utf-8",
        `${channel}.csv`,
      );
    } catch {
      setError("DOWNLOAD");
    }
  }
  function save(entry: Entry) {
    try {
      release.current?.();
      const { observations, compared_at, ...capture } = entry;
      const document = observations
        ? {
            kind: "local_trial_report_v1",
            compared_at,
            capture,
            observations,
            scenario_evaluation: "NOT_EVALUATED",
            defense_verdict: null,
          }
        : entry;
      release.current = download(
        JSON.stringify(document, null, 2),
        "application/json",
        `${observations ? "trial-report" : "capture-comparison"}-${compared_at.replace(/[:.]/g, "-")}.json`,
      );
      if (error === "DOWNLOAD") setError("");
    } catch {
      setError("DOWNLOAD");
    }
  }
  async function run() {
    if (projectBusy || active.current || !ready || oversize || blocked || !limits) return;
    const owner = new AbortController();
    active.current = owner;
    setError("");
    setReport(undefined);
    setBusy(true);
    let worker: Worker | undefined;
    const timeout = setTimeout(() => finish({ error: "TIMEOUT" }), 30000);
    owner.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        worker?.terminate();
      },
      { once: true },
    );
    function finish(output: TrialOutput) {
      if (owner.signal.aborted || active.current !== owner) return;
      invalidate();
      if ("error" in output) setError(output.error);
      else {
        const entry = {
          ...output.report,
          observations: output.observations,
          compared_at: new Date().toISOString(),
        };
        setReport(entry);
        setRecent((prev) => [entry, ...prev.slice(0, 4)]);
      }
    }
    let loadingSample = source !== "files";
    try {
      const pair = source === "files" ? files : await samples(source, owner.signal);
      loadingSample = false;
      if (owner.signal.aborted) return;
      const { ingress, egress } = pair;
      if (!ingress || !egress) return finish({ error: "READ" });
      worker = new TrialWorker();
      worker.onmessage = (event: MessageEvent<TrialOutput>) => finish(event.data);
      worker.onerror = worker.onmessageerror = () => finish({ error: "READ" });
      const extra = options.enabled
        ? { limits, source: source === "files" ? options.files : ("example" as const) }
        : undefined;
      worker.postMessage({ files: { ingress, egress }, range, extra } satisfies TrialInput);
    } catch {
      finish({ error: loadingSample ? "SAMPLE" : "READ" });
    }
  }

  return (
    <main className="capture-trial" data-history={viewHistory || undefined}>
      <PageHeader
        eyebrow="DDoSpector / OFFLINE"
        title={title}
        description={
          viewHistory
            ? t(
                "Compare follow-ups in a CLI report. Files stay in this tab and are not saved to projects.",
                "CLI 보고서에서 두 후속 관측을 대조합니다. 이 탭에서만 열며 프로젝트에 저장하지 않습니다.",
              )
            : localServer
              ? t(
                  "PCAP and CSV files stay in this browser. Project summaries are sent only when you choose server save.",
                  "PCAP·CSV 원본은 브라우저에 남습니다. 서버 저장을 선택할 때만 프로젝트 요약을 전송합니다.",
                )
              : t(
                  "Compare two captures locally. Save projects in this browser or to a file. No upload or device connection.",
                  "두 지점의 캡처를 비교하고 시험 프로젝트를 브라우저나 파일에 저장합니다. 업로드나 장비 접속은 없습니다.",
                )
        }
        actions={
          <>
            <Button
              disabled={!viewHistory && (busy || projectBusy)}
              aria-expanded={viewHistory}
              onClick={() => setViewHistory(!viewHistory)}
            >
              {viewHistory
                ? t("Back to comparison", "비교 화면으로")
                : t("Review history", "검토 이력")}
            </Button>
            <Button onClick={() => setLocale(locale === "en" ? "ko" : "en")}>
              {t("한국어", "English")}
            </Button>
          </>
        }
      />
      {viewHistory && <ReviewHistory t={t} />}
      <ProjectDesk
        localServer={localServer}
        t={t}
        comparing={busy}
        reset={clear}
        hold={setProjectBusy}
        apply={applySettings}
        entry={report}
        actions={projectActions}
        jump={() => {
          inputSource.current?.scrollIntoView({ block: "center" });
          inputSource.current?.focus();
        }}
        settings={ready && limits ? { range, limits: options.enabled ? limits : null } : null}
      />
      <div className="capture-layout" inert={projectBusy}>
        <Panel title={t("1 · Choose a pair", "1 · 자료 선택")}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void run();
            }}
          >
            <Field label={t("Input source", "입력 자료")}>
              <select
                ref={inputSource}
                value={source}
                onChange={(e) => {
                  invalidate();
                  setFiles({});
                  setOptions({ ...options, files: {} });
                  setSource(e.target.value as Source);
                }}
              >
                {Object.entries(sourceNames).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </Field>
            {source === "files" ? (
              <>
                <p>
                  {t(
                    "Choose approved, de-identified captures of the same direction and time window. Ethernet PCAP 2.4 · 8 MiB / 65,536 records per side.",
                    "같은 방향·시간대의 사용 승인된 비식별 파일을 선택하세요. Ethernet PCAP 2.4 · 각 8 MiB / 65,536개 레코드 이내.",
                  )}
                </p>
                {sides.map((side) => (
                  <Field key={side} label={label(side)}>
                    <input
                      type="file"
                      accept=".pcap,.cap,application/vnd.tcpdump.pcap"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        invalidate();
                        setOptions({ ...options, files: {} });
                        setPairEpoch((value) => value + 1);
                        setFiles((prev) => ({ ...prev, [side]: file }));
                      }}
                    />
                  </Field>
                ))}
              </>
            ) : (
              <p>
                {t(
                  "Synthetic files for practice. Results come from the captured bytes, not the sample name.",
                  "연습용 합성 파일입니다. 샘플 이름이 아닌 실제 파일 내용을 비교합니다.",
                )}
              </p>
            )}
            <h3>{t("2 · Expected match range", "2 · 예상 일치율 범위")}</h3>
            <div className="capture-range">
              <Field label={t("Minimum (%)", "최소 (%)")}>
                <input
                  inputMode="numeric"
                  value={low}
                  onChange={(e) => {
                    invalidate();
                    setLow(e.target.value);
                  }}
                />
              </Field>
              <Field label={t("Maximum (%)", "최대 (%)")}>
                <input
                  inputMode="numeric"
                  value={high}
                  onChange={(e) => {
                    invalidate();
                    setHigh(e.target.value);
                  }}
                />
              </Field>
            </div>
            {!ready && (
              <Notice tone="danger">
                {t(
                  "Use integers from 0 to 100, minimum ≤ maximum.",
                  "0~100 정수로 입력하세요. 최솟값은 최댓값 이하여야 합니다.",
                )}
              </Notice>
            )}
            <ObservationFields
              key={`${source}-${pairEpoch}`}
              local={source === "files"}
              value={options}
              t={t}
              template={template}
              change={(value) => {
                invalidate();
                setOptions(value);
              }}
            />
            {missing && (
              <Notice>{t("Select at least one CSV file.", "CSV를 하나 이상 선택하세요.")}</Notice>
            )}
            {(oversize || error) && (
              <Notice tone="danger">
                {failureText(oversize ? `${oversize}:LIMIT` : error, locale)}
              </Notice>
            )}
            <div className="button-row">
              {busy ? (
                <Button
                  type="button"
                  onClick={(event) => {
                    // React reuses this focused button as the submit control before click activation.
                    event.preventDefault();
                    invalidate();
                  }}
                >
                  {t("Cancel comparison", "비교 취소")}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  type="submit"
                  disabled={
                    !ready ||
                    blocked ||
                    !!oversize ||
                    (source === "files" && (!files.ingress || !files.egress))
                  }
                >
                  <ArrowRightLeft size={16} aria-hidden="true" />
                  {t("Run comparison", "비교 실행")}
                </Button>
              )}
              <Button onClick={clear}>{t("Clear session", "세션 비우기")}</Button>
            </div>
          </form>
        </Panel>
        <section
          className="panel capture-output"
          aria-label={report ? t("Comparison report", "비교 보고서") : undefined}
        >
          <h2>
            {report?.observations
              ? t("DDoSpector · Combined trial report", "DDoSpector · 시험 종합 보고서")
              : t("3 · Comparison report", "3 · 비교 보고서")}
          </h2>
          {report?.observations && (
            <p>
              {t("Generated", "작성 시각")} ·{" "}
              <time dateTime={report.compared_at}>{report.compared_at}</time>
            </p>
          )}
          <div role="status">
            {busy ? (
              t("Reading the pair…", "자료 비교 중…")
            ) : report ? (
              <div className="capture-score">
                <strong>{percent(report)}</strong>
                <Badge tone={report.comparison === "WITHIN_RANGE" ? "info" : "warning"}>
                  {report.comparison === "NO_BASIS"
                    ? t("No basis", "비교 불가")
                    : report.comparison === "WITHIN_RANGE"
                      ? t("Within range", "범위 안")
                      : t("Outside range", "범위 밖")}
                </Badge>
                <span>
                  {report.range.minimum}–{report.range.maximum}%
                </span>
              </div>
            ) : (
              t(
                "Select a sample or two files and run a comparison.",
                "샘플 또는 파일 두 개를 선택하고 비교를 실행하세요.",
              )
            )}
          </div>
          {report && (
            <>
              <p>
                {report.sample_id
                  ? `${t("Synthetic", "합성 자료")} · ${sourceNames[report.sample_id]}`
                  : t("Unverified · local files", "출처 미검증 · 내 파일")}
                {report.coverage === "UNKNOWN" && t(" · unknown coverage", " · 수집 범위 불명")}
              </p>
              <dl className="capture-stats">
                <div>
                  <dt>{t("Matched", "일치")}</dt>
                  <dd>{report.matched}</dd>
                </div>
                <div>
                  <dt>{t("Ingress only", "유입에만 있음")}</dt>
                  <dd>{report.ingress_only}</dd>
                </div>
                <div>
                  <dt>{t("Egress only", "유출에만 있음")}</dt>
                  <dd>{report.egress_only}</dd>
                </div>
              </dl>
              <p>
                {t("Matched / comparable ingress records", "일치 / 비교 대상 유입 레코드")} ·{" "}
                {report.matched} / {report.ingress.comparable}
              </p>
              {report.identical_files && (
                <Notice tone="warning">
                  {t(
                    "Identical files. Check both observation points.",
                    "두 파일이 같습니다. 관측 지점을 확인하세요.",
                  )}
                </Notice>
              )}
              {!report.egress.records && (
                <Notice tone="warning">
                  {t(
                    "Empty egress is not proof of blocking.",
                    "유출 기록이 비어 있어도 차단을 입증하지 않습니다.",
                  )}
                </Notice>
              )}
              {report.comparison === "NO_BASIS" && (
                <Notice tone="warning">
                  {t(
                    "No comparable IPv4 TCP/UDP records on a required side.",
                    "비교에 필요한 IPv4 TCP/UDP 기록이 없습니다.",
                  )}
                </Notice>
              )}
              {report.observations && (
                <ObservationReport data={report.observations} locale={locale} />
              )}
              <Diagnosis report={diagnoseEntry(report)} index={0} t={t} />
              <div className="capture-sides">
                {sides.map((side) => {
                  const s = report[side];
                  return (
                    <div key={side}>
                      <h3>{label(side)}</h3>
                      <p>
                        {s.records} {t("records", "레코드")} · {s.wire_bytes} B
                      </p>
                      <p>
                        TCP {s.tcp} · UDP {s.udp} · {t("Excluded", "제외")} {s.excluded}
                      </p>
                      {!s.timestamps_ordered && (
                        <Badge tone="warning">{t("Unordered timestamps", "시각 역전")}</Badge>
                      )}
                      <p>
                        {t("First unmatched records", "첫 미일치 레코드 번호")}:{" "}
                        {s.unmatched_examples.join(", ") || "—"}
                      </p>
                      <details>
                        <summary>SHA-256 · {s.size_bytes} B</summary>
                        <code>{s.sha256}</code>
                      </details>
                    </div>
                  );
                })}
              </div>
              <div className="button-row" ref={setProjectActions}>
                <Button onClick={() => save(report)}>
                  <ArrowDownToLine size={15} aria-hidden="true" />
                  {t("Download JSON", "JSON 내려받기")}
                </Button>
                {report.observations && (
                  <Button onClick={() => window.print()}>
                    {t("Print / Save PDF", "인쇄 / PDF 저장")}
                  </Button>
                )}
              </div>
            </>
          )}
          <p className="capture-note">
            <ShieldCheck size={15} aria-hidden="true" />{" "}
            {t(
              "The PCAP comparison covers observed record matches only. Missing records do not prove drops, service availability or defense effectiveness.",
              "PCAP 비교는 관측 기록의 일치율에 한정됩니다. 기록 누락은 패킷 차단이나 서비스 가용성, 방어 성공의 증거가 아닙니다.",
            )}
          </p>
        </section>
      </div>
      {recent.length > 0 && (
        <Panel
          title={t("Recent comparisons", "최근 비교")}
          description={t(
            "Last five in memory only. Reloading clears this list. JSON excludes file names, addresses and payloads.",
            "이 탭 메모리에 최근 5건만 유지하며 새로고침하면 사라집니다. JSON에는 파일명·주소·페이로드가 없습니다.",
          )}
        >
          <ol aria-label={t("Recent comparisons", "최근 비교")}>
            {recent.map((entry) => (
              <li key={entry.compared_at}>
                <span>
                  {entry.observations ? t("Combined · ", "종합 · ") : ""}
                  {entry.sample_id
                    ? sourceNames[entry.sample_id]
                    : `${entry.ingress.sha256.slice(0, 8)} → ${entry.egress.sha256.slice(0, 8)}`}{" "}
                  · <time dateTime={entry.compared_at}>{entry.compared_at.slice(11, 19)} UTC</time>
                </span>
                <span>
                  {percent(entry)} / {entry.range.minimum}–{entry.range.maximum}%
                </span>
                <Button
                  onClick={() => save(entry)}
                  aria-label={`${t("Save report", "보고서 저장")} ${entry.compared_at}`}
                >
                  <FileCheck2 size={16} aria-hidden="true" />
                  JSON
                </Button>
              </li>
            ))}
          </ol>
        </Panel>
      )}
      <details className="panel">
        <summary>{t("How the comparison works", "비교 방법과 한계")}</summary>
        <p>
          {t(
            "Match IPv4 source and destination, protocol and the entire TCP or UDP segment, including checksum bytes, once per occurrence. Ignore Ethernet/VLAN, TTL and capture time. Other protocols and IPv4 fragments are excluded. Checksums are not validated. NAT, offload or different capture windows can change the result.",
            "IPv4 출발지·목적지와 프로토콜, 체크섬을 포함한 TCP 또는 UDP 전체 바이트가 같으면 한 건씩 짝짓습니다. Ethernet/VLAN, TTL, 캡처 시각은 무시합니다. 다른 프로토콜과 IPv4 조각은 제외하며 체크섬 유효성은 검사하지 않습니다. NAT, 오프로딩, 캡처 구간 차이로 결과가 달라질 수 있습니다.",
          )}
        </p>
        <p>
          {t(
            "Inclusive bounds use the exact fraction. Display truncates to two decimal places. Examples show up to ten 1-based positions per file. No Run, evidence registration or defense verdict is created.",
            "경계를 포함한 정확한 분수로 비교하고 표시만 소수점 두 자리까지 버림합니다. 파일마다 1번부터 센 미일치 위치를 최대 10개 표시합니다. 실행 이력, 증거 등록, 방어 판정은 생성하지 않습니다.",
          )}
        </p>
      </details>
    </main>
  );
}
