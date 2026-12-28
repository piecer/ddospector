import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge, Button, Field, Notice } from "../../components/ui";
import { download } from "../evidence/export";
import type { ScenarioVersion } from "../scenarios/types";
import { ServerProjects } from "./ServerProjects";
import type { Binding } from "./projectServer";
import {
  append,
  createProject,
  decodeProject,
  encodeProject,
  projectBytes,
  validName,
  version,
  selection,
  sameSettings,
  maxRecords,
  maxScenarios,
  type Project,
  type Settings,
  type TrialEntry,
} from "./project";
import { History, Criteria, titleOf } from "./ProjectHistory";
import { summary } from "./projectSummary";
import { diagnose } from "./diagnosis";
import { canonical } from "../scenarios/json";
import { isCurrent, listProjects, saveProject, removeProject, type Stored } from "./projectStore";
import "./project.css";

type Translate = (en: string, ko: string) => string;
export function ProjectDesk({
  localServer,
  t,
  comparing,
  reset,
  settings,
  apply,
  entry,
  hold,
  actions,
  jump,
}: {
  localServer: boolean;
  t: Translate;
  comparing: boolean;
  reset: () => void;
  settings: Settings | null;
  apply: (settings: Settings, clearFiles: boolean) => void;
  entry?: TrialEntry;
  hold: (locked: boolean) => void;
  actions: HTMLDivElement | null;
  jump: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [project, setProject] = useState<Project>();
  const [scenarioName, setScenarioName] = useState("");
  const selected = selection(project);
  const [preview, setPreview] = useState(false);
  const [last, setLast] = useState<TrialEntry>();
  const [historyEpoch, refreshHistory] = useState(0);
  const [stored, setStored] = useState<Stored | null>(null);
  const [browserCopy, setBrowserCopy] = useState<Project>();
  const [binding, setBinding] = useState<Binding>();
  const [serverCopy, setServerCopy] = useState<Project>();
  const [session, setSession] = useState(0);
  const [changedKey, setChangedKey] = useState<string>();
  const [list, setList] = useState<Awaited<ReturnType<typeof listProjects>>>();
  const [dirty, setDirty] = useState(false),
    [working, setWorking] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const lock = useRef(false);
  const toggle = useRef<HTMLDivElement>(null);
  const retire = useRef<(() => void) | null>(null);
  useEffect(() => () => retire.current?.(), []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function fresh() {
    setProblem("");
    setNote("");
  }
  async function replace(next?: Project, local: Stored | null = null, remote?: Binding) {
    // A clean memory copy is no longer disposable if its backing row changed.
    if (stored && !dirty && project !== serverCopy && !(await isCurrent(stored))) {
      setDirty(true);
      setChangedKey(stored.key);
      throw Error("CONFLICT");
    }
    if (
      dirty &&
      !window.confirm(
        t(
          "Discard unsaved project changes? Export a backup first.",
          "저장하지 않은 변경을 버릴까요? 필요하면 먼저 백업하세요.",
        ),
      )
    )
      return;
    if (local && !(await isCurrent(local))) {
      setList(undefined);
      if (stored?.key === local.key) setDirty(true);
      throw Error("CONFLICT");
    }
    reset();
    fresh();
    setList(undefined);
    setName("");
    setProject(next);
    setChangedKey(undefined);
    setStored(local);
    setBrowserCopy(local ? next : undefined);
    setBinding(remote);
    setServerCopy(remote ? next : undefined);
    setSession((value) => value + 1);
    setDirty(!!next && !local && !remote);
    setScenarioName("");
    setLast(undefined);
    setPreview(false);
    refreshHistory((n) => n + 1);
    const initial = selection(next);
    if (next && initial >= 0) apply(next.scenarios[initial], true);
  }
  async function task(work: () => Promise<void>, fallback: string) {
    if (lock.current || comparing) return;
    lock.current = true;
    fresh();
    setWorking(true);
    hold(true);
    try {
      await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "PROJECT_CONFLICT") {
        setProblem(t("Server revision, history or scenario differs. Back up and refresh the server list.",
          "서버 버전·이력 또는 시나리오가 다릅니다. 백업 후 서버 목록을 새로고침하세요."));
        return;
      }
      if (code === "PROJECT_FULL") {
        setProblem(t("Server storage full. Export a backup.", "서버 저장 한도에 도달했습니다. 파일로 백업하세요."));
        return;
      }
      setProblem(
        code === "CONFLICT"
          ? t(
              "Stored copy changed. Back up this version and refresh the list.",
              "저장본이 변경됐습니다. 현재 내용을 백업한 뒤 목록을 새로고침하세요.",
            )
          : code === "FULL"
            ? t(
                "Local project limit reached (20). Back up to a file.",
                "브라우저 저장 한도(20개)에 도달했습니다. 파일로 백업하세요.",
              )
            : fallback,
      );
    } finally {
      lock.current = false;
      setWorking(false);
      hold(false);
    }
  }
  const storageError = t(
    "Browser storage unavailable. Use a project backup file.",
    "브라우저 저장소를 사용할 수 없습니다. 프로젝트 파일을 이용하세요.",
  );
  const fileError = t(
    "Cannot export the file. Check download permissions.",
    "파일을 내보내지 못했습니다. 다운로드 권한을 확인하세요.",
  );
  function send(text: string, filename: string) {
    retire.current?.();
    retire.current = download(text, "application/json", filename);
  }
  function importFile(file: File) {
    void task(
      async () => {
        if (!file.size || file.size > projectBytes) throw Error();
        const bytes = await file.arrayBuffer();
        if (bytes.byteLength !== file.size) throw Error();
        await replace(await decodeProject(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      },
      t(
        "Invalid or damaged project (max 512 KiB). Current project retained.",
        "잘못되거나 손상된 프로젝트입니다(최대 512 KiB). 기존 프로젝트는 유지됩니다.",
      ),
    );
  }
  const current = project?.scenarios[selected];
  const aligned = !!current && !!settings && sameSettings(current, settings);
  const canAdd = !!settings && !!project && project.scenarios.length < maxScenarios;
  function add(label: string, source?: ScenarioVersion) {
    if (!settings || !project || !canAdd || !validName(label)) return;
    const s = version(project, label, settings);
    if (source) {
      const criteria = source.definition.success_criteria;
      s.range = { minimum: criteria.minimum_delivery_pct, maximum: criteria.maximum_delivery_pct };
      s.server = { id: source.id, version: source.version, digest: source.digest };
    }
    setProject({ ...project, scenarios: [...project.scenarios, s], selected: project.scenarios.length });
    fresh();
    setScenarioName("");
    apply(s, false);
    setDirty(true);
  }
  function persist(next: Project) {
    void task(async () => {
      const saved = await saveProject(stored, await encodeProject(next));
      setStored(saved);
      setBrowserCopy(next);
      setDirty(false);
      setList(undefined);
      setNote(t("Saved to browser", "브라우저 저장 완료"));
    }, storageError);
  }
  const unavailable =
    working ||
    comparing ||
    !aligned ||
    !entry ||
    last === entry ||
    !project ||
    project.records.length >= maxRecords;
  function record(save: boolean) {
    if (!project || !entry || unavailable || lock.current) return;
    try {
      const next = append(project, selected, entry);
      fresh();
      setLast(entry);
      setProject(next);
      setDirty(true);
      refreshHistory((n) => n + 1);
      if (save) persist(next);
      else
        setNote(
          t(
            "Recorded. Save to browser or back up the project.",
            "기록했습니다. 브라우저에 저장하거나 프로젝트를 백업하세요.",
          ),
        );
    } catch {
      setProblem(
        t(
          "Cannot record. Check the criteria and project limit.",
          "기록할 수 없습니다. 기준과 프로젝트 한도를 확인하세요.",
        ),
      );
    }
  }
  return (
    <section
      className={`panel project-desk${preview ? " previewing" : ""}`}
      aria-label={t("Trial management", "시험 관리")}
    >
      <div className="button-row" ref={toggle}>
        <Button
          aria-expanded={open}
          disabled={working}
          onClick={() => {
            setPreview(false);
            setOpen(!open);
          }}
        >
          {t("Trial management", "시험 관리")}
        </Button>
        {project ? (
          <>
            <h2>{project.name}</h2>
            <Badge tone={dirty ? "warning" : "info"}>
              {dirty ? t("Unsaved", "저장 필요") : t("Saved copy", "저장본")}
            </Badge>
          </>
        ) : (
          <span>
            {t(
              "Optional · projects, criteria and history",
              "선택 사항 · 프로젝트, 기준, 이력 관리",
            )}
          </span>
        )}
        {project && stored && <code>{stored.key.slice(0, 8)}</code>}
        {project && current && (
          <span>
            {titleOf(current)} · {project.records.length}/{maxRecords}
          </span>
        )}
        {project && current && (
          <Button variant="primary" disabled={unavailable} onClick={() => record(false)}>
            {t("Record current result", "현재 결과 기록")}
          </Button>
        )}
        {project && (
          <Button disabled={working || comparing} onClick={jump}>
            {t("Go to comparison", "비교 화면으로 이동")}
          </Button>
        )}
      </div>
      {actions &&
        current &&
        entry &&
        project &&
        createPortal(
          <>
            <Button variant="primary" disabled={unavailable} onClick={() => record(true)}>
              {t("Record and save", "결과 기록 및 저장")}
            </Button>
            <Button
              onClick={() => {
                setOpen(true);
                toggle.current?.scrollIntoView({ block: "start" });
                toggle.current?.querySelector("button")?.focus();
              }}
            >
              {t("Go to trial management", "시험 관리로 이동")}
            </Button>
            <p>
              {project.name} · {titleOf(current)} ·{" "}
              {last === entry
                ? problem ||
                  note ||
                  (dirty ? t("Save required", "저장 필요") : t("Saved", "저장됨"))
                : !aligned
                  ? t("Criteria differ", "기준 불일치")
                  : t("Save this project to this browser", "이 프로젝트를 브라우저에 저장")}
            </p>
          </>,
          actions,
        )}
      {open && (
        <>
          <p>
            {t(
              "Use non-sensitive names. Browser saves are local to this profile. Back up to a file before moving devices. No packet or CSV content is saved.",
              "민감하지 않은 이름을 사용하세요. 브라우저 저장은 현재 프로필 전용입니다. 이동 전 파일로 백업하세요. 패킷·CSV 원본은 저장하지 않습니다.",
            )}
          </p>
          <fieldset disabled={working || comparing}>
            {project ? (
              <div className="button-row">
                <Button variant="primary" disabled={!dirty && browserCopy === project && !!stored} onClick={() => persist(project)}>
                  {t("Save to browser", "브라우저에 저장")}
                </Button>
                <Button
                  onClick={() =>
                    void task(async () => {
                      send(await encodeProject(project), "ddospector-project.json");
                      setNote(
                        t(
                          "Backup requested. Verify the file before closing.",
                          "백업 다운로드 요청됨. 닫기 전에 파일을 확인하세요.",
                        ),
                      );
                    }, fileError)
                  }
                >
                  {t("Back up project", "프로젝트 백업")}
                </Button>
                <Button
                  disabled={!project.records.length}
                  onClick={() =>
                    void task(async () => {
                      send(
                        JSON.stringify(summary(project), null, 2),
                        "ddospector-project-report.json",
                      );
                    }, fileError)
                  }
                >
                  {t("Project report JSON", "프로젝트 보고서 JSON")}
                </Button>
                <Button
                  disabled={!project.records.length}
                  onClick={() => void task(async () => {
                    send(canonical(diagnose(project)) + "\n", "ddospector-diagnosis.json");
                  }, fileError)}
                >
                  {t("Defense diagnostics JSON", "방어 진단 JSON")}
                </Button>
                <Button onClick={() => void task(() => replace(), storageError)}>
                  {t("Close project", "프로젝트 닫기")}
                </Button>
              </div>
            ) : (
              <div className="project-fields">
                <Field
                  label={t("New project name", "새 프로젝트 이름")}
                  hint={t(
                    "1–48 characters, start with a letter or digit",
                    "1~48자, 문자 또는 숫자로 시작",
                  )}
                >
                  <input value={name} maxLength={96} onChange={(e) => setName(e.target.value)} />
                </Field>
                <Button
                  variant="primary"
                  disabled={!validName(name.trim())}
                  onClick={() => void task(() => replace(createProject(name.trim())), storageError)}
                >
                  {t("Create project", "프로젝트 만들기")}
                </Button>
              </div>
            )}
            {localServer && (
              <ServerProjects key={session} project={project} t={t} task={task} binding={binding}
                canAdd={canAdd} add={add} remember={setBinding}
                open={({project: next, id, revision}) => replace(next, null, {id, revision})}
                saved={({id, revision}) => {
                  setBinding({id, revision});
                  setServerCopy(project);
                  setDirty(false);
                  setNote(t("Server save verified", "서버 저장 확인 완료") + ` · r${revision}`);
                }} />
            )}
            <div className="project-fields">
              <Field label={t("Open project backup as a copy", "프로젝트 백업 사본 열기")}>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) importFile(f);
                  }}
                />
              </Field>
              <Button
                onClick={() =>
                  void task(async () => {
                    setList(undefined);
                    const rows = await listProjects();
                    setList(rows);
                    if (!stored) return;
                    const latest = rows.find((row) => row.key === stored.key);
                    if (!latest || latest.raw !== stored.raw) {
                      // Preserve the in-memory data. Saving again creates a new copy.
                      setStored(null);
                      setDirty(true);
                      setChangedKey(latest?.key);
                      setProblem(
                        latest
                          ? t(
                              "Stored copy changed. Save this project separately or open the latest copy.",
                              "저장본이 변경됐습니다. 현재 프로젝트를 별도로 저장하거나 최신 저장본을 여세요.",
                            )
                          : t(
                              "Stored copy was deleted. Save or back up this project again.",
                              "저장본이 삭제됐습니다. 현재 프로젝트를 다시 저장하거나 백업하세요.",
                            ),
                      );
                    }
                  }, storageError)
                }
              >
                {t("Refresh saved projects", "저장 목록 새로고침")}
              </Button>
            </div>
            {list?.length === 0 && (
              <p>
                {t(
                  "No projects stored in this browser.",
                  "이 브라우저에 저장한 프로젝트가 없습니다.",
                )}
              </p>
            )}
            {list?.map((row) => (
              <div key={row.key} className="button-row">
                <code>{row.key.slice(0, 8)}</code>
                {row.project ? (
                  <Button
                    onClick={() => void task(() => replace(row.project ?? undefined, row), storageError)}
                  >
                    {t(`Open ${row.project.name}`, `${row.project.name} 열기`)}
                  </Button>
                ) : (
                  <span>{t("Unreadable copy", "읽을 수 없는 저장본")}</span>
                )}
                <Button
                  variant="danger"
                  disabled={row.key === changedKey}
                  onClick={() => {
                    if (
                      !window.confirm(
                        t("Delete only this browser copy?", "이 브라우저의 저장본을 삭제할까요?") +
                          ` ${row.project?.name ?? ""} · ${row.key.slice(0, 8)}`,
                      )
                    )
                      return;
                    void task(async () => {
                      await removeProject(row);
                      setList(undefined);
                      if (stored?.key === row.key) {
                        setStored(null);
                        setDirty(true);
                      }
                      setNote(t("Browser copy deleted", "브라우저 저장본 삭제 완료"));
                    }, storageError);
                  }}
                >
                  {t("Delete copy", "저장본 삭제")}
                </Button>
                {row.key === changedKey && (
                  <span>{t("Review the latest copy before deleting.", "삭제 전에 최신 저장본을 확인하세요.")}</span>
                )}
              </div>
            ))}
            {project && (
              <>
                <div className="project-fields">
                  <Field
                    label={t("New scenario name", "새 시나리오 이름")}
                    hint={t(
                      "Uses the current comparison range and optional limits below.",
                      "아래 비교 화면의 일치율 범위와 종합 보고서 기준을 사용합니다.",
                    )}
                  >
                    <input
                      value={scenarioName}
                      maxLength={96}
                      onChange={(e) => setScenarioName(e.target.value)}
                    />
                  </Field>
                  <Button
                    disabled={
                      !canAdd ||
                      !validName(scenarioName.trim()) ||
                      project.scenarios.some((s) => s.name === scenarioName.trim())
                    }
                    onClick={() => add(scenarioName.trim())}
                  >
                    {t("Add with current criteria", "현재 기준으로 추가")}
                  </Button>
                </div>
                {project.scenarios.length === maxScenarios && (
                  <Notice>
                    {t("Scenario version limit reached.", "시나리오 버전 한도에 도달했습니다.")}
                  </Notice>
                )}
                {current && (
                  <>
                    <div className="project-fields">
                      <Field label={t("Trial scenario", "시험 시나리오")}>
                        <select
                          value={selected}
                          onChange={(e) => {
                            const index = Number(e.target.value);
                            setProject({ ...project, selected: index });
                            setDirty(true);
                            apply(project.scenarios[index], false);
                            fresh();
                          }}
                        >
                          {project.scenarios.map((s, i) => (
                            <option key={i} value={i}>
                              {titleOf(s)}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <div className="button-row">
                        <Button
                          disabled={aligned}
                          onClick={() => {
                            apply(current, false);
                            fresh();
                          }}
                        >
                          {t("Restore criteria", "기준 복원")}
                        </Button>
                        <Button disabled={!canAdd || aligned} onClick={() => add(current.name)}>
                          {t("Save new version", "새 버전 저장")}
                        </Button>
                      </div>
                    </div>
                    <Criteria s={current} t={t} />
                    {!aligned ? (
                      <Notice tone="warning">
                        {t(
                          "Criteria differ. Save a new version or restore the selected criteria before recording.",
                          "현재 기준이 다릅니다. 새 버전 저장 또는 기준 복원 후 다시 실행하세요.",
                        )}
                      </Notice>
                    ) : (
                      <p>
                        {t(
                          "Run a comparison, record the result here, then save the project. Older versions stay unchanged.",
                          "아래에서 비교 실행 → 현재 결과 기록 → 브라우저에 저장 순서로 진행하세요. 이전 버전은 그대로 남습니다.",
                        )}
                      </p>
                    )}
                  </>
                )}
                {project.records.length === maxRecords && (
                  <Notice>
                    {t(
                      "History full. Back up and create a new project.",
                      "이력이 가득 찼습니다. 백업 후 새 프로젝트를 만드세요.",
                    )}
                  </Notice>
                )}
              </>
            )}
          </fieldset>
        </>
      )}
      {problem && <Notice tone="danger">{problem}</Notice>}
      {(working || note) && <span role="status">{working ? t("Working…", "처리 중…") : note}</span>}
      {open && project && project.records.length > 0 && (
        <History
          key={historyEpoch}
          project={project}
          t={t}
          preview={preview}
          show={setPreview}
          send={send}
          disabled={working || comparing}
        />
      )}
    </section>
  );
}
