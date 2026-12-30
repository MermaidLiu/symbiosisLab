import { DbStore } from "@/server/store";
import { openOperationForAnimal, isExperimentActiveForAnimal, operationBelongsToTask } from "@/server/animal-lifecycle";
import { ManagedAnimal } from "@/types/animal-management";
import { AnimalOpTask } from "@/types/animal-ops";

const OP_TYPE_LABEL: Record<string, string> = {
  fasting: "禁食",
  water_deprivation: "禁水",
  stop_fasting: "停止禁食",
  stop_water_deprivation: "停止禁水",
  signal_collection: "数据采集",
  ephys: "光标记",
  behavior: "行为学",
  euthanasia: "处死",
  perfusion: "灌流",
  surgery: "手术",
  sectioning: "切片",
  other: "其他实验",
};

/** 小鼠上最新一条仍有效的派发任务（scheduled） */
export function activeScheduledTaskForAnimal(
  store: DbStore,
  animalId: string
): AnimalOpTask | undefined {
  const list = store.animalOpTasks ?? [];
  return list.find((t) => {
    if (t.status !== "scheduled" || !t.animalIds.includes(animalId)) return false;
    const op = (store.experimentOperations || []).find(o => o.animalId === animalId && operationBelongsToTask(store, o, t));
    return !op || (op.status !== "closed" && op.status !== "force_closed");
  });
}

/**
 * 为列表补充「派发给谁 / 当前进度 / 可否撤销」。
 * 仅用于 API 响应，勿写回持久化语义字段。
 */
export function withDispatchListFields(
  animal: ManagedAnimal,
  store: DbStore,
  viewerUserId?: string
): ManagedAnimal {
  const op = openOperationForAnimal(store, animal.id);
  const task = activeScheduledTaskForAnimal(store, animal.id);
  const experimentActive = isExperimentActiveForAnimal(store, animal.id);

  // 禁食、禁水、处死等并不一定会创建实验闭环；列表仍应展示正在派发的任务。
  const assigneeName = task?.assigneeName || (experimentActive
    ? op?.technicianName || animal.technicianName || undefined
    : undefined);

  let progress = "";
  if (op?.status === "open") {
    const opLabel = task ? OP_TYPE_LABEL[task.opType] || task.opType : op.title || "实验";
    progress = `待技术员处理（${opLabel}）`;
  } else if (op?.status === "tech_submitted") {
    progress = op.requiresNas === false || op.dataTransferred === false ? "待学生确认闭环" : "待学生 NAS 闭环";
  } else if (task) {
    const opLabel = OP_TYPE_LABEL[task.opType] || task.opType;
    progress = `待技术员处理（${opLabel}）`;
  } else if (experimentActive) {
    progress = "实验中";
  }

  const canCancel =
    Boolean(viewerUserId) &&
    Boolean(task) &&
    task!.status === "scheduled" &&
    task!.createdByUserId === viewerUserId &&
    (!op || op.status === "open");

  return {
    ...animal,
    dispatchAssigneeName: assigneeName,
    dispatchProgress: progress || undefined,
    canCancelDispatch: canCancel,
    activeDispatchTaskId: canCancel ? task!.id : task?.id,
  };
}
