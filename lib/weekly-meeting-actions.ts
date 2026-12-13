import type { Action, Actor, State, WeeklyPlan, WeeklySectionName, WorkspaceDemand, WorkspaceSection } from "./types";
import { calendarRange } from "./schedule";
import { blueA5, chinaStamp } from "./weekly-workspace";
import {
  canStartMeeting,
  consecutive,
  meetingBounds,
  meetingGroups,
  meetingSlots,
  meetingStage,
  priorRoutine,
  rackOf,
} from "./weekly-meeting";
import { publishMulti, publishRoutine } from "./weekly-publication";

type Helpers = {
  fail: (message: string, status?: number) => never;
  audit: (kind: string, entityType: string, entityId: string, summary: string, before?: unknown, after?: unknown) => void;
};
export function applyMeeting(s: State, actor: Actor, a: Action, now: string, helpers: Helpers) {
  const { audit } = helpers;
  function fail(msg: string, status = 400): never {
    return helpers.fail(msg, status);
  }
  const admin = actor.role === "admin";
  if (!actor.userId || (!admin && actor.role !== "contact")) fail("仅管理员和组接口人可操作", 403);
  const manage = () => {
    if (!admin) fail("仅管理员可调整与发布", 403);
  };
  function text(v: unknown, label: string, max = 200) {
    if (typeof v !== "string" || !v.trim() || v.length > max) fail("请填写有效的" + label);
    return v.trim();
  }
  function list(v: unknown, label: string): string[] {
    if (!Array.isArray(v) || v.length > 200 || v.some((x) => typeof x !== "string") || new Set(v).size !== v.length)
      fail(label + "无效");
    return v;
  }
  function count(v: unknown, min = 0) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > 200) fail("台数应为" + min + "至200的整数");
    return v;
  }
  function config() {
    const resourceIds = list(a.resourceIds, "机器清单"),
      groups = list(a.groups, "参与组"),
      reservedRacks = list(a.reservedRacks, "常占柜");
    const pool = s.resources.filter((r) => resourceIds.includes(r.id) && blueA5(r));
    if (
      !resourceIds.length ||
      pool.length !== resourceIds.length ||
      reservedRacks.some((rack) => !pool.some((r) => rackOf(r) === rack))
    )
      fail("请选择有效的蓝区 A5 裸机和常占柜");
    if (!groups.length || groups.some((id) => !meetingGroups(s).some((g) => g.id === id))) fail("请选择参与组");
    return { resourceIds, groups, reservedRacks };
  }
  if (a.type === "weekly.meeting.create" || a.type === "weekly.meeting.start") {
    manage();
    const weekStart = text(a.weekStart, "周一日期", 10);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(weekStart) ||
      !Number.isFinite(Date.parse(weekStart)) ||
      chinaStamp(calendarRange(weekStart, "week").startAt).slice(0, 10) !== weekStart
    )
      fail("请选周一");
    const existing = s.weeklyPlans.find((x) => x.weekStart === weekStart);
    if (a.type === "weekly.meeting.start") {
      if (!existing || existing.id !== a.planId || a.editRevision !== s.revision || !canStartMeeting(s, existing, now))
        fail("该周已更新，请重新核对分配范围", 409);
    } else if (existing) fail("该周已有计划，请打开已有计划", 409);
    const { startAt, endAt } = meetingBounds(weekStart);
    if (endAt <= now) fail("该周已结束");
    const { resourceIds, groups, reservedRacks } = config();
    const fresh = (): WorkspaceSection => ({
      status: "collecting",
      demands: [],
      allocations: [],
      rows: [],
      confirmations: [],
    });
    const p: WeeklyPlan = {
      id: existing?.id ?? crypto.randomUUID(),
      weekStart,
      endAt,
      resourceIds,
      layout: "table",
      status: "collecting",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      publishedAt: "",
      allocations: [],
      confirmations: [],
      deferred: [],
      rows: [],
      v2: {
        version: 2,
        meeting: { reservedRacks },
        startAt,
        slots: meetingSlots(weekStart),
        participantGroupIds: groups,
        priorityNote: "",
        previousRows: priorRoutine(s, weekStart).filter((r) => resourceIds.includes(r.resourceId)),
        suppressions: [],
        sections: { day: fresh(), multi: fresh() },
      },
    };
    if (existing) s.weeklyPlans[s.weeklyPlans.indexOf(existing)] = p;
    else s.weeklyPlans.push(p);
    audit(existing ? "启用周会排期" : "创建周计划", "weekly", p.id, weekStart + " 周资源分配", existing ?? null, p);
    return;
  }
  const p = s.weeklyPlans.find((x) => x.id === a.planId);
  if (!p?.v2?.meeting) fail("周计划不存在", 404);
  if (p.endAt! <= now) fail("本周已结束", 409);
  const w = p.v2,
    before = structuredClone(p);
  if (a.editRevision !== undefined && a.editRevision !== s.revision) fail("排期已更新，请重新核对本次修改", 409);
  const part = a.section as WeeklySectionName;
  if (part !== "day" && part !== "multi") fail("排期类型无效");
  const sec = w.sections[part],
    multi = part === "multi";
  if (!admin && !w.participantGroupIds.includes(actor.groupId)) fail("本组未参与此次排期", 403);
  const stage = meetingStage(sec, part);
  if (stage === "complete") fail("已完成分配，请到使用排期调整", 409);
  if (!admin && stage !== "collecting") fail("已进入协商，需求填写已结束", 403);
  function negotiateOnly() {
    manage();
    if (stage === "collecting") fail("请先开始协商", 409);
  }
  function slots(value: unknown) {
    const ids = list(value, "时段");
    if (!consecutive(w.slots, ids)) fail("请选择相邻的开放时段");
    const chosen = w.slots.filter((x) => ids.includes(x.id));
    if (chosen[0].startAt < now) fail("时段已开始，请重新选择", 409);
    return chosen.map((x) => x.id);
  }
  function editable(id: unknown) {
    const d = sec.demands.find((x) => x.id === id);
    if (!d || d.publishedAt) fail("需求不存在或已发布", 409);
    if (!admin && d.groupId !== actor.groupId) fail("只能修改本组需求", 403);
    return d;
  }
  let summary = "";
  switch (a.type) {
    case "weekly.meeting.negotiate": {
      manage();
      if (stage !== "collecting") fail("当前阶段已变更", 409);
      sec.status = "draft";
      summary = "开始协商";
      break;
    }
    case "weekly.meeting.config": {
      manage();
      if (p.publishedAt) fail("已有发布结果，本周范围已固定", 409);
      const { resourceIds, groups, reservedRacks } = config();
      if (Object.values(w.sections).some((x) => x.demands.some((d) => !groups.includes(d.groupId))))
        fail("请先处理退出组的需求");
      p.resourceIds = resourceIds;
      w.participantGroupIds = groups;
      w.meeting = { reservedRacks };
      summary = "调整资源范围";
      break;
    }
    case "weekly.meeting.save": {
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 100) fail("请填写 1 至 100 条需求");
      for (const raw of a.items) {
        if (!raw || typeof raw !== "object") fail("需求格式错误");
        const v = raw as Partial<WorkspaceDemand>;
        const old = v.id ? editable(v.id) : undefined;
        const groupId = text(v.groupId, "使用组");
        if (!admin && groupId !== actor.groupId) fail("只能填写本组需求", 403);
        if (!w.participantGroupIds.includes(groupId) || (old && old.groupId !== groupId)) fail("使用组无效");
        if (!multi && sec.demands.some((x) => x.groupId === groupId && x !== old)) fail("每组只能有一份常态需求");
        const desired = count(v.desired, multi ? 1 : 0);
        const slotIds = multi ? slots(v.slotIds) : [];
        const d: WorkspaceDemand = {
          id: old?.id ?? crypto.randomUUID(),
          groupId,
          title: text(v.title, "需求详情", 1000),
          desired,
          slotIds,
          continuous: slotIds.length > 1,
          sameRackCount: 0,
          shareCount: 0,
          model: "",
          requirements: "",
          applicantName: actor.displayName,
        };
        if (multi) {
          d.operator = { name: text(v.operator?.name, "使用人", 80) };
          d.taskTags = list(v.taskTags ?? [], "任务标签");
          if (d.taskTags.some((t) => !["开箱", "过点"].includes(t))) fail("任务标签无效");
          d.high = !!old?.high;
          d.requestedSlotIds = old && old.slotIds.join() === slotIds.join() ? old.requestedSlotIds : slotIds.slice();
        }
        if (old?.desired === desired) d.negotiated = old.negotiated;
        if (old) sec.demands[sec.demands.indexOf(old)] = d;
        else sec.demands.push(d);
      }
      summary = "保存 " + a.items.length + " 条需求";
      break;
    }
    case "weekly.meeting.remove": {
      const d = editable(a.id);
      sec.demands = sec.demands.filter((x) => x !== d);
      summary = "撤回需求";
      break;
    }
    case "weekly.meeting.reorder": {
      negotiateOnly();
      if (!multi) fail("仅多机任务可调整顺序");
      if (a.editRevision !== s.revision) fail("排期已更新，请重新核对顺序", 409);
      const source = editable(a.id);
      const target = editable(a.targetId);
      const slotId = text(a.slotId, "时段");
      if (source === target || !source.slotIds.includes(slotId) || !target.slotIds.includes(slotId))
        fail("请选择同一时段内的两项任务");
      if (!!source.high !== !!target.high) fail("请先调整高优标记，再移动顺序");
      slots(source.slotIds);
      slots(target.slotIds);
      // Only reorder the positions occupied by peers in this slot. Other
      // priority tiers keep their tie-breaks even if stars change later.
      const indices = sec.demands.flatMap((d, i) =>
        !d.publishedAt && !!d.high === !!source.high && d.slotIds.includes(slotId) ? [i] : [],
      );
      const peers = indices.map((i) => sec.demands[i]);
      const to = peers.indexOf(target);
      peers.splice(peers.indexOf(source), 1);
      peers.splice(to, 0, source);
      indices.forEach((i, j) => {
        sec.demands[i] = peers[j];
      });
      summary = "调整多机任务顺序";
      break;
    }
    case "weekly.meeting.adjust": {
      negotiateOnly();
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 200) fail("请填写调整内容");
      for (const item of a.items) {
        const d = editable(item?.id);
        if (item.quantity !== undefined) {
          const n = count(item.quantity);
          if (multi && n > d.desired) fail("不能超过申请台数");
          d.negotiated = n;
        }
        if (multi && item.slotIds !== undefined) {
          d.slotIds = slots(item.slotIds);
          d.continuous = d.slotIds.length > 1;
        }
        if (multi && item.high !== undefined) d.high = item.high === true;
      }
      summary = "调整分配";
      break;
    }
    case "weekly.meeting.publish": {
      negotiateOnly();
      if (a.reviewedRevision !== s.revision) fail("安排已更新，请重新核对", 409);
      if (multi) publishMulti(s, p, actor, now, list(a.ids, "发布清单"), fail);
      else publishRoutine(s, p, actor, now, fail);
      p.status = "published";
      p.publishedAt = now;
      summary = multi ? "发布 " + (a.ids as string[]).length + " 项多机任务" : "发布常态分配";
      break;
    }
    default:
      fail("无效的排期操作");
  }
  p.updatedAt = now;
  audit(summary, "weekly", p.id, p.weekStart + " 周 · " + (multi ? "多机任务" : "常态分配") + " · " + summary, before, p);
}
