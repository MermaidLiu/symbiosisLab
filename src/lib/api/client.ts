import {
  User,
  Instrument,
  Animal,
  Booking,
  AuditLog,
  AppNotification,
  Role,
  BookingStatus,
} from "@/types";
import {
  ManagedAnimal,
  Cage,
  OperationApplication,
  ApplicationType,
} from "@/types/animal-management";

export type PublicUser = Omit<User, "password">;

export interface BootstrapData {
  user: PublicUser;
  users: PublicUser[];
  instruments: Instrument[];
  animals: Animal[];
  bookings: Booking[];
  logs: AuditLog[];
  notifications: AppNotification[];
  managedAnimals: ManagedAnimal[];
  cages: Cage[];
  applications: OperationApplication[];
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = (data as { error?: string }).error ?? `http_${res.status}`;
    throw Object.assign(new Error(error), { status: res.status, code: error });
  }
  return data as T;
}

export const api = {
  bootstrap: () => request<BootstrapData>("/api/bootstrap"),

  me: () => request<{ user: PublicUser }>("/api/auth"),

  login: (email: string, password: string) =>
    request<{ user: PublicUser }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "login", email, password }),
    }),

  sendSms: (phone: string) =>
    request<{ ok: boolean; mockCode?: string }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "send_sms", phone }),
    }),

  phoneLogin: (phone: string, code: string) =>
    request<{ user: PublicUser; token?: string }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "phone_login", phone, code }),
    }),

  submitRealname: (data: {
    name: string;
    department: string;
    employeeId: string;
    personType: string;
    school?: string;
    email?: string;
    contactExtra?: string;
    phone?: string;
    appliedRole: "student" | "technician" | "supervisor";
  }) =>
    request<{ user: PublicUser }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "submit_realname", ...data }),
    }),

  staffReviewList: () =>
    request<{ pending: PublicUser[]; users: PublicUser[] }>("/api/staff-review"),

  staffReviewAction: (data: {
    userId: string;
    action: "approve" | "reject" | "disable" | "enable";
    reason?: string;
  }) =>
    request<{ user: PublicUser; pending: PublicUser[] }>("/api/staff-review", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  register: (data: {
    email: string;
    password: string;
    name: string;
    phone?: string;
    department?: string;
    roles: Role[];
  }) =>
    request<{ user: PublicUser }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "register", ...data }),
    }),

  logout: () =>
    request<{ ok: boolean }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "logout" }),
    }),

  updateProfile: (data: {
    nickname?: string;
    name?: string;
    email?: string;
    school?: string;
    department?: string;
    employeeId?: string;
    personType?: string;
    contactExtra?: string;
    phone?: string;
  }) =>
    request<{ user: PublicUser; warning?: string }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "update_profile", ...data }),
    }),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>("/api/auth", {
      method: "POST",
      body: JSON.stringify({ action: "change_password", currentPassword, newPassword }),
    }),

  users: () => request<{ users: PublicUser[] }>("/api/users"),

  researchGroupRoster: () =>
    request<{ roster: import("@/types").ResearchGroupRosterEntry[] }>("/api/research-group-roster"),

  upsertResearchGroupRoster: (data: {
    id?: string;
    name: string;
    phone: string;
    groupName?: string;
    note?: string;
  }) =>
    request<{
      entry: import("@/types").ResearchGroupRosterEntry;
      roster: import("@/types").ResearchGroupRosterEntry[];
    }>("/api/research-group-roster", {
      method: "POST",
      body: JSON.stringify({ action: "upsert", ...data }),
    }),

  deleteResearchGroupRoster: (id: string) =>
    request<{ roster: import("@/types").ResearchGroupRosterEntry[] }>("/api/research-group-roster", {
      method: "POST",
      body: JSON.stringify({ action: "delete", id }),
    }),

  bulkUpsertResearchGroupRoster: (
    entries: { name: string; phone: string; groupName?: string; note?: string }[]
  ) =>
    request<{
      roster: import("@/types").ResearchGroupRosterEntry[];
      added: number;
      updated: number;
      skipped: number;
    }>("/api/research-group-roster", {
      method: "POST",
      body: JSON.stringify({ action: "bulk_upsert", entries }),
    }),

  updateUserRoles: (userId: string, roles: Role[]) =>
    request<{ users: PublicUser[] }>("/api/users", {
      method: "PATCH",
      body: JSON.stringify({ action: "roles", userId, roles }),
    }),

  updateUser: (data: {
    userId: string;
    name?: string;
    email?: string;
    phone?: string;
    department?: string;
    employeeId?: string;
    password?: string;
    roles?: Role[];
    accountStatus?: string;
  }) =>
    request<{ user: PublicUser; users: PublicUser[] }>("/api/users", {
      method: "PATCH",
      body: JSON.stringify({ action: "update", ...data }),
    }),

  deleteUser: (userId: string) =>
    request<{ users: PublicUser[] }>("/api/users", {
      method: "DELETE",
      body: JSON.stringify({ userId }),
    }),

  instruments: () => request<{ instruments: Instrument[] }>("/api/instruments"),

  createInstrument: (data: Omit<Instrument, "id" | "createdAt" | "updatedAt">) =>
    request<{ instrument: Instrument }>("/api/instruments", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  updateInstrument: (id: string, data: Partial<Instrument>) =>
    request<{ instrument: Instrument }>(`/api/instruments/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),

  deleteInstrument: (id: string) =>
    request<{ ok: boolean }>(`/api/instruments/${id}`, { method: "DELETE" }),

  importInstruments: (csv: string) =>
    request<{ created: number; errors: string[]; instruments: Instrument[] }>(
      "/api/instruments/import",
      { method: "POST", body: JSON.stringify({ csv }) }
    ),

  uploadInstrumentImage: async (id: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`/api/instruments/${encodeURIComponent(id)}/image`, {
      method: "POST",
      body: form,
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = (data as { error?: string }).error ?? `http_${res.status}`;
      throw Object.assign(new Error(error), { status: res.status, code: error });
    }
    return data as { instrument: Instrument };
  },

  setInstrumentTraining: (instrumentId: string, userId: string, action: "grant" | "revoke" = "grant") =>
    request<{ user: PublicUser }>(`/api/instruments/${encodeURIComponent(instrumentId)}/training`, {
      method: "POST",
      body: JSON.stringify({ userId, action }),
    }),

  animals: () => request<{ animals: Animal[] }>("/api/animals"),

  createAnimal: (data: Omit<Animal, "id" | "createdAt" | "updatedAt">) =>
    request<{ animal: Animal }>("/api/animals", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  updateAnimal: (id: string, data: Partial<Animal>) =>
    request<{ animal: Animal }>(`/api/animals/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),

  deleteAnimal: (id: string) =>
    request<{ ok: boolean }>(`/api/animals/${id}`, { method: "DELETE" }),

  bookings: () => request<{ bookings: Booking[] }>("/api/bookings"),

  createBooking: (data: Omit<Booking, "id" | "createdAt" | "status">) =>
    request<{ booking: Booking }>("/api/bookings", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  updateBookingStatus: (id: string, status: BookingStatus) =>
    request<{ booking: Booking; bookings: Booking[] }>("/api/bookings", {
      method: "PATCH",
      body: JSON.stringify({ id, status }),
    }),

  logs: () => request<{ logs: AuditLog[] }>("/api/logs"),

  notifications: () => request<{ notifications: AppNotification[] }>("/api/notifications"),

  handleNotification: (id: string, action: "open" | "approve" | "reject" | "read" | "acknowledge") =>
    request<{ notifications: AppNotification[]; bookings?: Booking[] }>("/api/notifications", {
      method: "PATCH",
      body: JSON.stringify({ id, action }),
    }),

  markAllNotificationsRead: () =>
    request<{ notifications: AppNotification[] }>("/api/notifications", {
      method: "PATCH",
      body: JSON.stringify({ action: "mark_all_read" }),
    }),

  managedAnimals: () => request<{ managedAnimals: ManagedAnimal[] }>("/api/managed-animals"),

  facilityBoard: () =>
    request<{
      cages: Cage[];
      managedAnimals: ManagedAnimal[];
      cells: import("@/types/animal-management").FacilityCageCell[];
      activities: import("@/types/animal-management").AnimalDayActivity[];
      staff: PublicUser[];
    }>("/api/facility-board"),

  updateManagedAnimal: (id: string, data: Partial<ManagedAnimal> & Record<string, unknown>) =>
    request<{
      animal: ManagedAnimal;
      managedAnimals: ManagedAnimal[];
      cells: import("@/types/animal-management").FacilityCageCell[];
      activities: import("@/types/animal-management").AnimalDayActivity[];
    }>(`/api/managed-animals/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),

  batchUploadManagedAnimals: (payload: { csv?: string; rows?: Record<string, string>[] }) =>
    request<{
      created: number;
      errors: string[];
      managedAnimals: ManagedAnimal[];
      cells: import("@/types/animal-management").FacilityCageCell[];
      activities: import("@/types/animal-management").AnimalDayActivity[];
    }>("/api/managed-animals/batch", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createManagedAnimal: (data: Partial<ManagedAnimal> & { id: string; gender: "male" | "female"; strain: string; cageLocation: string; birthDate: string }) =>
    request<{ animal: ManagedAnimal; managedAnimals: ManagedAnimal[] }>("/api/managed-animals", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  deleteManagedAnimal: (id: string) =>
    request<{ managedAnimals: ManagedAnimal[] }>(`/api/managed-animals?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  cages: () => request<{ cages: Cage[] }>("/api/cages"),

  createCage: (data: {
    number: string;
    rack?: string;
    strain?: string;
    cageType?: string;
    capacity?: number;
    id?: string;
  }) =>
    request<{
      cage: Cage;
      cages: Cage[];
      cells: import("@/types/animal-management").FacilityCageCell[];
    }>("/api/cages", {
      method: "POST",
      body: JSON.stringify(data),
    }),

  applications: () => request<{ applications: OperationApplication[] }>("/api/applications"),

  createApplication: (data: {
    type: ApplicationType;
    description: string;
    pi?: string;
    animalIds?: string[];
    vetInstructions?: string;
  }) =>
    request<{ application: OperationApplication; applications: OperationApplication[] }>(
      "/api/applications",
      { method: "POST", body: JSON.stringify(data) }
    ),

  reviewApplication: (id: string, action: "approve" | "reject" | "receive", feedback?: string) =>
    request<{ application: OperationApplication; applications: OperationApplication[] }>(
      "/api/applications",
      { method: "PATCH", body: JSON.stringify({ id, action, feedback }) }
    ),

  animalOpTasks: (opts?: { mine?: boolean; createdByMe?: boolean; assigneeId?: string }) => {
    const q = new URLSearchParams();
    if (opts?.mine) q.set("mine", "1");
    if (opts?.createdByMe) q.set("createdByMe", "1");
    if (opts?.assigneeId) q.set("assigneeId", opts.assigneeId);
    const qs = q.toString();
    return request<{ tasks: import("@/types/animal-ops").AnimalOpTask[] }>(
      `/api/animal-op-tasks${qs ? `?${qs}` : ""}`
    );
  },

  createAnimalOpTask: (data: {
    nasDataPath?: string;
    assistantNames?: string;
    steps?: { opType: import("@/types/animal-ops").AnimalOpType; assigneeUserId: string }[];
    animalIds: string[];
    opType: import("@/types/animal-ops").AnimalOpType;
    note?: string;
    assigneeUserId: string;
    necessary: boolean;
    urgent: boolean;
    startTime: string;
    endTime: string;
  }) =>
    request<{ task: import("@/types/animal-ops").AnimalOpTask; tasks: import("@/types/animal-ops").AnimalOpTask[] }>(
      "/api/animal-op-tasks",
      { method: "POST", body: JSON.stringify(data) }
    ),

  updateAnimalOpTask: (data: {
    resultImageUrls?: string[];
    id: string;
    startTime?: string;
    endTime?: string;
    status?: import("@/types/animal-ops").AnimalOpTaskStatus;
    note?: string;
    sortOrder?: number;
    assistantNames?: string;
    receiptNote?: string;
  }) =>
    request<{ task: import("@/types/animal-ops").AnimalOpTask; tasks: import("@/types/animal-ops").AnimalOpTask[] }>(
      "/api/animal-op-tasks",
      { method: "PATCH", body: JSON.stringify(data) }
    ),

  studentCancelDispatch: (data: { id?: string; animalId?: string }) =>
    request<{
      task: import("@/types/animal-ops").AnimalOpTask;
      tasks: import("@/types/animal-ops").AnimalOpTask[];
      managedAnimals: import("@/types/animal-management").ManagedAnimal[];
    }>("/api/animal-op-tasks", {
      method: "PATCH",
      body: JSON.stringify({ action: "student_cancel", ...data }),
    }),

  forceHandleAnimals: (data: {
    animalIds: string[];
    note: string;
    completeRelatedTasks?: boolean;
  }) =>
    request<{
      ok: boolean;
      animalIds: string[];
      closedTaskIds: string[];
      activities: import("@/types/animal-management").AnimalDayActivity[];
      tasks: import("@/types/animal-ops").AnimalOpTask[];
    }>("/api/animal-force-handle", { method: "POST", body: JSON.stringify(data) }),

  instrumentTrainingRequests: (opts?: { mine?: boolean; instrumentId?: string }) => {
    const q = new URLSearchParams();
    if (opts?.mine) q.set("mine", "1");
    if (opts?.instrumentId) q.set("instrumentId", opts.instrumentId);
    const qs = q.toString();
    return request<{ requests: import("@/types/instrument-ops").InstrumentTrainingRequest[] }>(
      `/api/instrument-training-requests${qs ? `?${qs}` : ""}`
    );
  },

  createTrainingRequest: (data: { instrumentId: string; note?: string }) =>
    request<{
      request: import("@/types/instrument-ops").InstrumentTrainingRequest;
      requests: import("@/types/instrument-ops").InstrumentTrainingRequest[];
    }>("/api/instrument-training-requests", { method: "POST", body: JSON.stringify(data) }),

  updateTrainingRequest: (data: {
    id: string;
    action: "approve" | "authorize" | "reject";
    note?: string;
  }) =>
    request<{
      request: import("@/types/instrument-ops").InstrumentTrainingRequest;
      requests: import("@/types/instrument-ops").InstrumentTrainingRequest[];
    }>("/api/instrument-training-requests", { method: "PATCH", body: JSON.stringify(data) }),

  instrumentRepairs: (opts?: { mine?: boolean; instrumentId?: string; escalated?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.mine) q.set("mine", "1");
    if (opts?.instrumentId) q.set("instrumentId", opts.instrumentId);
    if (opts?.escalated) q.set("escalated", "1");
    const qs = q.toString();
    return request<{ tickets: import("@/types/instrument-ops").InstrumentRepairTicket[] }>(
      `/api/instrument-repairs${qs ? `?${qs}` : ""}`
    );
  },

  createRepairTicket: (data: { instrumentId: string; description: string }) =>
    request<{
      ticket: import("@/types/instrument-ops").InstrumentRepairTicket;
      tickets: import("@/types/instrument-ops").InstrumentRepairTicket[];
      instruments: import("@/types").Instrument[];
    }>("/api/instrument-repairs", { method: "POST", body: JSON.stringify(data) }),

  updateRepairTicket: (data: {
    id: string;
    action: "acknowledge" | "escalate" | "resolve";
    eta?: string;
    note?: string;
  }) =>
    request<{
      ticket: import("@/types/instrument-ops").InstrumentRepairTicket;
      tickets: import("@/types/instrument-ops").InstrumentRepairTicket[];
      instruments: import("@/types").Instrument[];
    }>("/api/instrument-repairs", { method: "PATCH", body: JSON.stringify(data) }),

  cancelApplication: (id: string) =>
    request<{ applications: OperationApplication[] }>(`/api/applications?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  raProjects: () => request<{ projects: import("@/types").RaProject[] }>("/api/ra-projects"),

  createRaProject: (data: {
    name: string;
    due: string;
    status?: "active" | "paused" | "done";
    progress?: number;
  }) =>
    request<{ project: import("@/types").RaProject; projects: import("@/types").RaProject[] }>(
      "/api/ra-projects",
      { method: "POST", body: JSON.stringify(data) }
    ),

  createUser: (data: {
    email: string;
    password: string;
    name: string;
    phone?: string;
    department?: string;
    roles: Role[];
  }) =>
    request<{ user: PublicUser; users: PublicUser[] }>("/api/users", {
      method: "POST",
      body: JSON.stringify(data),
    }),
};
