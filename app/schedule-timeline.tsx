"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarClock, ChevronLeft, ChevronRight, Plus, Search, Server, ListFilter } from "lucide-react";
import { chinaDate, resourceSharingMode } from "@/lib/domain";
import { rackDisplayName, resourceRackId, resourceStatusLabels } from "@/lib/resource-policy";
import { resourceSearch } from "@/lib/resource-search";
import ResourceTypeFilter from "./resource-type-filter";
import ListPagination, { useListPagination } from "./list-pagination";
import { calendarRange, customRange, isDedicatedBooking, layoutBookings, layoutGroupAvailability, layoutTimeBlocks, ordinarySummaryRange, shiftDate, timelineTicks, type TimelineRange } from "@/lib/schedule";
import type { Actor, Booking, Group, Resource, ResourceTimeBlock, UsageRequest, WeeklyPlan } from "@/lib/types";
import { availableMoveTarget, compatibleMoveTarget, movableBooking, previewScheduleMoves, type ScheduleMove } from "@/lib/schedule-move";
import { compactRacks } from "@/lib/compact-racks";
import { matchesGroupEmergency, timeBlockDisplayTitle, timeBlockTitle } from "@/lib/resource-time-blocks";
import { scheduleNoteDisplay, scheduleNotes } from "@/lib/schedule-notes";
import { bookingAvailability, priorityLabel } from "@/lib/priority";
import { routinePlanRange } from "@/lib/routine-assignment";

const localInput = (iso: string) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16);
const fullTime = (iso: string) => new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hour12: false,
}).format(new Date(iso));
const groupOrder = new Intl.Collator("zh-CN", { numeric: true });
const groupStorageKey = "visitor-schedule-group-v1";

function rackKey(r: Resource) {
  const rack = resourceRackId(r);
  // A cabinet number can be reused in another room, and an empty value does not identify a cabinet.
  return rack ? JSON.stringify([r.family, r.zone, r.location.trim(), rack]) : JSON.stringify([r.id]);
}

function groupByRack<T>(items: T[], getResource: (item: T) => Resource) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = rackKey(getResource(item));
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function resourceGroupLabel(r: Resource) {
  const zone = r.zone === "green" ? "绿区" : r.zone === "blue" ? "蓝区" : "未登记区域";
  const rack = resourceRackId(r);
  return `${r.family || "未登记类型"} ${rack ? zone + " " + rackDisplayName(rack) : zone}`;
}

type ScheduleMoveContext = {
  actor: Actor;
  requests: UsageRequest[];
  revision: number;
  busy: boolean;
  commit: (moves: ScheduleMove[], revision: number, confirmPriorityReplacement: boolean, onError: (message: string) => void) => Promise<boolean>;
};

function MoveConfirmation({ disabled, replacements, children, onConfirm }: {
  disabled: boolean; replacements: number; children: ReactNode; onConfirm: (confirmed: boolean) => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return <>
    {replacements > 0 && <section className="schedule-move-warning" aria-label="将被替换的高优或紧急排期">
      {children}
      <label className="checkbox-label">
        <input type="checkbox" disabled={disabled} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        确认替换以上 {replacements} 段排期
      </label>
    </section>}
    <button type="button" className="button primary" disabled={disabled || (replacements > 0 && !confirmed)}
      onClick={() => onConfirm(confirmed)}>确认调整</button>
  </>;
}

function nodeNumber(resource: Resource) {
  return Number(resource.name.match(/(?:CPU|节点)[\s_-]*(\d+)$/i)?.[1]);
}

export default function ScheduleTimeline({ resources, bookings, groups, rememberGroup = false, weeklyPlans = [], now, renderCurrentUse, onRangeChange, onDetail, onRoutine, onRequest, onPriority, onTimeBlock, moveContext }: {
  resources: Resource[];
  bookings: Booking[];
  groups: Group[];
  rememberGroup?: boolean;
  weeklyPlans?: WeeklyPlan[];
  now: string;
  renderCurrentUse: (groupId: string) => ReactNode;
  onRangeChange: (range: TimelineRange) => void;
  onDetail: (resource: Resource) => void;
  onRoutine: (resource: Resource, range: TimelineRange, summaryRange: TimelineRange) => void;
  onRequest?: (ids: string[], range: TimelineRange) => void;
  onPriority?: (booking: Booking) => void;
  onTimeBlock?: (resource: Resource, range?: TimelineRange, block?: ResourceTimeBlock) => void;
  moveContext?: ScheduleMoveContext;
}) {
  const [mode, setMode] = useState<"week" | "day" | "range">("day");
  const [date, setDate] = useState(() => chinaDate());
  const [search, setSearch] = useState("");
  const [types, setTypes] = useState<string[] | null>(null);
  const [selectedGroup, setSelectedGroup] = useState("");
  const [moveRevision, setMoveRevision] = useState<number>();
  const [selection, setSelection] = useState<{ cabinet: string; ids: string[] }>();
  const [moves, setMoves] = useState<ScheduleMove[]>([]);
  const [destination, setDestination] = useState("");
  const [moveError, setMoveError] = useState("");
  const [reviewMoves, setReviewMoves] = useState(false);
  const dragged = useRef<{ ids: string[]; anchor: string } | null>(null);
  const editing = !!moveContext && moveRevision !== undefined;
  const selectedTeam = editing ? undefined : groups.find(g => g.id === selectedGroup);
  const group = selectedTeam?.id ?? "";
  const sourceBookings = new Map(bookings.map(b => [b.id, b]));
  const requestById = useMemo(() => new Map(moveContext?.requests.map(request => [request.id, request])), [moveContext?.requests]);
  const pending = new Map(moves.map(move => [move.bookingId, move.resourceId]));
  // Link by the original host, not the draft destination: two tasks may temporarily overlap.
  const linked = useMemo(() => {
    const byId = new Map<string, string[]>();
    if (!editing) return byId;
    const continuous = new Set(weeklyPlans.flatMap(p => (p.v2?.sections.multi.published?.demands ?? [])
      .filter(d => d.continuous).map(d => JSON.stringify([p.id, d.id]))));
    const runs = new Map<string, string[]>();
    for (const b of bookings) {
      const q = requestById.get(b.requestId);
      if (q?.weeklySection !== "multi" || !continuous.has(JSON.stringify([q.weeklyPlanId, q.weeklyDemandId]))
        || !movableBooking(b, q, now)) continue;
      const key = JSON.stringify([q.weeklyPlanId, q.weeklyDemandId, b.resourceId]);
      const ids = runs.get(key) ?? [];
      ids.push(b.id);
      runs.set(key, ids);
      byId.set(b.id, ids);
    }
    return byId;
  }, [editing, requestById, weeklyPlans, bookings, now]);
  const resourceById = new Map(resources.map(resource => [resource.id, resource]));
  const preview = editing && moves.length ? previewScheduleMoves(
    { resources, bookings, requests: moveContext.requests, weeklyPlans }, moves, now, moveContext.actor,
  ) : null;
  const timelineBookings = preview?.schedule?.bookings ?? (editing && moves.length
    ? bookings.map(b => pending.has(b.id) ? { ...b, resourceId: pending.get(b.id)! } : b)
    : bookings);
  const conflicts = preview?.schedule?.conflicts ?? [];
  const routineChanges = preview?.schedule?.routineChanges ?? [];
  const priorityReplacements = preview?.schedule?.priorityReplacements ?? [];
  const stale = editing && moveRevision !== moveContext.revision;
  const moveProblem = moveError || (stale ? "排期已更新。请浏览最新结果后重新确认。" : preview?.error?.message ?? "");

  function bookingCabinet(id: string) {
    const booking = sourceBookings.get(id);
    const resource = booking && resourceById.get(pending.get(id) ?? booking.resourceId);
    return resource && rackKey(resource);
  }

  const moveSelection = selection?.ids.filter(id => bookingCabinet(id) === selection.cabinet) ?? [];

  function selectBooking(id: string) {
    const cabinet = bookingCabinet(id);
    if (!cabinet) return;
    setSelection(previous => {
      const ids = previous?.cabinet === cabinet
        ? previous.ids.filter(value => bookingCabinet(value) === cabinet)
        : [];
      return { cabinet, ids: ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id] };
    });
  }

  function sameTaskInCabinet(id: string) {
    const booking = sourceBookings.get(id);
    const request = booking && requestById.get(booking.requestId);
    const cabinet = bookingCabinet(id);
    if (!booking || !request || !cabinet) return;
    const demand = weeklyPlans.find(plan => plan.id === request.weeklyPlanId)?.v2?.sections.multi.published?.demands
      .find(demand => demand.id === request.weeklyDemandId);
    const ids = bookings.filter(peer => {
      const owner = requestById.get(peer.requestId);
      if (!movableBooking(peer, owner, now)) return false;
      if (bookingCabinet(peer.id) !== cabinet) return false;
      if (owner?.id === request.id) return true;
      return !!request.weeklyPlanId && !!demand && owner?.weeklyPlanId === request.weeklyPlanId
        && owner.weeklyDemandId === request.weeklyDemandId
        && (demand.continuous || peer.startAt === booking.startAt && peer.endAt === booking.endAt);
    }).map(peer => peer.id);
    if (ids.length) return { cabinet, ids };
  }

  function updateDraft(changes: ScheduleMove[]) {
    const next = new Map(pending);
    for (const { bookingId, resourceId } of changes) {
      for (const id of linked.get(bookingId) ?? [bookingId]) {
        if (sourceBookings.get(id)?.resourceId === resourceId) next.delete(id);
        else next.set(id, resourceId);
      }
    }
    setMoves([...next].map(([bookingId, resourceId]) => ({ bookingId, resourceId })));
    setMoveError("");
  }

  function stageResources(ids: string[], anchor: string, targetId: string) {
    const from = sourceBookings.get(anchor);
    const target = resourceById.get(targetId);
    if (!from || !target || !ids.length) return;
    const source = resourceById.get(pending.get(anchor) ?? from.resourceId);
    if (!source) return;
    const sourceIds = new Set(ids.map(id => pending.get(id) ?? sourceBookings.get(id)?.resourceId));
    const targetRack = allRacks.get(rackKey(target)) ?? [];
    const sameSourceRack = source.rack && [...sourceIds].every(id => {
      const resource = id && resourceById.get(id);
      return resource && rackKey(resource) === rackKey(source);
    });
    if (sourceIds.size > 1 && (!sameSourceRack || !target.rack)) {
      setMoveError("跨柜多选请分柜拖动，或者在核对区逐条选择目标机器。");
      return;
    }
    const changes: ScheduleMove[] = [];
    for (const id of ids) {
      const original = sourceBookings.get(id);
      if (!original) return;
      const originalResource = resourceById.get(original.resourceId);
      const current = resourceById.get(pending.get(id) ?? original.resourceId);
      if (!current || !originalResource) return;
      const node = nodeNumber(current);
      const options = targetRack.filter(resource => nodeNumber(resource) === node && availableMoveTarget(resource)
        && compatibleMoveTarget(originalResource, resource));
      const newResource = sourceIds.size === 1 ? target : options.length === 1 ? options[0] : undefined;
      if (!newResource) {
        setMoveError(`目标柜无法匹配 ${current.ip} 的节点号。可以逐台拖动，或在核对区逐条指定。`);
        return;
      }
      changes.push({ bookingId: id, resourceId: newResource.id });
    }
    updateDraft(changes);
    setReviewMoves(false);
    setSelection(undefined);
  }

  function endAdjustment() {
    setMoveRevision(undefined);
    setMoves([]);
    setSelection(undefined);
    setMoveError("");
    setReviewMoves(false);
    setDestination("");
  }
  useEffect(() => {
    setSelectedGroup("");
    if (!rememberGroup) return;
    try { setSelectedGroup(localStorage.getItem(groupStorageKey) ?? ""); }
    catch { /* Filtering still works when browser storage is unavailable. */ }
  }, [rememberGroup]);
  function setGroup(value: string) {
    setSelectedGroup(value);
    if (!rememberGroup) return;
    try {
      if (value) localStorage.setItem(groupStorageKey, value);
      else localStorage.removeItem(groupStorageKey);
    } catch { /* Keep the selection for this page when storage is unavailable. */ }
  }
  const [family, setFamily] = useState("");
  const [zone, setZone] = useState("");
  const [applied, setApplied] = useState(() => calendarRange(date, "day"));
  const [start, setStart] = useState(() => localInput(applied.startAt));
  const [end, setEnd] = useState(() => localInput(applied.endAt));
  const [error, setError] = useState("");
  const range = useMemo(() => mode === "range" ? applied : calendarRange(date, mode), [mode, date, applied]);
  const meeting = editing && weeklyPlans.find(p => p.v2?.meeting && p.v2.sections.multi.published &&
    calendarRange(p.weekStart, "week").startAt <= range.startAt &&
    calendarRange(p.weekStart, "week").endAt > range.startAt && p.endAt && p.endAt > now);
  useEffect(() => { onRangeChange(range); }, [onRangeChange, range]);
  const excelHandover = weeklyPlans.some(p => p.v3?.published && p.endAt && p.endAt > now && p.weekStart <= chinaDate(new Date(now)));
  const summaryRange = ordinarySummaryRange(range, now, excelHandover ? 14 : 12);
  const ticks = timelineTicks(range);
  const span = Date.parse(range.endAt) - Date.parse(range.startAt);
  const groupName = (id: string) => groups.find(g => g.id === id)?.name ?? "历史团队";
  function bookingText(b: Booking, r: Resource) {
    const visibleStart = Math.max(Date.parse(b.startAt), Date.parse(range.startAt));
    const visibleEnd = Math.min(Date.parse(b.endAt), Date.parse(range.endAt));
    const segments = bookingAvailability(b, timelineBookings, resourceSharingMode(r) === "shared", r.timeBlocks);
    const blocked = segments.filter(s => (b.status === "preempted" || s.blockedBy.length || s.blockedByTimeBlocks.length) && Date.parse(s.startAt) < visibleEnd && Date.parse(s.endAt) > visibleStart);
    const blockedDuration = blocked.reduce((sum, s) => sum + Math.min(visibleEnd, Date.parse(s.endAt)) - Math.max(visibleStart, Date.parse(s.startAt)), 0);
    const status = blockedDuration >= visibleEnd - visibleStart ? "已排期 · 暂不可用" : blocked.length ? blocked.some(s => s.blockedByTimeBlocks.length) ? "部分时段不可用" : "部分时段被抢占" : segments.some(s => s.sharedWith.length) ? "同级共享 · 可用" : "可用";
    const label = `${priorityLabel[b.priority]} · ${status} · ${groupName(b.groupId)} · ${b.purpose} · ${fullTime(b.startAt)} — ${fullTime(b.endAt)}${b.status === "released" ? " · 已提前释放" : ""}${blocked.map(s => `\n暂不可用：${fullTime(s.startAt)} — ${fullTime(s.endAt)}，${s.blockedByTimeBlocks.length ? s.blockedByTimeBlocks.map(timeBlockTitle).join("、") : s.blockedBy.length ? s.blockedBy.map(x => `${groupName(x.groupId)} · ${x.purpose}`).join("、") : "已被高优任务抢占"}`).join("")}`;
    return { label, status, isBlocked: blocked.length > 0 };
  }
  const matchesSearch = resourceSearch(search);
  const resourceTypeRank = (type: string) => {
    const value = type.trim().toLowerCase();
    if (value.includes("910c")) return 0;
    if (value.includes("绿区")) return 1;
    if (value.includes("蓝区")) return 2;
    return 3;
  };
  const allRacks = groupByRack(resources, resource => resource);
  const inactiveRacks = new Set([...allRacks]
    .filter(([, members]) => members[0].rack?.trim() && members.every(resource => resource.status === "unavailable"))
    .map(([key]) => key));
  const scheduleResources = resources.filter(resource => !inactiveRacks.has(rackKey(resource)));
  const resourceTypes = [...new Set(scheduleResources.map(r => r.type))]
    .sort((a, b) => resourceTypeRank(a) - resourceTypeRank(b) || groupOrder.compare(a, b));
  const resourceRows = scheduleResources.filter(r => matchesSearch(r) && (types === null || types.includes(r.type))
    && (!family || (r.family || "unset") === family) && (!zone || (r.zone || "unset") === zone))
    .map(resource => {
      const { bars } = layoutBookings(timelineBookings.filter(b => b.resourceId === resource.id && (!group || b.groupId === group)), range, editing);
      const regular = new Map<string, Booking[]>();
      const resourceBookings = timelineBookings.filter(b => b.resourceId === resource.id);
      const currentView = range.startAt <= now && now < range.endAt;
      const activeRoutine = resourceBookings.filter(b => b.status === "scheduled" && !isDedicatedBooking(b) && b.startAt <= now && b.endAt > now);
      const activeEdit = weeklyPlans.some(p => p.routineEdits?.some(edit => edit.resourceId === resource.id && edit.startAt <= now && now < edit.endAt));
      const summaryBookings = currentView && (activeRoutine.length || activeEdit)
        ? activeRoutine
        : layoutBookings(resourceBookings, summaryRange).bars.map(bar => bar.booking)
          .filter(b => !currentView || b.status === "scheduled" && b.endAt > now);
      for (const booking of summaryBookings) {
        if (isDedicatedBooking(booking) || booking.status === "preempted") continue;
        const entries = regular.get(booking.groupId);
        if (entries) entries.push(booking);
        else regular.set(booking.groupId, [booking]);
      }
      return {
        resource, regular,
        routineMatch: !!group && resourceBookings.some(b => b.groupId === group && !isDedicatedBooking(b) &&
          ["scheduled", "released"].includes(b.status) && b.startAt < range.endAt && range.startAt < b.endAt),
        notes: scheduleNoteDisplay(scheduleNotes(weeklyPlans, resource.id, range)),
        blocks: layoutTimeBlocks(resource.timeBlocks ?? [], range),
        availability: group ? layoutGroupAvailability(resource, bookings, group, range) : [],
        elevated: bars.filter(({ booking }) => isDedicatedBooking(booking)),
      };
    })
    .filter(row => !selectedTeam || row.regular.has(group) || row.routineMatch || row.elevated.length > 0
      || row.blocks.bars.some(({ booking }) => matchesGroupEmergency(booking, selectedTeam)));
  const sortedResourceRows = resourceRows.sort((a, b) => {
    const x = a.resource;
    const y = b.resource;
    const typeRank = resourceTypeRank(x.type) - resourceTypeRank(y.type);
    if (typeRank) return typeRank;
    const zoneRank = (x.zone === "green" ? 0 : x.zone === "blue" ? 1 : 2)
      - (y.zone === "green" ? 0 : y.zone === "blue" ? 1 : 2);
    if (zoneRank) return zoneRank;
    return groupOrder.compare(`${x.family ?? ""}/${x.rack ?? ""}/${x.ip}`, `${y.family ?? ""}/${y.rack ?? ""}/${y.ip}`);
  });
  const byRack = groupByRack(sortedResourceRows, row => row.resource);
  const pagination = useListPagination([...byRack.values()].flat(), "schedule-page-size-v1",
    JSON.stringify([search, types, group, family, zone, range.startAt, range.endAt]));
  const pageRacks = groupByRack(pagination.rows, row => row.resource);
  const showTimeBlock = !!onTimeBlock && range.endAt > now;
  const showActions = !!onRequest || showTimeBlock;
  const currentPercent = (Date.parse(now) - Date.parse(range.startAt)) / span * 100;
  function switchMode(next: typeof mode) {
    if (next === "range" && mode !== "range") {
      setApplied(range); setStart(localInput(range.startAt)); setEnd(localInput(range.endAt));
    }
    setError(""); setMode(next);
  }
  const timeline = <section className="panel schedule-panel">
    <div className="section-heading schedule-heading">
      <div>
        <h2>资源时间线</h2>
        <p>{group ? "绿色表示本组常态可用时段，独占任务及停用时段暂停常态使用。" : "左侧为常态使用组，右侧为独占任务与停用时段。"}点击 IP 或组名可查看详情。</p>
      </div>
      {moveContext && !editing && <button type="button" className="button" onClick={() => setMoveRevision(moveContext.revision)}>批量调整排期</button>}
      <div className="schedule-modes" aria-label="排期查看方式">
        {([ ["week", "一周"], ["day", "单日"], ["range", "自定义范围"] ] as const).map(([key, label]) =>
          <button key={key} className={mode === key ? "active" : ""} aria-pressed={mode === key} onClick={() => switchMode(key)}>{label}</button>)}
      </div>
    </div>
    {editing && <section className="schedule-move-panel" aria-label="批量调整草稿">
      <div className="section-tools">
        <strong>批量换机</strong><span>已选 {moveSelection.length} 条 · 草稿 {moves.length} 条</span>
        <button type="button" className="button small" disabled={!moveSelection.length} title="Shift + 点击排期"
          onClick={() => setSelection(sameTaskInCabinet(moveSelection[moveSelection.length - 1]))}>选中本柜同任务</button>
        <button type="button" className="button small" onClick={() => setSelection(undefined)} disabled={!moveSelection.length}>取消选择</button>
        {meeting && !moves.length && !moveSelection.length && <button type="button" className="button small"
          disabled={stale || moveContext.busy} onClick={() => {
            const suggested = compactRacks({ resources, bookings, requests: moveContext.requests }, meeting, now);
            if (!suggested.length) return setMoveError("本周没有可合并到两柜的 16 机任务。");
            setMoveError("");
            setMoves(suggested);
            setReviewMoves(true);
          }}>整理 {meeting.weekStart} 周的 16 机任务</button>}
        <button type="button" className="button small" onClick={endAdjustment}>放弃调整</button>
      </div>
      {moveSelection.length > 0 && <div className="section-tools">
        <select aria-label="移动到目标机器" value={destination} onChange={event => setDestination(event.target.value)}>
          <option value="">选择目标机器</option>
          {scheduleResources.filter(availableMoveTarget)
            .map(resource => <option key={resource.id} value={resource.id}>{resource.ip} · {resource.name}</option>)}
        </select>
        <button type="button" className="button small" disabled={!destination}
          onClick={() => stageResources(moveSelection, moveSelection[0], destination)}>移动所选</button>
      </div>}
      {moveProblem && <p className="schedule-error" role="alert">{moveProblem}</p>}
      {conflicts.length > 0 && <ul className="schedule-move-conflicts">{[...new Set(conflicts)].map(conflict => <li key={conflict}>{conflict}</li>)}</ul>}
      {stale && <button type="button" className="button small" onClick={() => { setMoveRevision(moveContext.revision); setMoveError(""); setReviewMoves(false); }}>按最新排期重新检查</button>}
      {moves.length > 0 && <button type="button" className="button small" onClick={() => setReviewMoves(value => !value)}>{reviewMoves ? "收起变更" : "核对变更"}</button>}
      {reviewMoves && moves.length > 0 && <>
        <ul className="schedule-move-list">{moves.map(move => {
          const booking = sourceBookings.get(move.bookingId);
          return <li key={move.bookingId}>
            <span>{booking ? `${groupName(booking.groupId)} · ${booking.purpose} · ${fullTime(booking.startAt)}–${fullTime(booking.endAt)} · ${resourceById.get(booking.resourceId)?.ip ?? booking.resourceId}` : "排期已变化"} →</span>
            <select aria-label={`调整 ${booking?.purpose ?? move.bookingId} 的目标机器`} value={move.resourceId}
              onChange={event => updateDraft([{ ...move, resourceId: event.target.value }])}>{scheduleResources.filter(availableMoveTarget)
              .map(resource => <option key={resource.id} value={resource.id}>{resource.ip}</option>)}</select>
            <button type="button" className="text-button" onClick={() => {
              if (booking) updateDraft([{ ...move, resourceId: booking.resourceId }]);
              else setMoves(items => items.filter(item => item.bookingId !== move.bookingId));
            }}>{(linked.get(move.bookingId)?.length ?? 0) > 1 ? "撤销关联时段" : "撤销此项"}</button>
          </li>;
        })}</ul>
        {routineChanges.length > 0 && <>
          <strong>同时调整的常态分配</strong>
          <ul className="schedule-move-list" aria-label="常态分配变更">{routineChanges.map(change =>
            <li key={JSON.stringify(change)}>
              <strong>{change.kind === "pause" ? "暂停" : "恢复"}</strong>
              {groupName(change.groupId)} · {change.purpose} · {resourceById.get(change.resourceId)?.ip ?? change.resourceId} · {fullTime(change.startAt)}–{fullTime(change.endAt)}
            </li>
          )}</ul>
        </>}
        <MoveConfirmation key={JSON.stringify([moveRevision, moves])} replacements={priorityReplacements.length}
          disabled={!preview?.schedule || !!conflicts.length || !!stale || moveContext.busy}
          onConfirm={async confirmed => { if (await moveContext.commit(moves, moveRevision, confirmed, setMoveError)) endAdjustment(); }}>
          <ul className="schedule-move-list">{priorityReplacements.map(change =>
            <li key={JSON.stringify(change)}>
              <strong className={`badge ${change.priority === "urgent" ? "red" : "orange"}`}>{priorityLabel[change.priority]}</strong>
              {groupName(change.groupId)} · {change.purpose} · {resourceById.get(change.resourceId)?.ip ?? change.resourceId} · {fullTime(change.startAt)}–{fullTime(change.endAt)}
            </li>
          )}</ul>
        </MoveConfirmation>
      </>}
    </section>}
    <div className="schedule-controls">
      {mode === "range" ? <form className="schedule-range-form" onSubmit={e => {
        e.preventDefault();
        try { setApplied(customRange(start, end)); setError(""); } catch (e) { setError((e as Error).message); }
      }}>
        <label>开始时间<input aria-label="排期开始时间" type="datetime-local" required value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>结束时间<input aria-label="排期结束时间" type="datetime-local" required value={end} onChange={e => setEnd(e.target.value)} /></label>
        <button className="button primary" type="submit">查看范围</button>
      </form> : <div className="section-tools">
        <button className="icon-button border" aria-label={mode === "week" ? "上一周" : "前一天"} onClick={() => setDate(shiftDate(date, mode === "week" ? -7 : -1))}><ChevronLeft size={17} /></button>
        <input className="date-input" aria-label="排期日期" type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} />
        <button className="icon-button border" aria-label={mode === "week" ? "下一周" : "后一天"} onClick={() => setDate(shiftDate(date, mode === "week" ? 7 : 1))}><ChevronRight size={17} /></button>
        <button className="button" onClick={() => setDate(chinaDate())}>{mode === "week" ? "本周" : "今天"}</button>
        {mode === "week" && <span className="muted text-small">周一至周日</span>}
      </div>}
      {error && <p className="schedule-error" role="alert">{error}</p>}
      <p className="schedule-range-label" data-start={range.startAt} data-end={range.endAt}>{fullTime(range.startAt)} — {fullTime(range.endAt)} · 北京时间（结束时刻不含在范围内）</p>
    </div>
    <div className="filters schedule-filters">
      <select aria-label="排期型号筛选" value={family} onChange={e => setFamily(e.target.value)}>
        <option value="">全部类型</option><option value="A3">A3</option><option value="A5">A5</option><option value="unset">未登记类型</option>
      </select>
      <select aria-label="排期区域筛选" value={zone} onChange={e => setZone(e.target.value)}>
        <option value="">全部区域</option><option value="blue">蓝区</option><option value="green">绿区</option><option value="unset">未登记区域</option>
      </select>
      <ResourceTypeFilter types={resourceTypes} selected={types} onChange={setTypes} label="排期类型筛选" allLabel="全部硬件规格" />
      <div className="search"><Search size={16} /><textarea aria-label="搜索排期资源" aria-describedby="schedule-search-help" placeholder="输入 IP，支持多个 IP" rows={1} value={search} onChange={e => setSearch(e.target.value)} /></div>
      <span className="muted text-small">{resourceRows.length} / {scheduleResources.length} 台</span>
      {(search || family || zone || group || types !== null) && <button className="text-button" onClick={() => { setSearch(""); setFamily(""); setZone(""); setGroup(""); setTypes(null); }}>清除筛选</button>}
    </div>
    <p id="schedule-search-help" className="resource-search-help">多个 IP 用空格、逗号或换行分隔；也可搜索名称、规格、位置或备注。悬停组名或排期色条查看事项和起止时间。</p>
    <ListPagination pagination={pagination} label="资源时间线" />
    <div className="table-scroll schedule-scroll" tabIndex={0} aria-label="连续时间排期表，可横向滚动">
      <table className="schedule-table" aria-label="服务器连续时间排期">
        <colgroup><col className="schedule-group-col" /><col className="schedule-ip-col" />{showActions && <col className="schedule-actions-col" />}<col className="schedule-usage-col" /><col /></colgroup>
        <thead><tr><th scope="col" className="schedule-group-cell">类型·区域·机柜</th><th scope="col" className="schedule-ip-cell">IP</th>{showActions && <th scope="col" className="schedule-actions-cell">操作</th>}<th scope="col" className="schedule-usage-cell">使用组</th><th scope="col" className="timeline-header">
          <div className="timeline-axis" aria-label="连续时间刻度">
            {ticks.map((tick, i) => <span key={tick.at} className={`timeline-tick ${i === ticks.length - 1 ? "last" : ""}`} style={{ left: `${tick.percent}%` }}>
              <strong>{new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" }).format(new Date(tick.at))}</strong>
              <small>{span > 3 * 86400000 && i < ticks.length - 1
                ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", weekday: "short" }).format(new Date(tick.at))
                : localInput(tick.at).slice(11)}</small>
            </span>)}
          </div>
        </th></tr></thead>
        {[...pageRacks].map(([key, rows]) => {
          const merged = rows.length > 1 && rows.length === allRacks.get(key)?.length;
          return <tbody key={key}>{rows.map(({ resource: r, regular, elevated, notes, blocks, availability }, i) => <tr key={r.id}>
          {(!merged || i === 0) && <th className="schedule-group-cell" scope={merged ? "rowgroup" : "row"} rowSpan={merged ? rows.length : undefined}>{resourceGroupLabel(r)}</th>}
          <td className={`schedule-ip-cell${notes.smoke.length ? " is-smoke" : ""}`}>
            <button className="schedule-resource-info" aria-label={`查看服务器 ${r.ip} 详情`} onClick={() => onDetail(r)}>{r.ip}</button>
            {!!notes.smoke.length && <div><span className="schedule-smoke-tag" title={notes.smoke.join("\n")}>冒烟</span></div>}
            {!!notes.other.length && <div className="schedule-ip-notes">
              {notes.other.map(({ weekStart, note }) => <div key={weekStart}>{notes.other.length > 1 && <strong>{weekStart} 周</strong>}{note}</div>)}
            </div>}
          </td>
          {showActions && <td className="schedule-actions-cell"><div className="schedule-row-actions">
            {onRequest && <button className="icon-button schedule-apply" aria-label="申请" title={r.status !== "available" ? resourceStatusLabels[r.status] : range.endAt <= now ? "历史排期" : "申请此服务器"} disabled={r.status !== "available" || range.endAt <= now} onClick={() => onRequest([r.id], range)}><Plus size={15} /></button>}
            {showTimeBlock && <button className="icon-button schedule-apply" title="标记时段" aria-label={`标记时段 ${r.ip}`} onClick={() => onTimeBlock(r, { startAt: range.startAt < now ? now : range.startAt, endAt: range.endAt })}><CalendarClock size={15} /></button>}
          </div></td>}
          <td className="schedule-usage-cell">
            {regular.size ? <div className="schedule-usage-list">{[...regular].sort(([a], [b]) => groupOrder.compare(groupName(a), groupName(b))).map(([groupId, entries]) =>
              <button key={groupId} className="schedule-usage-name" title={entries.map(b => `${groupName(b.groupId)} · ${fullTime(b.startAt)} — ${fullTime(b.endAt)}`).join("\n")} onClick={() => onRoutine(r, range, summaryRange)}>{groupName(groupId)}</button>
            )}</div> : moveContext && r.status === "available" && range.endAt > now && weeklyPlans.some(p =>
              routinePlanRange(p, r.id, range, now))
              ? <button className="schedule-usage-name muted" aria-label="分配常态使用组" onClick={() => onRoutine(r, range, summaryRange)}>—</button>
              : <span className="muted" aria-label="无常态使用组">—</span>}
          </td>
          <td className={`timeline-cell${editing ? " schedule-move-target" : ""}`}
            onDragOver={editing ? event => { if (dragged.current) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; } } : undefined}
            onDrop={editing ? event => {
              const plan = dragged.current;
              if (!plan) return;
              event.preventDefault();
              dragged.current = null;
              stageResources(plan.ids, plan.anchor, r.id);
            } : undefined}>
            <div className="timeline-guides" aria-hidden="true">
            {ticks.map(tick => <i key={tick.at} className="timeline-gridline" style={{ left: `${tick.percent}%` }} aria-hidden="true" />)}
            {currentPercent >= 0 && currentPercent < 100 && <i className="timeline-now" style={{ left: `${currentPercent}%` }} title="当前时间" aria-hidden="true" />}
            </div>
            <div className="timeline-track" style={{ height: `calc(${Math.max(blocks.lanes, ...elevated.map(bar => bar.lane + 1))} * var(--timeline-lane-height) + 12px)` }}>
            {!group && !elevated.length && !blocks.bars.length && (r.status !== "available" || !regular.size) && <span className="timeline-empty">{r.status !== "available" ? resourceStatusLabels[r.status] : "暂无排期"}</span>}
            {availability.map(segment => {
              const status = segment.available ? "常态时段可用" : "常态时段不可用";
              const label = `${groupName(group)} · ${status} · ${fullTime(segment.startAt)} — ${fullTime(segment.endAt)}${segment.reason ? ` · ${segment.reason}` : ""}`;
              return <button key={segment.startAt} className={`booking-chip timeline-booking timeline-ordinary ${segment.available ? "is-available" : "is-unavailable"}`} style={{ left: `${segment.left}%`, width: `${segment.width}%`, top: "6px" }} title={label} aria-label={label} onClick={() => onDetail(r)}>
                <span className="timeline-summary">{segment.available ? "可用" : "不可用"}</span>
              </button>;
            })}
            {blocks.bars.map(({ booking: block, lane, left, width, continuesBefore, continuesAfter }) => {
              const title = timeBlockDisplayTitle(block, groups);
              const label = `${title} · ${fullTime(block.startAt)} — ${fullTime(block.endAt)} · 预约使用权暂停，原排期保留`;
              return <button key={block.id} className={`booking-chip timeline-booking timeline-time-block time-block-${block.kind}`} style={{ left: `${left}%`, width: `${width}%`, top: `calc(${lane} * var(--timeline-lane-height) + 6px)` }} aria-label={label} title={`${label}${onTimeBlock && block.endAt > now ? "\n点击编辑时段标记" : ""}`} onClick={() => onTimeBlock && block.endAt > now ? onTimeBlock(r, undefined, block) : onDetail(r)}><span className="timeline-summary">{continuesBefore ? "‹ " : ""}<strong>{title}</strong>{continuesAfter ? " ›" : ""}</span></button>;
            })}
            {elevated.map(({ booking: b, lane, left, width, continuesBefore, continuesAfter }) => {
              const { label: bookingLabel, status, isBlocked } = bookingText(b, r);
              const label = b.priority === "normal" && isDedicatedBooking(b) ? `历史任务 · ${bookingLabel}` : bookingLabel;
              const editable = !!onPriority && b.status === "scheduled" && b.endAt > now;
              const eligibleForMove = !!moveContext && movableBooking(sourceBookings.get(b.id) ?? b, requestById.get(b.requestId), now);
              const canMove = editing && eligibleForMove;
              const isSelected = moveSelection.includes(b.id);
              const hint = [!editing && editable ? "点击调整优先级" : "", eligibleForMove ? "Shift 点击选中本柜同任务" : ""].filter(Boolean);
              return <button key={b.id} className={`booking-chip timeline-booking priority-${b.priority}${pending.has(b.id) ? " schedule-move-draft" : ""}${isSelected ? " schedule-move-selected" : ""}`} style={{ left: `${left}%`, width: `${width}%`, top: `calc(${lane} * var(--timeline-lane-height) + 6px)` }} title={[label, ...hint].join("\n")} aria-label={label}
                aria-pressed={canMove ? isSelected : undefined} draggable={canMove}
                onDragStart={canMove ? event => {
                  dragged.current = { ids: isSelected ? moveSelection : [b.id], anchor: b.id };
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", b.id);
                } : undefined} onDragEnd={canMove ? () => { dragged.current = null; } : undefined}
                onClick={event => {
                  if (event.shiftKey && moveContext) {
                    if (!editing) setMoveRevision(moveContext.revision);
                    const next = eligibleForMove ? sameTaskInCabinet(b.id) : undefined;
                    setSelection(next);
                    setMoveError(next ? "" : "请选择尚未开始且可调整的完整排期。");
                  } else if (canMove) selectBooking(b.id);
                  else if (!editing && editable) onPriority!(b);
                  else onDetail(r);
                }} data-booking-id={b.id}>
                <span className="timeline-summary">{continuesBefore ? "‹ " : ""}<strong>{groupName(b.groupId)}</strong><span> · {b.purpose}</span>{continuesAfter ? " ›" : ""}</span>
                {(isBlocked || b.status === "released") && <small className="timeline-availability">{b.status === "released" ? "已提前释放" : status}</small>}
              </button>;
            })}
          </div>
          </td>
        </tr>)}</tbody>;
        })}
      </table>
      {!resourceRows.length && <div className="empty"><Server size={28} /><h3>{resources.length ? "没有符合条件的排期资源" : "添加资源后即可查看排期"}</h3></div>}
    </div>
    <ListPagination pagination={pagination} label="资源时间线" bottom />
    <div className="schedule-legend priority-legend">{group && <><span><i className="priority-swatch ordinary-available" />常态时段可用</span><span><i className="priority-swatch ordinary-unavailable" />常态时段不可用</span></>}{resourceRows.some(row => row.elevated.some(({ booking }) => booking.priority === "normal")) && <span><i className="priority-swatch normal" />历史普通任务</span>}<span><i className="priority-swatch high" />{group ? "独占任务 · 高优" : "高优"}</span><span><i className="priority-swatch urgent" />{group ? "独占任务 · 紧急" : "紧急"}</span><span><i className="priority-swatch time-block-emergency" />紧急占用标记</span><span><i className="priority-swatch time-block-upgrade" />正在升级</span></div>
  </section>;
  return <>
    <div className="filters schedule-page-filters">
      <label className={`schedule-group-filter ${group ? "is-filtered" : ""}`}>
        <span><ListFilter size={16} />使用组</span>
        <select aria-label="排期组筛选" value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">全部团队</option>{groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>
    </div>
    {renderCurrentUse(group)}
    {timeline}
  </>;
}
