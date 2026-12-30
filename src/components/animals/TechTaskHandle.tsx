"use client";
import { SurgeryRecord } from "./SurgeryRecord";
import { PhotoPreview } from "./PhotoPreview";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PageHeader } from "@/components/layout/PageHeader";
import { GlassPanel } from "@/components/fluent/GlassPanel";
import { FluentButton } from "@/components/fluent/FluentButton";
import { FluentInput, FluentSelect } from "@/components/fluent/FluentField";
import { useAuth } from "@/context/AuthContext";
import { canReceiveAnimalOps } from "@/lib/roles";
import { EXPERIMENT_KINDS, ExperimentKind, ExperimentOperation } from "@/types/animal-lifecycle";
import { AnimalOpTask } from "@/types/animal-ops";
import { ManagedAnimal } from "@/types/animal-management";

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

const OP_STATUS: Record<string, string> = {
  open: "待技术员拍照完成",
  tech_submitted: "已提交 · 待学生填 NAS",
  closed: "已闭环",
  force_closed: "已强制关闭",
};

/**
 * 技术员从通知进入：
 * 1) 扫界面小程序码 → 2) 扫笼码核验与派发 ID 一致 → 3) 选择操作、拍照、提交给学生
 */
export function TechTaskHandle() {
  const params = useSearchParams();
  const animalId = (params.get("animalId") || "").trim();
  const operationId = (params.get("operationId") || "").trim();
  const taskId = (params.get("taskId") || "").trim();
  const { user } = useAuth();
  const allowed = user ? canReceiveAnimalOps(user.roles) : false;

  const [animal, setAnimal] = useState<ManagedAnimal | null>(null);
  const [operation, setOperation] = useState<ExperimentOperation | null>(null);
  const [task, setTask] = useState<AnimalOpTask | null>(null);
  const [batchAnimals, setBatchAnimals] = useState<{id:string;name:string;status:string}[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [cageInput, setCageInput] = useState("");
  const [verifyMsg, setVerifyMsg] = useState("");
  const [expKind, setExpKind] = useState<ExperimentKind>("ephys");
  const [expTitle, setExpTitle] = useState("数据采集");
  const [assistantNames,setAssistantNames] = useState("");
  const [resultNote, setResultNote] = useState("");
  const [dataTransferred, setDataTransferred] = useState<boolean | null>(null);
  const [studentFileSeen, setStudentFileSeen] = useState<boolean | null>(null);
  const [photoUrls, setPhotoUrls] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [editingSubmission, setEditingSubmission] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const draftKey = user?.id && animalId ? `animal-task-draft:${user.id}:${animalId}:${task?.id || taskId || operationId || "current"}` : "";
  function saveDraft() {
    if(!draftKey || (operation && operation.status !== "open")) return true;
    try { sessionStorage.setItem(draftKey,JSON.stringify({expKind,expTitle,assistantNames,resultNote,dataTransferred,photoUrls,cageInput,verified,verifiedCageId:animal?.cageId || "",verifiedCageLocation:animal?.cageLocation || ""})); return true; } catch { setError("草稿无法缓存，请先提交当前小鼠后再切换。"); return false; }
  }

  const load = useCallback(async () => {
    if (!animalId) {
      setError("缺少 Animal ID");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(
        `/api/animal-lifecycle?animalId=${encodeURIComponent(animalId)}`,
        { credentials: "same-origin" }
      );
      if (!res.ok) throw new Error("not_found");
      const data = await res.json();
      setAnimal(data.animal);
      const ops = (data.operations || []) as ExperimentOperation[];
      const tasks = (data.tasks || []) as AnimalOpTask[];
      const batch = tasks.find((item) => item.animalIds.includes(animalId) && (item.status === "scheduled" || (item.id === taskId && item.opType === "perfusion" && item.status === "done")) && item.assigneeUserId === user?.id && (!taskId || item.id === taskId)) || null;
      const op =
        (operationId && ops.find((o) => o.id === operationId)) ||
        (batch && ops.find((o) => (o.animalTaskId === batch.id || (!o.animalTaskId && o.technicianUserId === batch.assigneeUserId && o.dispatchOpType === batch.opType && o.createdAt >= batch.createdAt)) && (o.status === "open" || o.status === "tech_submitted" || (o.status === "closed" && o.dispatchOpType === "perfusion")))) ||
        (!batch && ops.find((o) => o.technicianUserId === user?.id && (o.status === "open" || o.status === "tech_submitted"))) ||
        null;
      setOperation(op);
      setTask(batch);
      if (batch && batch.animalIds.length > 1) {
        const entries = await Promise.all(batch.animalIds.map(async (id) => {
          try {
            const response = await fetch(`/api/animal-lifecycle?animalId=${encodeURIComponent(id)}`, { credentials: "same-origin" });
            if (!response.ok) throw new Error();
            const item = await response.json();
            const relevant = (item.operations as ExperimentOperation[]).find(o => o.animalTaskId === batch.id || (!o.animalTaskId && o.dispatchOpType === batch.opType && o.technicianUserId === batch.assigneeUserId && o.createdAt >= batch.createdAt));
            return { id, name: item.animal?.displayName || id, status: relevant ? OP_STATUS[relevant.status] || relevant.status : "待处理" };
          } catch { return { id, name: id, status: "状态暂不可用" }; }
        }));
        setBatchAnimals(entries);
      } else setBatchAnimals([]);
      if (!op || op.status === "open") {
        let draft: {expKind?:ExperimentKind;expTitle?:string;assistantNames?:string;resultNote?:string;dataTransferred?:boolean|null;photoUrls?:string[];cageInput?:string;verified?:boolean;verifiedCageId?:string;verifiedCageLocation?:string} | null = null;
        try { const key=user?.id ? `animal-task-draft:${user.id}:${animalId}:${batch?.id || taskId || operationId || "current"}` : "";const raw=key ? sessionStorage.getItem(key) : null; if(raw)draft=JSON.parse(raw); } catch { /* 无可用草稿时使用默认值 */ }
        setExpKind(draft?.expKind || op?.kind || "ephys");setExpTitle(draft?.expTitle ?? op?.title ?? (op ? KIND_LABEL[op.kind] : "数据采集"));
        setAssistantNames(draft?.assistantNames || "");setResultNote(draft?.resultNote || "");setDataTransferred(draft?.dataTransferred ?? null);setPhotoUrls(Array.isArray(draft?.photoUrls)?draft.photoUrls:[]);
        setCageInput(draft?.cageInput || "");
        const valid = Boolean(draft?.verified && draft.cageInput && draft.verifiedCageId === (data.animal.cageId || "") && draft.verifiedCageLocation === (data.animal.cageLocation || ""));
        setVerified(valid);
        setVerifyMsg(valid ? `核验通过：${data.animal.displayName || data.animal.id}（笼位 ${data.animal.cageLocation || data.animal.cageId || "—"}）` : draft?.verified ? "笼位已变更，请重新核验。" : "");
      }
      if (op?.status === "tech_submitted" || op?.status === "closed") {
        setVerified(true);
      }
    } catch {
      setError("未找到该小鼠或无权查看");
      setAnimal(null);
      setOperation(null);
    } finally {
      setBusy(false);
    }
  }, [animalId, operationId, taskId, user?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setVerified(false);
    setCageInput("");
    setVerifyMsg("");
  }, [animalId]);

  function codesMatch(scanned: string, target: ManagedAnimal | null, expectedId: string): boolean {
    const s = scanned.trim().toUpperCase();
    if (!s) return false;
    if (s === expectedId.toUpperCase()) return true;
    if (!target) return false;
    const cage = (target.cageId || "").toUpperCase();
    const loc = (target.cageLocation || "").toUpperCase();
    return s === cage || s === loc || s === target.id.toUpperCase();
  }

  async function verifyCage() {
    const raw = cageInput.trim();
    if (!raw) {
      setVerifyMsg("请输入或粘贴扫到的笼号 / Animal ID");
      return;
    }
    setBusy(true);
    setVerifyMsg("");
    try {
      // 先按笼号查库，再与派发 ID 比对
      const res = await fetch("/api/animal-lifecycle", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "lookup_cage", cageCode: raw, targetAnimalId: animalId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setVerified(false);
        setVerifyMsg(
          res.status === 404
            ? "未找到该笼号对应的小鼠，请确认笼码是否正确"
            : data.error || "核验失败"
        );
        return;
      }
      const found = data.animal as ManagedAnimal;
      if (found.id !== animalId && !codesMatch(raw, animal, animalId)) {
        setVerified(false);
        setVerifyMsg(
          `笼码与派发不一致：扫到 ${found.id}，本任务要求 ${animalId}。请勿处理错误笼位。`
        );
        return;
      }
      if (found.id !== animalId) {
        setVerified(false);
        setVerifyMsg(`笼码对应 ${found.id}，与派发 ${animalId} 不符。`);
        return;
      }
      setAnimal(found);
      const ops = (data.operations || []) as ExperimentOperation[];
      const op =
        (operationId && ops.find((o) => o.id === operationId)) ||
        (task && ops.find((o) => o.status === "open" && (o.animalTaskId === task.id || (!o.animalTaskId && o.technicianUserId === task.assigneeUserId && o.dispatchOpType === task.opType && o.createdAt >= task.createdAt)))) ||
        (!task && ops.find((o) => o.status === "open" && o.technicianUserId === user?.id)) ||
        null;
      setOperation(op);
      setVerified(true);
      setVerifyMsg(`核验通过：${found.displayName || found.id}（笼位 ${found.cageLocation || found.cageId || "—"}）`);
    } catch {
      // 离线兜底：仅用本地 animal 字段比对
      if (codesMatch(raw, animal, animalId)) {
        setVerified(true);
        setVerifyMsg(`核验通过：${animal?.displayName || animalId}`);
      } else {
        setVerified(false);
        setVerifyMsg(`笼码与派发 ID ${animalId} 不一致`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function onPickFiles(files: FileList | null) {
    if (!files?.length) return;
    setUploading(true);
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
          const err = String(data.error || "upload");
          if (err === "account_not_active") {
            throw new Error("账号未审核通过，无法上传");
          }
          throw new Error(err);
        }
        next.push(String(data.url));
      }
      setPhotoUrls(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "照片上传失败，请重试");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function ensureOperation(): Promise<ExperimentOperation | null> {
    if (operation && operation.status === "open") return operation;
    setBusy(true);
    try {
      const res = await fetch("/api/experiment-operations", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          animalId,
          taskId: task?.id || taskId || undefined,
          kind: expKind,
          title: expTitle.trim() || KIND_LABEL[expKind],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error === "animal_locked" ? "该鼠已有进行中实验" : data.error || "无法创建任务");
        return null;
      }
      setOperation(data.operation);
      return data.operation as ExperimentOperation;
    } catch {
      setError("创建任务失败");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function submitToStudent() {
    if (!verified) {
      setError("请先核验笼码与派发 Animal ID 一致");
      return;
    }
    if (dataTransferred === null) { setError("请选择是否传输"); return; }
    if (dataTransferred && !photoUrls.length) {
      setError("请至少上传一张结果照片");
      return;
    }
    setBusy(true);
    setError("");
    try {
      let op = operation;
      if (!op || (op.status !== "open" && op.status !== "tech_submitted" && !(editingSubmission && op.status === "closed" && op.dispatchOpType === "perfusion"))) {
        op = await ensureOperation();
      }
      if (!op) return;
      const res = await fetch("/api/experiment-operations", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: op.id,
          action: "tech_submit",
          resultNote,
          assistantNames, dataTransferred, resultImageUrls: photoUrls,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "提交失败");
        return;
      }
      setOperation(data.operation);
      if (draftKey) sessionStorage.removeItem(draftKey);
      setEditingSubmission(false);
      setVerifyMsg("已提交给学生，请等待学生填写 NAS 路径闭环。");
    } catch {
      setError("提交失败");
    } finally {
      setBusy(false);
    }
  }

  if (!allowed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <PageHeader title="扫码处理任务" />
        <div className="p-6 text-sm text-lab-muted">仅技术员可处理此任务。</div>
      </div>
    );
  }

  const done = (operation?.status === "tech_submitted" || operation?.status === "closed") && !editingSubmission;
  const publishedAt = task?.createdAt || operation?.createdAt;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        title="扫码处理任务"
        subtitle="① 扫小程序码 → ② 扫笼码核验 → ③ 选择操作并拍照 → ④ 提交给学生"
        action={
          <FluentButton size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
            刷新状态
          </FluentButton>
        }
      />
      {batchAnimals.length > 1 && <GlassPanel className="mx-6 mt-4"><h2 className="font-semibold text-thu">本次任务 · {batchAnimals.length} 只小鼠</h2><p className="mt-1 text-xs text-lab-muted">请选择小鼠，逐只核验并提交处理结果；切换时暂存当前草稿。</p><div className="mt-3 flex flex-wrap gap-2">{batchAnimals.map(item => <Link key={item.id} href={`/animals/task-handle?animalId=${encodeURIComponent(item.id)}${task?.id ? `&taskId=${encodeURIComponent(task.id)}` : ""}`} onClick={e=>{if(uploading || !saveDraft())e.preventDefault();}} className={`rounded-lg border px-3 py-2 text-sm ${item.id === animalId ? "border-purple-600 bg-purple-50 text-purple-900" : "border-slate-200 bg-white"}`}>{item.name} · {item.status}</Link>)}</div></GlassPanel>}
      <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-24 md:p-6">
        {error ? (
          <p className="mb-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>
        ) : null}

        {/* Step 1: MP QR */}
        <GlassPanel className="mb-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-lab-muted">步骤 1 · 打开小程序</p>
              <p className="text-sm text-lab-text">
                用手机微信扫描右侧小程序码并登录技术员账号，再在小程序内扫描笼上二维码。
              </p>
              <p className="text-xs font-medium text-lab-muted">学生派发的 Animal ID（须一致）</p>
              <p className="font-mono text-2xl font-bold tracking-wide text-thu">{animal?.displayName || animalId || "—"}</p>
              {animal ? (
                <p className="text-sm text-lab-muted">
                  {animal.strain} · 笼位 {animal.cageLocation || animal.cageId || "—"} · 认领：
                  {animal.claimantName || "—"}
                </p>
              ) : null}
              {operation ? (
                <p className="text-sm">
                  任务：<span className="font-semibold text-thu">{operation.title}</span>
                  <span className="text-lab-muted">
                    {" "}
                    · {KIND_LABEL[operation.kind] || operation.kind} ·{" "}
                    {OP_STATUS[operation.status] || operation.status}
                  </span>
                </p>
              ) : (
                <p className="text-sm text-amber-800">暂无进行中 Operation；核验通过后可在本页创建并提交。</p>
              )}
              <p className="text-xs text-lab-muted">任务发布时间：{publishedAt ? new Date(publishedAt).toLocaleString("zh-CN") : "—"}</p>
              {(task?.plannedAssistantNames || task?.assistantNames) && <p className="text-sm text-lab-text">派发时安排的协助人：{task.plannedAssistantNames || task.assistantNames}（实际协助人请在完成时填写）</p>}
            </div>
            <div className="shrink-0 rounded-2xl bg-white/90 p-3 text-center shadow-sm ring-1 ring-black/5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/miniprogram-qrcode.png"
                alt="小程序码"
                width={168}
                height={168}
                className="mx-auto h-[168px] w-[168px] object-contain"
              />
              <p className="mt-2 text-[11px] text-lab-muted">微信扫码打开小程序</p>
            </div>
          </div>
        </GlassPanel>

        {/* Step 2: verify cage */}
        <GlassPanel className="mb-4">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-lab-muted">
            步骤 2 · 扫笼码核验
          </p>
          <p className="mb-3 text-sm text-lab-muted">
            在小程序扫笼码后，将识别结果（或测试笼号如 ML0001）填入下方核对。必须与派发 ID{" "}
            <span className="font-mono font-semibold text-thu">{animal?.displayName || animalId}</span> 为同一只鼠。
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <FluentInput
              label="扫到的笼号 / Animal ID"
              className="min-w-[200px] flex-1"
              value={cageInput}
              onChange={(e) => { setCageInput(e.target.value); setVerified(false); setVerifyMsg(""); }}
              placeholder={animal?.cageId || animal?.cageLocation || "ML0001 或 M…"}
              disabled={done}
            />
            <FluentButton disabled={busy || done} onClick={() => void verifyCage()}>
              核验一致
            </FluentButton>
          </div>
          {verifyMsg ? (
            <p
              className={`mt-2 text-sm ${verified ? "text-emerald-800" : "text-rose-700"}`}
            >
              {verifyMsg}
            </p>
          ) : null}
        </GlassPanel>

        {/* Step 3–4: operate + submit */}
        <GlassPanel className="mb-4">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-lab-muted">
            步骤 3 · 选择操作并拍照 · 步骤 4 · 提交学生
          </p>
          {done ? (
            <div className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              已提交给学生。学生填写 NAS 路径闭环后，该鼠可参与后续实验。
              {operation && (operation.status === "tech_submitted" || (operation.status === "closed" && operation.dispatchOpType === "perfusion")) && operation.technicianUserId === user?.id && <button className="ml-3 underline" onClick={()=>{setAssistantNames(operation.assistantNames||"");setResultNote(operation.resultNote||"");setDataTransferred(operation.dataTransferred ?? null);setPhotoUrls(operation.resultImageUrls||[]);setEditingSubmission(true);}}>修改提交内容</button>}
            </div>
          ) : (
            <div className="space-y-3">
              {!verified ? (
                <p className="text-sm text-amber-800">请先完成步骤 2 笼码核验，再填写操作与拍照。</p>
              ) : null}
              <FluentSelect
                label="本次做了什么"
                value={expKind}
                disabled={!verified || busy}
                onChange={(e) => {
                  const k = e.target.value as ExperimentKind;
                  setExpKind(k);
                  setExpTitle(KIND_LABEL[k]);
                }}
              >
                {EXPERIMENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </FluentSelect>
              <FluentInput
                label="操作标题"
                value={expTitle}
                disabled={!verified || busy}
                onChange={(e) => setExpTitle(e.target.value)}
              />
              <label>协助完成人（手动录入）<input className="block w-full rounded border p-2" value={assistantNames} onChange={e=>setAssistantNames(e.target.value)} /></label>
              <FluentInput
                label="结果说明（可选）"
                value={resultNote}
                disabled={!verified || busy}
                onChange={(e) => setResultNote(e.target.value)}
              />
              <div>
                {operation?.nasDataPath && <p className="mb-2 rounded bg-violet-50 p-3 text-sm">学生指定存储路径：{operation.nasDataPath}</p>}
                <label className="block text-sm">是否传输<select className="ml-2 rounded border p-2" value={dataTransferred === null ? "" : String(dataTransferred)} onChange={(e) => setDataTransferred(e.target.value === "" ? null : e.target.value === "true")}><option value="">请选择</option><option value="true">是</option><option value="false">否</option></select></label>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  capture="environment"
                  className="hidden"
                  onChange={(e) => void onPickFiles(e.target.files)}
                />
                <FluentButton
                  variant="outline"
                  size="sm"
                  disabled={!verified || uploading || busy}
                  onClick={() => fileRef.current?.click()}
                >
                  {uploading ? "上传中…" : `拍照 / 上传（已 ${photoUrls.length} 张）`}
                </FluentButton>
                {photoUrls.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {photoUrls.map((url) => (
                      <div key={url} className="relative"><PhotoPreview src={url} alt="" className="h-20 w-20 rounded-lg object-cover ring-1 ring-black/10"/><button type="button" className="mt-1 block text-xs text-rose-700" disabled={busy || uploading} onClick={() => setPhotoUrls((items) => items.filter((item) => item !== url))}>删除照片</button></div>
                    ))}
                  </div>
                ) : null}
              </div>
              <FluentButton
                disabled={!verified || busy || uploading || dataTransferred === null}
                onClick={() => void submitToStudent()}
              >
                完成并提交给学生
              </FluentButton>
            </div>
          )}
        </GlassPanel>

        {animal && <SurgeryRecord key={animal.id} animalId={animal.id} draftScope={user?.id || ""} initialLocation={animal.surgeryLocation} initialPhotos={animal.surgeryImageUrls} />}
        <div className="flex flex-wrap gap-2">
          <Link href="/">
            <FluentButton variant="outline" size="sm">
              返回工作台
            </FluentButton>
          </Link>
          <Link href={`/animals/lifecycle?animalId=${encodeURIComponent(animalId)}`}>
            <FluentButton variant="outline" size="sm">
              打开实验追溯
            </FluentButton>
          </Link>
        </div>
      </div>
    </div>
  );
}
