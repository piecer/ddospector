// Measure the production DOM. Never focus, click or scroll a control to pass a Tab check.
import { expect, type Locator, type Page } from "@playwright/test";
import { literalGeometry } from "./runs-geometry";
import { detail, encode, ok, type Recovery } from "./runs-recovery-harness";
import type { Detail, EventPage, State } from "../src/pages/runs/types";

export async function reach(page: Page, target: Locator, reverse = false) {
  await expect(target).toBeVisible();
  for (let n = 0; n <= 80; n++) {
    if (await target.evaluate(el => el === document.activeElement)) {
      const box = await target.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const top = el.closest(".topbar") ? 0 : document.querySelector(".topbar")!.getBoundingClientRect().bottom;
        // The table region can span several screens. Hit its visible viewport,
        // then require each actual control to be fully exposed in its own turn.
        const mid = el.matches(".table-wrap")
          ? (Math.max(y, top) + Math.min(y + height, innerHeight)) / 2 : y + height / 2;
        const hit = document.elementFromPoint(x + width / 2, mid);
        const complete = x >= 0 && y >= top && x + width <= innerWidth && y + height <= innerHeight;
        return { x, y, width, height, visible: el.contains(hit), obstruction: hit?.className,
          top, complete, keyboard: el.matches(":focus-visible"), outline: getComputedStyle(el).outlineStyle };
      });
      expect(box.visible && box.keyboard && box.outline !== "none", JSON.stringify(box)).toBe(true);
      if (await target.evaluate(el => el.matches("button, input, select, summary, pre"))) {
        expect(box.complete, `clipped control ${target}: ${JSON.stringify(box)}`).toBe(true);
      }
      return n;
    }
    await page.keyboard.press(reverse ? "Shift+Tab" : "Tab");
  }
  throw Error(`Tab did not reach ${target}`);
}

export async function fit(page: Page) {
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
    documentWidth: document.documentElement.scrollWidth }));
  expect(size.documentWidth).toBeLessThanOrEqual(size.width);
  expect(page.viewportSize()).toEqual({ width: size.width, height: size.height });
  return size;
}

export async function tableEdges(page: Page) {
  const scroller = page.locator(".runs-page .table-wrap");
  await reach(page, scroller);
  const limit = await scroller.evaluate(el => el.scrollWidth - el.clientWidth);
  if (page.viewportSize()!.width === 390) expect(limit).toBeGreaterThan(0);
  const positions: number[] = [];
  if (limit) {
    for (const [key, end] of [["ArrowRight", limit], ["ArrowLeft", 0]] as const) {
      for (let i = 0; i < 20; i++) await page.keyboard.press(key);
      await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeCloseTo(end, 0);
      await expect(scroller).toBeFocused();
      positions.push(await scroller.evaluate(el => el.scrollLeft));
    }
  }
  return { limit, positions };
}

export async function rowOutline(row: Locator) {
  const clearance = await row.evaluate(el => {
    const table = el.closest(".table-wrap")!;
    const r = el.getBoundingClientRect(), clip = table.getBoundingClientRect();
    const css = getComputedStyle(el);
    const ring = parseFloat(css.outlineWidth) + parseFloat(css.outlineOffset);
    return { ring, gap: Math.min(r.left - clip.left - table.clientLeft,
      clip.left + table.clientLeft + table.clientWidth - r.right,
      r.top - clip.top - table.clientTop, clip.top + table.clientTop + table.clientHeight - r.bottom) };
  });
  expect(clearance.gap + .75, "history scrollport clips focus outline").toBeGreaterThanOrEqual(clearance.ring);
  return clearance;
}

export async function center(locator: Locator) {
  // Noninteractive reading only. This does not serve as evidence of Tab reachability.
  await locator.evaluate(el => el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }));
}

export async function original(locator: Locator, value: string) {
  await center(locator);
  const result = await literalGeometry(locator, value);
  expect(result.inaccessible, value).toEqual([]);
  expect(result.moves).toEqual([]); // these values must wrap in place
  expect(result.documentWidth).toBeLessThanOrEqual(result.viewportWidth);
  const exposed = await locator.evaluate((el, rectangles) => rectangles.every(r =>
    el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))),
  result.rectangles.map(({ left, top, width, height }) => ({ left, top, width, height })));
  expect(exposed, `obscured ${value}`).toBe(true);
  return { value, fragments: result.covered.length };
}

// Range rectangles reflect actual wrapping, including the four-byte objective.
// Start at its first line, then cover all fragments by pressing real keys.
export async function objective(page: Page, text: Locator, value: string) {
  expect(await text.textContent()).toBe(value);
  await text.evaluate(el => {
    el.scrollIntoView({ block: "start", behavior: "instant" });
    window.scrollBy(0, -90);
  });
  const visible = () => text.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const bounds = el.getBoundingClientRect();
    const rects = [...range.getClientRects()].filter(r => r.width && r.height);
    const within = rects.every(r => r.left >= Math.max(bounds.left, 0) - 1 &&
      r.right <= Math.min(bounds.right, innerWidth) + 1 && r.bottom <= bounds.bottom + 1);
    const reached = rects.flatMap((r, i) => r.top >= 0 && r.bottom <= innerHeight &&
      [r.left + 1, r.right - 1].every(x => [r.top + 1, r.bottom - 1].every(y =>
        el.contains(document.elementFromPoint(x, y)))) ? [i] : []);
    return { count: rects.length, reached, within, offset: scrollY };
  });
  const first = await visible();
  expect(first.count).toBeGreaterThan(1);
  const covered = new Set<number>();
  const views: { offset: number; reached: number[] }[] = [];
  let keys = 0;
  for (let i = 0; i < 60; i++) {
    const now = await visible();
    expect(now.count).toBe(first.count);
    expect(now.within).toBe(true);
    views.push({ offset: now.offset, reached: now.reached });
    // Do not continue to the footer if an earlier line was actually skipped.
    expect(now.reached.length, JSON.stringify(views)).toBeGreaterThan(0);
    expect(now.reached[0], JSON.stringify(views)).toBeLessThanOrEqual(covered.size);
    now.reached.forEach(n => covered.add(n));
    if (covered.size === first.count) break;
    // Small increments keep adjacent viewports overlapping even at short heights.
    for (let n = 0; n < 4; n++) await page.keyboard.press("ArrowDown");
    keys += 4;
    // The compositor can continue moving after the first scroll event, even
    // under a paused app clock. Sample only after each key batch settles.
    let last = now.offset, stable = 0;
    await expect.poll(async () => {
      const current = await page.evaluate(() => scrollY);
      stable = current > now.offset && current === last ? stable + 1 : 0;
      last = current;
      return stable;
    }, { intervals: [55] }).toBeGreaterThanOrEqual(3);
  }
  expect(covered.size).toBe(first.count);
  return { characters: [...value].length, fragments: first.count, covered: covered.size, keys, views };
}

const labels: Record<State, [string, string]> = {
  QUEUED: ["Queued", "대기 중"], RUNNING: ["Preparing", "준비 중"],
  CANCEL_REQUESTED: ["Cancellation requested", "취소 요청됨"],
  CANCELLED: ["Cancelled", "취소됨"], FAILED: ["Preparation failed", "준비 실패"],
  TIMED_OUT: ["Timed out", "시간 초과"],
  SUCCEEDED: ["Offline preparation complete; defense not evaluated", "오프라인 준비 완료; 방어 결과 미평가"],
};
const eventsAndReasons: Record<string, [string, string]> = {
  ...labels,
  CLAIMED: ["Worker claimed", "작업자 할당"], SNAPSHOT_VERIFIED: ["Snapshot verified", "스냅샷 확인"],
  MANIFEST_COMPILED: ["Manifest compiled", "매니페스트 작성"], REQUEUED: ["Requeued", "다시 대기"],
  LEASE_EXPIRED: ["Lease expired", "임대 만료"], RETRY_EXHAUSTED: ["Retry limit exhausted", "재시도 한도 소진"],
  DEADLINE_EXCEEDED: ["Absolute deadline exceeded", "절대 기한 초과"], BEFORE_CLAIM: ["Withdrawn before claim", "할당 전 철회"],
};

export function captured(ui: Recovery, label: string) {
  const d: Detail = ui.data.body(label);
  const events: EventPage = ui.data.body(label === "terminal" ? "history" : "history-" + label);
  expect(events.run_id).toBe(d.run.id);
  expect(events.total).toBe(d.run.event_count);
  ui.timeline = current => {
    expect(current).toEqual(d);
    return events;
  };
  ui.respond(detail(d), ok(d));
  return { d, events };
}

export async function inspect(ui: Recovery, label: string, { d, events }: ReturnType<typeof captured>) {
  const page = ui.page, run = d.run;
  await ui.state(d);
  const summary = page.locator(".runs-summary");
  await expect(summary).toBeVisible();
  await expect(summary.locator("h3")).toHaveText(ui.text(...labels[run.state]));
  await expect(page.locator(".runs-progress small")).toHaveText([
    ui.text("Claim attempts", "할당 시도"), ui.text("Fencing generation", "권한 세대"),
    ui.text("Durable events", "영속 이벤트"),
  ]);
  await expect(page.locator(".runs-progress strong")).toHaveText([
    `${run.attempt} / 3`, `${run.generation}`, `${run.event_count} / 16`,
  ]);
  await expect(page.locator(".runs-timeline time")).toHaveText(events.items.map(e => e.at));
  await expect(page.locator(".runs-timeline small")).toHaveText(events.items.map(e =>
    `${e.state} · ${ui.text("Attempt / generation", "시도 / 세대")} ${e.attempt} / ${e.generation}`));
  const term = (value: string) => ui.text(...eventsAndReasons[value]);
  await expect(page.locator(".runs-timeline strong")).toHaveText(events.items.map(e => `${e.seq}. ${term(e.type)}`));
  await expect(page.locator(".runs-timeline p")).toHaveText(events.items.flatMap(e =>
    e.reason ? [`${term(e.reason)} (${e.reason})`] : []));
  // Text assertions alone would pass display:none, transparent or zero-size content.
  const hidden = await page.locator(".runs-summary > *, .runs-progress :is(small,strong), .runs-timeline li > *")
    .evaluateAll(elements => elements.filter(el => {
      const r = el.getBoundingClientRect();
      return !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !r.width || !r.height;
    }).map(el => el.textContent));
  expect(hidden, "state, counters and timeline must be rendered").toEqual([]);
  if (run.failure_code) await expect(page.locator(".notice-warning").filter({ hasText: run.failure_code }))
    .toHaveText(`${term(run.failure_code)} · ${run.failure_code}`);
  const cancelable = ["QUEUED", "RUNNING", "CANCEL_REQUESTED"].includes(run.state);
  await expect(ui.cancel).toBeEnabled({ enabled: cancelable });
  const panel = page.locator(".panel").filter({ has: summary });
  await expect(panel.locator("dl.detail-list").first().locator("dd")).toHaveText([
    run.request_id, String(d.snapshot.source_revision), d.snapshot.digest,
    ...[run.created_at, run.started_at, run.updated_at, run.finished_at, run.deadline_at,
      run.cancel_requested_at].map(t => t ?? ui.text("Not observed", "관찰되지 않음")),
  ]);
  if (run.state === "CANCEL_REQUESTED") await expect(panel).toContainText(ui.text(
    "Durable cancellation intent, not proof that work has stopped.", "영속 취소 의도이며 작업 중지 증명은 아닙니다."));
  await expect(panel.locator("[role=progressbar],progress,meter,canvas,svg,video")).toHaveCount(0);
  // No percentages, packet rates, fabricated timings or verdicts alongside
  // the counters. The collapsed scenario declarations are not measurements.
  expect(await panel.innerText()).not.toMatch(/\d\s*(%|[kmg]?(?:bps|pps)\b|ms\b|packets?\/s|밀리초)|\b(?:SATISFIED|VIOLATED)\b/i);
  await expect(page.locator(".runs-boundary")).toContainText("NOT_EVALUATED");
  await expect(page.locator(".runs-boundary")).toContainText(ui.text(
    "Measurements and defense verdict remain null.", "측정값과 방어 판정은 null입니다."));
  const manifest = panel.getByRole("heading", { name: ui.text("Compiled requirement manifest", "작성된 요구사항 매니페스트") });
  await expect(manifest).toHaveCount(d.result ? 1 : 0);
  if (d.result) {
    expect(d.result.evaluation).toBe("NOT_EVALUATED");
    expect(d.result.measurements).toBeNull();
    expect(d.result.defense_verdict).toBeNull();
    await expect(panel).toContainText(ui.text("Defense not evaluated; measurements null; defense verdict null.",
      "방어 미평가; 측정값 null; 방어 판정 null."));
    await expect(manifest.locator("..").locator("ul li")).toHaveText(d.result.evidence_requirements.map(e =>
      `${e.role} — ${ui.text("Not ingested", "가져오지 않음")} (NOT_INGESTED)`));
  }
  expect(Buffer.byteLength(encode(d.snapshot.scenario))).toBe(8192);
  await ui.snapshot(label, { ...await fit(page), id: run.id, state: run.state,
    events: events.items.map(e => e.type), bytes: Buffer.byteLength(encode(d.snapshot.scenario)) });
}
