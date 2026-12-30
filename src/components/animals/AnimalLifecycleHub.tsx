"use client";
import type { AnimalOpTask } from "@/types/animal-ops";
import { SurgeryRecord } from "./SurgeryRecord";
import { PhotoPreview } from "./PhotoPreview";
import { AssignAnimalOpModal } from "./AssignAnimalOpModal";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import clsx from "clsx";
import { GlassPanel } from "@/components/fluent/GlassPanel";
import { FluentButton } from "@/components/fluent/FluentButton";
import { FluentInput, FluentSelect } from "@/components/fluent/FluentField";
import { PageHeader } from "@/components/layout/PageHeader";
import { useAuth } from "@/context/AuthContext";
import { exportToCsv } from "@/lib/export";
import {
  canSuperviseAnimalFacility,
  isAnimalClaimantStudent,
  isAnimalExperimentTechnician,
  roleLabelV2,
} from "@/lib/roles";
import { DEATH_METHODS, DeathMethod, ManagedAnimal } from "@/types/animal-management";
import {
  EXPERIMENT_KINDS,
  ExperimentKind,
  ExperimentOperation,
  AnimalLifecycleTraceEvent,
} from "@/types/animal-lifecycle";

const DEATH_METHOD_LABEL: Record<DeathMethod, string> = {
  cervical: "断颈",
  perfusion: "灌流",
  found_dead: "发现死亡",
};

function toDatetimeLocalValue(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const STATUS_LABEL: Record<string, string> = {
  blank_available: "空白鼠待认领",
  blank_claimed: "已认领待手术",
  awaiting_register: "待扫码建档",
  awaiting_experiment: "待实验",
  in_experiment: "实验中（已锁定）",
  deceased: "已结束",
};

const OP_STATUS: Record<string, string> = {
  open: "进行中 · 待技术员拍照完成",
  tech_submitted: "待学生填写 NAS",
  closed: "已闭环",
  force_closed: "已强制终止",
};

function localTime(value?: string): string {
  if (!value) return "未记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

// 兼容历史记录：旧数据中写入了英文动作，新记录由接口直接写入完整中文说明。
function readableTraceDetails(details: string) {
  return details
    .replace(/^edit:\s*/i, "编辑：")
    .replace(/^transfer:\s*/i, "转移笼位：")
    .replace(/^enroll:\s*/i, "录入小鼠：")
    .replace(/^exit:\s*/i, "退出笼位：");
}

const KIND_LABEL: Record<ExperimentKind, string> = {
  signal_collection: "信号采集",
  ephys: "光标记",
  behavior: "行为学",
  optotagging: "Optotagging",
  surgery: "手术",
  perfusion: "灌流取材",
  imaging: "成像",
  other: "其他",
};

type FlowStep = {
  key: string;
  label: string;
  done: boolean;
  active: boolean;
  detail?: string;
};

function buildFlow(
  animal: ManagedAnimal,
  ops: ExperimentOperation[]
): FlowStep[] {
  const enrolled =
    Boolean(animal.registeredAt) ||
    animal.registrationStatus === "awaiting_experiment" ||
    animal.registrationStatus === "in_experiment" ||
    (ops.length > 0);
  const open = ops.find((o) => o.status === "open" || o.status === "tech_submitted");
  const latest = ops[0];
  const techDone = Boolean(
    open?.status === "tech_submitted" ||
      open?.status === "closed" ||
      latest?.status === "closed" ||
      latest?.techSubmittedAt
  );
  const studentDone = Boolean(
    open?.status === "closed" || latest?.status === "closed" || latest?.nasDataPath
  );
  const locked = Boolean(animal.animalLock || animal.registrationStatus === "in_experiment");
  const deathReported = Boolean(animal.deathAt);
  const deceasedDone = animal.registrationStatus === "deceased";

  return [
    {
      key: "enroll",
      label: "扫码录入 · 分配 ID",
      done: enrolled,
      active: !enrolled,
      detail: animal.displayName || animal.id,
    },
    {
      key: "dispatch",
      label: "学生派发技术员",
      done: ops.length > 0 || locked || deceasedDone,
      active: enrolled && !locked && !deceasedDone && ops.length === 0,
      detail: animal.technicianName || undefined,
    },
    {
      key: "tech",
      label: "技术员扫码 · 拍照完成",
      done: techDone && (open?.status !== "open"),
      active: open?.status === "open",
      detail: open?.title || latest?.title,
    },
    {
      key: "death",
      label: "登记死亡（可选）",
      done: deathReported || deceasedDone,
      active: false,
      detail: deathReported
        ? `${animal.deathAt?.slice(0, 16).replace("T", " ")} · 已终止`
        : "若死亡：内页登记时间与原因后终止流程",
    },
    {
      key: "nas",
      label: "学生填写 NAS 路径",
      done: studentDone || deceasedDone,
      active: open?.status === "tech_submitted" && !deceasedDone,
      detail: open?.nasDataPath || latest?.nasDataPath,
    },
    {
      key: "ready",
      label: deceasedDone || deathReported ? "已因死亡终止" : "可参与后续实验",
      done:
        deceasedDone ||
        (enrolled && !locked && (ops.length === 0 || studentDone || latest?.status === "closed")),
      active: enrolled && !locked && !deceasedDone && ops.some((o) => o.status === "closed"),
    },
  ];
}

function FlowChart({ steps }: { steps: FlowStep[] }) {
  return (
    <div className="flex flex-col gap-0 sm:flex-row sm:items-stretch sm:gap-0">
      {steps.map((s, i) => (
        <div key={s.key} className="flex min-w-0 flex-1 items-stretch sm:flex-col">
          <div className="flex items-center sm:flex-col sm:items-center">
            <div
              className={clsx(
                "flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                s.done && "bg-emerald-500 text-white",
                s.active && !s.done && "bg-thu text-white ring-4 ring-thu/20",
                !s.done && !s.active && "bg-slate-200 text-slate-500"
              )}
            >
              {s.done ? "✓" : i + 1}
            </div>
            {i < steps.length - 1 ? (
              <div
                className={clsx(
                  "mx-2 h-0.5 w-8 sm:mx-0 sm:my-1 sm:h-6 sm:w-0.5",
                  s.done ? "bg-emerald-400" : "bg-slate-200"
                )}
              />
            ) : null}
          </div>
          <div className="ml-2 min-w-0 pb-3 sm:ml-0 sm:mt-2 sm:pb-0 sm:text-center">
            <p
              className={clsx(
                "text-xs font-semibold",
                s.active ? "text-thu" : s.done ? "text-emerald-800" : "text-lab-muted"
              )}
            >
              {s.label}
            </p>
            {s.detail ? (
              <p className="mt-0.5 truncate text-[10px] text-lab-muted">{s.detail}</p>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

export function AnimalLifecycleHub() {
  const { user } = useAuth();
  const params = useSearchParams();
  const [animals, setAnimals] = useState<ManagedAnimal[]>([]);
  const [taskRecords,setTaskRecords] = useState<AnimalOpTask[]>([]);
  const lookupSequence = useRef(0);
  const [operations, setOperations] = useState<ExperimentOperation[]>([]);
  const [traces, setTraces] = useState<AnimalLifecycleTraceEvent[]>([]);
  const [scanId, setScanId] = useState(params.get("animalId") ?? "");
  const [selected, setSelected] = useState<ManagedAnimal | null>(null);
  const [postMortemAssign,setPostMortemAssign] = useState(false);
  const [error, setError] = useState("");
  const [taskMessage, setTaskMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [expKind, setExpKind] = useState<ExperimentKind>("ephys");
  const [expTitle, setExpTitle] = useState("数据采集");
  const [assistantNames,setAssistantNames] = useState("");
  const [taskReceipt, setTaskReceipt] = useState("");
  const [taskPhotos, setTaskPhotos] = useState<string[]>([]);
  const [taskUploading, setTaskUploading] = useState(false);
  const [resultNote, setResultNote] = useState("");
  const [dataTransferred, setDataTransferred] = useState<boolean | null>(null);
  const [studentFileSeen, setStudentFileSeen] = useState<boolean | null>(null);
  const [photoUrls, setPhotoUrls] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [nasPath, setNasPath] = useState("");
  const [forceReason, setForceReason] = useState("");
  const [deathAt, setDeathAt] = useState(toDatetimeLocalValue());
  const [deathMethod, setDeathMethod] = useState<DeathMethod>("found_dead");
  const [deathReason, setDeathReason] = useState("");
  const photoInputRef = useRef<HTMLInputElement>(null);

  const role = user ? roleLabelV2(user.roles) : "student";
  const isStudent = user ? isAnimalClaimantStudent(user.roles) : false;
  const isTech = user ? isAnimalExperimentTechnician(user.roles) : false;
  const isSupervisor = user ? canSuperviseAnimalFacility(user.roles) : false;
  const requestedTaskId = params.get("taskId");
  const activeSimpleTask = taskRecords.find(task => task.status === "scheduled" && task.animalIds.includes(selected?.id || "") && task.id === requestedTaskId) || (!requestedTaskId ? taskRecords.find(task => task.status === "scheduled" && task.animalIds.includes(selected?.id || "") && task.assigneeUserId === user?.id) : undefined);

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await fetch("/api/animal-lifecycle", { credentials: "same-origin" });
      if (!res.ok) throw new Error("load");
      const data = await res.json();
      setAnimals(data.animals ?? []);
      setOperations(data.operations ?? []);
      setTraces(data.traces ?? []);
    } catch {
      setError("加载失败");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const id = params.get("animalId");
    if (id) void lookup(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  async function lookup(id: string) {
    const animalId = id.trim();
    if (!animalId) return;
    const requestSequence = ++lookupSequence.current;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(
        `/api/animal-lifecycle?animalId=${encodeURIComponent(animalId)}`,
        { credentials: "same-origin" }
      );
      if (!res.ok) { const problem=await res.json().catch(()=>({})); throw new Error(problem.error || "not_found"); }
      const data = await res.json();
      if (requestSequence !== lookupSequence.current) return;
      setSelected(data.animal);
      setTaskRecords(data.tasks || []);
      setTaskReceipt(""); setTaskPhotos([]);
      setDataTransferred(null);
      setStudentFileSeen(null);
      setPhotoUrls([]);
      setOperations(previous => [...previous.filter(op => op.animalId !== data.animal.id), ...(data.operations ?? [])]);
      setTraces(data.traces ?? []);
      setScanId(data.animal.displayName || animalId);
    } catch (e) {
      setError(e instanceof Error && e.message === "ambiguous_animal" ? "有多只小鼠使用这个名称，请使用唯一的小鼠 ID 或二维码编号查询。" : "未找到该小鼠，请检查小鼠名、ID 或二维码编号");
      setSelected(null);
    } finally {
      setBusy(false);
    }
  }

  async function finishSimpleTask(task: AnimalOpTask) {
    setBusy(true); setError(""); setTaskMessage("");
    try {
      const res=await fetch("/api/animal-op-tasks",{method:"PATCH",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:task.id,status:"done",assistantNames,receiptNote:taskReceipt,resultImageUrls:taskPhotos})});
      const data=await res.json().catch(()=>({})); if(!res.ok) throw new Error(data.error||"task_failed");
      if(selected) await lookup(selected.id);
      setTaskMessage("任务已确认完成，已通知派发人及小鼠所属人。");
    } catch(e) { setError(e instanceof Error ? `任务处理失败：${e.message}` : "任务处理失败"); } finally { setBusy(false); }
  }

  async function editCompletedTask(task: AnimalOpTask) {
    const note = window.prompt("修改完成备注", task.receiptNote || "");
    if (note === null) return;
    setBusy(true); setError("");
    try {
      const res = await fetch("/api/animal-op-tasks", {method:"PATCH",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:task.id,receiptNote:note})});
      if (!res.ok) throw new Error("保存失败");
      if (selected) await lookup(selected.id);
      setTaskMessage("完成备注已修改。");
    } catch { setError("修改失败，请重试。"); } finally { setBusy(false); }
  }

  async function uploadTaskPhotos(files: FileList | null) {
    if (!files?.length) return;
    setTaskUploading(true); setError("");
    try {
      for (const file of Array.from(files)) {
        const form = new FormData(); form.append("file", file);
        const res = await fetch("/api/experiment-uploads", {method:"POST",credentials:"same-origin",body:form});
        const data = await res.json().catch(()=>({}));
        if (!res.ok || !data.url) throw new Error(data.error || "上传失败");
        setTaskPhotos(previous => [...previous, String(data.url)]);
      }
    } catch (e) { setError(e instanceof Error ? `图片上传失败：${e.message}` : "图片上传失败"); }
    finally { setTaskUploading(false); }
  }

  async function terminateSimpleTask(task: AnimalOpTask) {
    const reason=window.prompt("请输入强制终止原因", "任务异常终止"); if(reason===null) return;
    setBusy(true); setError("");
    try { const res=await fetch("/api/animal-op-tasks",{method:"PATCH",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"force_terminate",id:task.id,reason})}); const data=await res.json().catch(()=>({})); if(!res.ok) throw new Error(data.error||"terminate_failed"); if(selected) await lookup(selected.id); } catch(e){setError(e instanceof Error?`终止失败：${e.message}`:"终止失败");} finally {setBusy(false);}
  }

  async function confirmForcedTermination(task: AnimalOpTask) {
    if (!window.confirm(`确认强制终止此任务？原因：${task.forceRequest?.reason || "未填写"}`)) return;
    setBusy(true); setError("");
    try { const res=await fetch("/api/animal-op-tasks",{method:"PATCH",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"confirm_force_terminate",id:task.id})}); const data=await res.json(); if(!res.ok)throw Error(data.error||"confirm_failed"); if(selected)await lookup(selected.id); }
    catch(e){setError(e instanceof Error ? `确认失败：${e.message}` : "确认失败");} finally {setBusy(false);}
  }

  async function reportDeath() {
    if (!selected) return;
    const reason = deathReason.trim();
    if (!deathAt || !reason) {
      setError("请填写死亡时间与原因");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/animal-lifecycle", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "report_death",
          animalId: selected.id,
          deathAt: new Date(deathAt).toISOString(),
          deathMethod,
          deathReason: reason,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "report_death_fail");
      setDeathReason("");
      await lookup(selected.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "登记死亡失败");
    } finally {
      setBusy(false);
    }
  }

  async function patchOperation(
    id: string,
    action: string,
    extra: Record<string, unknown> = {}
  ) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/experiment-operations", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, ...extra }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "fail");
      }
      setNasPath("");
      setResultNote("");
      setPhotoUrls([]);
      setDataTransferred(null);
      setStudentFileSeen(null);
      await lookup(selected?.id || scanId);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  async function uploadResultPhotos(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
    setError("");
    const next = [...photoUrls];
    try {
      for (const file of Array.from(files)) {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch("/api/experiment-uploads", {
          method: "POST",
          credentials: "same-origin",
          body: form,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          throw new Error(data.error || "upload_failed");
        }
        next.push(String(data.url));
      }
      setPhotoUrls(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "照片上传失败");
    } finally {
      setUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  }

  function removePhoto(url: string) {
    setPhotoUrls((prev) => prev.filter((u) => u !== url));
  }

  async function createOperation() {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await fetch("/api/experiment-operations", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          animalId: selected.id,
          kind: expKind,
          title: expTitle,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "create_failed");
      }
      await lookup(selected.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
    } finally {
      setBusy(false);
    }
  }

  const animalOps = useMemo(() => {
    if (!selected) return [];
    return operations
      .filter((o) => o.animalId === selected.id)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [operations, selected]);

  const openOp = animalOps.find((o) => o.status === "open");
  const pendingClose = animalOps.find((o) => o.status === "tech_submitted");

  const grouped = useMemo(() => {
    const map = new Map<string, ManagedAnimal[]>();
    for (const a of animals) {
      const key = a.claimantName || a.claimantUserId || "未认领";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(a);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh"));
  }, [animals]);

  function exportAllLogs() {
    const headers = [
      "时间",
      "AnimalID",
      "操作",
      "操作人",
      "详情",
      "实验标题",
      "实验状态",
      "NAS",
    ];
    const rows: string[][] = traces.map((t) => {
      const op = operations.find((o) => o.id === t.operationId);
      return [
        t.timestamp,
        t.animalId,
        t.action,
        t.userName,
        t.details,
        op?.title ?? "",
        op ? OP_STATUS[op.status] ?? op.status : "",
        op?.nasDataPath ?? "",
      ];
    });
    for (const op of operations) {
      rows.push([
        op.createdAt,
        op.animalId,
        "operation_summary",
        op.technicianName,
        `${op.title} · ${KIND_LABEL[op.kind]} · ${OP_STATUS[op.status]}`,
        op.title,
        OP_STATUS[op.status] ?? op.status,
        op.nasDataPath ?? "",
      ]);
    }
    exportToCsv(
      `实验追溯全部日志_${new Date().toISOString().slice(0, 10)}.csv`,
      headers,
      rows
    );
  }

  if (!user) return null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        title="实验追溯"
        subtitle={
          isTech
            ? "查看各同学名下小鼠的处理流程；扫码后上传拍照记录"
            : "一鼠一闭环 · 流程图查看操作日志"
        }
        action={
          <FluentButton size="sm" variant="outline" onClick={exportAllLogs}>
            导出全部日志
          </FluentButton>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-24 md:p-6">
        <GlassPanel className="mb-4">
          <p className="text-sm text-lab-muted">
            当前身份：
            <span className="ml-1 font-semibold text-thu">
              {role === "student"
                ? "学生"
                : role === "technician"
                  ? "技术员"
                  : role === "supervisor"
                    ? "动物房主管"
                    : "管理员"}
            </span>
            <span className="ml-2">
              · 同一只小鼠须闭环完成当前实验后才可再次派发；可同时操作多只小鼠。
            </span>
          </p>
        </GlassPanel>

        {isStudent ? (
          <GlassPanel className="mb-4">
            <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
              <div className="min-w-0 flex-1">
                <h3 className="font-semibold text-thu">手机扫码录入小鼠</h3>
                <p className="mt-2 text-sm text-lab-muted">
                  在「代管动物」点「录入小鼠」，或直接扫右侧小程序码；在小程序内扫描鼠笼二维码即可分配唯一
                  ID。派发后请在此页填写 NAS 完成闭环。
                </p>
              </div>
              <div className="shrink-0 rounded-2xl bg-white/80 p-3 text-center shadow-sm ring-1 ring-black/5">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/miniprogram-qrcode.png"
                  alt="小程序码"
                  width={140}
                  height={140}
                  className="mx-auto h-[140px] w-[140px] object-contain"
                />
              </div>
            </div>
          </GlassPanel>
        ) : null}

        {error ? (
          <p className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>
        ) : null}
        {taskMessage && <p role="status" className="mb-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800">{taskMessage}</p>}

        <GlassPanel className="mb-4">
          <h3 className="mb-2 font-semibold text-thu">查询 Animal ID / 笼码</h3>
          <div className="flex flex-wrap gap-2">
            <FluentInput
              className="min-w-[220px] flex-1"
              value={scanId}
              onChange={(e) => setScanId(e.target.value)}
              placeholder="M202608310001"
            />
            <FluentButton disabled={busy} onClick={() => void lookup(scanId)}>
              查看流程
            </FluentButton>
          </div>
        </GlassPanel>

        {selected ? (
          <GlassPanel className="mb-4">
            {activeSimpleTask ? (
              <div className="mb-4 rounded-xl border border-violet-200 bg-violet-50 p-3">
                <p className="font-semibold text-thu">待处理任务：{({fasting:"禁食",water_deprivation:"禁水",stop_fasting:"停止禁食",stop_water_deprivation:"停止禁水",euthanasia:"处死",perfusion:"灌流",ephys:"光标记",other:"其他",sectioning:"切片"} as Record<string,string>)[activeSimpleTask.opType] || activeSimpleTask.opType}</p>
                <p className="mt-1 text-xs text-lab-muted">小鼠 {activeSimpleTask.animalIds.map(id => (id === selected.id ? selected.displayName : undefined) || animals.find(a => a.id === id)?.displayName || id).join("、")} · 派发人 {activeSimpleTask.createdByName}{activeSimpleTask.note ? ` · ${activeSimpleTask.note}` : ""}</p>
                {(activeSimpleTask.plannedAssistantNames || activeSimpleTask.assistantNames) && <p className="mt-1 text-sm">派发时安排的协助人：{activeSimpleTask.plannedAssistantNames || activeSimpleTask.assistantNames}（实际协助人请在完成时填写）</p>}
                {activeSimpleTask.assigneeUserId===user.id && (selected.exitedAt || selected.deathAt || selected.status === "deceased") && <div className="mt-3 space-y-2"><label className="block text-sm">完成备注（可选）<textarea className="mt-1 block w-full rounded border p-2" value={taskReceipt} onChange={e=>setTaskReceipt(e.target.value)} /></label><label className="block text-sm">完成图片（可选）<input className="mt-1 block" type="file" accept="image/*" multiple disabled={taskUploading || busy} onChange={e=>{void uploadTaskPhotos(e.target.files);e.target.value="";}} /></label>{taskUploading && <p className="text-xs">图片上传中…</p>}<div className="flex flex-wrap gap-2">{taskPhotos.map((url,index)=><div key={`${url}-${index}`}><PhotoPreview src={url} alt="任务完成图片" className="h-20 w-20 object-cover"/><button type="button" className="text-sm text-red-700" onClick={()=>setTaskPhotos(previous=>previous.filter((_,i)=>i!==index))}>移除</button></div>)}</div></div>}
                {activeSimpleTask.forceRequest && <div className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{activeSimpleTask.forceRequest.requestedByName} 申请强制终止，原因：{activeSimpleTask.forceRequest.reason}。{activeSimpleTask.forceRequest.requiredUserIds.includes(user.id) && !activeSimpleTask.forceRequest.approvedUserIds.includes(user.id) && <FluentButton disabled={busy} onClick={()=>void confirmForcedTermination(activeSimpleTask)}>确认强制终止</FluentButton>}</div>}
                {activeSimpleTask.assigneeUserId===user.id ? <div className="mt-3 flex gap-2">{operations.some(op=>op.animalId===selected.id && (op.animalTaskId===activeSimpleTask.id || (!op.animalTaskId && op.technicianUserId===activeSimpleTask.assigneeUserId && op.dispatchOpType===activeSimpleTask.opType && op.createdAt>=activeSimpleTask.createdAt)) && (op.status==="open" || op.status==="tech_submitted")) ? <Link className="rounded-lg bg-purple-800 px-4 py-2 text-white" href={`/animals/task-handle?animalId=${encodeURIComponent(selected.id)}&taskId=${encodeURIComponent(activeSimpleTask.id)}`}>去提交任务结果</Link> : <FluentButton disabled={busy || taskUploading} onClick={()=>void finishSimpleTask(activeSimpleTask)}>确认完成并通知学生</FluentButton>}<FluentButton variant="outline" disabled={busy || taskUploading || !!activeSimpleTask.forceRequest} onClick={()=>void terminateSimpleTask(activeSimpleTask)}>强制终止任务</FluentButton></div> : <p className="mt-2 text-xs text-lab-muted">任务进行中。</p>}
              </div>
            ) : null}
            <div className="mb-4">
              <h3 className="text-lg font-bold text-thu">{selected.displayName || selected.id}</h3>
              {(selected.deathAt || selected.status === "deceased") && (selected.claimantUserId === user?.id || isSupervisor) && <FluentButton className="mt-2" onClick={()=>setPostMortemAssign(true)}>派发死亡后任务</FluentButton>}
              <p className="text-sm text-lab-muted">
                {selected.strain} · {selected.cageLocation} · 认领：{selected.claimantName || "—"} ·
                技术员：{selected.technicianName || "—"}
              </p>
              <p className="mt-1 text-xs">
                状态：
                <span
                  className={clsx(
                    "ml-1 rounded px-2 py-0.5",
                    selected.animalLock ? "bg-amber-100 text-amber-900" : "bg-emerald-50 text-emerald-800"
                  )}
                >
                  {STATUS_LABEL[selected.registrationStatus ?? ""] ?? selected.registrationStatus ?? "—"}
                </span>
              </p>
            </div>

            <div className="mb-4 rounded-xl bg-white/70 p-4">
              <h4 className="mb-3 text-sm font-semibold text-thu">操作流程图</h4>
              <FlowChart steps={buildFlow(selected, animalOps)} />
            </div>

            {selected.deathAt ? (
              <div className="mb-4 rounded-lg bg-rose-50/90 px-3 py-2 text-sm text-rose-900">
                已登记死亡并终止流程：{selected.deathAt.slice(0, 16).replace("T", " ")} ·{" "}
                {DEATH_METHOD_LABEL[selected.deathMethod as DeathMethod] || selected.deathMethod || "—"} ·{" "}
                {selected.deathReason || "—"}
                <a
                  className="mt-1 block text-xs font-medium underline"
                  href={`/animals/death?animalId=${encodeURIComponent(selected.id)}`}
                >
                  查看死亡详情
                </a>
              </div>
            ) : selected.registrationStatus !== "deceased" ? (
              <div className="mb-4 space-y-2 rounded-lg border border-rose-200/80 bg-rose-50/50 p-3">
                <p className="text-xs font-semibold text-rose-900">
                  若小鼠已死亡：填写时间与原因后终止实验，并通知对方「我已知晓」
                </p>
                <FluentInput
                  label="死亡时间"
                  type="datetime-local"
                  value={deathAt}
                  onChange={(e) => setDeathAt(e.target.value)}
                />
                <FluentSelect
                  label="死亡方式"
                  value={deathMethod}
                  onChange={(e) => setDeathMethod(e.target.value as DeathMethod)}
                >
                  {DEATH_METHODS.map((dm) => (
                    <option key={dm} value={dm}>
                      {DEATH_METHOD_LABEL[dm]}
                    </option>
                  ))}
                </FluentSelect>
                <FluentInput
                  label="死亡原因"
                  value={deathReason}
                  onChange={(e) => setDeathReason(e.target.value)}
                  placeholder="例如：术后状态差 / 笼内发现死亡 / …"
                />
                <FluentButton
                  variant="outline"
                  className="!border-rose-300 !text-rose-800"
                  disabled={busy || !deathReason.trim()}
                  onClick={() => void reportDeath()}
                >
                  登记死亡并终止
                </FluentButton>
              </div>
            ) : null}

            {isStudent && pendingClose && pendingClose.studentUserId === user.id ? (
              <div className="mb-4 space-y-2 rounded-lg bg-violet-50/80 p-3">
                <p className="text-xs font-medium text-violet-900">
                  技术员已完成「{pendingClose.title}」，{pendingClose.requiresNas === false || pendingClose.dataTransferred === false ? "请确认结果后完成闭环。" : "请确认指定路径中是否看到文件。"}
                </p>
                <div className="space-y-1 rounded-lg bg-white p-3 text-sm">
                  <p>技术员：{pendingClose.technicianName || "未记录"}</p>
                  <p>协助完成人：{pendingClose.assistantNames || "未填写"}</p>
                  <p>结果说明：{pendingClose.resultNote || "未填写"}</p>
                  <p>是否传输数据：{pendingClose.dataTransferred === true ? "是" : pendingClose.dataTransferred === false ? "否" : "未记录"}</p>
                  {pendingClose.resultImageUrls?.length ? <div className="flex flex-wrap gap-2">{pendingClose.resultImageUrls.map((url,index)=><PhotoPreview key={`${url}-${index}`} src={url} alt="技术员提交的结果图片" className="h-20 w-20 object-cover" />)}</div> : <p>结果图片：未上传</p>}
                </div>
                {pendingClose.requiresNas !== false && pendingClose.dataTransferred !== false && <FluentInput
                  label="NAS 数据路径"
                  value={pendingClose.nasDataPath || nasPath}
                  disabled={!!pendingClose.nasDataPath}
                  onChange={(e) => setNasPath(e.target.value)}
                  placeholder="\\\\NAS\\lab\\project\\mouse001\\"
                />}
                {pendingClose.requiresNas !== false && pendingClose.dataTransferred === true ? <label className="block text-sm">是否在文件夹中看到此文件<select className="ml-2 rounded border p-2" value={studentFileSeen === null ? "" : String(studentFileSeen)} onChange={(e) => setStudentFileSeen(e.target.value === "" ? null : e.target.value === "true")}><option value="">请选择</option><option value="true">是</option><option value="false">否（通知技术员核查）</option></select></label> : null}
                <FluentButton variant="outline" disabled={busy} onClick={()=>{const reason=window.prompt("请输入退回原因，技术员将重新提交：");if(reason?.trim())void patchOperation(pendingClose.id,"student_return",{reason:reason.trim()});}}>退回技术员重新提交</FluentButton>
                <FluentButton
                  disabled={busy || (pendingClose.requiresNas !== false && pendingClose.dataTransferred !== false && !(pendingClose.nasDataPath || nasPath).trim()) || (pendingClose.requiresNas !== false && pendingClose.dataTransferred === true && studentFileSeen === null)}
                  onClick={() =>
                    void patchOperation(pendingClose.id, "student_close", { nasDataPath: nasPath, studentFileSeen })
                  }
                >
                  {studentFileSeen === false ? "反馈未看到文件" : "完成闭环 · 可参与后续实验"}
                </FluentButton>
              </div>
            ) : null}

            {isTech && selected.registrationStatus === "awaiting_experiment" && !selected.animalLock ? (
              <div className="mb-4 space-y-2 border-t border-white/40 pt-3">
                <p className="text-xs font-medium text-lab-muted">
                  若学生尚未派发，技术员也可扫码后自行创建本次实验
                </p>
                <FluentSelect value={expKind} onChange={(e) => setExpKind(e.target.value as ExperimentKind)}>
                  {EXPERIMENT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {KIND_LABEL[k]}
                    </option>
                  ))}
                </FluentSelect>
                <FluentInput value={expTitle} onChange={(e) => setExpTitle(e.target.value)} />
                <FluentButton disabled={busy} onClick={() => void createOperation()}>
                  开始处理（创建 Operation）
                </FluentButton>
              </div>
            ) : null}

            {isTech && openOp?.status === "open" && openOp.technicianUserId === user.id ? (
              <div className="mb-4 space-y-3 border-t border-white/40 pt-3">
                <p className="text-xs font-medium text-lab-muted">提交结果照片与说明</p>
                <label>协助完成人（手动录入）<input className="block w-full rounded border p-2" value={assistantNames} onChange={e=>setAssistantNames(e.target.value)} /></label>
                <FluentInput
                  label="结果说明"
                  value={resultNote}
                  onChange={(e) => setResultNote(e.target.value)}
                  placeholder="例如：行为学完成，鼠状态正常"
                />
                <div>
                  <label className="block text-sm">是否传输<select className="ml-2 rounded border p-2" value={dataTransferred === null ? "" : String(dataTransferred)} onChange={(e) => setDataTransferred(e.target.value === "" ? null : e.target.value === "true")}><option value="">请选择</option><option value="true">是</option><option value="false">否</option></select></label>
                  <input
                    ref={photoInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    capture="environment"
                    className="hidden"
                    onChange={(e) => void uploadResultPhotos(e.target.files)}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <FluentButton
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || uploading}
                      onClick={() => photoInputRef.current?.click()}
                    >
                      {uploading ? "上传中…" : "选择 / 拍照上传"}
                    </FluentButton>
                    <span className="text-xs text-lab-muted">已选 {photoUrls.length} 张操作照片</span>
                  </div>
                  {photoUrls.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {photoUrls.map((url) => (
                        <div key={url} className="relative">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <PhotoPreview src={url}
                            alt=""
                            className="h-20 w-20 rounded-lg object-cover ring-1 ring-black/10"
                          />
                          <button
                            type="button"
                            className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-rose-600 text-[10px] text-white"
                            onClick={() => removePhoto(url)}
                            aria-label="移除"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
                <FluentButton
                  disabled={busy || uploading || dataTransferred === null || (dataTransferred && !photoUrls.length)}
                  onClick={() => {
                    if (dataTransferred && !photoUrls.length) {
                      setError("请至少上传一张结果照片");
                      return;
                    }
                    void patchOperation(openOp.id, "tech_submit", {
                      resultNote,
                      assistantNames, dataTransferred, resultImageUrls: photoUrls,
                    });
                  }}
                >
                  完成数据采集 · 通知学生填 NAS
                </FluentButton>
              </div>
            ) : null}

            {isSupervisor && (openOp || pendingClose) ? (
              <div className="mb-4 space-y-2 border-t border-white/40 pt-3">
                <FluentInput
                  label="强制关闭原因"
                  value={forceReason}
                  onChange={(e) => setForceReason(e.target.value)}
                />
                <FluentButton
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void patchOperation((openOp || pendingClose)!.id, "force_close", {
                      reason: forceReason,
                    })
                  }
                >
                  主管强制关闭
                </FluentButton>
              </div>
            ) : null}

            <SurgeryRecord key={selected.id} animalId={selected.id} initialLocation={selected.surgeryLocation} initialPhotos={selected.surgeryImageUrls} readOnly />
            <div className="border-t border-white/40 pt-3">
              <h4 className="mb-2 text-sm font-semibold">操作照片记录</h4>
              {taskRecords.filter(task=>task.resultImageUrls?.length).map(task=><div key={task.id} className="mb-3 rounded-lg bg-white/70 p-3"><p className="text-sm">{task.note || task.opType} · {task.assigneeName}</p><p className="text-xs text-slate-500">{task.receiptNote}</p><div className="mt-2 flex flex-wrap gap-2">{task.resultImageUrls?.map(url=><PhotoPreview key={url} src={url} alt="操作记录照片"/>)}</div></div>)}
              <h4 className="mb-2 text-sm font-semibold">实验记录</h4>
              {!animalOps.length ? (
                <p className="text-xs text-lab-muted">暂无实验记录</p>
              ) : (
                <ul className="space-y-2">
                  {animalOps.map((op) => (
                    <li key={op.id} className="rounded-lg bg-white/60 p-2 text-xs">
                      <span className="font-semibold text-thu">{op.title}</span> · {KIND_LABEL[op.kind]} ·{" "}
                      {OP_STATUS[op.status]} · 技术员 {op.technicianName}
                      <p>技术员完成时间：{localTime(op.techSubmittedAt)}</p>
                      {op.status === "closed" && <p>闭环时间：{localTime(op.closedAt)}</p>}
                      {op.status === "closed" && op.dispatchOpType === "perfusion" && op.technicianUserId === user?.id && <Link className="ml-2 underline text-thu" href={`/animals/task-handle?animalId=${encodeURIComponent(op.animalId)}&operationId=${encodeURIComponent(op.id)}`}>修改灌流提交记录</Link>}
                      {op.status === "force_closed" && <p className="mt-1 text-amber-800">{op.closedAt ? `终止时间：${op.closedAt.slice(0,19).replace("T"," ")} · ` : ""}操作人：{op.forceClosedByName || "未记录"} · 原因：{op.forceCloseReason || "未记录"}</p>}
                      {op.assistantNames ? <p>协助完成人：{op.assistantNames}</p> : null}
                      {op.resultNote && <p>结果说明：{op.resultNote}</p>}
                      {typeof op.dataTransferred === "boolean" && <p>是否传输数据：{op.dataTransferred ? "是" : "否"}</p>}
                      {op.resultImageUrls?.length ? (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {op.resultImageUrls.map((url) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <PhotoPreview key={url}
                              src={url}
                              alt=""
                              className="h-14 w-14 rounded object-cover ring-1 ring-black/10"
                            />
                          ))}
                        </div>
                      ) : null}
                      {op.nasDataPath ? (
                        <p className="mt-1 text-lab-muted">NAS: {op.nasDataPath}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {taskRecords.some(task=>(task.status === "cancelled" && (task.forceRequest || task.receiptNote?.includes("强制终止"))) || (task.status === "done" && task.receiptNote?.includes("强制处理回执"))) && <div className="mt-4 border-t border-white/40 pt-3"><h4 className="mb-2 text-sm font-semibold">强制处理记录</h4><ul className="space-y-2 text-xs">{taskRecords.filter(task=>(task.status === "cancelled" && (task.forceRequest || task.receiptNote?.includes("强制终止"))) || (task.status === "done" && task.receiptNote?.includes("强制处理回执"))).map(task=><li key={task.id} className="rounded bg-amber-50 p-2"><span className="font-semibold">{({signal_collection:"信号采集",ephys:"光标记",behavior:"行为学",surgery:"手术",perfusion:"灌流取材",other:"其他",sectioning:"切片",fasting:"禁食",water_deprivation:"禁水",stop_fasting:"停止禁食",stop_water_deprivation:"停止禁水",euthanasia:"处死"} as Record<string,string>)[task.opType] || task.opType} · {task.status === "cancelled" ? "已强制终止" : "已强制处理"}</span><p>任务负责人：{task.assigneeName} · 处理时间：{task.completedAt?.slice(0,19).replace("T"," ") || "未记录"}</p><p>操作人：{task.forceRequest?.requestedByName || "未记录"} · 原因：{task.forceRequest?.reason || task.receiptNote || "未记录"}</p></li>)}</ul></div>}
            {taskRecords.filter(task=>task.status === "done").length > 0 && <div className="mt-4 border-t border-white/40 pt-3"><h4 className="mb-2 text-sm font-semibold">已完成的派发任务</h4><ul className="space-y-2 text-xs">{taskRecords.filter(task=>task.status === "done").map(task=><li key={task.id} className="rounded bg-white/50 p-2">{task.completedAt?.slice(0,19).replace("T"," ") || "时间未记录"} · {({sectioning:"切片",other:"其他",perfusion:"灌流取材",surgery:"手术",fasting:"禁食",water_deprivation:"禁水",stop_fasting:"停止禁食",stop_water_deprivation:"停止禁水"} as Record<string,string>)[task.opType] || task.opType} · {task.assigneeName}{task.note ? ` · ${task.note}` : ""}{task.receiptNote ? ` · ${task.receiptNote}` : ""}</li>)}</ul></div>}
            {taskRecords.filter(task=>task.status === "done" && task.opType === "other" && task.assigneeUserId === user.id && (selected.exitedAt || selected.deathAt || selected.status === "deceased")).map(task=><button key={task.id} disabled={busy} className="mt-2 rounded border border-violet-300 px-3 py-2 text-sm text-violet-800" onClick={()=>void editCompletedTask(task)}>修改「{task.note || "其他"}」完成备注</button>)}
            {traces.length ? (
              <div className="mt-4 border-t border-white/40 pt-3">
                <h4 className="mb-2 text-sm font-semibold">操作日志</h4>
                <ul className="max-h-48 space-y-2 overflow-y-auto text-xs">
                  {traces.map((t) => (
                    <li key={t.id} className="rounded bg-white/50 p-2">
                      <span className="text-lab-muted">
                        {localTime(t.timestamp)}
                      </span>
                      · {t.userName} · {readableTraceDetails(t.details)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </GlassPanel>
        ) : null}

        <GlassPanel>
          <h3 className="mb-3 font-semibold text-thu">
            {isTech || isSupervisor ? "各同学名下小鼠" : "我的小鼠"}
          </h3>
          {grouped.length === 0 ? (
            <p className="text-sm text-lab-muted">暂无小鼠。学生请先扫码录入。</p>
          ) : (
            <div className="space-y-4">
              {grouped.map(([owner, list]) => (
                <div key={owner}>
                  {(isTech || isSupervisor) && (
                    <p className="mb-1 text-xs font-semibold text-lab-muted">{owner}</p>
                  )}
                  <ul className="divide-y divide-white/30">
                    {list.map((a) => {
                      const ops = operations.filter((o) => o.animalId === a.id);
                      const steps = buildFlow(a, ops);
                      const active = steps.find((s) => s.active)?.label;
                      return (
                        <li key={a.id}>
                          <button
                            type="button"
                            className="flex w-full flex-col gap-1 py-2.5 text-left hover:bg-white/40 sm:flex-row sm:items-center sm:justify-between"
                            onClick={() => void lookup(a.id)}
                          >
                            <span className="font-medium text-thu">{a.displayName || a.id}</span>
                            <span className="text-xs text-lab-muted">
                              {STATUS_LABEL[a.registrationStatus ?? ""] ?? "—"}
                              {active ? ` · 当前：${active}` : ""}
                            </span>
                          </button>
                          <div className="pb-3 pl-1 opacity-90">
                            <FlowChart steps={steps} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </GlassPanel>
        <AssignAnimalOpModal open={postMortemAssign} animalIds={selected ? [selected.id] : []} postMortem onClose={()=>setPostMortemAssign(false)} onCreated={()=>{setPostMortemAssign(false);if(selected)void lookup(selected.id);}} />
      </div>
    </div>
  );
}
