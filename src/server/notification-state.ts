import { AppNotification } from "@/types";
import { DbStore } from "@/server/store";

/** Derive task badges from the recipient's remaining work, including old notices. */
export function notificationState(n: AppNotification, store: DbStore): AppNotification {
  // Older dispatch links omitted the task ID, so a technician could open another task for the same mouse.
  if (n.animalTaskId && (n.link?.includes("/animals/task-handle") || (n.kind === "animal_task" && n.link?.includes("/animals/lifecycle"))) && n.link && !/[?&]taskId=/.test(n.link)) {
    n = { ...n, link: `${n.link}${n.link.includes("?") ? "&" : "?"}taskId=${encodeURIComponent(n.animalTaskId)}` };
  }
  const task = n.animalTaskId ? store.animalOpTasks?.find(t => t.id === n.animalTaskId) : undefined;
  const op = n.operationId ? store.experimentOperations?.find(o => o.id === n.operationId) : undefined;
  let pending: boolean | undefined;
  const operationPending = (o: NonNullable<typeof op>) => {
    if (o.status === "closed" || o.status === "force_closed") return false;
    // Result receipts belong to the student; dispatch notices belong to the technician.
    if (n.link?.includes("task-handle")) return o.status === "open";
    if (o.studentUserId === n.userId) return o.status === "tech_submitted";
    return o.status === "open" || o.studentFileSeen === false;
  };
  // 学生收到的是完成回执：闭环完成不代表学生已经读过通知。
  if (n.kind === "experiment_operation" && op && op.studentUserId === n.userId && op.status === "closed") return n;
  if (n.kind === "experiment_operation" && op) pending = operationPending(op);
  else if (task && n.kind !== "animal_task_receipt") {
    pending = task.status === "scheduled";
    if (pending && n.kind === "experiment_operation") {
      const operations = task.animalIds.map(id => (store.experimentOperations ?? []).find(o =>
        o.animalId === id && (o.animalTaskId === task.id || (!o.animalTaskId && o.technicianUserId === task.assigneeUserId && o.dispatchOpType === task.opType && o.createdAt === task.createdAt))));
      // Do not clear a batch while even one animal is still waiting for submission.
      if (operations.every(Boolean)) pending = operations.some(o => operationPending(o!));
    }
  } else if (n.kind === "booking_pending") {
    const booking = store.bookings.find(b => b.id === n.bookingId);
    if (booking) pending = booking.status === "pending";
  }
  return pending === undefined ? n : { ...n, read: !pending, handled: !pending };
}
