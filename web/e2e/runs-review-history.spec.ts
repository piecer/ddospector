import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { guidance } from "../src/pages/runs/diagnosis";

// UI-only control for numeric formatting. Signed subprocess outputs are tested in diagnosisTrust.
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function control() {
  const row = {
    previous: 2,
    current: 1,
    observation: "LATER_FOLLOWUP",
    previous_status: "REPEATED_RETURN",
    current_status: "RECURRENCE",
    current_action: "REVIEW_RECURRENCE",
    next_action: "REVIEW_RECURRENCE",
    previous_report_sha256: hash("old"),
    current_report_sha256: hash("new"),
    change_sha256: hash("record"),
    review: "UPDATED",
    escalation: "NOT_CARRIED",
    blockers: [],
    previous_blockers: [],
    current_blockers: [],
    changes: [
      {
        metric: "latency",
        action: "TRACE_LATENCY",
        result: "RECURRENCE",
        from: 290,
        to: 525,
        target: { min: 0, max: 500, unit: "ms" },
        previous_fraction: null,
        current_fraction: null,
        previous_sources: { service: hash("a") },
        current_sources: { service: hash("b") },
      },
      {
        metric: "cpu",
        action: "REVIEW_CPU",
        result: "WORSENED",
        from: 2000,
        to: 3800,
        target: { min: 0, max: 8500, unit: "bp" },
        previous_fraction: null,
        current_fraction: null,
        previous_sources: { resources: hash("aa") },
        current_sources: { resources: hash("bb") },
      },
    ],
  };
  return JSON.stringify({
    kind: "offline_review_history_v1",
    scope: "OBSERVATIONS_ONLY",
    status: "ALERT",
    incomplete: true,
    previous_as_of_ms: 160000,
    current_as_of_ms: 180000,
    previous_sha256: hash("a1"),
    current_sha256: hash("b1"),
    reviewer_changed: true,
    pending: [2],
    added: [],
    escalated: [],
    removed: [3],
    removed_alerts: [3],
    removed_escalations: [3],
    attention: [1, 2],
    guidance,
    defense_verdict: null,
    cases: [
      row,
      {
        ...row,
        previous: 1,
        current: 2,
        observation: "INCOMPARABLE",
        changes: [],
        previous_report_sha256: hash("old2"),
        current_report_sha256: hash("new2"),
        change_sha256: hash("record2"),
        current_status: "INCONCLUSIVE",
        current_action: "COLLECT_EVIDENCE",
        next_action: "COLLECT_EVIDENCE",
        review: "PENDING",
        escalation: "NONE",
        blockers: ["CURRENT_HELD"],
        current_blockers: ["PROVENANCE", "after:events:LOSS"],
      },
    ],
  });
}

for (const portable of [false, true]) {
  test(`review history stays local and prints all cases (${portable ? "file" : "web"})`, async ({
    page,
    context,
  }) => {
    const errors: string[] = [],
      network: string[] = [];
    page.on("pageerror", (e) => errors.push(e.name));
    let url = "/capture-trial?lang=ko";
    if (portable) {
      const file = test.info().outputPath("ui.html");
      execFileSync(process.execPath, ["build-capture.mjs", file]);
      await context.setOffline(true);
      url = pathToFileURL(file).href + "?lang=ko";
    }
    await page.goto(url);
    const toggle = page.getByRole("button", { name: "검토 이력" });
    await expect(toggle).toBeVisible();
    await page.getByLabel("최소 (%)", { exact: true }).fill("92");
    const before = await page.evaluate(() => [
      JSON.stringify(localStorage),
      JSON.stringify(sessionStorage),
    ]);
    page.on("request", (r) => {
      if (
        /^https?:/.test(r.url()) &&
        (portable || r.method() !== "GET" || r.url().includes("/api/"))
      )
        network.push(r.method());
    });
    await toggle.focus();
    await page.keyboard.press("Enter");
    const raw = control();
    const choose = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "CLI 이력 JSON 열기" }).click();
    await (
      await choose
    ).setFiles({
      name: "do-not-print.json",
      mimeType: "application/json",
      buffer: Buffer.from(raw),
    });
    const panel = page.getByRole("region", { name: "이력 비교" });
    await expect(panel).toContainText("누락된 상위 검토 요청: #3");
    await expect(panel).toContainText("상위 검토 요청 미이월");
    await expect(panel).toContainText("조치 직후 · 장비 이벤트 · 누락 발생");
    await expect(panel).toContainText("525 ms");
    await expect(panel).toContainText("38.00%");
    await expect(panel).toContainText(hash(raw));
    await expect(page.getByRole("button", { name: "비교 실행" })).toHaveCount(0);
    const check = {
      kind: "offline_review_history_check_v1",
      scope: "OBSERVATIONS_ONLY",
      byte_match: true,
      history_sha256: hash(raw),
      history_bytes: Buffer.byteLength(raw),
      previous_sha256: hash("a1"),
      current_sha256: hash("b1"),
      status: "ALERT",
      incomplete: true,
      defense_verdict: null,
    };
    const receipt = (override = {}) => ({
      name: "not-for-print.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...check, ...override })),
    });
    await expect(page.getByText("재검증 결과 미대조")).toBeVisible();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "CLI 재검증 결과 열기" }).click();
    await (
      await chooser
    ).setFiles(receipt({ previous_sha256: hash("another"), incomplete: false }));
    await expect(page.getByText("재검증 결과 불일치")).toBeVisible();
    await expect(page.getByText("다른 항목: 이전 검토 지문, 미확인 여부")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole("region", { name: "확인 및 재측정" })).toHaveCount(0);
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText("재검증 결과 불일치")).toBeVisible();
    await expect(page.getByText("525 ms")).toHaveCount(0);
    await page.emulateMedia({ media: "screen" });
    await page.getByLabel("CLI 재검증 결과 JSON").setInputFiles(receipt());
    await expect(page.getByText("재검증 결과와 일치")).toBeVisible();
    await expect(panel).toContainText("미확인 항목 있음");
    const pin = page.getByRole("textbox", { name: "별도로 받은 파일 SHA-256 (선택)" });
    await expect(page.getByText("파일 지문 미대조")).toBeVisible();
    await pin.fill(hash(raw + "\n"));
    await expect(page.getByText("파일 지문 불일치")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await page.emulateMedia({ media: "print" });
    await expect(pin).toBeHidden();
    await expect(page.getByText("파일 지문 불일치")).toBeVisible();
    await expect(page.getByText("525 ms")).toHaveCount(0);
    await page.emulateMedia({ media: "screen" });
    await pin.fill(hash(raw) + "0");
    await expect(page.getByText("SHA-256 형식 오류")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await pin.fill(hash(raw).toUpperCase());
    await expect(page.getByText("파일 지문 일치")).toBeVisible();
    await expect(panel).toContainText("이 브라우저에서 서명을 검증하지 않습니다");
    const plan = panel.getByRole("region", { name: "확인 및 재측정" });
    await expect(plan.getByRole("listitem")).toHaveCount(2);
    await expect(plan).toContainText("재이탈 · 성공 응답 p95 ≤ 500 ms");
    await expect(plan).toContainText("악화 · CPU 최대 ≤ 85%");
    await expect(plan).toContainText("현재 · 조치 직후 · 장비 이벤트");
    await expect(plan).toContainText("첫 탐지 시차");
    await plan.getByRole("button", { name: "사례 #2 보기" }).click();
    await expect(panel.getByRole("article", { name: "현재 사례 #2" })).toBeFocused();
    for (const [width, height] of [
      [1280, 820],
      [780, 380],
      [360, 760],
    ]) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
    }
    const filter = page.getByLabel("사례 필터");
    const upload = page.getByRole("button", { name: "다른 보고서 선택" });
    await expect(upload).toBeVisible();
    await filter.selectOption("pending");
    await expect(plan.getByRole("listitem")).toHaveCount(1);
    await expect(plan.getByRole("button", { name: "사례 #2 보기" })).toBeVisible();
    await expect(panel.getByText("525 ms")).toBeHidden();
    await expect(panel.getByText("사례 #2", { exact: true })).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(panel.getByText("525 ms")).toBeVisible();
    await expect(plan.getByRole("listitem")).toHaveCount(2);
    await expect(plan.getByRole("button")).toHaveCount(0);
    await expect(panel.getByText(`JSON SHA-256: ${hash(raw)}`, { exact: true })).toBeVisible();
    await expect(page.getByText("재검증 결과와 일치")).toBeVisible();
    await expect(page.getByRole("button", { name: "재검증 결과 지우기" })).toBeHidden();
    await expect(pin).toBeHidden();
    await expect(page.getByText("파일 지문 일치")).toBeVisible();
    await expect(panel.getByText("사례 #2", { exact: true })).toBeVisible();
    await expect(upload).toBeHidden();
    await expect(filter).toBeHidden();
    await page.emulateMedia({ media: "screen" });
    await page.getByRole("button", { name: "English" }).click();
    await expect(page.getByText("Receipt fields match")).toBeVisible();
    await expect(page.getByText("File SHA-256 matches")).toBeVisible();
    await expect(page.getByLabel("Show cases")).toHaveValue("pending");
    await expect(page.getByRole("region", { name: "Checks and retests" })).toContainText(
      "Current · After change · Events",
    );
    await expect(page.getByText("Case #2", { exact: true })).toBeVisible();
    // A contradictory case hidden by the filter must invalidate the whole export, even for print.
    const inconsistent = JSON.parse(raw);
    inconsistent.cases[0].changes = [];
    await page.getByLabel("CLI history JSON").setInputFiles({
      name: "missing-recurrence.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(inconsistent)),
    });
    await expect(page.getByRole("alert")).toContainText("Cannot read this history");
    await expect(page.getByText("File SHA-256 matches")).toHaveCount(0);
    await expect(page.getByText("Receipt fields match")).toHaveCount(0);
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".review-report")).toHaveCount(0);
    await expect(page.getByText("525 ms")).toHaveCount(0);
    await page.emulateMedia({ media: "screen" });
    await page.getByLabel("CLI history JSON").setInputFiles({
      name: "restored.json",
      mimeType: "application/json",
      buffer: Buffer.from(raw),
    });
    await expect(page.getByText("525 ms")).toBeVisible();
    await expect(page.getByText("Receipt fields match")).toBeVisible();
    await page.getByRole("button", { name: "Clear receipt" }).click();
    await expect(page.getByText("Receipt not compared")).toBeVisible();
    await expect(page.getByText("File SHA-256 matches")).toBeVisible();
    // Independent display control: three cases, two phases, different review numbers.
    const grouped = JSON.parse(raw);
    const held = grouped.cases[1];
    grouped.cases = [1, 2, 3].map((current) => ({
      ...held,
      current,
      previous: 4 - current,
      change_sha256: hash(`record-${current}`),
      current_report_sha256: hash(`current-${current}`),
      previous_report_sha256: hash(`previous-${current}`),
      review: current === 2 ? "UPDATED" : "PENDING",
      previous_status: "INCONCLUSIVE",
      previous_blockers: [
        "PROVENANCE",
        "after:events:LOSS",
        ...(current === 3 ? ["followup:resources:LOSS"] : []),
      ],
      blockers: ["CURRENT_HELD", "PREVIOUS_HELD", ...(current === 1 ? ["BASIS_CHANGED"] : [])],
      current_blockers: [
        "after:events:LOSS",
        "after:events:EXCLUDED",
        ...(current < 3 ? ["before:service:MISSING"] : []),
      ],
    }));
    Object.assign(grouped, {
      attention: [3, 1, 2],
      pending: [1, 3],
      status: "INCONCLUSIVE",
      removed: [],
      removed_alerts: [],
      removed_escalations: [],
    });
    await page.getByLabel("CLI history JSON").setInputFiles({
      name: "gaps.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(grouped)),
    });
    await expect(page.getByText("File SHA-256 mismatch")).toBeVisible();
    const gaps = page.getByRole("region", { name: "Shared evidence gaps" });
    await expect(gaps).toHaveCount(0);
    const ranks = page.getByRole("region", { name: "Recollection priorities" });
    const exportList = page.getByRole("button", { name: "Download recollection list (JSON)" });
    await expect(exportList).toHaveCount(0);
    await expect(ranks).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Source gap changes" })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear fingerprint" }).click();
    const transitions = page.getByRole("region", { name: "Source gap changes" });
    await expect(transitions).toHaveCount(2);
    const eventsRank = ranks.getByRole("group", { name: "After change · Events" });
    await expect(eventsRank).toContainText("2 cases");
    await expect(eventsRank.getByRole("button")).toHaveText(["#3", "#2"]);
    await expect(ranks).toContainText("Comparison withheld · not ranked: #1");
    await eventsRank.getByRole("button").last().click();
    await expect(page.getByRole("article", { name: "Current case #2" })).toBeFocused();
    const detail = page.getByRole("article", { name: "Current case #3" });
    await expect(detail).toContainText("Previous #1 → Current #3");
    await expect(detail).toContainText("Still reported · 1");
    await expect(detail).toContainText("Newly reported · 1");
    await expect(detail).toContainText("No longer reported · 1");
    await expect(page.getByRole("article", { name: "Current case #1" })).toContainText(
      "Source comparison withheld",
    );
    await page.getByLabel("Show cases").selectOption("gaps");
    await expect(page.getByRole("article")).toHaveCount(2);
    await expect(page.getByRole("article", { name: "Current case #1" })).toHaveCount(0);
    await page.getByLabel("Show cases").selectOption("all");
    await expect(gaps.getByRole("heading", { level: 4 })).toHaveCount(2);
    await expect(gaps.getByRole("heading", { name: "Baseline · Service 2 cases" })).toBeVisible();
    await expect(
      gaps.getByRole("heading", { name: "After change · Events 3 cases" }),
    ).toBeVisible();
    await page.getByLabel("Show cases").selectOption("pending");
    await expect(gaps.getByRole("heading", { level: 4 })).toHaveCount(1);
    await expect(gaps.getByRole("heading", { level: 4 })).toHaveAccessibleName(
      "After change · Events 2 cases",
    );
    await expect(gaps.getByRole("button")).toHaveText(["#3", "#1"]);
    await expect(ranks.getByRole("group")).toHaveCount(1);
    await expect(eventsRank.getByRole("button")).toHaveText(["#3"]);
    await expect(eventsRank).toContainText("Newly reported: 1");
    const downloadList = async (button: typeof exportList) => {
      const saved = page.waitForEvent("download");
      await button.click();
      const file = await saved;
      expect(file.suggestedFilename()).toBe("ddospector-recollection.json");
      return readFileSync(await file.path(), "utf8");
    };
    const exported = await downloadList(exportList);
    expect(exported.endsWith("\n")).toBe(true);
    expect(exported).not.toContain("gaps.json");
    expect(JSON.parse(exported)).toEqual({
      kind: "offline_recollection_v1",
      purpose: "REVIEW_ONLY",
      scope: "OBSERVATIONS_ONLY",
      history_sha256: hash(JSON.stringify(grouped)),
      filter: "pending",
      file_fingerprint: "NOT_COMPARED",
      receipt_fields: "NOT_COMPARED",
      signatures_checked: false,
      defense_verdict: null,
      ranked: [{ rank: 1, source: "after:events", cases: [3], continuing: [3], added: [3] }],
      previous_only: [{ source: "followup:resources", cases: [3] }],
      withheld: [1],
      details: [
        {
          current: 3,
          previous: 1,
          continuing: ["after:events:LOSS"],
          added: ["after:events:EXCLUDED"],
          absent: ["followup:resources:LOSS"],
        },
        {
          current: 1,
          previous: 3,
          comparison_blockers: ["CURRENT_HELD", "PREVIOUS_HELD", "BASIS_CHANGED"],
        },
      ],
    });
    await gaps.getByRole("button").first().click();
    await expect(page.getByRole("article", { name: "Current case #3" })).toBeFocused();
    await page.getByRole("button", { name: "한국어" }).click();
    const korean = page.getByRole("region", { name: "공통 자료 보완" });
    const saveList = page.getByRole("button", { name: "재수집 목록 저장 (JSON)" });
    expect(await downloadList(saveList)).toBe(exported);
    await expect(korean).toContainText("조치 직후 · 장비 이벤트");
    await expect(page.getByRole("region", { name: "자료 보완 사유 변화" })).toHaveCount(1);
    await page.getByLabel("사례 필터").selectOption("alert");
    await expect(korean).toHaveCount(0);
    const printRanks = page.getByRole("region", { name: "재수집 우선순위" });
    await expect(printRanks).toHaveCount(0);
    await expect(saveList).toHaveCount(0);
    await expect(page.getByRole("region", { name: "자료 보완 사유 변화" })).toHaveCount(0);
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("region", { name: "자료 보완 사유 변화" })).toHaveCount(2);
    await expect(page.getByRole("article", { name: "현재 사례 #3" })).toContainText(
      "현재 미보고는 해결을 뜻하지 않습니다",
    );
    await expect(korean.getByRole("heading", { level: 4 })).toHaveCount(2);
    await expect(
      korean.getByRole("heading", { name: "조치 직후 · 장비 이벤트 3개 사례" }),
    ).toBeVisible();
    await expect(korean.getByRole("heading", { name: "최초 · 서비스 2개 사례" })).toBeVisible();
    await expect(korean.getByRole("button")).toHaveCount(0);
    await expect(printRanks.getByRole("button")).toHaveCount(0);
    await expect(printRanks.getByRole("heading", { level: 4 })).toHaveText([
      "1. 조치 직후 · 장비 이벤트",
      "2. 최초 · 서비스",
    ]);
    await expect(printRanks).toContainText("계속 보고: 2", { useInnerText: true });
    await expect(printRanks).toContainText("후속 · 자원: #3", { useInnerText: true });
    await page.emulateMedia({ media: "screen" });
    await page.getByRole("button", { name: "English" }).click();
    const replace = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose another report" }).click();
    await (
      await replace
    ).setFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{}") });
    await expect(page.getByRole("alert")).toContainText("Cannot read this history");
    await expect(page.getByRole("region", { name: "History comparison" })).toHaveCount(0);
    await page.getByRole("button", { name: "Back to comparison" }).click();
    await expect(page.getByLabel("Minimum (%)", { exact: true })).toHaveValue("92");
    expect(
      await page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage)]),
    ).toEqual(before);
    expect(errors).toEqual([]);
    expect(network).toEqual([]);
  });
}
