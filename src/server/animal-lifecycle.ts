import type { AnimalOpTask } from "@/types/animal-ops";
import { DbStore, uid } from "@/server/store";
import { isBackfillProcessing } from "@/lib/animals/experiment-lock";
import { ManagedAnimal } from "@/types/animal-management";
import {
  AnimalLifecycleTraceEvent,
  AnimalRegistrationStatus,
  ExperimentKind,
  ExperimentOperation,
  ExperimentOperationStatus,
} from "@/types/animal-lifecycle";

const ANIMAL_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

export function isPermanentAnimalId(id: string): boolean {
  return ANIMAL_ID_RE.test(id);
}

/** 生成永久 Animal ID：M + YYYYMMDD + 4 位序号 */
export function generateAnimalId(store: DbStore): string {
  const d = new Date();
  const prefix = `M${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const retired = new Set(store.retiredAnimalIds ?? []);
  let seq = 1;
  while (seq < 10000) {
    const candidate = `${prefix}${String(seq).padStart(4, "0")}`;
    const taken =
      store.managedAnimals.some((a) => a.id === candidate) || retired.has(candidate);
    if (!taken) return candidate;
    seq++;
  }
  throw new Error("animal_id_exhausted");
}

export function findAnimal(store: DbStore, animalId: string): ManagedAnimal | undefined {
  return store.managedAnimals.find((a) => a.id === animalId);
}

export function openOperationForAnimal(
  store: DbStore,
  animalId: string
): ExperimentOperation | undefined {
  return (store.experimentOperations ?? []).find(
    (op) =>
      op.animalId === animalId &&
      (op.status === "open" || op.status === "tech_submitted")
  );
}

/** Match legacy operations conservatively to the latest eligible dispatch. */
export function operationBelongsToTask(store: DbStore, op: ExperimentOperation, task: AnimalOpTask): boolean {
  if (!task.animalIds.includes(op.animalId)) return false;
  if (op.animalTaskId) return op.animalTaskId === task.id;
  if (op.technicianUserId !== task.assigneeUserId || op.dispatchOpType !== task.opType || op.createdAt < task.createdAt) return false;
  const candidates = (store.animalOpTasks || []).filter(t => t.animalIds.includes(op.animalId) && t.assigneeUserId === op.technicianUserId && t.opType === op.dispatchOpType && t.createdAt <= op.createdAt);
  candidates.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  return candidates[0]?.id === task.id;
}

export function appendLifecycleTrace(
  store: DbStore,
  evt: Omit<AnimalLifecycleTraceEvent, "id">
): AnimalLifecycleTraceEvent {
  const row: AnimalLifecycleTraceEvent = { id: uid("alt"), ...evt };
  store.animalLifecycleTraces = [row, ...(store.animalLifecycleTraces ?? [])];
  return row;
}

export function setRegistrationStatus(
  animal: ManagedAnimal,
  status: AnimalRegistrationStatus
): void {
  animal.registrationStatus = status;
  if (status === "in_experiment") {
    animal.animalLock = true;
  } else if (status === "awaiting_experiment" || status === "deceased") {
    animal.animalLock = false;
  }
}

/** 实验闭环结束后：若已登记死亡则进入 deceased，否则回到待实验 */
export function finalizeRegistrationAfterClose(animal: ManagedAnimal): void {
  const dead =
    Boolean(animal.deathAt) ||
    animal.recordingStatus === "dead" ||
    animal.status === "deceased";
  if (dead) {
    animal.status = "deceased";
    animal.recordingStatus = "dead";
    animal.lifecycleStatus = "euthanasia";
    setRegistrationStatus(animal, "deceased");
  } else {
    setRegistrationStatus(animal, "awaiting_experiment");
  }
  animal.technicianUserId = undefined;
  animal.technicianName = undefined;
}

/** 该鼠是否仍有进行中的实验（未闭环） */
export function isExperimentActiveForAnimal(store: DbStore, animalId: string): boolean {
  if (openOperationForAnimal(store, animalId)) return true;
  const animal = findAnimal(store, animalId);
  if (!animal) return false;
  return Boolean(animal.animalLock) || animal.registrationStatus === "in_experiment";
}

/**
 * 学生 NAS 闭环 / 强制关闭后：若派发任务内所有小鼠均已结束，则标记任务 done。
 */
export function completeScheduledTasksAfterExperimentClose(
  store: DbStore,
  animalId: string,
  receiptNote: string,
  now: string,
  backfill?: boolean
): void {
  for (const task of store.animalOpTasks ?? []) {
    if (task.status !== "scheduled") continue;
    if (!["signal_collection", "ephys", "behavior", "surgery", "perfusion", "other"].includes(task.opType)) continue;
    if (!task.animalIds.includes(animalId)) continue;
    // 普通“其他”任务不一定有实验记录；不能因为小鼠没有实验锁就把任务误标完成。
    const allDone = task.animalIds.every((id) => {
      const matching = (store.experimentOperations || []).filter(op => op.animalId === id && (op.animalTaskId === task.id || (!op.animalTaskId && op.technicianUserId === task.assigneeUserId && op.dispatchOpType === task.opType && op.createdAt >= task.createdAt)));
      return matching.length > 0 && matching.every(op => op.status === "closed" || op.status === "force_closed");
    });
    if (!allDone) continue;
    task.status = "done";
    task.completedAt = now;
    task.receiptNote = receiptNote;
    advanceAnimalTask(store, task, now);
    if (backfill !== undefined) {
      task.backfill = backfill;
    } else {
      task.backfill = isBackfillProcessing(task.startTime || task.createdAt, now);
    }
  }
}

/** 修复已闭环但仍显示「已派发」的陈旧数据（列表刷新时调用） */
export function reconcileDispatchStateForAnimal(store: DbStore, animalId: string): void {
  if (openOperationForAnimal(store, animalId)) return;
  const animal = findAnimal(store, animalId);
  if (!animal) return;
  // A stale lock is safe to clear only when a recorded operation has actually ended.
  if (!(store.experimentOperations || []).some(op => op.animalId === animalId && (op.status === "closed" || op.status === "force_closed"))) return;

  if (animal.technicianUserId || animal.technicianName) {
    animal.technicianUserId = undefined;
    animal.technicianName = undefined;
  }
  if (animal.registrationStatus === "in_experiment") {
    setRegistrationStatus(animal, "awaiting_experiment");
  }
  animal.animalLock = false;

  const now = new Date().toISOString();
  completeScheduledTasksAfterExperimentClose(
    store,
    animalId,
    "实验已闭环（状态同步）",
    now
  );
}

export function assertCanCreateOperation(animal: ManagedAnimal, store: DbStore, allowConcurrent = false): string | null {
  if (animal.exitedAt) return "animal_exited";
  if (animal.registrationStatus === "deceased" || animal.status === "deceased") {
    return "animal_deceased";
  }
  if (!allowConcurrent && (animal.animalLock || openOperationForAnimal(store, animal.id))) {
    return "animal_locked";
  }
  const rs = animal.registrationStatus;
  if (!allowConcurrent && rs === "in_experiment") return "animal_locked";
  if (rs && rs !== "awaiting_experiment" && !(allowConcurrent && rs === "in_experiment")) return "not_ready_for_experiment";
  if (!animal.claimantUserId) return "no_claimant";
  return null;
}

export function normalizeLegacyRegistration(animal: ManagedAnimal): void {
  if (animal.registrationStatus) {
    // 已建档但缺植入时间：用录入时间补齐
    if (
      !animal.qrCode && !animal.implantAt &&
      animal.registeredAt &&
      (animal.registrationStatus === "awaiting_experiment" ||
        animal.registrationStatus === "in_experiment")
    ) {
      animal.implantAt = animal.registeredAt;
    }
    return;
  }
  if (animal.status === "deceased") {
    animal.registrationStatus = "deceased";
    return;
  }
  if (animal.animalLock) {
    animal.registrationStatus = "in_experiment";
    return;
  }
  if (animal.claimantUserId && animal.registeredAt) {
    animal.registrationStatus = "awaiting_experiment";
    if (!animal.qrCode && !animal.implantAt) animal.implantAt = animal.registeredAt;
    return;
  }
  if (animal.claimantUserId && animal.surgeryCompletedAt) {
    animal.registrationStatus = "awaiting_register";
    return;
  }
  if (animal.claimantUserId) {
    animal.registrationStatus = "blank_claimed";
    return;
  }
  if (animal.purpose === "blank" || !animal.claimantUserId) {
    animal.registrationStatus = "blank_available";
  }
}

export const REGISTRATION_LABELS: Record<AnimalRegistrationStatus, string> = {
  blank_available: "空白鼠待认领",
  blank_claimed: "已认领待手术",
  awaiting_register: "待扫码建档",
  awaiting_experiment: "待实验",
  in_experiment: "实验中",
  deceased: "已结束",
};

export const OPERATION_STATUS_LABELS: Record<ExperimentOperationStatus, string> = {
  open: "进行中",
  tech_submitted: "待学生闭环",
  closed: "已闭环",
  force_closed: "主管强制关闭",
};

export const EXPERIMENT_KIND_LABELS: Record<ExperimentKind, string> = {
  signal_collection: "信号采集",
  ephys: "光标记",
  behavior: "行为学",
  optotagging: "Optotagging",
  surgery: "手术",
  perfusion: "灌流取材",
  imaging: "成像",
  other: "其他",
};

/** Activate a single successor atomically; retries never dispatch twice. */
export function animalTasksWithWaiting(tasks: AnimalOpTask[]): AnimalOpTask[] {
  const waiting: AnimalOpTask[] = [];
  for (const task of tasks) {
    if (task.status !== "scheduled" || task.nextTaskId) continue;
    let previousName = task.assigneeName;
    for (const [index, step] of (task.remainingSteps || []).entries()) {
      waiting.push({...task, ...step, id: `${task.id}:waiting:${index}`, isWaiting:true, waitingForName:previousName, remainingSteps:[], nextTaskId:undefined, completedAt:undefined, receiptNote:undefined});
      previousName=step.assigneeName;
    }
  }
  return [...tasks, ...waiting];
}

export function advanceAnimalTask(store: DbStore, task: AnimalOpTask, now: string): void {
  if (task.status !== "done" || task.nextTaskId || !task.remainingSteps?.length) return;
  const [step, ...remainingSteps] = task.remainingSteps;
  const duration = Math.max(60000, new Date(task.endTime).getTime() - new Date(task.startTime).getTime());
  const next: AnimalOpTask = { ...task, ...step, id: uid("aot"), remainingSteps, nextTaskId: undefined,
    status: "scheduled", startTime: now, endTime: new Date(new Date(now).getTime() + duration).toISOString(),
    createdAt: now, completedAt: undefined, receiptNote: undefined, resultImageUrls: [], backfill: undefined,
    plannedAssistantNames: task.plannedAssistantNames || task.assistantNames, assistantNames: undefined };
  task.nextTaskId = next.id;
  store.animalOpTasks.unshift(next);
  let firstOperationId: string | undefined;
  if (["signal_collection", "ephys", "behavior", "surgery", "perfusion", "other"].includes(next.opType)) {
    for (const id of next.animalIds) {
      const animal = findAnimal(store, id);
      if (!animal || assertCanCreateOperation(animal, store, true)) continue;
      const operation: ExperimentOperation = { id: uid("exp"), animalId: id, status: "open",
        dispatchOpType:next.opType, animalTaskId:next.id, kind: next.opType === "behavior" ? "behavior" : ["signal_collection","ephys"].includes(next.opType) ? "ephys" : "other", title: next.note || next.opType,
        technicianUserId: next.assigneeUserId, technicianName: next.assigneeName,
        studentUserId: animal.claimantUserId || next.createdByUserId, studentName: animal.claimantName || next.createdByName,
        startedAt: now, createdAt: now, updatedAt: now };
      store.experimentOperations.unshift(operation);
      if (id === next.animalIds[0]) firstOperationId = operation.id;
      setRegistrationStatus(animal, "in_experiment");
      animal.technicianUserId = next.assigneeUserId;
      animal.technicianName = next.assigneeName;
    }
  }
  store.notifications.unshift({ id: uid("ntf"), userId: next.assigneeUserId, title: "上一操作已完成，轮到你处理",
    titleEn: "Previous step completed — your task is ready", message: next.assigneeName + "：请处理下一步操作" + (next.plannedAssistantNames || next.assistantNames ? `；计划协助人：${next.plannedAssistantNames || next.assistantNames}` : ""),
    messageEn: "Your next animal operation is ready", read: false, handled: false, kind: "animal_task",
    animalTaskId: next.id, animalId: next.animalIds[0], link: ["signal_collection","ephys","behavior","surgery","perfusion","other"].includes(next.opType) ? "/animals/task-handle?animalId=" + encodeURIComponent(next.animalIds[0]) + "&taskId=" + encodeURIComponent(next.id) + (firstOperationId ? "&operationId=" + encodeURIComponent(firstOperationId) : "") : "/animals/lifecycle?animalId=" + encodeURIComponent(next.animalIds[0]) + "&taskId=" + encodeURIComponent(next.id), createdAt: now });
}
