"use client";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { CalendarDays, Plus, SlidersHorizontal, Star, GripVertical, Check, ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import type { MeetingPool, PublicState, WeeklyPlan, WeeklySectionName, WeeklySlot, WorkspaceDemand } from "@/lib/types";
import { weeklyPools } from "@/lib/weekly-excel-plan";
import { calendarRange, shiftDate } from "@/lib/schedule";
import { chinaStamp } from "@/lib/weekly-workspace";
import { excludedResourceIds, legacyPlanningResources } from "@/lib/resource-policy";
import {
  canStartMeeting,
  consecutive,
  duration,
  enabledReservedRacks,
  isCoordinatingWeek,
  meetingBounds,
  meetingMulti,
  meetingPools,
  meetingRoutine,
  meetingStage,
  machineLabel,
  rackOf,
  physicalRackKey,
  meetingRackLabel,
  shiftSlots,
} from "@/lib/weekly-meeting";
import {
  DemandForm,
  Dialog,
  Setup,
  Slots,
  groupName,
  reservedSummary,
  slotClock,
  slotDays,
  slotLabel,
  taskTags,
  type Run,
} from "./meeting-forms";
import { Planner } from "./weekly-workspace";
import WeeklyAllocation from "./weekly-allocation";
import WeeklyExcelPlan, { SyncProgress } from "./weekly-excel-workspace";
import WeeklyIntake from "./weekly-intake";
import "./weekly-meeting.css";

type Props = { state: PublicState; busy: boolean; onAction: Run; onDirty: (v: boolean) => void; openSchedule: () => void };
type PlanProps = Props & { plan: WeeklyPlan };
const fmt = (n: number) => Number(n.toFixed(1));
const resourceNames = (s: PublicState, ids: string[]) =>
  ids
    .flatMap((id) => {
      const r = s.resources.find((x) => x.id === id);
      return r ? [machineLabel(r)] : [];
    })
    .sort((a, b) => a.localeCompare(b, "zh", { numeric: true }))
    .join("、");

function slotRow(t: WeeklySlot, split: boolean) {
  switch (chinaStamp(t.startAt).slice(11)) {
    case "00:00":
      return "6";
    case "09:00":
      return chinaStamp(t.endAt).endsWith("14:00") ? "2 / 4" : "2";
    case "12:00":
      return split ? "3" : "2 / 4";
    case "14:00":
      return "4";
    default:
      return split ? "5" : "4 / 6";
  }
}

export default function WeeklyMeeting(props: Props) {
  const { state: s, busy, onAction: run, onDirty } = props;
  const today = chinaStamp(s.now).slice(0, 10);
  const monday = chinaStamp(calendarRange(today, "week").startAt).slice(0, 10);
  const upcoming = today === monday ? monday : shiftDate(monday, 7);
  const [showArchives, setShowArchives] = useState(false);
  const archives = s.weeklyPlans.filter(p => (p.v2 || p.v3) && !isCoordinatingWeek(p, s.now));
  const plans = s.weeklyPlans
    .filter((p) => isCoordinatingWeek(p, s.now) || showArchives && archives.includes(p))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const preferred = plans.find((p) => p.weekStart === upcoming) ?? plans[0];
  const [week, setWeek] = useState(preferred?.weekStart),
    [setup, setSetup] = useState<{ week: string; plan?: WeeklyPlan }>(),
    [dirty, setDirty] = useState(false);
  const plan = plans.find((p) => p.weekStart === week) ?? preferred;
  const legacy = plan && !plan.v2?.meeting ? { ...s, resources: legacyPlanningResources(s) } : s;
  const blank = plan && canStartMeeting(s, plan, s.now);
  const range = blank ? meetingBounds(plan.weekStart) : plan?.v2 && { startAt: plan.v2.startAt, endAt: plan.endAt! };
  let next = upcoming;
  while (s.weeklyPlans.some((p) => p.weekStart === next)) next = shiftDate(next, 7);
  const admin = s.actor.role === "admin";
  const receipts = admin ? s.weeklyPlans.filter((p) => !p.v3?.workflow && p.v3?.published?.hosts.length && p.endAt! > s.now) : [];
  useEffect(() => {
    setWeek(plan?.weekStart);
  }, [plan?.weekStart]);
  useEffect(() => {
    onDirty(dirty || !!setup);
    return () => onDirty(false);
  }, [onDirty, dirty, setup]);
  return (
    <div className="wm">
      <div className="wm-top">
        <div className="wm-line">
          <CalendarDays size={18} />
          {plan ? (
            <>
              <select
                aria-label="排期周"
                value={plan.weekStart}
                disabled={busy}
                onChange={(e) => {
                  if (!dirty || window.confirm("放弃未保存的更改？")) {
                    setDirty(false);
                    setWeek(e.target.value);
                  }
                }}
              >
                {plans.map((p) => (
                  <option key={p.id} value={p.weekStart}>
                    {p.weekStart} 周
                  </option>
                ))}
              </select>
              {range && (
                <span>
                  {chinaStamp(range.startAt).slice(11)} 至 {chinaStamp(range.endAt).slice(5).replace("-", "/")}
                </span>
              )}
            </>
          ) : (
            <span>暂无待协调的周计划</span>
          )}
          {!!archives.length && <button type="button" className="text-button" aria-pressed={showArchives} disabled={busy || dirty} onClick={() => setShowArchives(!showArchives)}>
            {showArchives ? "收起历史周次" : "查看历史周次"}
          </button>}
        </div>
        {admin && (
          <div className="wm-line">
            {plan?.v2?.meeting && !plan.publishedAt && plan.endAt! > s.now && (
              <button className="button" disabled={busy || dirty} onClick={() => setSetup({ week: plan.weekStart, plan })}>
                <SlidersHorizontal size={16} />
                分配范围
              </button>
            )}
            <button
              className={"button" + (!plan ? " primary" : "")}
              disabled={busy || dirty}
              onClick={() => setSetup({ week: next })}
            >
              <Plus size={16} />
              新建周计划
            </button>
          </div>
        )}
      </div>
      {plan ? (
        blank ? (
          <section className="panel wm-empty">
            {admin ? (
              <button className="button primary" disabled={busy} onClick={() => setSetup({ week: plan.weekStart, plan })}>
                <SlidersHorizontal size={16} />
                设置分配范围
              </button>
            ) : "等待管理员开放本周需求收集。"}
          </section>
        ) : plan.v3?.workflow === "intake" ? (
          <WeeklyIntake key={plan.id} s={legacy} p={plan} busy={busy} run={run} onDirty={setDirty} openSchedule={props.openSchedule} />
        ) : plan.v3 ? (
          <div className="weekly-workspace weekly-excel">
            <WeeklyExcelPlan key={plan.id} s={legacy} p={plan} busy={busy} run={run} onDirty={setDirty} />
          </div>
        ) : plan.v2?.meeting ? (
          <Meeting
            key={plan.id + ":" + meetingPools(plan).join("/") + ":" + s.actor.userId + ":" + s.actor.role}
            {...props}
            onDirty={setDirty}
            plan={plan}
            configure={() => setSetup({ week: plan.weekStart, plan })}
          />
        ) : (
          <Existing key={plan.id} {...props} state={legacy} onDirty={setDirty} plan={plan} />
        )
      ) : (
        <div className="panel wm-empty">
          已发布的安排可在「使用排期」查看。
        </div>
      )}
      {receipts.length > 0 && (
        <details className="panel weekly-excel-overview">
          <summary>服务器同步回执</summary>
          {receipts.map((p) => (
            <div key={p.id}>
              <strong>{p.weekStart} 周</strong>
              <SyncProgress p={p} demo={s.demo} />
            </div>
          ))}
        </details>
      )}
      {setup && (
        <Setup
          s={s}
          busy={busy}
          week={setup.week}
          plan={setup.plan}
          openWeek={(date) => {
            setWeek(date);
            setSetup(undefined);
          }}
          close={() => setSetup(undefined)}
          save={async (a) => {
            if (await run(a)) {
              setSetup(undefined);
              if (a.weekStart) setWeek(String(a.weekStart));
            }
          }}
        />
      )}
    </div>
  );
}

// Finish existing weeks in place without exposing another entry point or changing their dates.
function Existing({ plan, ...props }: PlanProps) {
  const [sheet, setSheet] = useState(false),
    [part, setPart] = useState<WeeklySectionName>("day");
  if (sheet)
    return (
      <WeeklyAllocation
        {...props}
        state={{ ...props.state, weeklyPlans: [plan] }}
        planId={plan.id}
        section={part}
        onSelect={(_, v) => setPart(v)}
        onBack={(_, v) => {
          setSheet(false);
          setPart(v);
        }}
      />
    );
  return (
    <div className="weekly-workspace">
      <Planner
        {...props}
        plan={plan}
        section={part}
        onSelect={(_, v) => setPart(v)}
        onOpenAllocation={(_, v) => {
          setSheet(true);
          setPart(v);
        }}
      />
    </div>
  );
}

type Edit =
  | { kind: "edit"; d?: WorkspaceDemand; slot?: string }
  | { kind: "move"; d: WorkspaceDemand; slots: string[]; manual?: string[]; high?: boolean; quantity?: string }
  | { kind: "publish"; revision: number };

type TaskDrag = { id: string; slotId: string; revision: number };
type DropMark = { slotId: string; before?: string; after?: string };

// Dropping on another card takes its position. Include the gaps and the
// unused space above and below the stack in the first/last drop targets.
function dropTarget(e: DragEvent<HTMLDivElement>, tasks: WorkspaceDemand[]) {
  const stack = e.currentTarget.querySelector(".wm-chips");
  if (!stack) return;
  const { top, bottom } = stack.getBoundingClientRect();
  const y = Math.max(top, Math.min(e.clientY, bottom));
  const cards = Array.from(stack.querySelectorAll(".wm-chip"));
  const index = cards.findIndex((card) => card.getBoundingClientRect().bottom >= y);
  return tasks[index === -1 ? tasks.length - 1 : index];
}

function Progress({ stage, ended }: { stage: ReturnType<typeof meetingStage>; ended: boolean }) {
  const current = stage === "collecting" ? 0 : stage === "complete" ? 2 : 1;
  return (
    <div className="wm-progress" role="status">
      <ol aria-label="分配进度">
        {["填写", "协商", "完成"].map((title, index) => (
          <li key={title} className={index < current ? "past" : ""} aria-current={index === current ? "step" : undefined}>
            <span>{index < current || stage === "complete" ? <Check size={12} /> : index + 1}</span>
            {title}
            {index === current && current < 2 && !ended ? "中" : ""}
          </li>
        ))}
      </ol>
      <b data-stage={stage}>
        {ended && stage !== "complete" ? "已结束 · " : ""}
        {stage === "complete" ? "已发布" : stage === "partial" ? "部分发布" : "未发布"}
      </b>
    </div>
  );
}

function TaskDescription({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = body.current;
    if (expanded || !node) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className="wm-description">
      <div ref={body} className={expanded ? "" : "wm-excerpt"}>
        {text}
      </div>
      {(clipped || expanded) && (
        <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </div>
  );
}

function Meeting({ state: s, plan: p, onAction: run, onDirty, busy, configure }: PlanProps & { configure: () => void }) {
  const pools = meetingPools(p);
  const [selectedPool, setPool] = useState<MeetingPool>("blue-a5");
  const poolId = pools.includes(selectedPool) ? selectedPool : pools[0] ?? "blue-a5";
  const unit = poolId === "blue-a5" ? "台" : "卡";
  const hasDay = !!p.resourceIds?.length;
  const [tab, setPart] = useState<WeeklySectionName>(p.v2!.sections.day.published ? "multi" : "day"),
    [edit, updateEdit] = useState<Edit>(),
    [error, setError] = useState("");
  const part = hasDay ? tab : "multi";
  const [editRevision, setEditRevision] = useState(s.revision);
  function setEdit(value?: Edit) {
    if (!edit) setEditRevision(s.revision);
    updateEdit(value);
  }
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  // A contact ranks their own group, so their reading list opens filtered to it.
  const ownRankGroup = () =>
    s.actor.role === "contact" &&
    p.v2!.participantGroupIds.includes(s.actor.groupId) &&
    meetingStage(p.v2!.sections.multi, "multi") === "collecting"
      ? s.actor.groupId
      : "";
  const [filter, setFilter] = useState(ownRankGroup);
  const boardHeading = useRef<HTMLElement>(null);
  const detailsHeading = useRef<HTMLElement>(null);
  function jumpTo(heading: HTMLElement | null) {
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  }
  const [tag, setTag] = useState("");
  const [inspection, inspect] = useState<{ slotId: string; taskId?: string }>();
  const pressed = useRef<TaskDrag | null>(null);
  const dragSource = useRef<TaskDrag | null>(null);
  const [dropMark, setDropMark] = useState<DropMark>();
  // Row ranking drags are their own gesture: a row is only draggable by its handle.
  const rankGrip = useRef<string | null>(null);
  const rankDrag = useRef<{ id: string; revision: number } | null>(null);
  const [rankMark, setRankMark] = useState("");
  const w = p.v2!,
    multi = part === "multi",
    sec = w.sections[part],
    admin = s.actor.role === "admin",
    ended = p.endAt! <= s.now;
  const stage = meetingStage(sec, part);
  const collecting = stage === "collecting";
  const canEdit =
      !ended && stage !== "complete" && (admin || (collecting && w.participantGroupIds.includes(s.actor.groupId))),
    manage = admin && canEdit,
    negotiate = manage && !collecting,
    dirty = Object.keys(quantities).length > 0;
  const mine = sec.demands.find((d) => d.groupId === s.actor.groupId);

  const result = meetingMulti(s, p, s.now, poolId);
  const picking = edit?.kind === "move" && unit === "卡" ? edit : undefined;
  const choices = picking?.manual ? result.manualOptions(picking.d.id, picking.slots, picking.high ?? !!picking.d.high) : [];
  const picked = picking?.manual ?? [];
  const pickedCards = result.capacityOf(picked);
  const needed = picking ? Number(picking.quantity ?? picking.d.negotiated ?? picking.d.desired) : 0;
  const invalidPick = picking?.manual && (!needed || pickedCards < needed ||
    picked.some(id => !choices.some(r => r.id === id) || pickedCards - result.capacityOf([id]) >= needed));
  const counts = Object.fromEntries(Object.entries(quantities).map(([k, v]) => [k, Number(v)]));
  const day = meetingRoutine(s, p, s.now, counts);
  const drafts = result.drafts,
    ready = drafts.filter((d) => result.assignments.has(d.id));
  const issues = result.slots.filter((x) => x.requested > x.capacity);
  const allowed = multi
    ? ready.length > 0
    : !day.noGuarantee && !day.shortage && !day.invalidManual && (day.releaseAll || day.groups.some((g) => g.reserved.length || g.assigned.length));
  useEffect(() => {
    onDirty(canEdit && (!!edit || dirty));
    return () => onDirty(false);
  }, [edit, dirty, canEdit, onDirty]);
  const action = (
    name: string,
    data: Record<string, unknown>,
    message?: string,
    optimistic?: (state: PublicState) => PublicState,
  ) =>
    run(
      {
        type: "weekly.meeting." + name,
        planId: p.id,
        section: part,
        editRevision: (edit || dirty) && !(edit?.kind === "edit" && !edit.d && !("manualResourceIds" in data)) ? editRevision : s.revision,
        ...data,
      },
      message,
      undefined,
      optimistic,
    );
  // The board, machine hours and assignments are all derived from this flag in
  // the browser, so setting it locally redraws the slot the way the server will.
  const withHigh = (demandId: string, high: boolean) => (state: PublicState): PublicState => ({
    ...state,
    weeklyPlans: state.weeklyPlans.map((plan) =>
      plan.id !== p.id || !plan.v2
        ? plan
        : {
            ...plan,
            v2: {
              ...plan.v2,
              sections: {
                ...plan.v2.sections,
                [part]: {
                  ...plan.v2.sections[part],
                  demands: plan.v2.sections[part].demands.map((d) =>
                    d.id === demandId ? { ...d, high } : d,
                  ),
                },
              },
            },
          },
    ),
  });
  // Reordering renumbers the whole group, so the table is redrawn the way the
  // server will renumber it rather than waiting a round trip for the new order.
  const withRank = (id: string, targetId: string) => (state: PublicState): PublicState => ({
    ...state,
    weeklyPlans: state.weeklyPlans.map((plan) => {
      if (plan.id !== p.id || !plan.v2) return plan;
      const demands = plan.v2.sections[part].demands;
      const source = demands.find((d) => d.id === id),
        target = demands.find((d) => d.id === targetId);
      if (!source || !target) return plan;
      const pool = (d: WorkspaceDemand) => d.poolId ?? "blue-a5";
      const peers = demands
        .filter((d) => !d.publishedAt && d.groupId === source.groupId && pool(d) === pool(source))
        .sort((x, y) => (x.groupRank ?? Infinity) - (y.groupRank ?? Infinity));
      const to = peers.indexOf(target);
      if (to < 0 || !peers.includes(source)) return plan;
      peers.splice(peers.indexOf(source), 1);
      peers.splice(to, 0, source);
      const ranks = new Map(peers.map((d, i) => [d.id, i + 1]));
      return {
        ...plan,
        v2: {
          ...plan.v2,
          sections: {
            ...plan.v2.sections,
            [part]: {
              ...plan.v2.sections[part],
              demands: demands.map((d) => (ranks.has(d.id) ? { ...d, groupRank: ranks.get(d.id) } : d)),
            },
          },
        },
      };
    }),
  });
  function rankMove(d: WorkspaceDemand, target: WorkspaceDemand) {
    if (!ownRanking || busy || d === target) return;
    if (rankOf(d) === undefined || rankOf(target) === undefined) return;
    setError("");
    void action("rank", { id: d.id, targetId: target.id }, undefined, withRank(d.id, target.id));
  }
  function adjust(d: WorkspaceDemand, updates: object) {
    setError("");
    return action("adjust", { items: [{ id: d.id, ...updates }] });
  }
  const canRank = (d: WorkspaceDemand) =>
    !d.publishedAt && result.times.some((t) => t.id === d.slotIds[0] && t.startAt >= s.now);
  function reorder(d: WorkspaceDemand, target: WorkspaceDemand, slotId: string) {
    if (!negotiate || busy || d === target) return;
    if (!canRank(d) || !canRank(target)) return setError("已发布或已开始的任务不能调整顺序。");
    if (!!d.high !== !!target.high) return setError("高优任务排在普通任务前面。跨优先级调整请先修改星标。");
    if (!!d.manualResourceIds !== !!target.manualResourceIds) return setError("同优先级的手选任务优先占用指定机器，请先恢复自动分配。");
    setError("");
    void action("reorder", { id: d.id, targetId: target.id, slotId });
  }
  function finishDrag() {
    pressed.current = null;
    dragSource.current = null;
    setDropMark(undefined);
  }
  function move(d: WorkspaceDemand, from: string, to: string) {
    if (from === to || !negotiate || d.publishedAt || busy) return;
    const slots = shiftSlots(result.times, d.slotIds, from, to);
    if (!slots.length || result.times.find((t) => t.id === slots[0])!.startAt < s.now) {
      setError("目标时段已开始或不连续，请重新选择。");
      return;
    }
    setError("");
    if (d.manualResourceIds || duration(result.times, slots) !== duration(result.times, d.slotIds))
      setEdit({ kind: "move", d, slots, manual: d.manualResourceIds });
    else void adjust(d, { slotIds: slots });
  }
  const names = (id: string) => groupName(s, id);
  const publishedGroups = (d: WorkspaceDemand) =>
    [...new Set(result.live.get(d.id)?.map((b) => names(b.groupId)))].join("、");
  const publishedCount = (id: string, t: WeeklySlot) =>
    result.capacityOf(new Set(
      result.live
        .get(id)
        ?.filter((b) => b.startAt < t.endAt && b.endAt > t.startAt)
        .map((b) => b.resourceId),
    ));
  const openPublish = () => {
    setSelected(ready.map((d) => d.id));
    setEdit({ kind: "publish", revision: s.revision });
  };
  const close = () => setEdit(undefined);
  const pickSlot = (d: WorkspaceDemand) => setEdit({ kind: "move", d, slots: d.slotIds, manual: d.manualResourceIds });
  const own = (d: WorkspaceDemand) => admin || d.groupId === s.actor.groupId;
  const dayBookings = new Set(
    s.requests.filter((q) => q.weeklyPlanId === p.id && q.weeklySection === "day").map((q) => q.id),
  );
  const excluded = excludedResourceIds(s);
  const publishedDay = s.bookings.filter(
    (b) => !excluded.has(b.resourceId) && dayBookings.has(b.requestId) && b.status === "scheduled" && (ended || b.endAt > s.now),
  );
  const dayIds = (g: (typeof day.groups)[number]) =>
    sec.published
      ? [...new Set(publishedDay.filter((b) => b.groupId === g.groupId).map((b) => b.resourceId))]
      : [...g.reserved, ...g.assigned];
  const reservedRacks = enabledReservedRacks(s, p);
  const isProtected = (id: string) => s.resources.some((r) => r.id === id && reservedRacks.includes(physicalRackKey(r)));
  const dayLabels = (ids: string[], groupId: string) => ids.map((id) => {
    const peers = sec.published
      ? [...new Set(publishedDay.filter((b) => b.resourceId === id && b.groupId !== groupId &&
          publishedDay.some((a) => a.resourceId === id && a.groupId === groupId && a.startAt < b.endAt && b.startAt < a.endAt))
          .map((b) => b.groupId))]
      : (day.owners.get(id) ?? []).filter((x) => x !== groupId);
    return resourceNames(s, [id]) + (peers.length ? "（与" + peers.map((x) => groupName(s, x)).join("、") + "共用）" : "");
  }).join("、");
  const reservedCount = (p.resourceIds ?? []).filter(isProtected).length;
  const rackLabel = reservedSummary(reservedRacks.map(id => meetingRackLabel(id, s.resources)), reservedCount);
  const board = multi
    ? result.slots.map((row) => {
        const published = result.demands.filter(
          (d) =>
            d.publishedAt && result.live.get(d.id)?.some((b) => b.startAt < row.slot.endAt && b.endAt > row.slot.startAt),
        );
        return { ...row, tasks: [...published, ...row.pending] };
      })
    : [];
  const bySlot = new Map(board.map((row) => [row.slot.id, row]));
  const inspected = inspection && bySlot.get(inspection.slotId);
  const groups = [...new Set([...w.participantGroupIds, ...result.totals.keys()])];
  const matchesGroup = (d: WorkspaceDemand) =>
    !filter || d.groupId === filter || result.live.get(d.id)?.some((b) => b.groupId === filter);
  const groupTasks = multi ? result.demands.filter(matchesGroup) : [];
  // A group ranks its own tasks for the coordinator to read, so the column only
  // means anything inside one group's list. Cross-group rows carried in by shared
  // machines, and published tasks, have no number of their own.
  const showRank = multi && !!filter;
  // Weeks filed before ranking existed carry no number, so the column falls back to
  // submission order — the same order the server renumbers them into on first use.
  const ranks = new Map<string, number>();
  if (showRank)
    result.demands
      .filter((d) => d.groupId === filter && !d.publishedAt)
      .map((d, i) => ({ d, rank: d.groupRank ?? Number.MAX_SAFE_INTEGER, i }))
      .sort((x, y) => x.rank - y.rank || x.i - y.i)
      .forEach((x, i) => ranks.set(x.d.id, i + 1));
  const rankOf = (d: WorkspaceDemand) => ranks.get(d.id);
  const ownRanking = showRank && !tag && !admin && collecting && canEdit && filter === s.actor.groupId;
  // Filter only the reading list. Capacity, machine hours and publishing use the entire week.
  const rows = groupTasks
    .filter((d) => !tag || d.taskTags?.includes(tag))
    .map((d) => ({ d, times: result.times.filter((t) => d.slotIds.includes(t.id)) }))
    .sort(
      (a, b) =>
        (showRank ? (rankOf(a.d) ?? Infinity) - (rankOf(b.d) ?? Infinity) : 0) ||
        (a.times[0]?.startAt ?? "").localeCompare(b.times[0]?.startAt ?? ""),
    );
  const columns = 3 + Number(!collecting) + Number(canEdit) + Number(showRank) + Number(ownRanking);
  // Starring a task only changes priority on the board, not the reading order.
  const comparison = inspected
    ? result.demands
        .filter((d) => inspected.tasks.includes(d))
        .sort((a, b) => Number(b.id === inspection?.taskId) - Number(a.id === inspection?.taskId))
    : [];
  const priority = (d: WorkspaceDemand) => (
    <button
      className="wm-star"
      aria-pressed={!!d.high}
      aria-label={"高优 " + d.title}
      title={negotiate && !d.publishedAt ? (d.high ? "取消高优" : "设为高优") : d.high ? "高优" : "普通"}
      disabled={!!d.publishedAt || !negotiate || busy}
      onClick={() => {
        setError("");
        return action("adjust", { items: [{ id: d.id, high: !d.high }] }, undefined, withHigh(d.id, !d.high));
      }}
    >
      <Star size={17} fill={d.high ? "currentColor" : "none"} />
    </button>
  );
  const taskList = multi && (
    <section className="panel wm-list">
      <div className="wm-board-head wm-filters">
        <strong ref={detailsHeading} tabIndex={-1}>任务明细</strong>
        <div className="wm-tags" role="group" aria-label="按任务标签筛选">
          {["", ...taskTags].map((t) => (
            <button key={t} aria-pressed={t === tag} onClick={() => setTag(t)}>
              {t || "全部"} <span>{t ? groupTasks.filter((d) => d.taskTags?.includes(t)).length : groupTasks.length}</span>
            </button>
          ))}
        </div>
        <select aria-label="筛选使用组" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">全部使用组</option>
          {groups.map((id) => (
            <option key={id} value={id}>
              {names(id)}
            </option>
          ))}
        </select>
        {(tag || filter) && (
          <button
            className="text-button"
            onClick={() => {
              setFilter("");
              setTag("");
            }}
          >
            清除筛选
          </button>
        )}
        <span className="wm-push" role="status">
          显示 {rows.length} / {result.demands.length} 项
        </span>
        <button className="text-button wm-jump" onClick={() => jumpTo(boardHeading.current)}>
          返回看板 <ArrowUp size={14} />
        </button>
      </div>
      <div className="wm-scroll" key={filter + ":" + tag}>
        <table>
          <thead>
            <tr>
              {showRank && (
                <th title="该组自己排的任务顺序，供协商参考，不影响机器分配">组内优先顺序</th>
              )}
              {!collecting && <th>高优</th>}
              <th>使用组 / 任务</th>
              <th>安排时段</th>
              <th>申请 / 协商</th>
              {canEdit && <th>操作</th>}
              {ownRanking && <th aria-label="调整组内顺序" />}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ d, times }) => {
              const counts = d.publishedAt
                ? times.map((t) => publishedCount(d.id, t))
                : [result.capacityOf(result.assignments.get(d.id) ?? [])];
              const minCount = Math.min(...counts),
                maxCount = Math.max(0, ...counts);
              const locked = !!d.publishedAt || !canEdit;
              const rank = rankOf(d),
                drag = ownRanking && rank !== undefined;
              return (
                <tr
                  key={d.id}
                  className={rankMark === d.id ? "wm-insert-before" : undefined}
                  draggable={drag}
                  onDragStart={(e) => {
                    // Only the handle starts the gesture; the row itself stays selectable.
                    if (rankGrip.current !== d.id) return e.preventDefault();
                    rankGrip.current = null;
                    rankDrag.current = { id: d.id, revision: s.revision };
                    e.dataTransfer.setData("application/x-weekly-rank", d.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (!rankDrag.current || rankDrag.current.id === d.id || rank === undefined) return;
                    e.preventDefault();
                    setRankMark((old) => (old === d.id ? old : d.id));
                  }}
                  onDragLeave={(e) => {
                    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                    setRankMark((old) => (old === d.id ? "" : old));
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = rankDrag.current;
                    rankDrag.current = null;
                    setRankMark("");
                    if (!from || from.id === d.id || rank === undefined) return;
                    if (from.revision !== s.revision) return setError("排期已更新，请重新拖动。");
                    const source = rows.find((r) => r.d.id === from.id)?.d;
                    if (source) rankMove(source, d);
                  }}
                  onDragEnd={() => {
                    rankGrip.current = null;
                    rankDrag.current = null;
                    setRankMark("");
                  }}
                >
                  {showRank && <td className="wm-rank">{rank ?? "—"}</td>}
                  {!collecting && <td>{priority(d)}</td>}
                  <td className="wm-task">
                    <div className="wm-line">
                      <strong>{publishedGroups(d) || names(d.groupId)}</strong>
                      {d.taskTags?.map((t) => (
                        <span key={t} className="wm-tag" data-tag={t}>
                          {t}
                        </span>
                      ))}
                      {d.operator?.name && <span className="wm-operator">使用人 {d.operator.name}</span>}
                    </div>
                    <TaskDescription text={d.title} />
                  </td>
                  <td className="wm-scheduled">
                    {times.map((t) => {
                      const tasks = bySlot.get(t.id)?.tasks;
                      const label = slotLabel(t);
                      if (!tasks || tasks.length < 2 || !tasks.includes(d)) return <div key={t.id}>{label}</div>;
                      return (
                        <button
                          key={t.id}
                          className="wm-compare-time"
                          aria-haspopup="dialog"
                          aria-label={"对比 " + label + " 全部 " + tasks.length + " 项任务"}
                          title={"对比同一时段的 " + tasks.length + " 项任务"}
                          onClick={() => inspect({ slotId: t.id, taskId: d.id })}
                        >
                          {label} <ChevronRight size={14} />
                        </button>
                      );
                    })}
                    <small>
                      {duration(result.times, d.slotIds)} 小时
                      {d.requestedSlotIds?.join() !== d.slotIds.join() && d.requestedSlotIds
                        ? " · 原选 " +
                          result.times
                            .filter((t) => d.requestedSlotIds!.includes(t.id))
                            .map(slotLabel)
                            .join("、")
                        : ""}
                    </small>
                  </td>
                  <td className="wm-quantity">
                    <div>
                      <span>申请 </span>{d.desired} / <span>协商 </span>{d.negotiated ?? d.desired} {unit}
                      {!d.publishedAt && d.manualResourceIds && <span className="wm-tag">手选</span>}
                    </div>
                    <small>
                      {maxCount > 0 ? (
                        <>
                          <b className="wm-positive">{d.publishedAt ? "已发布" : "拟分配"}</b>
                          <span> {minCount === maxCount ? maxCount : minCount + "–" + maxCount} {unit}</span>
                        </>
                      ) : (
                        <span className="wm-error">
                          {d.publishedAt ? (result.outsideScope.has(d.id) ? "机柜未启用" : "已释放") : times[0]?.startAt < s.now ? "时段已开始" : "待协调"}
                        </span>
                      )}
                    </small>
                  </td>
                  {canEdit && (
                    <td>
                      {!locked && (
                        <div className="wm-line">
                          {negotiate && (
                            <button className="text-button" disabled={busy} onClick={() => pickSlot(d)}>
                              调整
                            </button>
                          )}
                          {own(d) && (
                            <>
                              <button
                                className="text-button"
                                disabled={busy}
                                onClick={() => setEdit({ kind: "edit", d })}
                              >
                                编辑
                              </button>
                              <button
                                className="text-button"
                                disabled={busy}
                                onClick={() => {
                                  if (window.confirm("撤回「" + d.title + "」？")) void action("remove", { id: d.id });
                                }}
                              >
                                撤回
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                  {ownRanking && (
                    <td className="wm-grip">
                      {rank !== undefined && (
                        <button
                          className="wm-handle"
                          disabled={busy}
                          aria-label={"调整「" + d.title + "」在本组中的顺序"}
                          title="按住拖动调整本组顺序，或用 Alt+↑ / Alt+↓"
                          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                          onPointerDown={() => {
                            rankGrip.current = d.id;
                          }}
                          onPointerUp={() => {
                            rankGrip.current = null;
                          }}
                          onKeyDown={(e) => {
                            if (!e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
                            e.preventDefault();
                            const peers = rows.filter((r) => rankOf(r.d) !== undefined);
                            const target = peers[peers.findIndex((r) => r.d === d) + (e.key === "ArrowUp" ? -1 : 1)]?.d;
                            if (target) rankMove(d, target);
                          }}
                        >
                          <GripVertical size={16} />
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={columns} className="wm-empty">
                  {result.demands.length ? "没有符合筛选条件的任务" : "暂无多机任务"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
  return (
    <>
      <section className="panel wm-main">
        <div className="wm-bar">
          <div className="wm-tabs">
            {(["day", "multi"] as const).filter(x => hasDay || x === "multi").map((x) => (
              <button
                key={x}
                aria-pressed={part === x}
                onClick={() => {
                  if (part === x) return;
                  if (!dirty || window.confirm("放弃未保存的协商台数？")) {
                    setQuantities({});
                    updateEdit(undefined);
                    inspect(undefined);
                    setPart(x);
                    setFilter(x === "multi" ? ownRankGroup() : "");
                    setTag("");
                    setError("");
                  }
                }}
              >
                {x === "multi" ? "多机任务" : "白天常态分配"}
              </button>
            ))}
          </div>
          <Progress stage={stage} ended={ended} />
          {canEdit && (
            <div className="wm-line">
              {dirty ? (
                <>
                  <button className="button" disabled={busy} onClick={() => setQuantities({})}>
                    撤销
                  </button>
                  <button
                    className="button primary"
                    disabled={busy || Object.values(quantities).some((x) => !x)}
                    onClick={async () => {
                      const items = day.groups
                        .filter((g) => g.d && g.groupId in quantities)
                        .map((g) => ({ id: g.d!.id, quantity: counts[g.groupId] }));
                      if (await action("adjust", { items })) setQuantities({});
                    }}
                  >
                    保存协商台数
                  </button>
                </>
              ) : (
                <>
                  {!multi && !admin ? (
                    <button className="button primary" disabled={busy} onClick={() => setEdit({ kind: "edit", d: mine })}>
                      {mine ? "修改本组需求" : "填写本组需求"}
                    </button>
                  ) : (
                    (multi || day.groups.some((g) => !g.d)) && (
                      <button
                        className={admin ? "button" : "button primary"}
                        disabled={busy}
                        onClick={() => setEdit({ kind: "edit" })}
                      >
                        <Plus size={15} />
                        {collecting ? "填写需求" : "补录需求"}
                      </button>
                    )
                  )}
                  {manage && collecting && (
                    <button className="button primary" disabled={busy} onClick={() => action("negotiate", {})}>
                      开始协商
                    </button>
                  )}
                  {negotiate && (
                    <button className="button primary" disabled={busy || !allowed} onClick={openPublish}>
                      核对发布{multi && ready.length ? " · " + ready.length : ""}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        {error && (
          <p className="wm-alert" role="alert">
            {error}
          </p>
        )}
        {multi ? (
          <>
            {(pools.length > 1 || !hasDay) && (
              <div className="wm-tags wm-pools" role="group" aria-label="多机资源池">
                {pools.map(id => {
                  const pending = sec.demands.filter(d => (d.poolId ?? "blue-a5") === id && !d.publishedAt).length;
                  return <button key={id} aria-pressed={id === poolId} disabled={busy} onClick={() => {
                    setPool(id); inspect(undefined); setFilter(ownRankGroup()); setTag(""); setError(""); setDropMark(undefined);
                  }}>{weeklyPools[id]}{pending ? " · " + pending : ""}</button>;
                })}
              </div>
            )}
            <div className="wm-board-head">
              <strong ref={boardHeading} tabIndex={-1}>时段看板</strong>
              <span>总需求 / 容量（{unit}）</span>
              {issues.length > 0 && <b className="wm-error">{issues.length} 个时段超额</b>}
              <span className="wm-push">
                已发布 {result.demands.length - drafts.length}　拟分配 {ready.length}　待协调 {drafts.length - ready.length}
              </span>
              <button className="text-button wm-jump" onClick={() => jumpTo(detailsHeading.current)}>
                查看任务明细 <ArrowDown size={14} />
              </button>
            </div>
            <div className="wm-scroll">
              <div className="wm-board">
                {slotDays(board, (x) => x.slot).map(({ date, weekday, label, items }) => {
                  const split = items.some((x) => chinaStamp(x.slot.startAt).endsWith("09:00"));
                  return (
                    <div className="wm-day" key={date}>
                      <header>
                        {weekday} <small>{label}</small>
                      </header>
                      {items.map(({ slot, capacity, requested, tasks }) => {
                        const gridRow = slotRow(slot, split);
                        const over = requested > capacity,
                          past = slot.startAt < s.now;
                        return (
                          <div
                            key={slot.id}
                            data-slot={slot.id}
                            style={{ gridRow }}
                            className={
                              "wm-slot" + (over ? " wm-over" : "") + (past ? " wm-past" : "") +
                              (dropMark?.slotId === slot.id ? " wm-over-target" : "")
                            }
                            onDragOver={(e) => {
                              const drag = dragSource.current;
                              if (!drag || !negotiate || busy || past) return;
                              e.preventDefault();
                              const mark: DropMark = { slotId: slot.id };
                              if (drag.slotId === slot.id) {
                                const source = tasks.find((t) => t.id === drag.id);
                                const target = dropTarget(e, tasks);
                                if (
                                  source && target && source !== target && canRank(source) && canRank(target) &&
                                  !!source.high === !!target.high
                                ) {
                                  if (tasks.indexOf(source) < tasks.indexOf(target)) mark.after = target.id;
                                  else mark.before = target.id;
                                }
                              }
                              setDropMark((old) =>
                                old?.slotId === mark.slotId && old.before === mark.before && old.after === mark.after
                                  ? old
                                  : mark,
                              );
                            }}
                            onDragLeave={(e) => {
                              if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                              setDropMark((old) => old?.slotId === slot.id ? undefined : old);
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const drag = dragSource.current;
                              finishDrag();
                              if (!drag || !negotiate || busy || past) return;
                              if (drag.revision !== s.revision) return setError("排期已更新，请重新拖动。");
                              const d = drafts.find((x) => x.id === drag.id);
                              if (!d?.slotIds.includes(drag.slotId)) return;
                              if (drag.slotId !== slot.id) return move(d, drag.slotId, slot.id);
                              const target = dropTarget(e, tasks);
                              if (target) reorder(d, target, slot.id);
                            }}
                          >
                            <div className="wm-clock" title={slotLabel(slot)}>
                              {slotClock(slot)}
                            </div>
                            <div className="wm-capacity">
                              <b>
                                {requested} / {capacity}
                              </b>
                              {over && <span>超 {requested - capacity}</span>}
                            </div>
                            <div className="wm-meter">
                              <i style={{ width: Math.min(100, (requested * 100) / Math.max(1, capacity)) + "%" }} />
                            </div>
                            <div className="wm-chips">
                              {tasks.map((d) => {
                                const active = negotiate && !busy && !d.publishedAt;
                                const waiting = !d.publishedAt && !result.assignments.has(d.id);
                                const label = d.publishedAt ? publishedGroups(d) : names(d.groupId);
                                const stateLabel = (d.high ? " 高优" : "") + (waiting ? " 待协调" : "");
                                const count = d.publishedAt ? publishedCount(d.id, slot) : (d.negotiated ?? d.desired);
                                // The card clips long titles, so hovering shows the whole task.
                                const preview = [
                                  label + " · " + count + unit + stateLabel,
                                  d.title,
                                  slotLabel(slot),
                                  d.operator?.name && "使用人 " + d.operator.name,
                                  d.taskTags?.length && d.taskTags.join("、"),
                                ]
                                  .filter(Boolean)
                                  .join("\n");
                                return (
                                  <button
                                    key={d.id}
                                    className={
                                      "wm-chip" +
                                      (d.publishedAt ? " done" : d.high ? " high" : "") +
                                      (waiting ? " wait" : "") +
                                      (dropMark?.slotId === slot.id && dropMark.before === d.id ? " wm-insert-before" : "") +
                                      (dropMark?.slotId === slot.id && dropMark.after === d.id ? " wm-insert-after" : "") +
                                      (matchesGroup(d) ? "" : " dim")
                                    }
                                    draggable={active}
                                    aria-label={label + " " + d.title + " " + slotLabel(slot) + stateLabel}
                                    title={preview}
                                    aria-haspopup="dialog"
                                    aria-keyshortcuts={active ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
                                    onKeyDown={(e) => {
                                      if (!active || !e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
                                      e.preventDefault();
                                      const target = tasks[tasks.indexOf(d) + (e.key === "ArrowUp" ? -1 : 1)];
                                      if (target) reorder(d, target, slot.id);
                                    }}
                                    onPointerDown={() => {
                                      // The board may scroll between pressing a card and the browser starting a drag.
                                      pressed.current = active ? { id: d.id, slotId: slot.id, revision: s.revision } : null;
                                    }}
                                    onPointerUp={() => {
                                      pressed.current = null;
                                    }}
                                    onDragStart={(e) => {
                                      const drag = pressed.current ?? { id: d.id, slotId: slot.id, revision: s.revision };
                                      dragSource.current = drag;
                                      pressed.current = null;
                                      e.dataTransfer.setData("application/x-weekly-task", drag.id + "/" + drag.slotId);
                                      e.dataTransfer.effectAllowed = "move";
                                    }}
                                    onDragEnd={finishDrag}
                                    onClick={() => inspect({ slotId: slot.id, taskId: d.id })}
                                  >
                                    <span className="wm-chip-line">
                                      {d.publishedAt ? (
                                        <Check size={12} />
                                      ) : d.high ? (
                                        <Star size={12} fill="currentColor" />
                                      ) : active ? (
                                        <GripVertical size={12} />
                                      ) : null}
                                      <span>{label}</span>
                                      <b>{count}</b>
                                    </span>
                                    <span className="wm-chip-title">{d.title}</span>
                                  </button>
                                );
                              })}
                            </div>
                            {tasks.length > 3 && (
                              <button className="wm-all" aria-haspopup="dialog" onClick={() => inspect({ slotId: slot.id })}>
                                查看全部 {tasks.length} 项
                              </button>
                            )}
                            {!past && canEdit && !tasks.length && (
                              <button
                                className="wm-plus"
                                disabled={busy}
                                aria-label={"添加 " + slotLabel(slot)}
                                onClick={() => setEdit({ kind: "edit", slot: slot.id })}
                              >
                                <Plus size={14} />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="wm-board-head">
              <strong>{unit === "卡" ? "各组卡时" : "各组机时"}</strong>
              <span>{unit} × 小时</span>
              {filter && (
                <button className="text-button" onClick={() => setFilter("")}>
                  全部组
                </button>
              )}
            </div>
            <div className="wm-scroll">
              <table className="wm-hours">
                <thead>
                  <tr>
                    <th>使用组</th>
                    {groups.map((id) => (
                      <th key={id}>
                        <button
                          className="text-button"
                          aria-pressed={id === filter}
                          onClick={() => setFilter(id === filter ? "" : id)}
                        >
                          {names(id)}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {["申请", "拟分配", "已发布", "还差"].map((title, i) => (
                    <tr key={title}>
                      <td>{title}</td>
                      {groups.map((id) => {
                        const x = result.totals.get(id),
                          value = x
                            ? [x.requested, x.allocated - x.published, x.published, Math.max(0, x.requested - x.allocated)][i]
                            : 0;
                        return (
                          <td key={id} className={!value ? "wm-muted" : i === 3 ? "wm-error" : i === 2 ? "wm-positive" : ""}>
                            {fmt(value)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <>
            <div className="wm-board-head">
              {manage && !p.publishedAt ? (
                <button className="wm-config" disabled={busy || dirty} onClick={configure} title="配置常占柜">
                  {rackLabel} <SlidersHorizontal size={14} />
                </button>
              ) : (
                <strong>{rackLabel}</strong>
              )}
              {!sec.published && (
                <>
                  {!day.noGuarantee && day.protectedPool.length < reservedCount && (
                    <span className="wm-error">全时可用 {day.protectedPool.length} 台</span>
                  )}
                  <span>
                    其他柜 {day.required} / {day.flex.length} 台
                  </span>
                  {!!day.sharedCount && <span className="wm-positive">共用 {day.sharedCount} 台</span>}
                  {day.sourceWeek && <span>沿用 {day.sourceWeek.slice(5).replace("-", "/")} 周分配</span>}
                  {day.shortage > 0 && <b className="wm-error">超出 {day.shortage} 台</b>}
                  {day.noGuarantee && <b className="wm-error">常占柜无全时可用机器</b>}
                </>
              )}
            </div>
            <div className="wm-scroll wm-routine">
              <table>
                <thead>
                  <tr>
                    {[
                      "使用组",
                      "本周需求",
                      "申请台数",
                      ...(sec.published
                        ? ["协商台数", "常占柜保障", "其他柜分配"]
                        : ["拟定台数", "常占柜 · 拟分配", "其他柜 · 拟分配"]),
                    ].map((x) => (
                      <th key={x}>{x}</th>
                    ))}
                    {manage && <th />}
                  </tr>
                </thead>
                <tbody>
                  {day.groups.map((g) => {
                    const ids = dayIds(g),
                      d = g.d,
                      reserved = ids.filter(isProtected),
                      assigned = ids.filter((id) => !isProtected(id));
                    return (
                      <tr key={g.groupId} className={!admin && s.actor.groupId === g.groupId ? "wm-own" : undefined}>
                        <td>
                          <strong>{names(g.groupId)}</strong>
                        </td>
                        <td className="wm-desc">
                          <span title={d?.title}>{d?.title || (!sec.published && g.inherited ? "沿用上周" : "—")}</span>
                        </td>
                        <td>{d?.desired ?? "—"}</td>

                        <td>
                          {negotiate && d && !g.manual && !g.paired.length ? (
                            <input
                              type="number"
                              min="0"
                              max="200"
                              aria-label={names(g.groupId) + " 协商台数"}
                              value={quantities[g.groupId] ?? g.count}
                              onChange={(e) => {
                                if (!dirty) setEditRevision(s.revision);
                                setQuantities({ ...quantities, [g.groupId]: e.target.value });
                              }}
                            />
                          ) : (
                            sec.published ? assigned.length : g.count
                          )}
                        </td>
                        <td>{resourceNames(s, reserved) || "—"}</td>
                        <td className="wm-wrap">
                          {g.manual && <span className="wm-tag">手选</span>}{" "}
                          {dayLabels(assigned, g.groupId) || "—"}
                          {g.invalidManual ? (
                            <small className="wm-error">手选机器已失效，请重新选机</small>
                          ) : !sec.published && g.count > assigned.length && (
                            <small className="wm-error">缺 {g.count - assigned.length} 台</small>
                          )}
                        </td>
                        {manage && (
                          <td>
                            <button
                              disabled={dirty || busy}
                              className="text-button"
                              onClick={() => setEdit({ kind: "edit", d, slot: g.groupId })}
                            >
                              {d ? "编辑" : collecting ? "填写" : "补录"}
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      {taskList}
      {inspection && inspected && (
        <Dialog
          title={slotLabel(inspected.slot) + " · " + inspected.tasks.length + " 项任务"}
          close={() => inspect(undefined)}
        >
          <div className="wm-line wm-slot-summary">
            <strong>需求 {inspected.requested} {unit}</strong>
            <span>容量 {inspected.capacity} {unit}</span>
            {inspected.requested > inspected.capacity && (
              <b className="wm-error">超 {inspected.requested - inspected.capacity} {unit}</b>
            )}
          </div>
          <div className="wm-compare">
            {comparison.map((d) => {
              const count = d.publishedAt ? publishedCount(d.id, inspected.slot) : result.capacityOf(result.assignments.get(d.id) ?? []);
              const times = result.times.filter((t) => d.slotIds.includes(t.id));
              return (
                <article key={d.id} className={d.id === inspection.taskId ? "wm-current" : ""}>
                  <div className="wm-line">
                    {priority(d)}
                    <strong>{publishedGroups(d) || names(d.groupId)}</strong>
                    {d.taskTags?.map((tag) => (
                      <span key={tag} className="wm-tag">
                        {tag}
                      </span>
                    ))}
                    {d.operator?.name && <span>{d.operator.name}</span>}
                    <span className="wm-push">申请 {d.desired} {unit}</span>
                    {!d.publishedAt && d.negotiated != null && d.negotiated !== d.desired && (
                      <span>协商 {d.negotiated} {unit}</span>
                    )}
                    {count ? (
                      <b className="wm-positive">
                        {d.publishedAt ? "已发布" : "拟分配"} {count} {unit}
                      </b>
                    ) : (
                      <b className="wm-error">{times[0]?.startAt < s.now ? "时段已开始" : "待协调"}</b>
                    )}
                    {negotiate && !d.publishedAt && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => {
                          inspect(undefined);
                          pickSlot(d);
                        }}
                      >
                        调整
                      </button>
                    )}
                  </div>
                  <TaskDescription text={d.title} />
                  <small>
                    {times.map(slotLabel).join("、")} · {duration(result.times, d.slotIds)} 小时
                  </small>
                </article>
              );
            })}
          </div>
        </Dialog>
      )}
      {canEdit && edit?.kind === "edit" && (
        <DemandForm
          s={s}
          p={p}
          multi={multi}
          poolId={multi ? poolId : "blue-a5"}
          slot={edit.slot}
          d={edit.d}
          routine={!multi && negotiate && (edit.d || edit.slot) ? day : undefined}
          busy={busy}
          close={close}
          save={async (items, selection) => {
            if (await action("save", { items, ...selection }, "需求已保存")) close();
          }}
        />
      )}
      {negotiate && edit?.kind === "move" && (
        <Dialog title={"调整 · " + names(edit.d.groupId)} close={close}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              if (
                await adjust(edit.d, {
                  quantity: Number(form.get("count")),
                  slotIds: edit.slots,
                  high: form.has("high"),
                  ...(picking ? { manualResourceIds: picked } : {}),
                })
              )
                close();
            }}
          >
            <div className="wm-line">
              申请 {edit.d.desired} {unit}{" "}
              <label>
                协商{unit}数{" "}
                <input
                  type="number"
                  required
                  min="0"
                  max={edit.d.desired}
                  name="count"
                  defaultValue={edit.d.negotiated ?? edit.d.desired}
                  onChange={e => setEdit({ ...edit, quantity: e.target.value })}
                />
              </label>
              <label>
                <input type="checkbox" name="high" defaultChecked={!!edit.d.high}
                  onChange={e => setEdit({ ...edit, high: e.target.checked })} /> 高优
              </label>
            </div>
            <TaskDescription text={edit.d.title} />
            <Slots now={s.now} slots={result.times} ids={edit.slots} onChange={(slots) => setEdit({ ...edit, slots })} />
            {picking && (
              <div className="wm-picker">
                <div className="wm-line">
                  <span className="wm-tags">
                    <button type="button" aria-pressed={!edit.manual} onClick={() => setEdit({ ...edit, manual: undefined })}>自动分配</button>
                    <button type="button" aria-pressed={!!edit.manual} onClick={() => setEdit({ ...edit, manual: edit.manual ?? [] })}>手动选机</button>
                  </span>
                  {edit.manual && <>
                    <span aria-live="polite" className={invalidPick ? "wm-error" : undefined}>
                      已选 {picked.length} 台 · {pickedCards} / {needed} 卡
                      {picked.some(id => !choices.some(r => r.id === id)) ? " · 机器已不可用" :
                        invalidPick && pickedCards > needed ? " · 请移除多余机器" : ""}
                    </span>
                    <button className="text-button" type="button" onClick={() => setEdit({ ...edit, manual: [] })}>清空</button>
                  </>}
                </div>
                {edit.manual && !choices.length && <small>所选时段没有可选机器</small>}
                {[...new Set(choices.map(physicalRackKey))].map(rack => (
                  <div key={rack} className="wm-pick-rack">
                    <strong>{meetingRackLabel(rack, choices)}</strong>
                    <div className="wm-pick-grid">
                      {choices.filter(r => physicalRackKey(r) === rack).map(r => (
                        <button key={r.id} type="button" title={machineLabel(r)} aria-pressed={picked.includes(r.id)}
                          onClick={() => setEdit({ ...edit, manual: picked.includes(r.id) ? picked.filter(id => id !== r.id) : [...picked, r.id] })}>
                          <span>{machineLabel(r)}</span><small>{result.capacityOf([r.id])} 卡</small>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <footer className="modal-footer">
              <span>原时长 {duration(result.times, edit.d.slotIds)} 小时</span>
              <button className="button primary" disabled={busy || !!invalidPick || !consecutive(result.times, edit.slots)}>
                确认调整
              </button>
            </footer>
          </form>
        </Dialog>
      )}
      {negotiate && edit?.kind === "publish" && (
        <Dialog title={multi ? "发布多机任务" + (pools.length > 1 || !hasDay ? " · " + weeklyPools[poolId] : "") : "发布白天常态分配"} close={close}>
          {multi ? (
            <>
              <div className="wm-line">
                <strong>已选 {selected.length} 项</strong>
                <span>其余 {drafts.length - selected.length} 项保留在需求表</span>
              </div>
              {ready.map((d) => (
                <label className="wm-review" key={d.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(d.id)}
                    onChange={(e) =>
                      setSelected(e.target.checked ? [...selected, d.id] : selected.filter((id) => id !== d.id))
                    }
                  />
                  <div>
                    <strong>
                      {d.high ? "★ " : ""}
                      {names(d.groupId)} · {d.title}
                    </strong>
                    <small>
                      {result.times
                        .filter((t) => d.slotIds.includes(t.id))
                        .map(slotLabel)
                        .join("、")}{" "}
                      · {result.assignments.get(d.id)!.length} 台{unit === "卡" && " · " + result.capacityOf(result.assignments.get(d.id)!) + " 卡"}
                      {d.manualResourceIds && " · 手选 " + resourceNames(s, d.manualResourceIds)}
                    </small>
                  </div>
                </label>
              ))}
            </>
          ) : (
            <>
              <strong>
                {chinaStamp(w.startAt)} 至 {chinaStamp(p.endAt!)}
              </strong>
              {day.releaseAll && <strong>本周各组均为 0 台，发布后下周默认不再沿用原分配。</strong>}
              {day.groups.map((g) => (
                <div key={g.groupId} className="wm-review">
                  <strong>{names(g.groupId)}</strong>
                  <div>
                    {g.manual && <span className="wm-tag">手选</span>}{" "}
                    {dayLabels(g.assigned, g.groupId) || "—"}
                    <small>常占柜　{resourceNames(s, g.reserved) || "—"}</small>
                  </div>
                </div>
              ))}
            </>
          )}
          {s.revision !== edit.revision && <p className="wm-error">排期有更新，请关闭后重新核对。</p>}
          <footer className="modal-footer">
            <button className="button" onClick={close}>
              返回
            </button>
            <button
              className="button primary"
              disabled={busy || edit.revision !== s.revision || !allowed || (multi && !selected.length)}
              onClick={async () => {
                if (await action("publish", { ids: selected, reviewedRevision: edit.revision }, "已写入使用排期")) close();
              }}
            >
              确认发布
            </button>
          </footer>
        </Dialog>
      )}
    </>
  );
}
