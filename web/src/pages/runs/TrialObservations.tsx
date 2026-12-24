import { useRef } from "react";
import { Badge, Button, Field, Notice } from "../../components/ui";
import type { Locale } from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import {
  channels,
  csvLimit,
  defaults,
  headers,
  limitKeys,
  maximum,
  type Attachments,
  type Channel,
  type Limits,
  type Observations,
} from "./telemetry";

type Translate = (en: string, ko: string) => string;
const channelName = (t: Translate, channel: Channel) =>
  ({
    events: t("Device events", "장비 이벤트"),
    service: t("Service probes", "서비스 점검"),
    resources: t("CPU and memory", "CPU·메모리"),
  })[channel];
const example = {
  events: "1700000000004,DETECT",
  service: "1700000000005,1,42",
  resources: "1700000000006,75.50,62",
};

export function logError(code: string, t: Translate) {
  const [part, issue, line] = code.split(":");
  const name = channels.find((c) => c === part);
  if (!name && part !== "logs") return null;
  const prefix = name
    ? `${channelName(t, name)}${line ? ` · ${t("line", "행")} ${line}` : ""}: `
    : "";
  switch (issue) {
    case "HEADER":
      return prefix + t("Expected header: ", "첫 줄의 열 이름을 확인하세요: ") + headers[name!];
    case "ENCODING":
      return prefix + t("Save as UTF-8 CSV.", "UTF-8 CSV로 저장하세요.");
    case "ROW":
      return (
        prefix +
        t("Check the column count, timestamp and values.", "열 수, 시각, 값의 형식을 확인하세요.")
      );
    case "DUPLICATE":
      return (
        prefix +
        t(
          "Duplicate observation. Check the timestamp and event.",
          "중복 관측입니다. 시각과 이벤트를 확인하세요.",
        )
      );
    case "LIMIT":
      return (
        prefix +
        t(
          "Each CSV is limited to 1 MiB and 10,000 rows.",
          "CSV마다 1 MiB, 데이터 10,000행까지 가능합니다.",
        )
      );
    case "WINDOW":
      return t(
        "Use time-ordered ingress with comparable records or turn off the combined report.",
        "비교 대상이 있고 시간순으로 정렬된 유입 기록을 사용하거나 종합 보고서를 끄세요.",
      );
    case "SAMPLE":
      return t(
        "The capture pair does not match the example.",
        "PCAP 쌍이 합성 예시와 일치하지 않습니다.",
      );
    default:
      return (
        prefix +
        t(
          "Cannot read observations. Check the CSV and criteria.",
          "관측 자료를 읽을 수 없습니다. CSV와 기준을 확인하세요.",
        )
      );
  }
}

export type Options = {
  enabled: boolean;
  files: Attachments;
  limits: Record<keyof Limits, string>;
};
export function newOptions(): Options {
  return {
    enabled: false,
    files: {},
    limits: Object.fromEntries(limitKeys.map((k) => [k, String(defaults[k])])) as Options["limits"],
  };
}
export function selectedLimits(option: Options): Limits | null {
  const limits = { ...defaults };
  for (const k of limitKeys) {
    if (!/^(0|[1-9][0-9]{0,6})$/.test(option.limits[k]) || Number(option.limits[k]) > maximum(k))
      return null;
    limits[k] = Number(option.limits[k]);
  }
  return limits;
}

function CsvField({
  channel,
  file,
  onFile,
  t,
}: {
  channel: Channel;
  file?: File;
  onFile: (file?: File) => void;
  t: Translate;
}) {
  const input = useRef<HTMLInputElement>(null);
  const label = `${channelName(t, channel)} CSV`;
  return (
    <div>
      <Field label={label}>
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => onFile(e.target.files?.[0])}
        />
      </Field>
      {file && (
        <Button
          variant="ghost"
          onClick={() => {
            if (input.current) {
              input.current.value = "";
              input.current.focus();
            }
            onFile();
          }}
        >
          {t(`Remove ${label}`, `${label} 선택 해제`)}
        </Button>
      )}
    </div>
  );
}

export function ObservationFields({
  local,
  value,
  change,
  t,
  template,
}: {
  local: boolean;
  value: Options;
  change: (next: Options) => void;
  t: Translate;
  template: (channel: Channel) => void;
}) {
  const labels = {
    tail_ms: t("Include after end (ms)", "종료 후 추가 (ms)"),
    detection_ms: t("First detection limit (ms)", "첫 탐지 상한 (ms)"),
    availability_pct: t("Min. probe success (%)", "점검 성공률 하한 (%)"),
    latency_ms: t("p95 limit (ms)", "p95 상한 (ms)"),
    cpu_pct: t("CPU limit (%)", "CPU 상한 (%)"),
    memory_pct: t("Memory limit (%)", "메모리 상한 (%)"),
  };
  const tooBig = channels.find((k) => (value.files[k]?.size ?? 0) > csvLimit);
  return (
    <div className="trial-option">
      <label className="trial-toggle">
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => change({ ...newOptions(), enabled: e.target.checked })}
        />
        {t("Combined report", "종합 보고서")}
      </label>
      <p>
        {t(
          "Device events, service checks and resource usage",
          "장비 탐지·차단, 서비스 점검, CPU·메모리 사용률",
        )}
      </p>
      {value.enabled && (
        <>
          {local ? (
            <>
              <p>
                {t(
                  "Use de-identified CSVs from one trial, sharing a UTC clock. One file is enough. UTF-8, 1 MiB and 10,000 data rows per file.",
                  "같은 시험에서 시계를 맞춰 수집한 비식별 CSV를 하나 이상 선택하세요. 파일당 UTF-8, 1 MiB, 데이터 10,000행 이내입니다.",
                )}
              </p>
              {channels.map((channel) => (
                <CsvField
                  key={channel}
                  channel={channel}
                  t={t}
                  file={value.files[channel]}
                  onFile={(file) =>
                    change({ ...value, files: { ...value.files, [channel]: file } })
                  }
                />
              ))}
              <details>
                <summary>{t("CSV templates and examples", "CSV 양식과 예시")}</summary>
                <p>
                  {t(
                    "Unix milliseconds. Events: DETECT or BLOCK. Probes: 1 and integer ms on success; 0 and a blank last cell on failure. CPU and memory: 0–100 with up to two decimals.",
                    "Unix 밀리초 기준입니다. 이벤트는 DETECT 또는 BLOCK, 점검 성공은 1과 지연 시간(정수 ms), 실패는 0과 빈 마지막 칸입니다. CPU·메모리는 0~100, 소수 두 자리까지입니다.",
                  )}
                </p>
                {channels.map((channel) => (
                  <div key={channel} className="trial-template">
                    <code>
                      {headers[channel]}
                      <br />
                      {example[channel]}
                    </code>
                    <Button onClick={() => template(channel)}>
                      {channelName(t, channel)} · {t("Blank CSV", "빈 양식")}
                    </Button>
                  </div>
                ))}
              </details>
              {tooBig && <Notice tone="danger">{logError(`${tooBig}:LIMIT`, t)}</Notice>}
            </>
          ) : (
            <p>
              {t(
                "The selected pair includes synthetic example observations. Choose My files for your own CSVs.",
                "선택한 샘플에 맞는 합성 예시를 사용합니다. 실제 CSV는 ‘내 파일’에서 선택하세요.",
              )}
            </p>
          )}
          <details>
            <summary>{t("Time window and limits", "관측 구간과 기준 설정")}</summary>
            <p>
              {t(
                "From first to last ingress timestamp, plus the extra time. Use whole numbers.",
                "첫 유입부터 마지막 유입까지에 추가 시간을 더합니다. 정수로 입력하세요.",
              )}
            </p>
            <div className="capture-range">
              {limitKeys.map((k) => (
                <Field key={k} label={labels[k]} hint={`0–${maximum(k)}`}>
                  <input
                    inputMode="numeric"
                    value={value.limits[k]}
                    onChange={(e) =>
                      change({ ...value, limits: { ...value.limits, [k]: e.target.value } })
                    }
                  />
                </Field>
              ))}
            </div>
          </details>
          {!selectedLimits(value) && (
            <Notice tone="danger">
              {t(
                "Enter an integer in each range.",
                "각 항목의 허용 범위 안에서 정수를 입력하세요.",
              )}
            </Notice>
          )}
        </>
      )}
    </div>
  );
}

const pct = (bp: number | null) => (bp === null ? "—" : `${(bp / 100).toFixed(2)}%`);
const ms = (value: number | null) => (value === null ? "—" : `${value} ms`);
const stamp = (at: number) => new Date(at).toISOString().replace("T", " ");

export function ObservationReport({ data, locale }: { data: Observations; locale: Locale }) {
  const t: Translate = (en, ko) => choose(locale, en, ko);
  const { events, service, resources, criteria, limits } = data;
  const reasons = {
    MISSING: t("File not provided", "파일 미제공"),
    EMPTY: t("No data rows", "데이터 행 없음"),
    OUT_OF_WINDOW: t("All rows outside window", "구간에 해당하는 행 없음"),
    OBSERVED: "",
  };
  const status = {
    WITHIN: t("Within limit", "기준 이내"),
    OUTSIDE: t("Outside limit", "기준 이탈"),
    UNKNOWN: t("Unknown", "미확인"),
  };
  const cells: [keyof typeof criteria, string, string, string, string][] = [
    [
      "detection",
      t("First detection offset", "첫 탐지 시차"),
      ms(events.first_detection_ms),
      `≤ ${limits.detection_ms} ms`,
      reasons[events.state] ||
        (events.detections
          ? `${t("Detected", "탐지")} ${events.detections} · ${t("Blocked", "차단 기록")} ${events.blocks}`
          : `${t("No DETECT record", "탐지 기록 없음")} · BLOCK ${events.blocks}`),
    ],
    [
      "availability",
      t("Probe success", "점검 성공률"),
      pct(service.success_bp),
      `≥ ${limits.availability_pct}%`,
      reasons[service.state] ||
        `${service.successes} / ${service.included} · ${t("failed", "실패")} ${service.failures}`,
    ],
    [
      "latency",
      t("Response p95", "응답 시간 p95"),
      ms(service.p95_ms),
      `≤ ${limits.latency_ms} ms`,
      reasons[service.state] ||
        (service.successes
          ? t("Successful probes only", "성공한 점검만 집계")
          : t("No successful probes", "성공한 점검 없음")),
    ],
    [
      "cpu",
      t("Peak CPU", "CPU 최대"),
      pct(resources.peak_cpu_bp),
      `≤ ${limits.cpu_pct}%`,
      reasons[resources.state] || `${t("Mean", "평균")} ${pct(resources.mean_cpu_bp)}`,
    ],
    [
      "memory",
      t("Peak memory", "메모리 최대"),
      pct(resources.peak_memory_bp),
      `≤ ${limits.memory_pct}%`,
      reasons[resources.state] || `${t("Mean", "평균")} ${pct(resources.mean_memory_bp)}`,
    ],
  ];
  return (
    <section className="trial-observations" aria-label={t("Trial observations", "시험 관측 요약")}>
      <h3>
        {t("Trial observations", "시험 관측 요약")}{" "}
        <Badge tone="warning">
          {data.provenance === "SYNTHETIC"
            ? t("Synthetic example", "합성 예시")
            : t("Unverified CSV", "미검증 CSV")}
        </Badge>
      </h3>
      <p>
        {t("Window", "관측 구간")} · UTC (+{limits.tail_ms} ms)
        <br />
        <time>{stamp(data.start_ms)}</time> → <time>{stamp(data.end_ms)}</time>
      </p>
      <dl>
        {cells.map(([key, name, observed, rule, detail]) => (
          <div className="trial-metric" key={key}>
            <dt>
              {name}
              <small>{detail}</small>
            </dt>
            <dd>
              {observed}
              <small>{rule}</small>
            </dd>
            <dd>
              <Badge
                tone={
                  criteria[key] === "WITHIN"
                    ? "info"
                    : criteria[key] === "OUTSIDE"
                      ? "danger"
                      : "warning"
                }
              >
                {status[criteria[key]]}
              </Badge>
            </dd>
          </div>
        ))}
      </dl>
      <p>
        {t("Included / excluded rows", "구간 내 / 제외 행")} ·{" "}
        {channels
          .map(
            (k) =>
              `${channelName(t, k)} ${data[k].state === "MISSING" ? "—" : `${data[k].included}/${data[k].excluded}`}`,
          )
          .join(" · ")}
      </p>
      <p className="capture-note">
        {t(
          "Timing is relative to ingress, not proof of causation. Probe success is not uptime. These observations do not determine a defense verdict.",
          "시차는 첫 유입 기준이며 인과관계를 입증하지 않습니다. 점검 성공률은 가동 시간 비율이 아니며 방어 판정에 사용하지 않습니다.",
        )}
      </p>
      <details>
        <summary>{t("CSV fingerprints", "CSV 파일 지문")}</summary>
        {channels.map(
          (k) =>
            data[k].sha256 && (
              <p key={k}>
                {channelName(t, k)} · {data[k].size_bytes} B · SHA-256 <code>{data[k].sha256}</code>
              </p>
            ),
        )}
      </details>
    </section>
  );
}
