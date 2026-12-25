import { useState } from "react";
import { Button, Field } from "../../components/ui";
import { scenarioAPI } from "../scenarios/client";
import type { ScenarioVersion } from "../scenarios/types";
import { selection, validName, type Project, type ServerLink } from "./project";
import {
  linkedHistory, listServerProjects, openServerProject, saveServerProject,
  type Binding, type ServerProject,
} from "./projectServer";

type Props = {
  t: (en: string, ko: string) => string;
  project?: Project;
  binding?: Binding;
  task: (work: () => Promise<void>, fallback: string) => Promise<void>;
  open: (value: ServerProject) => Promise<void>;
  remember: (value: Binding) => void;
  saved: (value: ServerProject) => void;
  canAdd: boolean;
  add: (name: string, item: ScenarioVersion) => void;
};

function History({ project, link, task, t }: Pick<Props,"task"|"t"> & {
  project: Project; link: ServerLink;
}) {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof linkedHistory>>>();
  return <div className="project-item">
    <Button onClick={() => void task(async () => {
      setRows(undefined);
      setRows(await linkedHistory(link, project.scenarios[selection(project)].range));
    }, t("Cannot refresh Run and Evidence history.", "실행·증거 이력을 조회할 수 없습니다."))}>
      {t("Look up linked runs and evidence", "연결된 실행·증거 조회")}
    </Button>
    {rows && <small>{t("Runs for the same server version, not project verdicts", "같은 서버 버전의 실행이며 프로젝트 판정이 아닙니다")} · {rows.length}</small>}
    {rows?.map(({run, bundles}) => <div key={run.id}>
      <strong>Run #{run.ordinal} · {run.state}</strong> · {run.created_at} · <code>{run.id}</code>
      {bundles.map(item => {
        const matches = project.records.flatMap((row, index) =>
          row.scenario === selection(project) && row.ingress.sha256 === item.ingress.sha256 &&
          row.egress.sha256 === item.egress.sha256 ? [`#${index+1}`] : []);
        return <p key={item.id}>Evidence #{item.ordinal} · {item.analysis_state} · <code>{item.id}</code>
          {matches.length > 0 && ` · ${t("Same capture pair", "동일 캡처 쌍")} ${matches.join(", ")}`}
        </p>;
      })}
    </div>)}
  </div>;
}

function ImportVersion({t, task, add, canAdd}: Pick<Props,"t"|"task"|"add"|"canAdd">) {
  const [choices, setChoices] = useState<ScenarioVersion[]>();
  const [versions, setVersions] = useState<ScenarioVersion[]>();
  const [index, setIndex] = useState(0);
  const [alias, setAlias] = useState("");
  const item = versions?.[index];
  const failure = t("Cannot read server scenarios.", "서버 시나리오를 읽지 못했습니다.");
  return <div className="project-item">
    <Button disabled={!canAdd} onClick={() => void task(async () => {
      setChoices(undefined);
      setVersions(undefined);
      setChoices((await scenarioAPI.read(0, 100)).items);
    }, failure)}>{t("Browse server scenarios", "서버 시나리오 조회")}</Button>
    {choices?.length === 0 && <small>{t("Create a scenario in the server library first.", "먼저 서버에 시나리오를 등록하세요.")}</small>}
    {choices && choices.length > 0 && <Field label={t("Server scenario", "서버 시나리오")}>
      <select value={item?.id ?? ""} onChange={e => {
        const id = e.target.value;
        if (!id) return;
        void task(async () => {
          setVersions(undefined);
          const {versions} = await scenarioAPI.history(id);
          setIndex(versions.length - 1);
          setVersions(versions);
          const name = versions[versions.length - 1].definition.name.trim();
          setAlias(validName(name) ? name : "");
        }, failure);
      }}>
        <option value="" disabled>{t("Choose…", "선택…")}</option>
        {choices.map(s => <option key={s.id} value={s.id}>{s.definition.name} · {s.id.slice(0,8)}</option>)}
      </select>
    </Field>}
    {versions && item && <>
      <Field label={t("Server version", "서버 버전")}>
        <select value={index} onChange={e => setIndex(Number(e.target.value))}>
          {versions.map((v,i) => <option key={v.version} value={i}>v{v.version} · {v.definition.name} · {v.definition.success_criteria.minimum_delivery_pct}–{v.definition.success_criteria.maximum_delivery_pct}%</option>)}
        </select>
      </Field>
      <Field label={t("Local criteria name", "연결 기준 이름")}>
        <input value={alias} maxLength={96} onChange={e=>setAlias(e.target.value)} />
      </Field>
      <small>{t("Only delivery bounds are imported. CSV limits remain local. Reusing a name adds a version. Editing criteria creates an unlinked version.","전달률 범위만 가져옵니다. CSV 기준은 현재 설정을 유지합니다. 같은 이름이면 버전을 추가하며, 기준을 직접 수정해 저장하면 연결 없는 버전이 됩니다.")}</small>
      <Button disabled={!canAdd || !validName(alias.trim())} onClick={() => {
        add(alias.trim(),item);
        setVersions(undefined);
      }}>{t("Add linked criteria", "서버 기준 연결")}</Button>
    </>}
  </div>;
}

export function ServerProjects(props: Props) {
  const { t, project, binding, task, open, remember, saved } = props;
  const [items,setItems] = useState<Awaited<ReturnType<typeof listServerProjects>>>();
  const selected = selection(project);
  const criteria = project?.scenarios[selected];
  const link = criteria?.server;
  const failure = t("Check the local OFFLINE server store. Refresh before retrying a save.",
      "로컬 OFFLINE 서버 저장소를 확인하세요. 저장 재시도 전 목록을 확인하세요.");
  return <details className="project-server">
    <summary>{t("Server projects and history", "서버 프로젝트 및 이력")}</summary>
    <div className="project-item">
      <small>{t("Shared on this computer, without user accounts. Server save sends names, criteria, times, hashes and measurements, not PCAP or CSV contents. Browser saves are independent.",
        "계정 구분 없이 이 컴퓨터에서 공유합니다. 서버 저장 시 이름·기준·시각·해시·측정값만 보내며 PCAP·CSV 원본은 보내지 않습니다. 브라우저 저장과는 별개입니다.")}</small>
      {binding && <span>{binding.revision ? `Server r${binding.revision}` : t("Unconfirmed", "저장 미확인")} · {binding.id}</span>}
      <div className="button-row">
        <Button onClick={() => void task(async () => {
          setItems(undefined);
          setItems(await listServerProjects());
        },failure)}>{t("Refresh server projects", "서버 프로젝트 새로고침")}</Button>
        {project && <Button onClick={() => void task(async () => {
          const target = binding ?? {id:crypto.randomUUID(), revision:0};
          remember(target);
          const confirmed = await saveServerProject(target,project);
          setItems(undefined);
          saved(confirmed);
        },failure)}>{binding?.revision ? t("Update server summary", "서버 요약 업데이트") : t("Save new server summary", "서버에 새 요약 저장")}</Button>}
      </div>
      {items?.length === 0 && <small>{t("No server projects", "서버에 저장된 프로젝트가 없습니다.")}</small>}
      {items?.map(row => <div className="button-row" key={row.id}>
        <Button onClick={() => void task(async () => open(await openServerProject(row)),failure)}>
          {t("Open server project", "서버 프로젝트 열기")} · {row.name} · {row.id.slice(0,8)}
        </Button>
        <span>r{row.revision} · {t("Versions", "버전")} {row.scenarios} · {t("Trials", "시험")} {row.records}</span>
      </div>)}
      {project && <ImportVersion {...props} />}
      {project && link && <History key={`${selected}:${link.id}:${link.version}:${link.digest}`}
        link={link} project={project} task={task} t={t} />}
    </div>
  </details>;
}
