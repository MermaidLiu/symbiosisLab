import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { getCurrentUser, jsonError, jsonOk } from "@/server/auth";
import { mutateStore, uid } from "@/server/store";

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return jsonError("unauthorized", 401);
  if (!user.roles.includes("super_admin")) return jsonError("admin_required", 403);
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
  try {
    if (!origin || req.headers.get("sec-fetch-site") === "cross-site") return jsonError("origin_rejected", 403);
    const parsed = new URL(origin);
    const publicOrigins = new Set(["https://www.dailab.online", "https://dailab.online"]);
    const forwardedHosts = (host || "").split(",").map(value => value.trim().toLowerCase());
    if (!publicOrigins.has(parsed.origin) && !forwardedHosts.includes(parsed.host.toLowerCase())) return jsonError("origin_rejected", 403);
  } catch { return jsonError("origin_rejected", 403); }
  const body = await req.json().catch(() => ({}));
  if (body.confirmation !== "清空全部小鼠数据") return jsonError("confirmation_required", 400);
  try {
    const result = await mutateStore(s => {
      const dir = path.join(process.cwd(), "data", "animal-cleanup-backups");
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = `animal-cleanup-${stamp}-${randomUUID()}.json`;
      fs.writeFileSync(path.join(dir, filename), JSON.stringify(s, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
      const count = s.managedAnimals.length;
      const applicationIds = new Set(s.applications.map(a => a.id));
      s.notifications = s.notifications.filter(n => !n.animalId && !n.animalTaskId && !n.operationId && !(n.applicationId && applicationIds.has(n.applicationId)) && !["animal_task", "animal_task_receipt", "animal_death", "experiment_operation"].includes(n.kind || ""));
      s.managedAnimals = []; s.animals = []; s.animalOpTasks = []; s.experimentOperations = [];
      s.animalLifecycleTraces = []; s.animalDayActivities = []; s.retiredAnimalIds = []; s.applications = [];
      s.animalDataClearedAt = new Date().toISOString();
      s.cages = s.cages.map(c => ({ ...c, occupied: 0, status: "vacant" as const }));
      s.logs = [{ id: uid("log"), userId: user.id, userName: user.name, action: "clear_animal_data", entityType: "animal", details: `清理全部小鼠及相关记录（${count} 只）；备份 ${filename}`, timestamp: new Date().toISOString() }, ...s.logs];
      return { count, backup: filename };
    });
    return jsonOk(result);
  } catch { return jsonError("cleanup_or_backup_failed", 500); }
}
