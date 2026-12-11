import { Role, User } from "@/types";
import { DbStore, uid } from "@/server/store";
import {
  canManageAnimals,
  canReceiveAnimalOps,
  canProcessVeterinary,
  canSuperviseInstruments,
} from "@/lib/roles";

/** 笼位变动仅通知所属学生和指定动物管理员。 */
export function cageChangeRecipientIds(store: DbStore, ownerId?: string): string[] {
  return store.users.filter(user => {
    const isFacilityContact = ["徐子翔", "许子翔"].includes(user.name.trim()) && canReceiveAnimalOps(user.roles);
    const isStudentOwner = user.id === ownerId && !canReceiveAnimalOps(user.roles);
    return isFacilityContact || isStudentOwner;
  }).map(user => user.id);
}

/** Unique recipient user ids for a pending approval / resource notice */
export function approverRecipientIds(
  store: DbStore,
  opts: {
    contactUserId?: string;
    resourceType?: "instrument" | "animal" | "custody" | "application" | "veterinary";
  }
): string[] {
  const ids = new Set<string>();
  if (opts.contactUserId) ids.add(opts.contactUserId);

  for (const u of store.users) {
    if (u.roles.includes("super_admin")) {
      ids.add(u.id);
      continue;
    }
    // Instruments: only the designated manager + instrument super admins — never all managers
    if (opts.resourceType === "instrument" && canSuperviseInstruments(u.roles)) {
      ids.add(u.id);
    }
    if (
      (opts.resourceType === "animal" || opts.resourceType === "custody") &&
      canManageAnimals(u.roles)
    ) {
      ids.add(u.id);
    }
    if (opts.resourceType === "application" && canManageAnimals(u.roles)) {
      ids.add(u.id);
    }
    if (opts.resourceType === "veterinary" && canProcessVeterinary(u.roles)) {
      ids.add(u.id);
    }
  }

  return [...ids];
}

export function pushNotificationToUsers(
  store: DbStore,
  userIds: string[],
  payload: {
    title: string;
    titleEn: string;
    message: string;
    messageEn: string;
    link?: string;
    kind?:
      | "info"
      | "booking_pending"
      | "booking_status"
      | "application_status"
      | "application_pending"
      | "animal_death"
      | "experiment_operation";
    bookingId?: string;
    applicationId?: string;
    operationId?: string;
    animalId?: string;
  },
  excludeUserId?: string
): void {
  const now = new Date().toISOString();
  for (const userId of userIds) {
    if (excludeUserId && userId === excludeUserId) continue;
    store.notifications.unshift({
      id: uid("ntf"),
      userId,
      title: payload.title,
      titleEn: payload.titleEn,
      message: payload.message,
      messageEn: payload.messageEn,
      read: false,
      link: payload.link,
      kind: payload.kind ?? "info",
      bookingId: payload.bookingId,
      applicationId: payload.applicationId,
      handled: false,
      createdAt: now,
      operationId: payload.operationId,
      animalId: payload.animalId,
    });
  }
}

export function userHasRole(user: User, role: Role): boolean {
  return user.roles.includes(role) || user.roles.includes("super_admin");
}
