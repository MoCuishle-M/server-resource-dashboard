import { z } from "zod";
import {
  currentWeeklyWindowRules, parseWeeklyExcelTime, previousRegularBookings, previousWeeklyRegular, validateWeeklyExcel, weeklyExcelRange, weeklyFlexibleRange, weeklyMachinePool,
  weeklyPoolIds, weeklyPoolOf, weeklyRowLabels,
} from "./weekly-excel-plan";
import { subtractRanges } from "./weekly-workspace";
import { canStartMeeting, hasExcelEntries } from "./weekly-meeting";
import { intakePool, intakePoolOf, intakePriorRoutine, intakeSlots, validateIntakeWorkbook } from "./weekly-intake";
import type { Action, Actor, State, UsageRequest, WeeklyExcelPlan, WeeklyExcelRow, WeeklyPlan } from "./types";

const id = z.string().trim().min(1).max(120);
const note = z.string().trim().min(1).max(2000);
const poolId = z.enum(["blue-a5", "green-a5", "green-a3-bare", "green-a3-lingshu"]);
const timing = z.string().trim().max(32);
const setup = z.object({
  poolId, regularRack: z.string().max(500), flexibleRacks: z.array(z.string().min(1).max(500)).max(100),
  cards: z.record(z.number().int().min(1).max(128)), inherit: z.boolean(),
  assignments: z.array(z.object({ resourceId: id, groupId: id })).max(500),
  windows: z.array(z.object({ startAt: timing, endAt: timing })).max(80),
  multiWindows: z.array(z.object({ startAt: timing, endAt: timing })).max(80).optional(),
});
const demandInput = z.object({
  id: id.optional(), poolId, groupId: id.optional(), kind: z.enum(["day", "multi"]),
  quantity: z.number().int().min(1).max(32768), purpose: note, user: note.optional(), timing: note.optional(),
  slotIds: z.array(id).max(23).optional(),
});
const intakeSetup = z.object({
  poolId, kind: z.enum(["day", "multi"]),
  resources: z.array(id).max(500),
  cards: z.record(z.number().int().min(1).max(128)).default({}),
});
const blueIntakeSetup = z.object({
  allDay: z.array(id).max(500), flexible: z.array(id).max(500),
  cards: z.record(z.number().int().min(1).max(128)),
  assignments: z.array(z.object({ resourceId: id, groupId: id })).max(1000),
});
const decisionInput = z.array(z.object({ demandId: id, reason: note })).max(2000);
const rowInput = z.object({
  kind: z.enum(["regular", "day", "multi"]), resourceId: id, groupId: id, demandId: id.or(z.literal("")),
  startAt: timing, endAt: timing,
});
const workbookInput = z.object({
  planId: id, inputVersion: z.number().int().positive(), windowRulesVersion: z.number().int().optional(),
  rows: z.array(rowInput).max(3600), decisions: decisionInput,
});

type Fail = (message: string, status?: number) => never;
type Audit = (kind: string, entity: string, id: string, summary: string, before?: unknown, after?: unknown) => void;

export function publicWeeklyExcel(w: WeeklyExcelPlan, actor: Actor, hidden = new Set<string>()): WeeklyExcelPlan {
  if (actor.role === "admin") return w;
  const intake = { workflow: w.workflow, summarySyncedAt: w.summarySyncedAt };
  if (actor.role !== "contact") return { ...intake, inputVersion: 0, pools: {}, regular: [], demands: [],
    published: w.published && { draftId: "", publishedAt: w.published.publishedAt, hosts: [] } };
  return {
    ...intake, inputVersion: w.inputVersion, hasEntries: hasExcelEntries(w),
    pools: Object.fromEntries(weeklyPoolIds.flatMap(id => {
      const pool = w.pools[id];
      return pool ? [[id, { ...pool, cards: {},
        regularResourceIds: pool.regularResourceIds?.filter(id => !hidden.has(id)),
        allDayResourceIds: pool.allDayResourceIds?.filter(id => !hidden.has(id)),
        multiResourceIds: pool.multiResourceIds?.filter(id => !hidden.has(id)),
      }]] : [];
    })),
    regular: [], demands: w.demands.filter(d => d.groupId === actor.groupId), published: w.published && { ...w.published, hosts: [] },
  };
}

export function applyWeeklyExcelAction(s: State, actor: Actor, action: Action, now: string, { fail, audit }: { fail: Fail; audit: Audit }) {
  const admin = actor.role === "admin";
  const needAdmin = () => { if (!admin) fail("只有管理员可以执行此操作", 403); };
  const read = <Schema extends z.ZodTypeAny>(schema: Schema, value: unknown, message: string): z.infer<Schema> => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : fail(message);
  };
  if (action.type === "weekly.v3.create") {
    needAdmin();
    const week = read(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), action.weekStart, "请输入周一日期");
    const day = new Date(`${week}T00:00:00Z`);
    if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== week || day.getUTCDay() !== 1) fail("请输入有效的周一日期");
    const { endAt } = weeklyExcelRange(week);
    if (endAt <= now) fail("该周已经结束");
    if (s.weeklyPlans.some(p => p.weekStart === week)) fail("该周已有计划，请打开已有计划", 409);
    const workflow = action.workflow === "intake" ? "intake" : undefined;
    const p: WeeklyPlan = {
      id: crypto.randomUUID(), weekStart: week, endAt, status: "collecting", createdAt: now, updatedAt: now,
      publishedAt: "", allocations: [], deferred: [], confirmations: [],
      v3: { workflow, inputVersion: 1, pools: {}, regular: [], demands: [] },
    };
    s.weeklyPlans.push(p);
    audit("创建 Excel 周计划", "weekly", p.id, week);
    return;
  }

  const p = s.weeklyPlans.find(p => p.id === action.planId && p.v3) ?? fail("周计划不存在", 404);
  const w = p.v3!;
  if (action.type === "weekly.v3.startIntake") {
    needAdmin();
    if (!canStartMeeting(s, p, now) || Object.keys(w.pools).length) fail("仅空白周计划可开启新的需求收集", 409);
    w.workflow = "intake";
    p.updatedAt = now;
    audit("开启每周需求收集", "weekly", p.id, p.weekStart);
    return;
  }
  if (action.type === "weekly.v3.syncSummary") {
    needAdmin();
    if (w.workflow !== "intake" || !w.published) fail("请先在「使用排期」完成正式导入", 409);
    w.summarySyncedAt = now;
    p.updatedAt = now;
    audit("同步周排期简表", "weekly", p.id, p.weekStart);
    return;
  }
  if (action.type === "weekly.v3.publish" && admin && w.published?.draftId === action.draftId && w.published) return;
  if (w.published || p.endAt! <= now) fail("该周计划已发布或已结束", 409);
  const collecting = () => { if (p.status !== "collecting") fail("请先重新开放需求收集", 409); };
  const planning = () => { if (p.status !== "draft") fail("请先结束收集并完成协商", 409); };
  const changeInput = () => { w.inputVersion++; delete w.draft; };

  switch (action.type) {
    case "weekly.v3.intakeBlueSetup": {
      needAdmin(); collecting();
      if (w.workflow !== "intake") fail("请通过原周计划编辑服务器范围");
      const data = read(blueIntakeSetup, action.setup, "蓝区 A5 占用方式、使用组或卡数格式不正确");
      const allDay = new Set(data.allDay), flexible = new Set(data.flexible);
      const selected = new Set([...allDay, ...flexible]);
      if (selected.size !== allDay.size + flexible.size) fail("每台蓝区 A5 机器只能设置一种占用方式");
      const available = s.resources.filter(r => selected.has(r.id) && intakePoolOf(r) === "blue-a5" && r.status === "available");
      if (available.length !== selected.size) fail("请选择可用的蓝区 A5 服务器");
      if (!flexible.size && w.demands.some(d => d.poolId === "blue-a5")) fail("蓝区 A5 已有诉求，请保留白天分组 / 多机机器或先撤回诉求");
      if ([...flexible].some(id => !data.cards[id]) || Object.keys(data.cards).some(id => !flexible.has(id))) {
        fail("请为白天分组 / 多机机器确认卡数");
      }
      const groups = new Map<string, Set<string>>();
      for (const { resourceId, groupId } of data.assignments) {
        const assigned = groups.get(resourceId) ?? new Set<string>();
        if (!allDay.has(resourceId) || !s.groups.some(g => g.id === groupId) || assigned.has(groupId) || assigned.size >= 2) {
          fail("全天常态分配须使用有效机器和使用组，同一台最多两组");
        }
        assigned.add(groupId);
        groups.set(resourceId, assigned);
      }
      const unassigned = available.find(r => allDay.has(r.id) && !groups.has(r.id));
      if (unassigned) fail(`请为 ${unassigned.name} 选择全天常态使用组`);
      if (selected.size) {
        w.pools["blue-a5"] = {
          regularRack: "", flexibleRacks: [], extraWindows: [],
          regularResourceIds: [...flexible], multiResourceIds: [...flexible], allDayResourceIds: [...allDay], cards: data.cards,
        };
      } else {
        delete w.pools["blue-a5"];
      }
      w.regular = data.assignments.map(a => ({ ...a, kind: "regular", demandId: "", startAt: "", endAt: "" }));
      changeInput();
      break;
    }
    case "weekly.v3.intakeSetup": {
      needAdmin(); collecting();
      if (w.workflow !== "intake") fail("请通过原周计划编辑服务器范围");
      const data = read(intakeSetup, action.setup, "服务器范围或卡数格式不正确");
      const pool = data.poolId, regular = data.kind === "day", ids = new Set(data.resources);
      if (pool === "blue-a5" && w.pools[pool]?.allDayResourceIds) fail("请在蓝区 A5 占用方式中统一设置机器");
      if (!intakePool(pool) || regular && pool !== "blue-a5") fail("请选择支持的排期类别");
      const available = s.resources.filter(r => ids.has(r.id) && intakePoolOf(r) === pool && r.status === "available");
      if (available.length !== ids.size) fail("请选择该资源池中可用的服务器");
      if (!ids.size && w.demands.some(d => d.poolId === pool && d.kind === data.kind)) fail("请先撤回此类需求");
      if (!regular && (available.some(r => !data.cards[r.id]) || Object.keys(data.cards).some(id => !ids.has(id)))) {
        fail("请为选定的多机服务器确认卡数");
      }
      const current = w.pools[pool] ?? { regularRack: "", flexibleRacks: [], extraWindows: [], cards: {} };
      if (regular) current.regularResourceIds = [...ids];
      else {
        current.multiResourceIds = [...ids];
        current.cards = data.cards;
      }
      if (current.regularResourceIds?.length || current.multiResourceIds?.length) w.pools[pool] = current;
      else delete w.pools[pool];
      changeInput();
      break;
    }
    case "weekly.v3.setup": {
      needAdmin(); collecting();
      if (w.workflow === "intake") fail("请按排期类别设置参与服务器");
      const data = read(setup, action.setup, "机柜、卡数或时段配置不正确");
      const { poolId: id, regularRack, flexibleRacks, cards } = data;
      const { startAt, endAt } = weeklyFlexibleRange(p);
      const oldRegular = w.regular.filter(row => {
        const r = s.resources.find(r => r.id === row.resourceId);
        return !r || !weeklyPoolOf(r) || weeklyPoolOf(r) === id;
      });
      if (!regularRack) {
        if (w.demands.some(d => d.poolId === id)) fail("请先撤回该资源池的需求");
        delete w.pools[id];
        w.regular = w.regular.filter(row => !oldRegular.includes(row));
        changeInput();
        break;
      }
      const parseWindow = (x: typeof data.windows[number]) => {
        const from = parseWeeklyExcelTime(x.startAt), to = parseWeeklyExcelTime(x.endAt);
        if (!from || !to || from >= to || from < startAt || to > endAt) fail("多机时段须在本周一 12:00 至下周一 12:00 之间，且结束时间晚于开始");
        return { startAt: from, endAt: to };
      };
      const pool = { regularRack, flexibleRacks: [...new Set(flexibleRacks)], cards, extraWindows: data.windows.map(parseWindow),
        multiWindows: data.multiWindows?.map(parseWindow) ?? w.pools[id]?.multiWindows };
      if (flexibleRacks.includes(regularRack)) fail("常态柜不能同时参与按需和多机分配");
      const regular = weeklyMachinePool(s, id, pool, "regular"), flexible = weeklyMachinePool(s, id, pool, "multi");
      const regularIds = new Set(regular.map(r => r.id)), flexibleIds = new Set(flexible.map(r => r.id));
      if (!regular.length || pool.flexibleRacks.some(key => !weeklyMachinePool(s, id, { ...pool, flexibleRacks: [key] }, "multi").length)) fail("配置包含不属于该资源池的机柜");
      if (Object.keys(cards).some(key => !flexibleIds.has(key))) fail("卡数配置包含不属于该资源池或参与机柜的机器");
      if (flexible.some(r => !cards[r.id])) fail("请为参与多机的每台机器确认卡数");
      const assignments = data.inherit
        ? previousWeeklyRegular(s, p, id, regular).filter(row => regularIds.has(row.resourceId) && s.groups.some(g => g.id === row.groupId))
        : data.assignments;
      if (data.inherit && !assignments.length) fail("所选常态柜没有可沿用的分配，请重新填写");
      if (assignments.some(a => !regularIds.has(a.resourceId) || !s.groups.some(g => g.id === a.groupId))
        || new Set(assignments.map(a => `${a.resourceId}/${a.groupId}`)).size !== assignments.length) fail("常态分配包含无效或重复的机器与组");
      for (const r of regular) if (assignments.filter(a => a.resourceId === r.id).length > 1 && r.sharingMode !== "shared") fail(`${r.name} 未设为共用，不能分配给多个组`);
      w.pools[id] = pool;
      w.regular = [...w.regular.filter(row => !oldRegular.includes(row) && !regularIds.has(row.resourceId)),
        ...assignments.map(a => ({ kind: "regular" as const, resourceId: a.resourceId, groupId: a.groupId, demandId: "", startAt: "", endAt: "" }))];
      changeInput();
      break;
    }
    case "weekly.v3.demand": {
      collecting();
      if (!admin && actor.role !== "contact") fail("只有组接口人可以填写需求", 403);
      const d = read(demandInput, action.demand, "请填写有效的资源池、数量、事项与使用时间");
      const old = d.id ? w.demands.find(x => x.id === d.id) ?? fail("需求不存在", 404) : undefined;
      const groupId = (admin ? d.groupId : actor.groupId) ?? "";
      if (old && (old.groupId !== groupId || old.kind !== d.kind)) fail("不能修改其他组的需求或切换需求类型", 403);
      if (!s.groups.some(g => g.id === groupId) || !w.pools[d.poolId]) fail("请选择已开放的资源池和有效使用组");
      if (w.workflow === "intake") {
        const pool = w.pools[d.poolId];
        if (d.kind === "day" ? d.poolId !== "blue-a5" || !pool?.regularResourceIds?.length : !pool?.multiResourceIds?.length) {
          fail("该排期类别尚未开放");
        }
        if (d.kind === "multi") {
          const allowed = new Set(intakeSlots(p.weekStart, d.poolId === "blue-a5").map(slot => slot.id));
          if (!d.user || !d.slotIds?.length || d.slotIds.some(id => !allowed.has(id))) fail("请填写使用人并选择有效的多机时段");
        }
      } else if (d.kind === "multi" && (!d.user || !d.timing)) fail("请填写使用人及时间和天数诉求");
      if (d.kind === "day" && w.demands.some(x => x.id !== d.id && x.kind === "day" && x.poolId === d.poolId && x.groupId === groupId)) fail("该使用组已填写此资源池的白天需求，请编辑原记录");
      const value = {
        id: old?.id ?? crypto.randomUUID(), poolId: d.poolId, groupId, kind: d.kind, quantity: d.quantity, purpose: d.purpose,
        user: d.user ?? "", timing: d.timing ?? "",
        ...(d.kind === "multi" ? { priority: old?.priority ?? false, slotIds: d.slotIds && [...new Set(d.slotIds)] } : {}),
      };
      if (old) w.demands[w.demands.indexOf(old)] = value;
      else w.demands.push(value);
      changeInput();
      break;
    }
    case "weekly.v3.withdraw": {
      collecting();
      const old = w.demands.find(d => d.id === action.demandId) ?? fail("需求不存在", 404);
      if (!admin && (actor.role !== "contact" || actor.groupId !== old.groupId)) fail("只能撤回本组需求", 403);
      w.demands = w.demands.filter(d => d !== old);
      changeInput();
      break;
    }
    case "weekly.v3.review": {
      needAdmin(); collecting();
      const d = w.demands.find(d => d.id === action.demandId) ?? fail("需求不存在", 404);
      if (d.kind === "day") {
        const actual = read(z.number().int().min(0).max(d.quantity), action.actual, "实际台数不能超过申请台数");
        d.actual = actual;
        if (w.workflow !== "intake") {
          d.shareCount = action.shareCount === undefined && typeof action.share === "boolean"
            ? (action.share ? actual : 0)
            : read(z.number().int().min(0).max(actual), action.shareCount, "可共用台数须为 0 到协商台数之间的整数");
        }
        delete d.share;
      } else d.priority = read(z.boolean(), action.priority, "请选择是否优先满足");
      changeInput();
      break;
    }
    case "weekly.v3.close": {
      needAdmin(); collecting();
      if (!Object.keys(w.pools).length) fail("请先启用至少一个资源池");
      if (w.demands.some(d => d.kind === "day" && d.actual === undefined)) fail("请先填写每项白天需求的实际分配台数");
      p.status = "draft";
      break;
    }
    case "weekly.v3.reopen": {
      needAdmin(); planning();
      p.status = "collecting";
      changeInput();
      break;
    }
    case "weekly.v3.import": {
      needAdmin(); planning();
      const data = read(workbookInput, action.workbook, "Excel 分配明细或处置说明格式不正确");
      if (data.planId !== p.id || data.inputVersion !== w.inputVersion) fail("Excel 与当前计划不匹配或版本已过期，请重新导出", 409);
      if (data.windowRulesVersion !== currentWeeklyWindowRules) fail("多机开放时段已更新，请重新导出 Excel", 409);
      if (data.decisions.some(d => !w.demands.some(x => x.id === d.demandId)) || new Set(data.decisions.map(d => d.demandId)).size !== data.decisions.length) fail("处置说明包含无效或重复的需求编号");
      if (w.workflow === "intake") {
        const result = validateIntakeWorkbook(s, p, data.rows, now);
        if (result.issues.length) fail(result.issues[0], 409);
      }
      w.draft = { id: crypto.randomUUID(), inputVersion: data.inputVersion, windowRulesVersion: data.windowRulesVersion,
        rows: data.rows, decisions: Object.fromEntries(data.decisions.map(d => [d.demandId, d.reason])) };
      break;
    }
    case "weekly.v3.publish": {
      needAdmin(); planning();
      const draft = w.draft;
      if (!draft || draft.id !== action.draftId || draft.inputVersion !== w.inputVersion) return fail("请上传并核对最新版本的 Excel", 409);
      if (draft.windowRulesVersion !== currentWeeklyWindowRules) fail("多机开放时段已更新，请重新核对并上传 Excel", 409);
      const result = w.workflow === "intake" ? validateIntakeWorkbook(s, p, draft.rows, now) : validateWeeklyExcel(s, p, draft.rows, now);
      if (result.issues.length) fail(result.issues[0], 409);
      const missing = result.gaps.find(g => !Object.hasOwn(draft.decisions, g.id));
      if (missing) fail(`${missing.label}：请在 Excel 填写处置说明后重新上传`, 409);
      const hosts = publishWeeklyExcelBookings(s, p, result.segments, actor, now);
      w.published = { draftId: draft.id, publishedAt: now, hosts, windowRulesVersion: draft.windowRulesVersion };
      p.status = "published";
      p.publishedAt = now;
      break;
    }
    default: fail("未知的 Excel 周计划操作");
  }
  p.updatedAt = now;
  audit(action.type === "weekly.v3.publish" ? "发布 Excel 周排期" : "更新 Excel 周计划", "weekly", p.id, `${p.weekStart} · ${action.type}`);
}

function publishWeeklyExcelBookings(s: State, p: WeeklyPlan, segments: ReturnType<typeof validateWeeklyExcel>["segments"], actor: Actor, now: string) {
  const requests = new Map<string, UsageRequest>();
  const hosts = new Set<string>();
  const intake = p.v3?.workflow === "intake";
  const continuing = intake ? [] : previousRegularBookings(s, p).filter(b => b.status === "scheduled");
  if (intake) {
    const handover = weeklyExcelRange(p.weekStart).startAt;
    for (const b of intakePriorRoutine(s, p)) {
      if (b.status === "scheduled" && b.priority === "normal" && b.endAt <= handover
        && segments.some(row => row.kind === "multi" && row.resourceId === b.resourceId && row.startAt < b.endAt && b.startAt < row.endAt)) {
        b.weeklyUse = "regular";
        b.updatedAt = now;
      }
    }
  }
  const pending = segments.flatMap(row => {
    const startAt = row.startAt < now ? now : row.startAt;
    if (startAt >= row.endAt) return [];
    hosts.add(row.resourceId);
    const range = { startAt, endAt: row.endAt };
    if (row.kind !== "regular") return [{ ...row, ...range }];
    const covered = continuing.filter(b => b.resourceId === row.resourceId && b.groupId === row.groupId);
    return subtractRanges(range, covered).map(piece => ({ ...row, ...piece }));
  });
  for (const row of pending) {
    const { startAt } = row;
    const key = JSON.stringify([row.kind, row.groupId, row.demandId, startAt, row.endAt, !!row.weeklyExclusive]);
    const purpose = row.demand?.purpose ?? "常态分配";
    let request = requests.get(key);
    if (!request) {
      request = {
        id: crypto.randomUUID(), weeklyPlanId: p.id, weeklySection: row.kind === "multi" ? "multi" : "day",
        ...(row.demandId ? { weeklyDemandId: row.demandId } : {}),
        ...(row.weeklyExclusive ? { weeklyExclusive: true } : {}),
        groupId: row.groupId, resourceIds: [], startAt, endAt: row.endAt, purpose, priority: "normal", status: "approved",
        applicantId: actor.userId, applicantName: actor.displayName, reviewedAt: now,
        reviewer: actor.displayName, createdAt: now, reviewNote: `${p.weekStart} Excel 周排期 · ${weeklyRowLabels[row.kind]}`,
      };
      requests.set(key, request);
      s.requests.push(request);
    }
    request.resourceIds.push(row.resourceId);
    s.bookings.push({
      id: crypto.randomUUID(), requestId: request.id, resourceId: row.resourceId, groupId: row.groupId, startAt,
      endAt: row.endAt, purpose, priority: "normal", status: "scheduled", parentId: "", createdAt: now, updatedAt: now,
      weeklyUse: row.kind === "multi" ? "multi" : "regular",
      ...(row.sharedRoutine ? { sharedRoutine: true as const } : {}),
    });
  }
  return [...hosts];
}
