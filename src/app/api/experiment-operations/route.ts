import { NextRequest } from "next/server";
import { getCurrentUser, jsonError, jsonOk, requireActiveUser } from "@/server/auth";
import { appendAuditLog } from "@/server/audit";
import {
  appendLifecycleTrace,
  assertCanCreateOperation,
  findAnimal,
  finalizeRegistrationAfterClose,
  completeScheduledTasksAfterExperimentClose,
  OPERATION_STATUS_LABELS,
  setRegistrationStatus,
} from "@/server/animal-lifecycle";
import { isBackfillProcessing } from "@/lib/animals/experiment-lock";
import { pushNotificationToUsers } from "@/server/notify";
import {
  canSuperviseAnimalFacility,
  canViewAllAnimalLifecycle,
  isAnimalClaimantStudent,
  isAnimalExperimentTechnician,
} from "@/lib/roles";
import { getStore, mutateStore, uid } from "@/server/store";
import {
  EXPERIMENT_KINDS,
  ExperimentKind,
  ExperimentOperation,
} from "@/types/animal-lifecycle";
import { displayName } from "@/lib/users";

function isKind(v: unknown): v is ExperimentKind {
  return EXPERIMENT_KINDS.includes(v as ExperimentKind);
}

function mapOpTypeToKind(opType: string): ExperimentKind {
  if (opType === "signal_collection") return "signal_collection";
  if (opType === "ephys") return "ephys";
  if (opType === "behavior") return "behavior";
  if (opType === "surgery") return "surgery";
  if (opType === "perfusion") return "perfusion";
  return "other";
}

/** GET /api/experiment-operations?animalId= */
export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("unauthorized", 401);

  const animalId = req.nextUrl.searchParams.get("animalId")?.trim();
  let ops = getStore().experimentOperations ?? [];

  if (animalId) {
    ops = ops.filter((op) => op.animalId === animalId);
  }

  if (!canViewAllAnimalLifecycle(user.roles)) {
    ops = ops.filter(
      (op) => op.studentUserId === user.id || op.technicianUserId === user.id
    );
  }

  return jsonOk({ operations: ops, statusLabels: OPERATION_STATUS_LABELS });
}

/**
 * POST — 创建实验 Operation
 * - 技术员扫码后自行创建（绑定自己）
 * - 或学生派发时指定 technicianUserId
 */
export async function POST(req: NextRequest) {
  const auth = await requireActiveUser();
  if ("error" in auth) return auth.error;
  const user = auth.user;

  const body = await req.json().catch(() => ({}));
  const animalId = String(body.animalId ?? "").trim();
  const kind = isKind(body.kind)
    ? body.kind
    : body.opType
      ? mapOpTypeToKind(String(body.opType))
      : "other";
  const title = String(body.title ?? "").trim() || "实验操作";
  const assigneeId = String(body.technicianUserId ?? "").trim();
  const taskId = String(body.taskId ?? "").trim();

  if (!animalId) return jsonError("invalid_body", 400);

  const store = getStore();
  const animal = findAnimal(store, animalId);
  if (!animal) return jsonError("not_found", 404);

  let tech = user;
  if (assigneeId && assigneeId !== user.id) {
    // 学生派发：指定技术员
    if (
      !isAnimalClaimantStudent(user.roles) &&
      !canSuperviseAnimalFacility(user.roles) &&
      animal.claimantUserId !== user.id
    ) {
      return jsonError("forbidden", 403);
    }
    if (animal.claimantUserId !== user.id && !canSuperviseAnimalFacility(user.roles)) {
      return jsonError("forbidden", 403);
    }
    const assignee = store.users.find((u) => u.id === assigneeId);
    if (!assignee || !isAnimalExperimentTechnician(assignee.roles)) {
      return jsonError("invalid_assignee", 400);
    }
    tech = assignee;
  } else if (!isAnimalExperimentTechnician(user.roles) && !canSuperviseAnimalFacility(user.roles)) {
    return jsonError("forbidden", 403);
  }

  const task = taskId ? (store.animalOpTasks || []).find(t => t.id === taskId && t.status === "scheduled" && t.assigneeUserId === user.id && t.animalIds.includes(animalId)) : undefined;
  if (taskId && !task) return jsonError("forbidden", 403);
  const block = assertCanCreateOperation(animal, store, Boolean(task));
  if (block) return jsonError(block, 409);

  const now = new Date().toISOString();
  const op: ExperimentOperation = {
    id: uid("exp"),
    animalId,
    status: "open",
    animalTaskId: task?.id,
    dispatchOpType: task?.opType,
    kind,
    title,
    technicianUserId: tech.id,
    technicianName: displayName(tech),
    studentUserId: animal.claimantUserId ?? user.id,
    studentName: animal.claimantName ?? displayName(user),
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  let existing: ExperimentOperation | undefined;
  await mutateStore((s) => {
    const a = findAnimal(s, animalId);
    if (!a) return;
    const assigned = taskId ? (s.animalOpTasks || []).find(t => t.id === taskId && t.status === "scheduled" && t.assigneeUserId === user.id && t.animalIds.includes(animalId)) : undefined;
    if (taskId && !assigned) return;
    if (assigned) existing = (s.experimentOperations || []).find(o => o.animalId === animalId && (o.animalTaskId === assigned.id || (!o.animalTaskId && o.technicianUserId === assigned.assigneeUserId && o.dispatchOpType === assigned.opType && o.createdAt >= assigned.createdAt)));
    if (existing || assertCanCreateOperation(a, s, Boolean(assigned))) return;
    s.experimentOperations = [op, ...(s.experimentOperations ?? [])];
    setRegistrationStatus(a, "in_experiment");
    a.technicianUserId = tech.id;
    a.technicianName = displayName(tech);
    a.lastOpBackfill = false;
    appendLifecycleTrace(s, {
      animalId,
      timestamp: now,
      action: "operation_created",
      userId: user.id,
      userName: user.name,
      details: `${displayName(user)} 派发/创建实验：${title}（${kind}）→ 技术员 ${displayName(tech)}`,
      operationId: op.id,
    });
    pushNotificationToUsers(s, [tech.id], {
      title: "新的实验处理任务",
      titleEn: "New experiment task",
      message: `${displayName(user)} 派发小鼠 ${animalId}，请用小程序扫笼码并上传拍照记录后完成。`,
      messageEn: `${displayName(user)} assigned ${animalId}. Scan cage QR in mini-program and upload photos.`,
      link: `/animals/task-handle?animalId=${animalId}&operationId=${op.id}`,
      kind: "experiment_operation",
      operationId: op.id,
      animalId,
    });
  });

  if (existing) return jsonOk({operation:existing});
  if (!getStore().experimentOperations?.some((x) => x.id === op.id)) {
    return jsonError("create_failed", 500);
  }

  await appendAuditLog({
    userId: user.id,
    userName: user.name,
    action: "create_operation",
    entityType: "experiment_operation",
    entityId: op.id,
    details: `${animalId} · ${title} → ${displayName(tech)}`,
  });

  return jsonOk({ operation: op }, { status: 201 });
}

/**
 * PATCH — action:
 * - tech_submit: 技术员提交结果
 * - student_close: 学生上传 NAS 并闭环
 * - force_close: 主管强制关闭
 */
export async function PATCH(req: NextRequest) {
  const auth = await requireActiveUser();
  if ("error" in auth) return auth.error;
  const user = auth.user;

  const body = await req.json().catch(() => ({}));
  const id = String(body.id ?? "");
  const action = String(body.action ?? "");
  if (!id || !action) return jsonError("invalid_body", 400);

  const now = new Date().toISOString();
  let updated: ExperimentOperation | null = null;
  let notifyStudentId: string | null = null;
  let fail: string | null = null;

  await mutateStore((s) => {
    const idx = (s.experimentOperations ?? []).findIndex((op) => op.id === id);
    if (idx < 0) {
      fail = "not_found";
      return;
    }
    const op = s.experimentOperations![idx];
    const animal = findAnimal(s, op.animalId);
    if (!animal) {
      fail = "not_found";
      return;
    }

    if (action === "tech_submit") {
      if (op.technicianUserId !== user.id && !canSuperviseAnimalFacility(user.roles)) {
        fail = "forbidden";
        return;
      }
      const correctingPerfusion = op.status === "closed" && op.dispatchOpType === "perfusion" && op.requiresNas === false;
      if (op.status !== "open" && op.status !== "tech_submitted" && !correctingPerfusion) {
        fail = "invalid_state";
        return;
      }
      const images = Array.isArray(body.resultImageUrls) ? body.resultImageUrls.filter((u: unknown) => typeof u === "string" && u) : [];
      if (typeof body.dataTransferred !== "boolean" || (body.dataTransferred && !images.length)) { fail = "transfer_photo_required"; return; }
      op.assistantNames = String(body.assistantNames || "").trim().slice(0,500);
      op.dataTransferred = body.dataTransferred;
      if (!correctingPerfusion) op.status = "tech_submitted";
      op.techSubmittedAt = now;
      const isSurgery=op.dispatchOpType==="surgery"||(!op.dispatchOpType&&op.kind==="other"&&(s.animalOpTasks||[]).some(t=>t.status==="scheduled"&&t.opType==="surgery"&&t.assigneeUserId===op.technicianUserId&&t.animalIds.includes(op.animalId)));
      if(isSurgery)animal.surgeryCompletedAt=now;
      const exitsCage = isSurgery || op.dispatchOpType === "perfusion";
      op.requiresNas = !exitsCage && op.dataTransferred === true;
      op.backfill = isBackfillProcessing(op.startedAt || op.createdAt, now);
      animal.lastOpBackfill = op.backfill;
      op.resultNote = String(body.resultNote ?? "").trim();
      op.resultImageUrls = Array.isArray(body.resultImageUrls)
        ? body.resultImageUrls.map((u: unknown) => String(u)).filter(Boolean)
        : body.resultImageUrl
          ? [String(body.resultImageUrl)]
          : op.resultImageUrls;
      op.updatedAt = now;
      if (animal.claimantUserId) { op.studentUserId = animal.claimantUserId; op.studentName = animal.claimantName || op.studentName; }
      notifyStudentId = op.studentUserId;
      appendLifecycleTrace(s, {
        animalId: op.animalId,
        timestamp: now,
        action: "tech_submit",
        userId: user.id,
        userName: user.name,
        details: `${op.backfill ? "【补录】" : ""}${correctingPerfusion ? "技术员修改灌流提交记录" : "技术员提交实验结果"}：${op.resultNote || "—"}`,
        operationId: op.id,
      });
      if (op.dispatchOpType === "perfusion" && !correctingPerfusion) {
        op.status = "closed";
        op.closedAt = now;
        if (op.dispatchOpType === "perfusion") {
          animal.exitedAt = now;
          animal.fastingStartedAt = undefined;
          animal.waterDeprivationStartedAt = undefined;
          animal.cageId = undefined;
          animal.cageLocation = "已退出";
        }
        if (!(s.experimentOperations || []).some(other => other.id !== op.id && other.animalId === op.animalId && (other.status === "open" || other.status === "tech_submitted"))) finalizeRegistrationAfterClose(animal);
        completeScheduledTasksAfterExperimentClose(s, op.animalId, op.dispatchOpType === "perfusion" ? "灌流已完成，已退出笼位" : "手术已完成，无需填写 NAS 路径", now, op.backfill);
      }
    } else if (action === "student_return") {
      if (op.studentUserId !== user.id) { fail = "forbidden"; return; }
      if (op.status !== "tech_submitted") { fail = "invalid_state"; return; }
      const reason = String(body.reason || "").trim().slice(0, 1000);
      if (!reason) { fail = "reason_required"; return; }
      op.status = "open"; op.studentFileSeen = undefined; op.updatedAt = now;
      appendLifecycleTrace(s, {animalId:op.animalId,timestamp:now,action:"student_return",userId:user.id,userName:user.name,details:`学生退回任务：${reason}`,operationId:op.id});
      pushNotificationToUsers(s,[op.technicianUserId],{title:"学生退回任务，请重新提交",titleEn:"Task returned",message:`小鼠 ${op.animalId} 的「${op.title}」被退回：${reason}`,messageEn:"The student returned the task for revision.",link:`/animals/task-handle?animalId=${encodeURIComponent(op.animalId)}&operationId=${encodeURIComponent(op.id)}`,kind:"experiment_operation",operationId:op.id,animalId:op.animalId});
    } else if (action === "student_close") {
      if (op.studentUserId !== user.id && !canSuperviseAnimalFacility(user.roles)) return;
      if (op.status !== "tech_submitted") return;
      const nas = String(op.nasDataPath || body.nasDataPath || "").trim();
      if (op.dataTransferred !== false && op.requiresNas !== false && !nas) return;
      if (op.requiresNas !== false && op.dataTransferred === true && typeof body.studentFileSeen !== "boolean") { fail = "file_confirmation_required"; return; }
      if (op.requiresNas !== false && op.dataTransferred === true && body.studentFileSeen === false) {
        op.studentFileSeen = false;
        op.updatedAt = now;
        pushNotificationToUsers(s, [op.technicianUserId], {
          title: "学生未看到传输文件，请核查", titleEn: "Transferred file not found", message: "学生反馈在文件夹中未看到文件，请核查传输。", messageEn: "The student cannot find the transferred file. Please check the transfer.",
          link: "/animals/lifecycle?animalId=" + op.animalId, kind: "experiment_operation", operationId: op.id, animalId: op.animalId,
        });
        updated = op;
        return;
      }
      op.studentFileSeen = op.requiresNas !== false && op.dataTransferred === true ? true : undefined;
      op.nasDataPath = nas || undefined;
      op.status = "closed";
      op.closedAt = now;
      op.updatedAt = now;
      // Only clear the student's notifications for this operation; other animals stay unread.
      s.notifications = s.notifications.map(n => n.userId === op.studentUserId && n.operationId === op.id && n.kind === "experiment_operation" ? { ...n, read: true, handled: true } : n);
      if (!op.backfill) {
        op.backfill = isBackfillProcessing(op.startedAt || op.createdAt, now);
      }
      animal.lastOpBackfill = op.backfill;
      if (!(s.experimentOperations || []).some(other => other.id !== op.id && other.animalId === op.animalId && (other.status === "open" || other.status === "tech_submitted"))) finalizeRegistrationAfterClose(animal);
      completeScheduledTasksAfterExperimentClose(
        s,
        op.animalId,
        nas ? `实验已闭环，NAS：${nas}` : "实验已闭环",
        now,
        op.backfill
      );
      appendLifecycleTrace(s, {
        animalId: op.animalId,
        timestamp: now,
        action: "student_close",
        userId: user.id,
        userName: user.name,
        details: `${op.backfill ? "【补录】" : ""}${
          animal.deathAt ? "【死亡登记后】" : ""
        }学生完成闭环${nas ? `，NAS：${nas}` : ""}`,
        operationId: op.id,
      });
    } else if (action === "force_close") {
      if (!canSuperviseAnimalFacility(user.roles)) return;
      if (op.status === "closed" || op.status === "force_closed") return;
      op.status = "force_closed";
      op.closedAt = now;
      op.forceClosedBy = user.id;
      op.forceClosedByName = user.name;
      op.forceCloseReason = String(body.reason ?? "").trim() || "主管强制关闭";
      op.updatedAt = now;
      if (!op.backfill) {
        op.backfill = isBackfillProcessing(op.startedAt || op.createdAt, now);
      }
      animal.lastOpBackfill = op.backfill;
      if (!(s.experimentOperations || []).some(other => other.id !== op.id && other.animalId === op.animalId && (other.status === "open" || other.status === "tech_submitted"))) finalizeRegistrationAfterClose(animal);
      completeScheduledTasksAfterExperimentClose(
        s,
        op.animalId,
        op.forceCloseReason || "实验已强制关闭",
        now,
        op.backfill
      );
      appendLifecycleTrace(s, {
        animalId: op.animalId,
        timestamp: now,
        action: "force_close",
        userId: user.id,
        userName: user.name,
        details: `${op.backfill ? "【补录】" : ""}${op.forceCloseReason}`,
        operationId: op.id,
      });
    } else {
      return;
    }

    s.experimentOperations![idx] = op;
    updated = { ...op };
  });

  if (fail === "forbidden") return jsonError("forbidden", 403);
  if (fail === "not_found") return jsonError("not_found", 404);
  if (!updated) return jsonError(fail || "invalid_state", 409);

  if (action === "tech_submit" && notifyStudentId) {
    await mutateStore((s) => {
      const isClosed = (updated as ExperimentOperation).status === "closed";
      const completed = updated as ExperimentOperation;
      const labels: Record<string,string> = {signal_collection:"信号采集",ephys:"光标记",behavior:"行为学",surgery:"手术",perfusion:"灌流",imaging:"成像",optotagging:"光标记",other:"其他操作"};
      const operationName = labels[completed.dispatchOpType || ""] || labels[completed.kind] || completed.title || "实验操作";
      const animalName = s.managedAnimals.find(a=>a.id===completed.animalId)?.displayName || completed.animalId;
      const details = completed.resultNote ? `；结果说明：${completed.resultNote}` : "";
      pushNotificationToUsers(s, [notifyStudentId!], {
        title: isClosed ? `操作已完成：${operationName}` : `已完成${operationName}，请处理数据确认`,
        titleEn: isClosed ? "Operation completed" : "Experiment submitted — upload NAS path",
        message: isClosed ? `小鼠 ${animalName} 的「${operationName}」已完成${details}。结果已同步，无需填写 NAS 路径。` : completed.requiresNas === false || completed.dataTransferred === false ? `小鼠 ${animalName} 的「${operationName}」技术员阶段已完成${details}。请确认结果后完成闭环，无需填写 NAS 路径。` : `小鼠 ${animalName} 的「${operationName}」技术员阶段已完成${details}。请填写 NAS 路径，并反馈是否在文件夹看到传输文件后完成闭环。`,
        messageEn: isClosed ? `Operation completed for ${(updated as ExperimentOperation).animalId}.` : `Technician submitted results for ${(updated as ExperimentOperation).animalId}. Upload NAS path to close.`,
        link: `/animals/lifecycle?animalId=${(updated as ExperimentOperation).animalId}`,
        kind: "experiment_operation",
        operationId: (updated as ExperimentOperation).id,
        animalId: (updated as ExperimentOperation).animalId,
      });
    });
  }

  await appendAuditLog({
    userId: user.id,
    userName: user.name,
    action: `operation_${action}`,
    entityType: "experiment_operation",
    entityId: id,
    details: `${(updated as ExperimentOperation).animalId} · ${action}`,
  });

  return jsonOk({ operation: updated });
}
