import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
async function create(page: Page, name: string) {
  await page.goto("/capture-trial?lang=ko");
  await expect(page.getByRole("button", { name: "시험 관리" })).toBeVisible();
  await click(page, "시험 관리");
  await page.getByLabel("새 프로젝트 이름").fill(name);
  await click(page, "프로젝트 만들기");
}

test("no implicit server writes; a missing store leaves local saving usable", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/v1/trial-projects")) requests.push(r.method());
  });
  await create(page, "저장소 분리");
  await page.getByText("서버 프로젝트 및 이력", { exact: true }).click();
  expect(requests).toEqual([]);
  await click(page, "서버 프로젝트 새로고침");
  await expect(page.getByText(/OFFLINE 서버 저장소를 확인하세요/)).toBeVisible();
  expect(requests).toEqual(["GET"]);
  await click(page, "브라우저에 저장");
  await expect(page.getByRole("status").filter({ hasText: "브라우저 저장 완료" })).toBeVisible();
  expect(requests).toEqual(["GET"]);
});

test("a named project survives reload only after an explicit save", async ({ page }) => {
  await create(page, "회귀 비교");
  await click(page, "저장 목록 새로고침");
  await expect(page.getByText("이 브라우저에 저장한 프로젝트가 없습니다.")).toBeVisible();
  await click(page, "브라우저에 저장");
  await expect(page.getByRole("status").filter({ hasText: "저장 완료" })).toBeVisible();
  await page.reload();
  await click(page, "시험 관리");
  await click(page, "저장 목록 새로고침");
  await click(page, "회귀 비교 열기");
  await expect(page.getByRole("heading", { name: "회귀 비교", exact: true })).toBeVisible();
  const pending = page.waitForEvent("download");
  await click(page, "프로젝트 백업");
  const downloaded = await pending;
  expect(JSON.parse(readFileSync(await downloaded.path(), "utf8"))).toMatchObject({
    kind: "offline_trial_project_v1",
    project: { name: "회귀 비교", records: [] },
  });
});

test("the saved selection survives an unused version, backup and an explicit older choice", async ({ page, context }) => {
  await create(page, "버전 복원");
  await page.getByLabel("새 시나리오 이름").fill("점검");
  await click(page, "현재 기준으로 추가");
  await page.getByLabel("입력 자료").selectOption("violation");
  await click(page, "비교 실행");
  await click(page, "결과 기록 및 저장");
  await expect(page.getByRole("region", { name: "비교 보고서" })).toContainText("브라우저 저장 완료");
  const minimum = page.getByLabel("최소 (%)", { exact: true });
  const selected = page.getByLabel("시험 시나리오", { exact: true });
  await minimum.fill("90");
  await click(page, "새 버전 저장");
  const reopen = async () => {
    await click(page, "브라우저에 저장");
    await expect(page.getByRole("status").filter({ hasText: "브라우저 저장 완료" })).toBeVisible();
    await page.reload();
    await click(page, "시험 관리");
    await click(page, "저장 목록 새로고침");
    await click(page, "버전 복원 열기");
  };
  await reopen();
  await expect(selected).toHaveValue("1");
  await expect(minimum).toHaveValue("90");
  await page.getByLabel("입력 자료").selectOption("violation");
  await click(page, "비교 실행");
  await expect(page.locator(".capture-score")).toContainText("범위 안");
  const download = page.waitForEvent("download");
  await click(page, "프로젝트 백업");
  const backup = await (await download).path();
  const copy = await context.newPage();
  await copy.goto("/capture-trial?lang=ko");
  await click(copy, "시험 관리");
  await copy.getByLabel("프로젝트 백업 사본 열기").setInputFiles(backup);
  await expect(copy.getByLabel("시험 시나리오", { exact: true })).toHaveValue("1");
  await copy.close();
  await selected.selectOption("0");
  await reopen();
  await expect(selected).toHaveValue("0");
  await expect(minimum).toHaveValue("95");
  await expect(page.getByText("시험 이력 · 1", { exact: true })).toBeVisible();
});

test("offline project records preserve thresholds and compare matching scenario versions", async ({
  page,
  context,
}, info) => {
  const html = info.outputPath("projects.html");
  execFileSync(process.execPath, ["build-capture.mjs", html], { timeout: 25000 });
  const url = pathToFileURL(html).href + "?lang=ko";
  const unexpected: string[] = [];
  context.on("request", (r) => {
    if (r.url() !== url && !r.url().startsWith("blob:")) unexpected.push(r.method());
  });
  page.on("pageerror", (e) => unexpected.push(e.name));
  await context.setOffline(true);
  await page.goto(url);
  await click(page, "시험 관리");
  await page.getByLabel("새 프로젝트 이름").fill("관측 비교");
  await click(page, "프로젝트 만들기");
  await page.getByRole("checkbox", { name: "종합 보고서" }).check();
  await expect(page.getByLabel("새 시나리오 이름")).toBeVisible();
  await page.getByLabel("새 시나리오 이름").fill("기준선");
  await click(page, "현재 기준으로 추가");
  for (const sample of ["violation", "complete"]) {
    await page.getByLabel("입력 자료").selectOption(sample);
    await click(page, "비교 실행");
    const record = page.getByRole("button", { name: "현재 결과 기록", exact: true });
    await expect(record).toBeEnabled();
    await record.click();
    await expect(record).toBeDisabled();
  }
  await click(page, "브라우저에 저장");
  await expect(page.getByText("브라우저 저장 완료", { exact: true })).toBeVisible();
  await page.reload();
  await click(page, "시험 관리");
  await click(page, "저장 목록 새로고침");
  await click(page, "관측 비교 열기");
  await expect(page.getByRole("checkbox", { name: "종합 보고서" })).toBeChecked();
  await expect(page.getByText("시험 이력 · 2", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "변화 비교" })).toContainText("개선");
  await page.getByLabel("최소 (%)", { exact: true }).fill("85");
  await click(page, "새 버전 저장");
  await expect(page.getByLabel("시험 시나리오")).toHaveValue("1");
  await page.getByLabel("시험 시나리오").selectOption("0");
  await expect(page.getByLabel("최소 (%)", { exact: true })).toHaveValue("95");
  const pending = page.waitForEvent("download");
  await click(page, "프로젝트 보고서 JSON");
  const data = JSON.parse(readFileSync(await (await pending).path(), "utf8"));
  expect(data.kind).toBe("offline_trial_summary_v1");
  expect(data.defense_verdict).toBeNull();
  expect(data.results).toHaveLength(2);
  expect(data.results[1].changes).toMatchObject({
    cpu: "IMPROVED",
    availability: "IMPROVED",
    match: "IMPROVED",
  });
  expect(data.scenarios.map((s: { range: { minimum: number } }) => s.range.minimum)).toEqual([
    95, 85,
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("조회할 시험").selectOption("1");
  await expect(page.getByRole("region", { name: "변화 비교" })).toContainText("92.50%");
  await page.getByLabel("이력 필터").selectOption("1");
  await expect(page.getByText("이 버전의 기록이 없습니다.")).toBeVisible();
  await page.getByLabel("이력 필터").selectOption("all");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("management.png"), fullPage: true });
  await click(page, "프로젝트 보고서 보기");
  await expect(page.locator(".project-item")).toHaveCount(2);
  await expect(page.getByText("이전 → 현재", { exact: true })).toHaveCount(2);
  await expect(page.locator(".project-review")).toContainText("미적용");
  await expect(page.locator(".project-review")).toContainText("관측 구간");
  await expect(page.locator(".project-review")).toContainText("비교 시각");
  await page.emulateMedia({ media: "print" });
  await expect(page.getByText("DDoSpector · 프로젝트 보고서 · 관측 비교")).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await page.emulateMedia({ media: "screen" });
  await click(page, "이력으로 돌아가기");
  const fileRequest = page.waitForEvent("download");
  await click(page, "프로젝트 백업");
  const backup = await (await fileRequest).path();
  const copy = await context.newPage();
  await copy.goto(url);
  await click(copy, "시험 관리");
  const picker = copy.getByLabel("프로젝트 백업 사본 열기");
  await picker.setInputFiles(backup);
  await expect(copy.getByText("시험 이력 · 2", { exact: true })).toBeVisible();
  await expect(copy.getByText("저장 필요", { exact: true })).toBeVisible();
  await picker.setInputFiles({
    name: "bad.json",
    mimeType: "application/json",
    buffer: Buffer.from(readFileSync(backup, "utf8").replace("관측 비교", "bad")),
  });
  await expect(copy.getByRole("alert")).toContainText("기존 프로젝트는 유지");
  await expect(copy.getByText("시험 이력 · 2", { exact: true })).toBeVisible();
  const check = copy.waitForEvent("download");
  await click(copy, "프로젝트 보고서 JSON");
  expect(JSON.parse(readFileSync(await (await check).path(), "utf8"))).toEqual(data);
  await copy.close();
  expect(unexpected).toEqual([]);
});

test("stale saves and stale deletes cannot overwrite another tab", async ({ page, context }) => {
  await create(page, "분리 시험");
  await click(page, "브라우저에 저장");
  await expect(page.getByText("브라우저 저장 완료")).toBeVisible();
  const other = await context.newPage();
  await other.goto("/capture-trial?lang=ko");
  await click(other, "시험 관리");
  await click(other, "저장 목록 새로고침");
  await click(other, "분리 시험 열기");
  await click(other, "저장 목록 새로고침");
  await expect(other.getByRole("button", { name: "저장본 삭제" })).toBeVisible();
  for (const [target, label] of [
    [page, "최신"],
    [other, "이전"],
  ] as const) {
    await target.getByLabel("새 시나리오 이름").fill(label);
    await click(target, "현재 기준으로 추가");
  }
  await click(page, "브라우저에 저장");
  await expect(page.getByText("브라우저 저장 완료")).toBeVisible();
  await click(other, "브라우저에 저장");
  await expect(other.getByRole("alert")).toContainText("저장본이 변경");
  other.once("dialog", (d) => d.accept());
  await click(other, "저장본 삭제");
  await expect(other.getByRole("alert")).toContainText("저장본이 변경");
  await expect(other.getByLabel("시험 시나리오")).toContainText("이전");
  await page.reload();
  await click(page, "시험 관리");
  await click(page, "저장 목록 새로고침");
  await click(page, "분리 시험 열기");
  await expect(page.getByLabel("시험 시나리오")).toContainText("최신");
  await click(page, "저장 목록 새로고침");
  page.once("dialog", (d) => d.dismiss());
  await click(page, "저장본 삭제");
  await expect(page.getByRole("button", { name: "분리 시험 열기" })).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await click(page, "저장본 삭제");
  await expect(page.getByText("브라우저 저장본 삭제 완료")).toBeVisible();
  await click(page, "저장 목록 새로고침");
  await expect(page.getByText("이 브라우저에 저장한 프로젝트가 없습니다.")).toBeVisible();
});

test("storage rejection leaves an exportable project and no false success", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new Error("denied");
      },
    }),
  );
  await create(page, "파일만");
  await click(page, "브라우저에 저장");
  await expect(page.getByRole("alert")).toContainText("브라우저 저장소를 사용할 수 없습니다");
  await expect(page.getByText("저장 필요")).toBeVisible();
  const file = page.waitForEvent("download");
  await click(page, "프로젝트 백업");
  expect(JSON.parse(readFileSync(await (await file).path(), "utf8")).project.name).toBe("파일만");
});

test("the report can record and persist once, and another version never inherits a stale result", async ({
  page,
}) => {
  await create(page, "빠른 저장");
  await page.getByLabel("새 시나리오 이름").fill("정상 구간");
  await click(page, "현재 기준으로 추가");
  await expect(page.getByRole("button", { name: "비교 화면으로 이동" })).toBeVisible();
  await click(page, "비교 화면으로 이동");
  await expect(page.getByLabel("입력 자료")).toBeFocused();
  await click(page, "비교 실행");
  const output = page.getByRole("region", { name: "비교 보고서" });
  const quick = output.getByRole("button", { name: "결과 기록 및 저장" });
  await quick.click();
  await expect(quick).toBeDisabled();
  await expect(output).toContainText("브라우저 저장 완료");
  await click(page, "시험 관리로 이동");
  await expect(page.getByRole("button", { name: "시험 관리", exact: true })).toBeFocused();
  await page.reload();
  await click(page, "시험 관리");
  await click(page, "저장 목록 새로고침");
  await click(page, "빠른 저장 열기");
  await expect(page.getByText("시험 이력 · 1")).toBeVisible();
  await click(page, "비교 실행");
  await expect(quick).toBeEnabled();
  await page.getByLabel("새 시나리오 이름").fill("다른 구간");
  await click(page, "현재 기준으로 추가");
  await expect(output).toHaveCount(0);
  await expect(page.getByRole("button", { name: "현재 결과 기록", exact: true })).toBeDisabled();
  await click(page, "비교 실행");
  await click(page, "현재 결과 기록");
  await expect(page.getByRole("region", { name: "변화 비교" })).toContainText("최초 기록");
  await page.getByLabel("최소 (%)", { exact: true }).fill("92");
  await click(page, "비교 실행");
  await expect(quick).toBeDisabled();
  await click(page, "기준 복원");
  await expect(page.getByLabel("최소 (%)", { exact: true })).toHaveValue("95");
  await expect(output).toHaveCount(0);
});

test("refresh detaches a remotely deleted project and a stale list cannot reopen it", async ({
  page, context,
}) => {
  await create(page, "삭제 복구");
  await page.getByLabel("새 시나리오 이름").fill("기록 보존");
  await click(page, "현재 기준으로 추가");
  await click(page, "비교 실행");
  await click(page, "결과 기록 및 저장");
  await expect(page.getByRole("status").filter({hasText:"브라우저 저장 완료"})).toBeVisible();
  const cached = await context.newPage();
  const remover = await context.newPage();
  for (const tab of [cached, remover]) {
    await tab.goto("/capture-trial?lang=ko");
    await click(tab,"시험 관리");
    await click(tab,"저장 목록 새로고침");
    await expect(tab.getByRole("button",{name:"삭제 복구 열기"})).toBeVisible();
  }
  remover.once("dialog", d=>d.accept());
  await click(remover,"저장본 삭제");
  await expect(remover.getByText("브라우저 저장본 삭제 완료")).toBeVisible();
  await click(page,"저장 목록 새로고침");
  await expect(page.getByText("이 브라우저에 저장한 프로젝트가 없습니다.")).toBeVisible();
  await expect(page.getByRole("button",{name:"브라우저에 저장"})).toBeEnabled();
  await expect(page.getByText("저장 필요",{exact:true})).toBeVisible();
  await expect(page.getByRole("region",{name:"비교 보고서"})).not.toContainText("저장됨");
  page.once("dialog", d=>d.dismiss());
  await click(page,"프로젝트 닫기");
  await expect(page.getByText("시험 이력 · 1")).toBeVisible();
  await click(cached,"삭제 복구 열기");
  await expect(cached.getByRole("alert")).toContainText("저장본이 변경");
  await expect(cached.getByRole("heading",{name:"삭제 복구"})).toHaveCount(0);
  await click(page,"브라우저에 저장");
  await expect(page.getByRole("status").filter({hasText:"브라우저 저장 완료"})).toBeVisible();
  await page.reload();await click(page,"시험 관리");await click(page,"저장 목록 새로고침");await click(page,"삭제 복구 열기");
  await expect(page.getByText("시험 이력 · 1")).toBeVisible();
});

test("changed project requires opening the newest copy before deleting it",async({page,context})=>{
  await create(page,"버전 보호");
  await click(page,"브라우저에 저장");
  await expect(page.getByText("브라우저 저장 완료")).toBeVisible();
  const editor=await context.newPage();
  await editor.goto("/capture-trial?lang=ko");
  await click(editor,"시험 관리");await click(editor,"저장 목록 새로고침");await click(editor,"버전 보호 열기");
  await editor.getByLabel("새 시나리오 이름").fill("변경 확인");
  await click(editor,"현재 기준으로 추가");await click(editor,"브라우저에 저장");
  await expect(editor.getByText("브라우저 저장 완료")).toBeVisible();
  await click(page,"저장 목록 새로고침");
  await expect(page.getByRole("button",{name:"저장본 삭제"})).toBeDisabled();
  await expect(page.getByText("저장 필요",{exact:true})).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("저장본이 변경");
  page.once("dialog",d=>d.accept());
  await click(page,"버전 보호 열기");await expect(page.getByLabel("시험 시나리오")).toContainText("변경 확인");
  await click(page,"저장 목록 새로고침");await expect(page.getByRole("button",{name:"저장본 삭제"})).toBeEnabled();
});

test("an aborted project write retains a local file trial for backup and retry",async({page})=>{
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.name));
  await page.addInitScript(()=>{
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
      const request=put.apply(this,args);
      if(this.name==="projects"){
        IDBObjectStore.prototype.put=put;
        request.addEventListener("success",()=>this.transaction.abort(),{once:true});
      }
      return request;
    };
  });
  await create(page,"로컬 관측");
  await page.getByLabel("입력 자료").selectOption("files");
  for(const [label,side] of [["유입","ingress"],["유출","egress"]]){
    const bytes=readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
    bytes[40]^=1;
    await page.getByLabel(`${label} PCAP`).setInputFiles({name:`secret-${side}.pcap`,mimeType:"application/octet-stream",buffer:bytes});
  }
  await page.getByRole("checkbox",{name:"종합 보고서"}).check();
  await page.getByLabel("서비스 점검 CSV").setInputFiles({name:"secret-input.csv",mimeType:"text/csv",buffer:Buffer.from("timestamp_ms,ok,latency_ms\n1700000000000,1,71\n1700000000001,0,\n")});
  await page.getByLabel("새 시나리오 이름").fill("지연");
  await click(page,"현재 기준으로 추가");
  await click(page,"비교 실행");await click(page,"결과 기록 및 저장");
  await expect(page.getByRole("alert")).toContainText("브라우저 저장소");
  await expect(page.getByText("시험 이력 · 1")).toBeVisible();
  await click(page,"저장 목록 새로고침");
  await expect(page.getByText("이 브라우저에 저장한 프로젝트가 없습니다.")).toBeVisible();
  const pending=page.waitForEvent("download");await click(page,"프로젝트 백업");
  const backup=readFileSync(await (await pending).path(),"utf8");
  expect(backup).not.toMatch(/secret-|timestamp_ms,|\.pcap|\.csv/);
  expect(JSON.parse(backup).project.records[0].observations).toMatchObject({provenance:"UNVERIFIED",successes:1,p95_ms:71});
  await click(page,"브라우저에 저장");
  await expect(page.getByRole("status").filter({hasText:"브라우저 저장 완료"})).toBeVisible();
  await page.reload();await click(page,"시험 관리");await click(page,"저장 목록 새로고침");await click(page,"로컬 관측 열기");
  await expect(page.getByRole("region",{name:"변화 비교"})).toContainText("50.00%");
  await expect(page.getByRole("region",{name:"변화 비교"})).toContainText("미검증 PCAP");
  expect(errors).toEqual([]);
});

test("project and scenario names each allow 48 Unicode code points",async({page})=>{
  const label="𠀀".repeat(48);
  await create(page,label);
  await expect(page.getByRole("heading",{name:label,exact:true})).toBeVisible();
  await page.getByLabel("새 시나리오 이름").fill(label);
  await click(page,"현재 기준으로 추가");
  await expect(page.getByLabel("시험 시나리오")).toContainText(label);
});

test("an offline change record uses the chosen measurement, not the comparison clock", async ({
  page,
}) => {
  await create(page, "조치 추적");
  await page.getByLabel("입력 자료").selectOption("files");
  for (const [label, side] of [
    ["유입", "ingress"],
    ["유출", "egress"],
  ]) {
    const bytes = readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
    // Move an example capture to a distinct synthetic window; no live target is involved.
    for (let pos = 24; pos < bytes.length; pos += 16 + bytes.readUInt32LE(pos + 8))
      bytes.writeUInt32LE(100, pos);
    await page.getByLabel(`${label} PCAP`).setInputFiles({
      name: `input-${side}.pcap`,
      mimeType: "application/octet-stream",
      buffer: bytes,
    });
  }
  await page.getByRole("checkbox", { name: "종합 보고서" }).check();
  await page.getByLabel("서비스 점검 CSV").setInputFiles({
    name: "input-service.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("timestamp_ms,ok,latency_ms\n100000,1,650"),
  });
  await page.getByLabel("새 시나리오 이름").fill("지연");
  await click(page, "현재 기준으로 추가");
  await click(page, "비교 실행");
  await click(page, "현재 결과 기록");
  await page.getByText("조치 기록 만들기", { exact: true }).click();
  await page.getByLabel("조치 번호").fill("CHG-72");
  await page.getByLabel("적용 시각 (UTC epoch ms)").fill("100009");
  await expect(page.getByRole("button", { name: "조치 기록 다운로드" })).toBeDisabled();
  await page.getByLabel("적용 시각 (UTC epoch ms)").fill("110000");
  const pending = page.waitForEvent("download");
  await click(page, "조치 기록 다운로드");
  const file = await pending;
  expect(file.suggestedFilename()).toBe("change.json");
  const text = readFileSync(await file.path(), "utf8");
  expect(text).not.toMatch(/input-service|timestamp_ms,|\.pcap|\.csv|조치 추적/);
  expect(JSON.parse(text)).toMatchObject({
    kind: "offline_change_v1",
    reference: "CHG-72",
    applied_at_ms: 110000,
    metric: "latency",
    policy: { name: "지연" },
    baseline: { window: [100000, 100009], value: 650 },
  });
  const backup = page.waitForEvent("download");
  await click(page, "프로젝트 백업");
  expect(readFileSync(await (await backup).path(), "utf8")).not.toContain("CHG-72");
});

test("automatic diagnostics explain the selected evidence and withhold misleading retests", async ({
  page,
}) => {
  await create(page, "진단 시험");
  await page.getByRole("checkbox", { name: "종합 보고서" }).check();
  await page.getByLabel("새 시나리오 이름").fill("비교");
  await click(page, "현재 기준으로 추가");
  const live = page.getByRole("region", { name: "비교 보고서" });
  for (const value of ["violation", "complete"]) {
    await page.getByLabel("입력 자료").selectOption(value);
    await click(page, "비교 실행");
    const review = live.getByRole("region", { name: "방어 진단" });
    await expect(review).toContainText(value === "violation" ? "측정 실패 시각" : "모두 기준 안");
    await click(page, "현재 결과 기록");
  }
  const history = page.getByRole("region", { name: "변화 비교" });
  await expect(history).toContainText("효과 판단 보류");
  const pending = page.waitForEvent("download");
  await click(page, "방어 진단 JSON");
  const json = JSON.parse(readFileSync(await (await pending).path(), "utf8"));
  expect(json.kind).toBe("offline_diagnosis_v1");
  expect(json.trials[1].blockers).toContain("SYNTHETIC");
  expect(json.trials[0].findings[0].action).toBe("CHECK_SERVICE");
  expect(json.trials[0].observed.values.availability).toBe(7500);
  expect(json.defense_verdict).toBeNull();
  // Keep the intermediate trial: a third synthetic example is not confirmation.
  await page.getByLabel("입력 자료").selectOption("violation");
  await click(page, "비교 실행");
  await click(page, "현재 결과 기록");
  const trend = history.getByRole("region", { name: "세 번의 관측 추적" });
  await expect(trend).toContainText("요약 기준 · 효과 판단 보류");
  await expect(trend).toContainText("입력 재사용");
  await expect(trend).toContainText("합성 자료");
  await click(page, "이전 시험");
  await expect(trend).toHaveCount(0);
  await click(page, "프로젝트 보고서 보기");
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".project-review .defense-review")).toHaveCount(3);
  await expect(page.locator(".project-review")).toContainText("#1 → #2 → #3");
  await expect(page.locator(".project-review")).toContainText("측정 실패 시각");
});
