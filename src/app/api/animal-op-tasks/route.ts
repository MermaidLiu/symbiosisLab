import { NextRequest } from "next/server";
import { getCurrentUser, jsonError, jsonOk } from "@/server/auth";
import { getStore, mutateStore, uid } from "@/server/store";
import { appendAuditLog } from "@/server/audit";
import { canReceiveAnimalOps, canManageAnimals } from "@/lib/roles";
import { isBackfillProcessing } from "@/lib/animals/experiment-lock";
import { displayName } from "@/lib/users";
import {
  ANIMAL_OP_TYPES,
  AnimalOpTask,
  urgencyFromFlags,
} from "@/types/animal-ops";
import {
  advanceAnimalTask,
  animalTasksWithWaiting,
  appendLifecycleTrace,
  assertCanCreateOperation,
  finalizeRegistrationAfterClose,
  findAnimal,
  openOperationForAnimal,
  operationBelongsToTask,
  setRegistrationStatus,
} from "@/server/animal-lifecycle";
import { ExperimentKind, ExperimentOperation } from "@/types/animal-lifecycle";
import { withDispatchListFields } from "@/server/animal-dispatch-view";
import { cageChangeRecipientIds, pushNotificationToUsers } from "@/server/notify";

function isOpType(v: string): v is AnimalOpTask["opType"] {
  return (ANIMAL_OP_TYPES as readonly string[]).includes(v);
}

/** 派发时同步创建实验 Operation（需扫码拍照 + 学生 NAS 闭环）的操作类型 */
const EXPERIMENT_DISPATCH_TYPES = new Set([
  "signal_collection",
  "ephys",
  "behavior",
  "surgery",
  "perfusion",
  "other",
]);

function kindFromOpType(opType: string): ExperimentKind {
  if (opType === "signal_collection") return "signal_collection";
  if (opType === "ephys") return "ephys";
  if (opType === "behavior") return "behavior";
  if (opType === "surgery") return "surgery";
  if (opType === "perfusion") return "perfusion";
  return "other";
}

const OP_TYPE_TITLE: Record<string, string> = {
  fasting: "禁食",
  water_deprivation: "禁水",
  stop_fasting: "停止禁食",
  stop_water_deprivation: "停止禁水",
  signal_collection: "数据采集",
  ephys: "光标记", behavior: "行为学",
  euthanasia: "处死",
  perfusion: "灌流",
  surgery: "手术",
  sectioning: "切片",
  other: "其他实验",
};

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("unauthorized", 401);

  const url = new URL(req.url);
  const mine = url.searchParams.get("mine") === "1";
  const createdByMe = url.searchParams.get("createdByMe") === "1";
  const assigneeId = url.searchParams.get("assigneeId") || undefined;

  const tasks = animalTasksWithWaiting(getStore().animalOpTasks ?? []);
  let list = tasks;
  if (mine) {
    list = tasks.filter((t) => t.assigneeUserId === user.id);
  } else if (createdByMe) {
    list = tasks.filter((t) => t.createdByUserId === user.id);
  } else if (assigneeId) {
    list = tasks.filter((t) => t.assigneeUserId === assigneeId);
  }

  return jsonOk({ tasks: list });
}

/** Create animal op task(s) — any logged-in user (students assign staff). */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("unauthorized", 401);

  const body = await req.json().catch(() => ({}));
  const animalIds = Array.isArray(body.animalIds)
    ? [...new Set<string>(body.animalIds.map((x: unknown) => String(x).trim()).filter(Boolean))]
    : [];
  const opTypeRaw = String(body.opType ?? "").trim();
  const note = String(body.note ?? "").trim();
  const assigneeUserId = String(body.assigneeUserId ?? "").trim();
  const necessary = Boolean(body.necessary);
  const urgent = Boolean(body.urgent);
  const startTime = String(body.startTime ?? "").trim();
  const endTime = String(body.endTime ?? "").trim();

  if (!animalIds.length || !isOpType(opTypeRaw) || !assigneeUserId || !startTime || !endTime) {
    return jsonError("invalid_body", 400);
  }
  if (!Number.isFinite(Date.parse(startTime)) || !Number.isFinite(Date.parse(endTime)) || new Date(endTime) <= new Date(startTime)) {
    return jsonError("invalid_duration", 400);
  }

  const store = getStore();
  if ((user.accountStatus ?? "active") !== "active") return jsonError("account_not_active", 403);
  if (animalIds.some(id => {
    const a = findAnimal(store, id);
    return !a || ((a.exitedAt || a.deathAt || a.status === "deceased") && !["sectioning", "other"].includes(opTypeRaw)) || (!canManageAnimals(user.roles) && a.claimantUserId !== user.id);
  })) return jsonError("invalid_or_unauthorized_animals", 403);
  const assignee = store.users.find((u) => u.id === assigneeUserId);
  if (!assignee || !canReceiveAnimalOps(assignee.roles) || (assignee.accountStatus ?? "active") !== "active") {
    return jsonError("invalid_assignee", 400);
  }

  if (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.length > 30)) return jsonError("invalid_steps", 400);
  const remainingSteps: NonNullable<AnimalOpTask["remainingSteps"]> = [];
  for (const step of body.steps ?? []) {
    if (!step || !isOpType(step.opType)) return jsonError("invalid_steps", 400);
    const person = store.users.find((u) => u.id === step.assigneeUserId);
    if (!person || !canReceiveAnimalOps(person.roles) || (person.accountStatus ?? "active") !== "active") return jsonError("invalid_assignee", 400);
    remainingSteps.push({ opType: step.opType, assigneeUserId: person.id, assigneeName: displayName(person) });
  }
  const allTypes = [opTypeRaw, ...remainingSteps.map((step) => step.opType)];
  const postMortem = animalIds.some(id => { const a=findAnimal(store,id); return !!a && Boolean(a.exitedAt || a.deathAt || a.status === "deceased"); });
  if (postMortem && allTypes.some(type=>!["sectioning", "other"].includes(type))) return jsonError("invalid_steps",400);
  if (postMortem && opTypeRaw === "other" && !note) return jsonError("postmortem_note_required",400);
  if (allTypes.slice(0, -1).includes("euthanasia")) return jsonError("euthanasia_must_be_last", 400);
  const urgency = urgencyFromFlags(necessary, urgent);
  const now = new Date().toISOString();

  // 实验任务必须保证所有所选小鼠都创建成功，不能静默丢掉笼内一部分小鼠。
  const unlockedIds = animalIds.filter((id: string) => {
    const a = findAnimal(store, id);
    if (!a) return false;
    return !assertCanCreateOperation(a, store, true);
  });
  if (!postMortem && EXPERIMENT_DISPATCH_TYPES.has(opTypeRaw) && unlockedIds.length !== animalIds.length) {
    return jsonError("animal_locked", 409);
  }
  const targetIds = animalIds;

  const task: AnimalOpTask = {
    id: uid("aot"),
    remainingSteps,
    plannedAssistantNames: String(body.assistantNames || "").trim().slice(0,500),
    animalIds: targetIds,
    opType: opTypeRaw,
    note,
    assigneeUserId: assignee.id,
    assigneeName: displayName(assignee),
    necessary,
    urgent,
    urgency,
    startTime,
    endTime,
    status: "scheduled",
    createdByUserId: user.id,
    createdByName: displayName(user),
    createdAt: now,
  };

  await mutateStore((s) => {
    if (!Array.isArray(s.animalOpTasks)) s.animalOpTasks = [];
    s.animalOpTasks = [task, ...s.animalOpTasks];

    const createdOps: string[] = [];
    if (!postMortem && EXPERIMENT_DISPATCH_TYPES.has(opTypeRaw)) {
      for (const animalId of targetIds) {
        const a = findAnimal(s, animalId);
        if (!a) continue;
        if (assertCanCreateOperation(a, s, true)) continue;
        const kind = kindFromOpType(opTypeRaw);
        const title =
          (note && note.slice(0, 40)) ||
          OP_TYPE_TITLE[opTypeRaw] ||
          "实验操作";
        const op: ExperimentOperation = {
          id: uid("exp"),
          animalId,
          status: "open",
          dispatchOpType:opTypeRaw,
          animalTaskId:task.id,
          kind,
          title,
          nasDataPath: String(body.nasDataPath || "").trim().slice(0,1000) || undefined,
          technicianUserId: assignee.id,
          technicianName: displayName(assignee),
          studentUserId: a.claimantUserId ?? user.id,
          studentName: a.claimantName ?? displayName(user),
          startedAt: now,
          createdAt: now,
          updatedAt: now,
        };
        s.experimentOperations = [op, ...(s.experimentOperations ?? [])];
        setRegistrationStatus(a, "in_experiment");
        a.technicianUserId = assignee.id;
        a.technicianName = displayName(assignee);
        a.lastOpBackfill = false;
        appendLifecycleTrace(s, {
          animalId,
          timestamp: now,
          action: "operation_created",
          userId: user.id,
          userName: displayName(user),
          details: `派发实验：${title} → ${displayName(assignee)}`,
          operationId: op.id,
        });
        createdOps.push(animalId);
      }
    }

    const needScan = createdOps.length > 0;
    if (!needScan) for (const aid of targetIds) appendLifecycleTrace(s, {animalId:aid,timestamp:now,action:"animal_task_assigned",userId:user.id,userName:displayName(user),details:`派发「${OP_TYPE_TITLE[opTypeRaw] || opTypeRaw}」给 ${displayName(assignee)}${note ? `；任务说明：${note}` : ""}`});
    const firstId = createdOps[0] || animalIds[0];
    s.notifications.unshift({
      id: uid("ntf"),
      userId: assignee.id,
      title: needScan ? `新的${OP_TYPE_TITLE[opTypeRaw] || "实验"}处理任务（需扫码）` : `新的动物操作任务：${OP_TYPE_TITLE[opTypeRaw] || opTypeRaw}`,
      titleEn: needScan ? "New experiment task (scan required)" : "New animal operation task",
      message: needScan
        ? `${displayName(user)} 派发 ${createdOps.length} 只小鼠：请打开通知进入处理页，扫小程序码与笼码后拍照提交。${task.plannedAssistantNames ? ` 计划协助人：${task.plannedAssistantNames}。` : ""}`
        : `${displayName(user)} 指派你执行「${OP_TYPE_TITLE[opTypeRaw] || opTypeRaw}」：${targetIds.join("、")}${note ? `；任务说明：${note}` : ""}${task.plannedAssistantNames ? `；计划协助人：${task.plannedAssistantNames}` : ""}`,
      messageEn: needScan
        ? `${displayName(user)} assigned ${createdOps.length} mouse(es). Open handle page, scan QR codes, upload photos.`
        : `${displayName(user)} assigned you an animal op on ${targetIds.length} mouse(es)`,
      read: false,
      link: needScan && firstId
        ? `/animals/task-handle?animalId=${encodeURIComponent(firstId)}&taskId=${encodeURIComponent(task.id)}`
        : `/animals/lifecycle?animalId=${encodeURIComponent(firstId)}&taskId=${encodeURIComponent(task.id)}`,
      kind: needScan ? "experiment_operation" : "animal_task",
      animalTaskId: task.id,
      animalId: firstId,
      handled: false,
      createdAt: now,
    });
    for (const [index,step] of remainingSteps.entries()) {
      pushNotificationToUsers(s,[step.assigneeUserId],{
        title:"你有一个后续步骤待接手", titleEn:"Upcoming animal task",
        message:`${displayName(user)} 已将第 ${index+2} 步「${OP_TYPE_TITLE[step.opType] || step.opType}」派发给你，涉及小鼠 ${targetIds.join("、")}。请等待前一步完成后处理。`,
        messageEn:"An upcoming task has been assigned to you. Wait for the preceding step to finish.",
        link:`/animals/lifecycle?animalId=${encodeURIComponent(targetIds[0])}&taskId=${encodeURIComponent(task.id)}` , animalId:targetIds[0],
      });
    }
  });

  await appendAuditLog({
    userId: user.id,
    userName: displayName(user),
    action: "create_animal_op",
    entityType: "animal_op_task",
    entityId: task.id,
    details: `${opTypeRaw} → ${displayName(assignee)} · ${animalIds.join(",")}`,
  });

  return jsonOk({ task, tasks: getStore().animalOpTasks }, { status: 201 });
}

/** Reschedule / complete / cancel / student revoke */
export async function PATCH(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("unauthorized", 401);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "").trim();

  // 学生撤销：技术员尚未处理（任务 scheduled，关联 Operation 仍为 open）时可撤销并解锁
  if (action === "student_cancel") {
    const taskId = String(body.id ?? body.taskId ?? "").trim();
    const animalId = String(body.animalId ?? "").trim();
    if (!taskId && !animalId) return jsonError("invalid_body", 400);

    let cancelledTask: AnimalOpTask | undefined;
    let fail: string | null = null;

    await mutateStore((s) => {
      if (!Array.isArray(s.animalOpTasks)) s.animalOpTasks = [];
      let task = taskId ? s.animalOpTasks.find((t) => t.id === taskId) : undefined;
      if (!task && animalId) {
        task = s.animalOpTasks.find(
          (t) =>
            t.status === "scheduled" &&
            t.createdByUserId === user.id &&
            t.animalIds.includes(animalId)
        );
      }
      if (!task) {
        fail = "not_found";
        return;
      }
      if (task.createdByUserId !== user.id && !canReceiveAnimalOps(user.roles)) {
        fail = "forbidden";
        return;
      }
      if (task.status !== "scheduled") {
        fail = "not_cancellable";
        return;
      }

      const now = new Date().toISOString();
      for (const aid of task.animalIds) {
        const op = openOperationForAnimal(s, aid);
        if (op && op.status === "tech_submitted") {
          fail = "tech_already_started";
          return;
        }
      }

      const idx = s.animalOpTasks.findIndex((t) => t.id === task!.id);
      if (idx < 0) {
        fail = "not_found";
        return;
      }
      const next: AnimalOpTask = {
        ...task,
        status: "cancelled",
        receiptNote: `学生撤销派发：${displayName(user)}`,
      };
      s.animalOpTasks[idx] = next;
      cancelledTask = next;

      for (const aid of task.animalIds) {
        const op = openOperationForAnimal(s, aid);
        if (op && op.status === "open") {
          op.status = "force_closed";
          op.closedAt = now;
          op.updatedAt = now;
          op.forceClosedBy = user.id;
          op.forceClosedByName = displayName(user);
          op.forceCloseReason = "学生撤销派发（技术员尚未处理）";
          appendLifecycleTrace(s, {
            animalId: aid,
            timestamp: now,
            action: "operation_force_closed",
            userId: user.id,
            userName: displayName(user),
            details: "学生撤销派发，实验终止",
            operationId: op.id,
          });
        }
        const animal = findAnimal(s, aid);
        if (animal) {
          finalizeRegistrationAfterClose(animal);
          animal.technicianUserId = undefined;
          animal.technicianName = undefined;
          animal.lastOpBackfill = false;
        }
      }

      s.notifications.unshift({
        id: uid("ntf"),
        userId: task.assigneeUserId,
        title: "学生已撤销派发",
        titleEn: "Dispatch cancelled by student",
        message: `${displayName(user)} 撤销了「${OP_TYPE_TITLE[task.opType] || task.opType}」派发（${task.animalIds.join("、")}），技术员无需再处理。`,
        messageEn: `${displayName(user)} cancelled the dispatch for ${task.animalIds.join(", ")}.`,
        read: false,
        link: "/animals/managed",
        kind: "animal_task",
        animalTaskId: task.id,
        animalId: task.animalIds[0],
        handled: false,
        createdAt: now,
      });
      s.notifications = s.notifications.map((n) =>
        n.animalTaskId === task!.id && n.userId === task!.assigneeUserId
          ? { ...n, handled: true, read: true }
          : n
      );
    });

    if (fail === "forbidden") return jsonError("forbidden", 403);
    if (fail === "tech_already_started") return jsonError("tech_already_started", 409);
    if (fail === "not_cancellable") return jsonError("not_cancellable", 400);
    if (fail || !cancelledTask) return jsonError(fail || "not_found", 404);

    await appendAuditLog({
      userId: user.id,
      userName: displayName(user),
      action: "student_cancel_dispatch",
      entityType: "animal_op_task",
      entityId: cancelledTask.id,
      details: `撤销派发 ${cancelledTask.animalIds.join(",")}`,
    });

    const store = getStore();
    return jsonOk({
      task: cancelledTask,
      tasks: store.animalOpTasks,
      managedAnimals: store.managedAnimals.map((a) =>
        withDispatchListFields(a, store, user.id)
      ),
    });
  }

  // 卡死任务的安全终止：派发人、当前负责人或动物房主管均可终止，并恢复小鼠可继续处理状态。
  if (action === "force_terminate" || action === "confirm_force_terminate") {
    const taskId = String(body.id ?? "").trim();
    const reason = String(body.reason ?? "").trim() || "任务异常终止";
    if (!taskId) return jsonError("invalid_body", 400);
    let stopped: AnimalOpTask | undefined;
    let fail: string | undefined;
    await mutateStore((s) => {
      const task=(s.animalOpTasks||[]).find(t=>t.id===taskId);
      if(!task){fail="not_found";return;}
      if(task.status!=="scheduled"){fail="invalid_state";return;}
      if(action === "force_terminate") {
        if(!canManageAnimals(user.roles) && !canReceiveAnimalOps(user.roles)){fail="forbidden";return;}
        task.forceRequest={reason,requestedBy:user.id,requestedByName:displayName(user),requestedAt:new Date().toISOString(),requiredUserIds:[],approvedUserIds:[]};
      }
      if(action === "confirm_force_terminate" && (!task.forceRequest || !task.forceRequest.requiredUserIds.includes(user.id))){fail="forbidden";return;}
      if(action === "confirm_force_terminate" && task.forceRequest && !task.forceRequest.approvedUserIds.includes(user.id)) task.forceRequest.approvedUserIds.push(user.id);
      if(action === "confirm_force_terminate" && task.forceRequest && !task.forceRequest.requiredUserIds.every(id=>task.forceRequest!.approvedUserIds.includes(id))){stopped={...task};return;}
      if(!task.forceRequest){fail="invalid_state";return;}
      const confirmedReason=task.forceRequest.reason;
      const now=new Date().toISOString();
      task.status="cancelled"; task.completedAt=now; task.receiptNote=`技术员强制终止：${confirmedReason}`;
      for(const aid of task.animalIds){
        for(const op of s.experimentOperations||[]){if(op.animalId===aid && operationBelongsToTask(s,op,task) && (op.status==="open"||op.status==="tech_submitted")){op.status="force_closed";op.closedAt=now;op.updatedAt=now;op.forceClosedBy=user.id;op.forceClosedByName=displayName(user);op.forceCloseReason=confirmedReason;}}
        const animal=findAnimal(s,aid); if(animal){if(!openOperationForAnimal(s,aid)){finalizeRegistrationAfterClose(animal);animal.lastOpBackfill=false;}appendLifecycleTrace(s,{animalId:aid,timestamp:now,action:"task_force_terminated",userId:user.id,userName:displayName(user),details:`强制终止「${OP_TYPE_TITLE[task.opType] || task.opType}」（负责人：${task.assigneeName}）；原因：${confirmedReason}`});}
      }
      s.notifications=s.notifications.map(n=>n.animalTaskId===task.id?{...n,read:true,handled:true}:n);
      const recipients=[...new Set([task.createdByUserId,...task.animalIds.map(aid=>findAnimal(s,aid)?.claimantUserId).filter((id):id is string=>Boolean(id))])];
      pushNotificationToUsers(s,[...new Set([...recipients,task.forceRequest.requestedBy])],{title:"任务已强制闭环，请知晓",titleEn:"Task forcibly closed",message:`${displayName(user)} 已强制终止「${OP_TYPE_TITLE[task.opType] || task.opType}」，原因：${confirmedReason}。请知晓。`,messageEn:"The task was forcibly closed.",link:`/animals/lifecycle?animalId=${encodeURIComponent(task.animalIds[0])}`,animalId:task.animalIds[0]});
      stopped={...task};
    });
    if(fail) return jsonError(fail,fail==="forbidden"?403:fail==="invalid_state"?409:404);
    await appendAuditLog({userId:user.id,userName:displayName(user),action:"force_terminate_animal_task",entityType:"animal_op_task",entityId:taskId,details:reason});
    return jsonOk({task:stopped,tasks:getStore().animalOpTasks,managedAnimals:getStore().managedAnimals});
  }

  const id = String(body.id ?? "").trim();
  if (!id) return jsonError("invalid_body", 400);
  if (id.includes(":waiting:")) return jsonError("task_not_ready", 409);

  let updated: AnimalOpTask | null = null;
  let forbidden = false;

  await mutateStore((s) => {
    if (!Array.isArray(s.animalOpTasks)) s.animalOpTasks = [];
    const idx = s.animalOpTasks.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const cur = s.animalOpTasks[idx];
    const isAssignee = cur.assigneeUserId === user.id;
    const isCreator = cur.createdByUserId === user.id;
    const isStaff = canReceiveAnimalOps(user.roles);
    if (!isAssignee && !isCreator && !isStaff) {
      forbidden = true;
      return;
    }

    if (body.status === "done" && !isAssignee) { forbidden = true; return; }
    if (body.status === "done" && (s.experimentOperations || []).some(op => operationBelongsToTask(s, op, cur) && (op.status === "open" || op.status === "tech_submitted"))) { forbidden = true; return; }
    if (body.status === "done" && cur.status !== "scheduled") { forbidden = true; return; }
    const prevStatus = cur.status;
    const next = { ...cur };
    if (body.startTime !== undefined) next.startTime = String(body.startTime);
    if (body.endTime !== undefined) next.endTime = String(body.endTime);
    if (body.status !== undefined) {
      const st = String(body.status);
      if (st === "scheduled" || st === "done" || st === "cancelled") next.status = st;
    }
    if (body.note !== undefined) next.note = String(body.note);
    if (body.sortOrder !== undefined) {
      const n = Number(body.sortOrder);
      if (Number.isFinite(n)) next.sortOrder = n;
    }
    if (body.assistantNames !== undefined && isAssignee) next.assistantNames = String(body.assistantNames).trim().slice(0,500);
    if (body.receiptNote !== undefined && isAssignee) next.receiptNote = String(body.receiptNote).trim().slice(0,4000);
    if (body.resultImageUrls !== undefined && isAssignee) next.resultImageUrls = Array.isArray(body.resultImageUrls) ? body.resultImageUrls.filter((u: unknown) => typeof u === "string" && u.startsWith("/uploads/experiments/")) : [];
    if (new Date(next.endTime) <= new Date(next.startTime)) return;

    const now = new Date().toISOString();
    const becameDone = prevStatus !== "done" && next.status === "done";
    if (becameDone && next.opType==="surgery") for(const aid of next.animalIds){const a=findAnimal(s,aid);if(a)a.surgeryCompletedAt=now;}
    if (becameDone) {
      next.completedAt = now;
      next.backfill = isBackfillProcessing(next.startTime || next.createdAt, now);
      if (next.opType === "euthanasia") {
        for (const aid of next.animalIds) {
          const animal = findAnimal(s, aid);
          if (!animal) continue;
          animal.status = "deceased"; animal.recordingStatus = "dead"; animal.deathAt = now;
          animal.lifecycleStatus = "euthanasia"; animal.exitedAt = now;
          animal.fastingStartedAt = undefined; animal.waterDeprivationStartedAt = undefined;
          animal.cageId = undefined; animal.cageLocation = "已退出";
          setRegistrationStatus(animal, "deceased");
          const ids=cageChangeRecipientIds(s,animal.claimantUserId);
          pushNotificationToUsers(s,[...new Set(ids)],{title:"小鼠处死并退出笼位",titleEn:"Mouse euthanized and removed from cage",message:aid+" 已完成处死，已从笼位移除。",messageEn:aid+" removed from cage",animalId:aid,kind:"animal_death",link:"/animals/death?animalId="+encodeURIComponent(aid)});
        }
        for (const cage of s.cages) cage.occupied=s.managedAnimals.filter(a=>a.cageId===cage.id&&!a.exitedAt&&!a.deathAt&&a.status!=="deceased").length;
      }
      if (next.opType === "perfusion") {
        for (const aid of next.animalIds) {
          const animal=findAnimal(s,aid); if(!animal) continue;
          animal.exitedAt=now; animal.cageId=undefined; animal.cageLocation="已退出";
          animal.fastingStartedAt=undefined; animal.waterDeprivationStartedAt=undefined;
          appendLifecycleTrace(s,{animalId:aid,timestamp:now,action:"perfusion_exit",userId:user.id,userName:displayName(user),details:"灌流完成，已退出笼位"});
        }
      }
      if (next.opType === "fasting") for (const aid of next.animalIds) { const animal=findAnimal(s,aid); if(animal && !animal.exitedAt && !animal.deathAt) animal.fastingStartedAt=now; }
      if (next.opType === "water_deprivation") for (const aid of next.animalIds) { const animal=findAnimal(s,aid); if(animal && !animal.exitedAt && !animal.deathAt) animal.waterDeprivationStartedAt=now; }
      if (next.opType === "stop_fasting") for (const aid of next.animalIds) { const animal=findAnimal(s,aid); if(animal) animal.fastingStartedAt=undefined; }
      if (next.opType === "stop_water_deprivation") for (const aid of next.animalIds) { const animal=findAnimal(s,aid); if(animal) animal.waterDeprivationStartedAt=undefined; }
    }

    s.animalOpTasks[idx] = next;
    updated = next;
    if (becameDone) for (const aid of next.animalIds) appendLifecycleTrace(s,{animalId:aid,timestamp:now,action:"animal_task_completed",userId:user.id,userName:displayName(user),details:`完成「${OP_TYPE_TITLE[next.opType] || next.opType}」${next.note ? `；任务说明：${next.note}` : ""}${next.receiptNote ? `；处理说明：${next.receiptNote}` : ""}`});
    if (becameDone) advanceAnimalTask(s, next, now);

    // Student receipt + red-dot notification when staff completes the task
    if (becameDone && next.createdByUserId) {
      const opLabel: Record<string, string> = {
        fasting: "禁食",
        water_deprivation: "禁水",
        stop_fasting: "停止禁食",
        stop_water_deprivation: "停止禁水",
        signal_collection: "信号采集",
        ephys: "光标记", behavior: "行为学",
        euthanasia: "处死",
        perfusion: "灌流取材",
        surgery: "手术",
        sectioning: "切片",
        other: "其他",
      };
      const opZh = opLabel[next.opType] ?? next.opType;
      const receipt = `${displayName(user)} 已完成「${opZh}」：${next.animalIds.map(id=>findAnimal(s,id)?.displayName || id).join("、")}${next.note ? `；任务说明：${next.note}` : ""}${next.receiptNote ? `；处理说明：${next.receiptNote}` : ""}`;
      const recipientIds = new Set([next.createdByUserId, ...next.animalIds.map(aid=>findAnimal(s,aid)?.claimantUserId).filter((id): id is string => Boolean(id))]);
      for (const recipientId of recipientIds) s.notifications.unshift({
        id: uid("ntf"),
        userId: recipientId,
        title: "动物操作完成回执",
        titleEn: "Animal operation completed",
        message: receipt,
        messageEn:
          next.receiptNote ||
          `${displayName(user)} completed “${next.opType}” on ${next.animalIds.length} mouse(es)`,
        read: false,
        link: "/animals/managed",
        kind: "animal_task_receipt",
        animalTaskId: next.id,
        handled: false,
        createdAt: now,
      });
      // Mark related assignee notifications as handled
      s.notifications = s.notifications.map((n) =>
        n.animalTaskId === next.id && n.userId === user.id && n.kind === "animal_task"
          ? { ...n, handled: true, read: true }
          : n
      );
    }
  });

  if (forbidden) return jsonError("forbidden", 403);
  if (!updated) return jsonError("not_found", 404);

  return jsonOk({ task: updated, tasks: getStore().animalOpTasks });
}
