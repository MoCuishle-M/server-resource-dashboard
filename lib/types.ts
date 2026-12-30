export type Priority = "normal" | "high" | "urgent";
export type SharingMode = "exclusive" | "shared";
export type LingshuStatus = "platform" | "ticket" | "pool_platform";
export type ResourceTimeBlock = {
  id: string;
  kind: "emergency" | "upgrade";
  // Undefined predates group selection. An empty ID means explicitly unassigned.
  groupId?: string;
  label: string;
  startAt: string;
  // A retrospective annotation can start earlier; usage suspension starts at startAt.
  displayStartAt?: string;
  endAt: string;
  status: "active" | "cancelled";
  createdAt: string;
  updatedAt: string;
};
export type Resource = {
  id: string;
  name: string;
  type: string;
  ip: string;
  accessMode: "bare" | "lingshu";
  lingshuStatus?: LingshuStatus;
  sharingMode: SharingMode;
  location: string;
  zone?: "green" | "blue" | "";
  family?: "A3" | "A5" | "";
  rack?: string;
  note: string;
  status: "available" | "maintenance" | "unavailable" | "fault";
  faultDescription?: string;
  timeBlocks?: ResourceTimeBlock[];
  hidden?: boolean;
  deleted: boolean;
  createdAt: string;
  updatedAt: string;
};
export type Group = {
  id: string;
  name: string;
  contactName: string;
  employeeId: string;
};
export type Account = {
  id: string;
  userId: string;
  email: string;
  displayName: string;
  employeeId: string;
  groupId: string;
  role: "admin" | "contact";
  status: "pending" | "approved" | "rejected";
  createdAt: string;
};
export type UsageRequest = {
  // Explicit exclusive task; stored requests from older versions may omit this.
  exclusiveUse?: true;
  weeklySection?: WeeklySectionName;
  weeklyExclusive?: boolean;
  id: string;
  weeklyPlanId?: string;
  weeklyDemandId?: string;
  sourceRequestId?: string;
  pendingExtension?: {
    id: string;
    originalEndAt: string;
    endAt: string;
    resourceIds: string[];
    applicantId: string;
    applicantName: string;
    requestedAt: string;
    note: string;
  };
  groupId: string;
  resourceIds: string[];
  startAt: string;
  endAt: string;
  purpose: string;
  priority: Priority;
  status: "pending" | "approved" | "rejected" | "cancelled";
  applicantId: string;
  applicantName: string;
  createdAt: string;
  reviewedAt: string;
  reviewer: string;
  reviewNote: string;
};
export type Booking = {
  id: string;
  requestId: string;
  resourceId: string;
  groupId: string;
  startAt: string;
  endAt: string;
  purpose: string;
  priority: Priority;
  // Projected for visible bookings whose full source request may be private.
  dedicated?: true;
  // Only the co-assigned day bookings share. The inventory mode stays unchanged.
  sharedRoutine?: true;
  // Regular assignments form the baseline. Multi denotes an exclusive time window, including one machine.
  weeklyUse?: "regular" | "multi";
  status: "scheduled" | "cancelled" | "preempted" | "released";
  parentId: string;
  createdAt: string;
  updatedAt: string;
};
export type Audit = {
  id: string;
  at: string;
  actorId: string;
  actorName: string;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  // List responses omit the snapshots and set detail when one can be fetched.
  detail?: boolean;
  before: string;
  after: string;
};
export type WeeklyServerAssignment = { groupId: string; purpose: string; demandId?: string; lineId?: string };
export type WeeklyServerRow = { resourceId: string; assignments: WeeklyServerAssignment[]; specialNote: string };
export type SiteSettings = {
  announcement: string;
  authorSignature: string;
  weeklyDefaults?: WeeklyServerRow[];
  weeklyPoolIds?: string[];
  excludedRacks?: string[];
};
export type AdminInvitation = {
  id: string;
  email: string;
  displayName: string;
  status: "pending" | "accepted" | "cancelled";
  createdAt: string;
};
export type State = {
  revision: number;
  resources: Resource[];
  groups: Group[];
  accounts: Account[];
  requests: UsageRequest[];
  bookings: Booking[];
  audits: Audit[];
  settings: SiteSettings;
  invitations: AdminInvitation[];
  weeklyPlans: WeeklyPlan[];
  weeklyDemands: WeeklyDemand[];
};
export type WeeklyLine = {
  id: string;
  zone: "green" | "blue";
  family: "A3" | "A5";
  accessMode: "bare" | "lingshu";
  desired: number;
  minimum: number;
  mode: "single" | "multi";
  rackPolicy: "required" | "prefer" | "any";
  preferredResourceIds: string[];
  shareCount: number;
  resourceType?: string;
  negotiated?: number;
  sameRackCount?: number;
  sameRackGroupIds?: string[];
  requirements?: string;
};
export type WeeklyDemand = {
  id: string;
  planId: string;
  groupId: string;
  title: string;
  category: "version" | "model" | "ticket" | "customer";
  reason: string;
  deadline: string;
  expectedStart: string;
  expectedEnd: string;
  continuousHours: number;
  timeNote: string;
  holdMode: "week" | "window";
  shareWithDemandIds: string[];
  shareNote: string;
  lines: WeeklyLine[];
  status: "active" | "withdrawn";
  createdAt: string;
  updatedAt: string;
  applicantName?: string;
  applicantId?: string;
  table?: boolean;
};
export type WeeklyAllocation = {
  demandId: string;
  lineId: string;
  resourceIds: string[];
  sharedResourceIds: string[];
  locked: boolean;
  note: string;
};
export type WeeklyPlan = {
  // Bounds where actual routine bookings supersede the original publication snapshot.
  routineEdits?: (WeeklyPeriod & { resourceId: string })[];
  // Derived before redacting hidden machines from a contact's history.
  hasBlueRoutine?: boolean;
  v3?: WeeklyExcelPlan;
  v2?: WeeklyWorkspace;
  endAt?: string;
  layout?: "table";
  resourceIds?: string[];
  rows?: WeeklyServerRow[];
  clearedResourceIds?: string[];
  aiNote?: string;
  directory?: { id: string; title: string; groupId: string }[];
  id: string;
  weekStart: string;
  status: "collecting" | "draft" | "confirming" | "published";
  allocations: WeeklyAllocation[];
  deferred: { demandId: string; reason: string }[];
  confirmations: { groupId: string; status: "confirmed" | "changes"; note: string; at: string; by: string }[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string;
};
export type WeeklySectionName = "day" | "multi";
export type WeeklyPoolId = "blue-a5" | "green-a5" | "green-a3-bare" | "green-a3-lingshu";
export type WeeklyPeriod = { startAt: string; endAt: string };
export type WeeklyExcelPool = {
  regularRack: string;
  flexibleRacks: string[];
  cards: Record<string, number>;
  extraWindows: WeeklyPeriod[];
  multiWindows?: WeeklyPeriod[];
  regularResourceIds?: string[];
  allDayResourceIds?: string[];
  multiResourceIds?: string[];
};
export type WeeklyExcelDemand = {
  id: string;
  poolId: WeeklyPoolId;
  groupId: string;
  kind: WeeklySectionName;
  quantity: number;
  purpose: string;
  user: string;
  timing: string;
  slotIds?: string[];
  actual?: number;
  shareCount?: number;
  share?: boolean;
  priority?: boolean;
};
export type WeeklyExcelRow = {
  kind: "regular" | WeeklySectionName;
  resourceId: string;
  groupId: string;
  demandId: string;
  startAt: string;
  endAt: string;
};
export type WeeklyExcelDraft = {
  id: string;
  inputVersion: number;
  windowRulesVersion?: number;
  rows: WeeklyExcelRow[];
  decisions: Record<string, string>;
};
export type WeeklyExcelPlan = {
  // Derived for contacts before hiding other groups' submissions.
  hasEntries?: boolean;
  workflow?: "intake";
  summarySyncedAt?: string;
  summary?: {
    regular: { resourceId: string; groupIds: string[] }[];
    multi: {
      demandId: string; poolId: WeeklyPoolId; rack: string; groupId: string; purpose: string;
      user: string; priority: boolean; quantity: number; startAt: string; endAt: string;
    }[];
  };
  inputVersion: number;
  pools: Partial<Record<WeeklyPoolId, WeeklyExcelPool>>;
  regular: WeeklyExcelRow[];
  demands: WeeklyExcelDemand[];
  draft?: WeeklyExcelDraft;
  published?: { draftId: string; publishedAt: string; hosts: string[]; windowRulesVersion?: number };
};
export type WeeklySlot = { id: string; label: string; startAt: string; endAt: string; enabled: boolean; saturdayDay: boolean };
export type WorkspaceDemand = {
  manualResourceIds?: string[];
  poolId?: MeetingPool;
  requestedSlotIds?: string[];
  operator?: { name: string };
  taskTags?: string[];
  high?: boolean;
  // The contact's ranking of their own group's tasks in one pool, 1..n. Advisory
  // only: it never feeds the allocation order. Cleared once the task is published.
  groupRank?: number;
  publishedAt?: string;
  originalDemandId?: string;
  modelTags?: DemandModelTag[];
  id: string; groupId: string; title: string; desired: number; negotiated?: number;
  slotIds: string[]; continuous: boolean; sameRackCount: number; shareCount: number;
  model: string; requirements: string; applicantName: string;
};
export type WorkspaceAllocation = { demandId: string; slotId: string; resourceIds: string[]; locked: boolean };
export type ModelPriority = 0 | 1 | 2 | 3;
export type WorkspaceModelTag = { id: string; name: string; priority: ModelPriority };
export type DemandModelTag = { id: string; name: string; priority?: ModelPriority };
export type WorkspaceSnapshot = { modelTags?: WorkspaceModelTag[]; demands: WorkspaceDemand[]; allocations: WorkspaceAllocation[]; rows: WeeklyServerRow[]; slots: WeeklySlot[]; publishedAt: string };
export type WorkspaceSection = {
  restorations?: { resourceId: string; groupId: string; startAt: string; endAt: string }[];
  status: WeeklyPlan["status"]; demands: WorkspaceDemand[]; allocations: WorkspaceAllocation[];
  rows: WeeklyServerRow[]; confirmations: WeeklyPlan["confirmations"]; published?: WorkspaceSnapshot;
};
export type RoutineShare = { resourceId: string; groupIds: [string, string] };
export type GreenPool = "green-a3-bare" | "green-a3-lingshu";
export type MeetingPool = "blue-a5" | GreenPool;
export type GreenMachine = { resourceId: string; poolId: GreenPool; cards: number };
export type WeeklyWorkspace = {
  meeting?: { reservedRacks: string[]; dayShares?: RoutineShare[]; green?: GreenMachine[] };
  routineReassignments?: (Pick<Booking, "resourceId" | "groupId" | "purpose" | "startAt" | "endAt"> & { fromGroupId: string })[];
  modelTags?: WorkspaceModelTag[];
  setup?: { completedAt: string; by: string };
  version: 2; startAt: string; slots: WeeklySlot[]; participantGroupIds: string[];
  priorityNote: string; previousRows: WeeklyServerRow[];
  sections: Record<WeeklySectionName, WorkspaceSection>;
  suppressions: { resourceId: string; startAt: string; endAt: string; groupId?: string }[];
};
export type Actor = {
  userId: string;
  displayName: string;
  email: string;
  role: "visitor" | "member" | "contact" | "admin";
  groupId: string;
  employeeId: string;
};
export type PublicState = State & {
  actor: Actor;
  now: string;
  adminConfigured: boolean;
  demo?: boolean;
};
export type Action = { type: string; [key: string]: unknown };
