import { labels } from "./Diagnosis.tsx";

export type Translate = (en: string, ko: string) => string;
const terms: Record<string, [string, string]> = {
  ...labels,
  ALERT: ["Needs attention", "확인 필요"],
  NO_NEW_ALERTS: ["No new alerts", "새 경고 없음"],
  INCONCLUSIVE: ["Inconclusive", "판단 보류"],
  ADDED: ["New case · no baseline", "추가된 사례 · 이전 기록 없음"],
  UNCHANGED: ["Not a new measurement", "이전과 같은 관측"],
  LATER_FOLLOWUP: ["Later follow-up", "새 후속 관측"],
  INCOMPARABLE: ["Not comparable", "비교 불가"],
  WORSENED: ["Worsened", "악화"],
  BACK_IN_RANGE: ["Back in range", "기준 복귀"],
  REVIEW_MISSING: ["Prior review missing", "이전 검토 누락"],
  PENDING: ["Awaiting review", "미검토"],
  NEWLY_REVIEWED: ["First review", "첫 검토"],
  UPDATED: ["Reviewed again", "재검토"],
  CARRIED: ["Review carried forward", "검토 이월"],
  RAISED: ["Escalated", "상위 검토 요청"],
  ONGOING: ["Escalation carried forward", "상위 검토 요청 유지"],
  NOT_CARRIED: ["Escalation not carried forward", "상위 검토 요청 미이월"],
  PREVIOUS_HELD: ["Earlier result inconclusive", "이전 판단 보류"],
  CURRENT_HELD: ["Current result inconclusive", "현재 판단 보류"],
  BASIS_CHANGED: ["Different comparison conditions", "비교 조건 변경"],
  FOLLOWUP_TIME: ["Follow-up timing uncertain", "후속 관측 시각 불확실"],
  REUSED_FOLLOWUP: ["Follow-up evidence reused", "후속 근거 재사용"],
  SOURCE_MISMATCH: ["Different origins", "출처 유형 차이"],
  INGRESS_PROFILE: ["Different ingress profiles", "유입 프로필 차이"],
  EGRESS_WINDOW: ["Egress time misalignment", "유출 시각 불일치"],
  SAMPLE_TIMES: ["Different sampling times", "표본 시각 차이"],
  PROVENANCE: ["Insufficient provenance", "출처 근거 부족"],
  CHANGE_COUNT: ["Change count uncertain or not one", "변경 횟수 미확인 또는 단일 변경 아님"],
  CHANGE_TIME: ["Change timing uncertain", "변경 시각 불확실"],
  LEDGER_COVERAGE: ["Incomplete ledger coverage", "원장 범위 부족"],
  CLOCK_VALIDITY: ["Clock proof outside validity", "시계 근거 유효 구간 이탈"],
  CLOCK_LIMIT: ["Clock error over limit", "시계 오차 초과"],
  NO_CLOCK_PROOF: ["Missing clock proof", "시계 근거 부족"],
  DETECTION_TREND: ["Uncertain detection trend", "탐지 시차 추세 불확실"],
  DETECTION_UNCERTAIN: ["Uncertain detection offset", "탐지 시차 불확실"],
  LOSS: ["Missing samples or loss count unknown", "누락 발생 또는 누락 건수 미확인"],
  MISSING: ["Source missing", "자료 없음"],
  CATALOG_SAMPLE: ["Bundled sample", "내장 샘플"],
  EMPTY: ["No usable records", "유효 기록 없음"],
  EXCLUDED: ["Excluded records", "제외된 기록"],
  NO_COVERAGE: ["Coverage unknown", "수집 범위 미확인"],
  COVERAGE: ["Incomplete coverage", "수집 범위 부족"],
  TIME_BOUNDARY: ["Window boundary uncertain", "시간 경계 불확실"],
  before: ["Baseline", "최초"],
  after: ["After change", "조치 직후"],
  followup: ["Follow-up", "후속"],
  ledger: ["Ledger", "변경 원장"],
  ingress: ["Ingress", "유입"],
  egress: ["Egress", "유출"],
  events: ["Events", "장비 이벤트"],
  resources: ["Resources", "자원"],
  service: ["Service", "서비스"],
};

// Only decoder-approved codes reach this function. Do not render arbitrary imported prose.
export function label(code: string, t: Translate) {
  return code
    .split(":")
    .map((part) => t(...terms[part]))
    .join(" · ");
}
