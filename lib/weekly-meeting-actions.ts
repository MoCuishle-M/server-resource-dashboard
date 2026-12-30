import type { Action, Actor, GreenMachine, MeetingPool, State, WeeklyPlan, WeeklySectionName, WorkspaceDemand, WorkspaceSection } from "./types";
import { intakePoolOf } from "./weekly-intake";
import { normalizeRackId, rackEnabled } from "./resource-policy";
import { calendarRange } from "./schedule";
import { blueA5, chinaStamp } from "./weekly-workspace";
import {
  canStartMeeting,
  consecutive,
  editRoutineShares,
  meetingBounds,
  meetingGroups,
  meetingScopeSnapshot,
  meetingMulti,
  meetingPools,
  poolSlots,
  meetingRoutine,
  meetingSlots,
  meetingStage,
  priorRoutine,
  rackOf,
  physicalRackKey,
  taskTags,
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
  function list(v: unknown, label: string, limit = 200): string[] {
    if (!Array.isArray(v) || v.length > limit || v.some((x) => typeof x !== "string") || new Set(v).size !== v.length)
      fail(label + "无效");
    return v;
  }
  function count(v: unknown, min = 0, cards = false) {
    const max = cards ? 32768 : 200;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
      fail((cards ? "卡数" : "台数") + "应为" + min + "至" + max + "的整数");
    return v;
  }
  function config() {
    const resourceIds = list(a.resourceIds, "机器清单"),
      groups = list(a.groups, "参与组"),
      reservedRacks = [...new Set(list(a.reservedRacks, "常占柜").map(rack => normalizeRackId(rack)))];
    const pool = s.resources.filter((r) => resourceIds.includes(r.id) && blueA5(r) && rackEnabled(r, s.settings));
    const green: GreenMachine[] = [];
    if (a.green !== undefined) {
      if (!Array.isArray(a.green) || a.green.length > 500) fail("绿区机器清单无效");
      for (const entry of a.green) {
        const resource = s.resources.find(r => r.id === entry?.resourceId);
        const poolId = resource && intakePoolOf(resource);
        if (!resource || !rackEnabled(resource, s.settings) || !poolId || poolId === "blue-a5" || resource.status !== "available" ||
            green.some(m => m.resourceId === resource.id) || poolId !== entry.poolId)
          fail("请选择可用且不重复的绿区 A3 机器");
        if (!Number.isInteger(entry.cards) || entry.cards < 1 || entry.cards > 128) fail("可用卡数应为1至128的整数");
        green.push({ resourceId: resource.id, poolId, cards: entry.cards });
      }
    }
    if (
      (!resourceIds.length && !green.length) ||
      pool.length !== resourceIds.length ||
      reservedRacks.some((rack) => !pool.some((r) => physicalRackKey(r) === rack || rackOf(r) === rack))
    )
      fail("请选择有效的蓝区 A5 裸机和常占柜");
    if (!groups.length || groups.some((id) => !meetingGroups(s).some((g) => g.id === id))) fail("请选择参与组");
    const reservedKeys = [...new Set(pool.filter(r => reservedRacks.some(key => key === physicalRackKey(r) || key === rackOf(r))).map(physicalRackKey))];
    return { resourceIds, groups, reservedRacks: reservedKeys, green };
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
      if (Object.keys(existing.v3!.pools).length && a.confirmScope !== true)
        fail("请确认已配置的机器范围", 409);
    } else if (existing) fail("该周已有计划，请打开已有计划", 409);
    const { startAt, endAt } = meetingBounds(weekStart);
    if (endAt <= now) fail("该周已结束");
    const { resourceIds, groups, reservedRacks, green } = config();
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
        meeting: { reservedRacks, green },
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
  const p = s.weeklyPlans.find((x) => x.id === a.planId) ?? fail("周计划不存在", 404);
  if (!p?.v2?.meeting) fail("周计划不存在", 404);
  if (p.endAt! <= now) fail("本周已结束", 409);
  const w = p.v2,
    before = structuredClone(p);
  if (a.type === "weekly.meeting.config" && a.scopeSnapshot !== undefined) {
    if (a.scopeSnapshot !== meetingScopeSnapshot(p))
      fail("本周分配范围已变更，请重新打开并核对后保存", 409);
  } else if (a.editRevision !== undefined && a.editRevision !== s.revision) {
    fail("排期已更新，请重新核对本次修改", 409);
  }
  const part = a.section as WeeklySectionName;
  if (part !== "day" && part !== "multi") fail("排期类型无效");
  if (part === "day" && !p.resourceIds?.length && a.type !== "weekly.meeting.config") fail("本周未开放白天分配");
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
  function slots(value: unknown, poolId: MeetingPool = "blue-a5") {
    const ids = list(value, "时段");
    const times = poolSlots(p, poolId);
    if (!consecutive(times, ids)) fail("请选择相邻的开放时段");
    const chosen = times.filter((x) => ids.includes(x.id));
    if (chosen[0].startAt < now) fail("时段已开始，请重新选择", 409);
    return chosen.map((x) => x.id);
  }
  function editable(id: unknown) {
    const d = sec.demands.find((x) => x.id === id);
    if (!d || d.publishedAt) fail("需求不存在或已发布", 409);
    if (!admin && d.groupId !== actor.groupId) fail("只能修改本组需求", 403);
    return d;
  }
  const poolOf = (d: WorkspaceDemand): MeetingPool => d.poolId ?? "blue-a5";
  // A group's own ranking runs 1..n within one pool and covers only the tasks it
  // can still change, so publishing or withdrawing one closes the gap it leaves.
  function renumber(groupId: string, poolId: MeetingPool) {
    const peers = sec.demands.filter((d) => !d.publishedAt && d.groupId === groupId && poolOf(d) === poolId);
    peers
      .sort((a, b) => (a.groupRank ?? Number.MAX_SAFE_INTEGER) - (b.groupRank ?? Number.MAX_SAFE_INTEGER))
      .forEach((d, i) => {
        d.groupRank = i + 1;
      });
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
      const { resourceIds, groups, reservedRacks, green } = config();
      if (Object.values(w.sections).some((x) => x.demands.some((d) => !groups.includes(d.groupId))))
        fail("请先处理退出组的需求");
      p.resourceIds = resourceIds;
      w.participantGroupIds = groups;
      w.meeting = { ...w.meeting, reservedRacks, green };
      if ((!resourceIds.length && w.sections.day.demands.length) ||
          w.sections.multi.demands.some(d => !meetingPools(p).includes(d.poolId ?? "blue-a5")))
        fail("请先处理该资源池的需求");
      summary = "调整资源范围";
      break;
    }
    case "weekly.meeting.save": {
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 100) fail("请填写 1 至 100 条需求");
      const picking = a.manualResourceIds !== undefined || a.sharedResourceIds !== undefined || a.quantity !== undefined;
      const touched = new Set<string>();
      if (picking) {
        negotiateOnly();
        if (multi || a.items.length !== 1) fail("请逐组编辑白天常态分配");
        if (a.editRevision !== s.revision) fail("排期已更新，请重新核对机器", 409);
      }
      for (const raw of a.items) {
        if (!raw || typeof raw !== "object") fail("需求格式错误");
        const v = raw as Partial<WorkspaceDemand>;
        const old = v.id ? editable(v.id) : undefined;
        const groupId = text(v.groupId, "使用组");
        if (!admin && groupId !== actor.groupId) fail("只能填写本组需求", 403);
        if (!w.participantGroupIds.includes(groupId) || (old && old.groupId !== groupId)) fail("使用组无效");
        if (!multi && sec.demands.some((x) => x.groupId === groupId && x !== old)) fail("每组只能有一份常态需求");
        const poolId = v.poolId ?? old?.poolId ?? "blue-a5";
        if ((!multi && poolId !== "blue-a5") || (old && poolId !== (old.poolId ?? "blue-a5")) ||
            !meetingPools(p).includes(poolId)) fail("资源池未开放或已变更");
        const desired = count(v.desired, multi ? 1 : 0, poolId !== "blue-a5");
        const slotIds = multi ? slots(v.slotIds, poolId) : [];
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
          applicantName: picking && old ? old.applicantName : actor.displayName,
        };
        if (multi) {
          if (poolId !== "blue-a5") d.poolId = poolId;
          d.operator = { name: text(v.operator?.name, "使用人", 80) };
          d.taskTags = list(v.taskTags ?? [], "任务标签");
          if (d.taskTags.some((t) => !(taskTags as readonly string[]).includes(t))) fail("任务标签无效");
          d.high = !!old?.high;
          if (old?.groupRank !== undefined) d.groupRank = old.groupRank;
          touched.add(groupId + "/" + poolId);
          if (old?.manualResourceIds) {
            if (old.desired !== desired || old.slotIds.join() !== slotIds.join())
              fail("请先在调整中恢复自动分配，再修改卡数或时段");
            d.manualResourceIds = old.manualResourceIds;
          }
          d.requestedSlotIds = old && old.slotIds.join() === slotIds.join() ? old.requestedSlotIds : slotIds.slice();
        }
        if (old?.desired === desired) d.negotiated = old.negotiated;
        if (picking) {
          if (a.quantity !== undefined) d.negotiated = count(a.quantity);
          const ids = list(a.manualResourceIds, "手选机器清单");
          const shared = list(a.sharedResourceIds ?? [], "共用机器清单");
          if (shared.some((id) => !ids.includes(id))) fail("只能共用本组选中的机器");
          const other = sec.allocations.filter((x) => x.demandId !== d.id);
          const { flex, owners } = meetingRoutine(s, p, now);
          if (ids.length) {
            if (ids.length !== (d.negotiated ?? desired)) fail("手选机器数量须与拟定台数一致");
            if (ids.some((id) => !flex.some((r) => r.id === id))) fail("请选择其他柜中可分配的机器", 409);
            for (const id of ids) {
              const peers = (owners.get(id) ?? []).filter((x) => x !== groupId);
              if (peers.length > 1) fail("该机器已有两个组共用", 409);
              if (shared.includes(id) && !peers.length) fail("共用机器原分配已变化，请重新选机", 409);
            }
            if (other.some((x) => x.locked && x.resourceIds.some((id) => ids.includes(id) && !shared.includes(id))))
              fail("机器已由其他组手选，请重新选择", 409);
            other.push({ demandId: d.id, slotId: "day", resourceIds: ids.slice(), locked: true });
          }
          if (ids.length || sec.allocations.some((x) => x.demandId === d.id) || d.negotiated === 0)
            w.meeting!.dayShares = editRoutineShares(p, owners, groupId, shared);
          sec.allocations = other;
        } else if (!multi && sec.allocations.some((x) => x.locked && x.demandId === d.id && x.resourceIds.length !== (d.negotiated ?? desired))) {
          fail("请在编辑中同步调整手选机器");
        }
        if (old) sec.demands[sec.demands.indexOf(old)] = d;
        else sec.demands.push(d);
      }
      for (const key of touched) renumber(key.slice(0, key.lastIndexOf("/")), key.slice(key.lastIndexOf("/") + 1) as MeetingPool);
      summary = "保存 " + a.items.length + " 条需求";
      break;
    }
    case "weekly.meeting.remove": {
      const d = editable(a.id);
      sec.demands = sec.demands.filter((x) => x !== d);
      sec.allocations = sec.allocations.filter((x) => x.demandId !== d.id);
      if (multi) renumber(d.groupId, poolOf(d));
      if (!multi) w.meeting!.dayShares = w.meeting!.dayShares?.filter((x) => !x.groupIds.includes(d.groupId));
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
      if (!!source.manualResourceIds !== !!target.manualResourceIds) fail("请先恢复自动分配，再移动顺序");
      slots(source.slotIds, source.poolId);
      slots(target.slotIds, target.poolId);
      // Only reorder the positions occupied by peers in this slot. Other
      // priority tiers keep their tie-breaks even if stars change later.
      const indices = sec.demands.flatMap((d, i) =>
        !d.publishedAt && !!d.high === !!source.high && !!d.manualResourceIds === !!source.manualResourceIds &&
        d.slotIds.includes(slotId) ? [i] : [],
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
    case "weekly.meeting.rank": {
      if (!multi) fail("仅多机任务可调整组内顺序");
      if (admin) fail("组内顺序由该组接口人排列", 403);
      if (stage !== "collecting") fail("已进入协商，组内顺序已固定", 409);
      const source = editable(a.id);
      const target = editable(a.targetId);
      if (source === target) fail("请选择不同的两项任务");
      if (source.groupId !== target.groupId || poolOf(source) !== poolOf(target))
        fail("只能在本组同一资源池内调整顺序");
      renumber(source.groupId, poolOf(source));
      const peers = sec.demands
        .filter((d) => !d.publishedAt && d.groupId === source.groupId && poolOf(d) === poolOf(source))
        .sort((x, y) => x.groupRank! - y.groupRank!);
      const to = peers.indexOf(target);
      peers.splice(peers.indexOf(source), 1);
      peers.splice(to, 0, source);
      peers.forEach((d, i) => {
        d.groupRank = i + 1;
      });
      summary = "调整本组任务顺序";
      break;
    }
    case "weekly.meeting.adjust": {
      negotiateOnly();
      if (!Array.isArray(a.items) || !a.items.length || a.items.length > 200) fail("请填写调整内容");
      const checkHosts = new Set<WorkspaceDemand>();
      for (const item of a.items) {
        const d = editable(item?.id);
        if (item.quantity !== undefined) {
          const cards = !!d.poolId && d.poolId !== "blue-a5";
          const n = count(item.quantity, 0, cards);
          if (multi && n > d.desired) fail(cards ? "不能超过申请卡数" : "不能超过申请台数");
          if (!multi && sec.allocations.some((x) => x.locked && x.demandId === d.id && x.resourceIds.length !== n))
            fail("请在编辑中同步调整手选机器");
          if (!multi && (w.meeting!.dayShares ?? []).filter((x) => x.groupIds.includes(d.groupId)).length > n)
            fail("请在编辑中同步调整共用机器");
          d.negotiated = n;
        }
        if (multi && item.slotIds !== undefined) {
          d.slotIds = slots(item.slotIds, d.poolId);
          d.continuous = d.slotIds.length > 1;
        }
        if (multi && item.high !== undefined) d.high = item.high === true;
        if (item.manualResourceIds !== undefined) {
          if (!multi || !d.poolId || d.poolId === "blue-a5") fail("仅绿区多机任务可指定机器");
          if (a.editRevision !== s.revision) fail("排期已更新，请重新核对机器", 409);
          const ids = list(item.manualResourceIds, "手选机器清单", 500);
          if (ids.length) d.manualResourceIds = ids;
          else delete d.manualResourceIds;
        }
        if (d.manualResourceIds && (item.manualResourceIds || item.quantity !== undefined || item.slotIds)) checkHosts.add(d);
      }
      const previews = new Map<MeetingPool, ReturnType<typeof meetingMulti>>();
      for (const d of checkHosts) {
        if (!d.manualResourceIds) continue;
        const pool = d.poolId!;
        if (!previews.has(pool)) previews.set(pool, meetingMulti(s, p, now, pool));
        const preview = previews.get(pool)!;
        const options = new Set(preview.manualOptions(d.id, d.slotIds, !!d.high).map(r => r.id));
        if (!preview.assignments.has(d.id) || d.manualResourceIds.some(id => !options.has(id)))
          fail("手选机器不可用或与协商卡数不符，请重新选机", 409);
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
