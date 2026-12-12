"use client";
import { useEffect, useState } from "react";
import { CalendarDays, Plus, SlidersHorizontal, Star, GripVertical, Check } from "lucide-react";
import type { PublicState, WeeklyPlan, WeeklySectionName, WorkspaceDemand } from "@/lib/types";
import { calendarRange, shiftDate } from "@/lib/schedule";
import { chinaStamp } from "@/lib/weekly-workspace";
import { consecutive, duration, meetingMulti, meetingRoutine, rackOf, shiftSlots } from "@/lib/weekly-meeting";
import { DemandForm, Dialog, Setup, Slots, groupName, slotClock, slotDay, slotLabel, type Run } from "./meeting-forms";
import { Planner } from "./weekly-workspace";
import WeeklyAllocation from "./weekly-allocation";
import "./weekly-meeting.css";

type Props = { state: PublicState; busy: boolean; onAction: Run; onDirty: (v: boolean) => void };
type PlanProps = Props & { plan: WeeklyPlan };
const fmt = (n: number) => Number(n.toFixed(1));
const resourceNames = (s: PublicState, ids: string[]) =>
  ids
    .map((id) => s.resources.find((r) => r.id === id)?.ip)
    .filter(Boolean)
    .join("、");
function machines(s: PublicState, ids: string[]) {
  const racks = new Map<string, number>();
  for (const id of new Set(ids)) {
    const r = s.resources.find((x) => x.id === id);
    if (!r) continue;
    const key = rackOf(r);
    racks.set(key, (racks.get(key) ?? 0) + 1);
  }
  return Array.from(racks, ([rack, n]) => rack + "柜 × " + n).join(" · ");
}

export default function WeeklyMeeting(props: Props) {
  const { state: s, busy, onAction: run, onDirty } = props;
  const [week, setWeek] = useState(""),
    [setup, setSetup] = useState<"create" | "config">(),
    [dirty, setDirty] = useState(false);
  const monday = chinaStamp(calendarRange(chinaStamp(s.now).slice(0, 10), "week").startAt).slice(0, 10);
  const plans = s.weeklyPlans.filter((x) => x.v2).sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const plan = plans.find((p) => p.weekStart === (week || monday)) ?? plans[0];
  let next = plan && plan.weekStart >= monday ? shiftDate(plan.weekStart, 7) : monday;
  while (s.weeklyPlans.some((p) => p.weekStart === next)) next = shiftDate(next, 7);
  const admin = s.actor.role === "admin";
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
              <span>
                {chinaStamp(plan.v2!.startAt).slice(11)} 至 {chinaStamp(plan.endAt!).slice(5).replace("-", "/")}
              </span>
            </>
          ) : (
            <span>还没有周计划</span>
          )}
        </div>
        {admin && (
          <div className="wm-line">
            {plan?.v2?.meeting && !plan.publishedAt && plan.endAt! > s.now && (
              <button className="button" disabled={busy || dirty} onClick={() => setSetup("config")}>
                <SlidersHorizontal size={16} />
                分配范围
              </button>
            )}
            <button
              className={"button" + (!plan ? " primary" : "")}
              disabled={busy || dirty}
              onClick={() => setSetup("create")}
            >
              <Plus size={16} />
              新建周计划
            </button>
          </div>
        )}
      </div>
      {plan ? (
        plan.v2?.meeting ? (
          <Meeting key={plan.id} {...props} onDirty={setDirty} plan={plan} configure={() => setSetup("config")} />
        ) : (
          <Existing key={plan.id} {...props} onDirty={setDirty} plan={plan} />
        )
      ) : (
        <div className="panel wm-empty">
          {admin ? "新建周计划后，组接口人就可以填写需求。" : "等待管理员开放本周需求收集。"}
        </div>
      )}
      {setup && (
        <Setup
          s={s}
          busy={busy}
          week={setup === "create" ? next : plan!.weekStart}
          plan={setup === "create" ? undefined : plan}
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
  | { kind: "move"; d: WorkspaceDemand; slots: string[] }
  | { kind: "publish"; revision: number };
function Meeting({ state: s, plan: p, onAction: run, onDirty, busy, configure }: PlanProps & { configure: () => void }) {
  const [part, setPart] = useState<WeeklySectionName>("day"),
    [edit, updateEdit] = useState<Edit>(),
    [error, setError] = useState("");
  const [editRevision, setEditRevision] = useState(s.revision);
  function setEdit(value?: Edit) {
    if (!edit) setEditRevision(s.revision);
    updateEdit(value);
  }
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const w = p.v2!,
    multi = part === "multi",
    sec = w.sections[part],
    admin = s.actor.role === "admin",
    ended = p.endAt! <= s.now;
  const canEdit = !ended && (multi || !sec.published),
    manage = admin && canEdit,
    dirty = Object.keys(quantities).length > 0;
  const mine = sec.demands.find((d) => d.groupId === s.actor.groupId);
  const result = meetingMulti(s, p, s.now);
  const counts = Object.fromEntries(Object.entries(quantities).map(([k, v]) => [k, Number(v)]));
  const day = meetingRoutine(s, p, s.now, counts);
  const drafts = result.drafts,
    ready = drafts.filter((d) => result.assignments.has(d.id));
  const issues = result.slots.filter((x) => x.requested > x.capacity);
  const allowed = multi
    ? ready.length > 0
    : !day.noGuarantee && !day.shortage && day.groups.some((g) => g.reserved.length || g.assigned.length);
  const carry = day.groups.filter((g) => g.inherited && !g.d && w.participantGroupIds.includes(g.groupId));
  useEffect(() => {
    onDirty(!!edit || dirty);
    return () => onDirty(false);
  }, [edit, dirty, onDirty]);
  const action = (name: string, data: Record<string, unknown>, message?: string) =>
    run(
      {
        type: "weekly.meeting." + name,
        planId: p.id,
        section: part,
        editRevision: (edit || dirty) && !(edit?.kind === "edit" && !edit.d) ? editRevision : s.revision,
        ...data,
      },
      message,
    );
  const adjust = (d: WorkspaceDemand, updates: object) => action("adjust", { items: [{ id: d.id, ...updates }] });
  function move(d: WorkspaceDemand, from: string, to: string) {
    if (from === to || !manage || d.publishedAt || busy) return;
    const slots = shiftSlots(w.slots, d.slotIds, from, to);
    if (!slots.length || w.slots.find((t) => t.id === slots[0])!.startAt < s.now) {
      setError("目标时段已开始或不连续，请重新选择。");
      return;
    }
    setError("");
    if (duration(w.slots, slots) !== duration(w.slots, d.slotIds)) setEdit({ kind: "move", d, slots });
    else void adjust(d, { slotIds: slots });
  }
  const canAdd = canEdit && (admin || w.participantGroupIds.includes(s.actor.groupId));
  const rackLabel = w.meeting!.reservedRacks.length ? "常态专用柜 " + w.meeting!.reservedRacks.join("、") : "未设专用柜";
  const names = (id: string) => groupName(s, id);
  const publishedGroups = (d: WorkspaceDemand) =>
    [...new Set(result.live.get(d.id)?.map((b) => names(b.groupId)))].join("、");
  const openPublish = () => {
    setSelected(ready.map((d) => d.id));
    setEdit({ kind: "publish", revision: s.revision });
  };
  const close = () => setEdit(undefined);
  const pickSlot = (d: WorkspaceDemand) => setEdit({ kind: "move", d, slots: d.slotIds });
  const own = (d: WorkspaceDemand) => admin || d.groupId === s.actor.groupId;
  const dayBookings = new Set(
    s.requests.filter((q) => q.weeklyPlanId === p.id && q.weeklySection === "day").map((q) => q.id),
  );
  const publishedDay = s.bookings.filter(
    (b) => dayBookings.has(b.requestId) && b.status === "scheduled" && (ended || b.endAt > s.now),
  );
  const dayIds = (g: (typeof day.groups)[number]) =>
    sec.published
      ? [...new Set(publishedDay.filter((b) => b.groupId === g.groupId).map((b) => b.resourceId))]
      : [...g.reserved, ...g.assigned];
  const isProtected = (id: string) => s.resources.some((r) => r.id === id && w.meeting!.reservedRacks.includes(rackOf(r)));
  return (
    <>
      <section className="panel wm-main">
        <div className="wm-bar">
          <div className="wm-tabs">
            {(["day", "multi"] as const).map((x) => (
              <button
                key={x}
                aria-pressed={part === x}
                onClick={() => {
                  if (part === x) return;
                  if (!dirty || window.confirm("放弃未保存的协商台数？")) {
                    setQuantities({});
                    setPart(x);
                    setError("");
                  }
                }}
              >
                {x === "multi" ? "多机任务" : "白天常态分配"}
              </button>
            ))}
          </div>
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
                {!multi && manage && !!carry.length && (
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          "仅补入未填报组的上周常态台数？\n" +
                            carry.map((g) => names(g.groupId) + " " + g.inherited + " 台").join("、"),
                        )
                      )
                        void action("save", {
                          items: carry.map((g) => ({ groupId: g.groupId, title: "沿用上周常态分配", desired: g.inherited })),
                        });
                    }}
                  >
                    沿用上周
                  </button>
                )}
                {canAdd && !multi && !admin ? (
                  <button className="button primary" disabled={busy} onClick={() => setEdit({ kind: "edit", d: mine })}>
                    {mine ? "修改本组需求" : "填写本组需求"}
                  </button>
                ) : (
                  canAdd &&
                  (multi || day.groups.some((g) => !g.d)) && (
                    <button
                      className={admin ? "button" : "button primary"}
                      disabled={busy}
                      onClick={() => setEdit({ kind: "edit" })}
                    >
                      <Plus size={15} />
                      填写需求
                    </button>
                  )
                )}
                {manage && (
                  <button className="button primary" disabled={busy || !allowed} onClick={openPublish}>
                    核对发布{multi && ready.length ? " · " + ready.length : ""}
                  </button>
                )}
                {!multi && sec.published && <span className="wm-positive">已发布</span>}
              </>
            )}
          </div>
        </div>
        {error && (
          <p className="wm-alert" role="alert">
            {error}
          </p>
        )}
        {multi ? (
          <>
            <div className="wm-board-head">
              <strong>时段分布</strong>
              <span>总需求 / 容量（台）</span>
              {issues.length > 0 && <b className="wm-error">{issues.length} 个时段超额</b>}
              <span className="wm-push">
                已发布 {sec.demands.length - drafts.length}　拟分配 {ready.length}　待协调 {drafts.length - ready.length}
              </span>
            </div>
            <div className="wm-scroll">
              <div className="wm-board">
                {Array.from({ length: 8 }, (_, i) => {
                  const pair = result.slots.slice(i * 2, i * 2 + 2),
                    t = pair[0].slot;
                  return (
                    <div className="wm-day" key={t.id}>
                      <header>
                        {slotDay(t)}
                        {i === 6 ? "白天" : i === 7 ? "晚间" : ""}{" "}
                        <small>{chinaStamp(t.startAt).slice(5, 10).replace("-", "/")}</small>
                      </header>
                      {pair.map(({ slot, capacity, requested, pending }) => {
                        const published = sec.demands.filter(
                          (d) =>
                            d.publishedAt &&
                            result.live.get(d.id)?.some((b) => b.startAt < slot.endAt && b.endAt > slot.startAt),
                        );
                        const over = requested > capacity,
                          past = slot.startAt < s.now;
                        return (
                          <div
                            key={slot.id}
                            data-slot={slot.id}
                            className={"wm-slot" + (over ? " wm-over" : "") + (past ? " wm-past" : "")}
                            onDragOver={(e) => {
                              if (!manage || past) return;
                              e.preventDefault();
                              e.currentTarget.classList.add("wm-over-target");
                            }}
                            onDragLeave={(e) => e.currentTarget.classList.remove("wm-over-target")}
                            onDrop={(e) => {
                              e.preventDefault();
                              e.currentTarget.classList.remove("wm-over-target");
                              const [id, from] = e.dataTransfer.getData("application/x-weekly-task").split("/");
                              const d = drafts.find((x) => x.id === id);
                              if (d?.slotIds.includes(from)) move(d, from, slot.id);
                            }}
                          >
                            <div className="wm-clock">
                              {slot.id.endsWith("凌晨") ? "次日 " : ""}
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
                            {[...published, ...pending].map((d) => {
                              const active = manage && !d.publishedAt;
                              const label = d.publishedAt ? publishedGroups(d) : names(d.groupId);
                              return (
                                <button
                                  key={d.id}
                                  className={
                                    "wm-chip" +
                                    (d.publishedAt
                                      ? " done"
                                      : d.high
                                        ? " high"
                                        : result.assignments.has(d.id)
                                          ? ""
                                          : " wait") +
                                    (filter && filter !== d.groupId ? " dim" : "")
                                  }
                                  draggable={active}
                                  aria-label={label + " " + d.title + " " + slotLabel(slot)}
                                  title={label + " · " + d.title + " · " + slotLabel(slot)}
                                  onDragStart={(e) => {
                                    e.dataTransfer.setData("application/x-weekly-task", d.id + "/" + slot.id);
                                    e.dataTransfer.effectAllowed = "move";
                                  }}
                                  onClick={() => (active ? pickSlot(d) : setFilter(filter === d.groupId ? "" : d.groupId))}
                                >
                                  {d.publishedAt ? (
                                    <Check size={12} />
                                  ) : d.high ? (
                                    <Star size={12} fill="currentColor" />
                                  ) : active ? (
                                    <GripVertical size={12} />
                                  ) : null}
                                  <span>{label}</span>
                                  <b>
                                    {d.publishedAt
                                      ? new Set(
                                          result.live
                                            .get(d.id)
                                            ?.filter((b) => b.startAt < slot.endAt && b.endAt > slot.startAt)
                                            .map((b) => b.resourceId),
                                        ).size
                                      : (d.negotiated ?? d.desired)}
                                  </b>
                                </button>
                              );
                            })}
                            {!past && canAdd && !pending.length && !published.length && (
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
              <strong>各组机时</strong>
              <span>台 × 小时 · 已分配含拟分配</span>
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
                    {[...new Set([...w.participantGroupIds, ...result.totals.keys()])].map((id) => (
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
                  {["申请", "已分配", "还差"].map((title, i) => (
                    <tr key={title}>
                      <td>{title}</td>
                      {[...new Set([...w.participantGroupIds, ...result.totals.keys()])].map((id) => {
                        const x = result.totals.get(id),
                          value = x ? [x.requested, x.allocated, Math.max(0, x.requested - x.allocated)][i] : 0;
                        return (
                          <td
                            key={id}
                            title={x ? "已发布 " + fmt(x.published) + " 机时" : undefined}
                            className={!value ? "wm-muted" : i === 2 ? "wm-error" : i === 1 ? "wm-positive" : ""}
                          >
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
                <button className="wm-config" disabled={busy || dirty} onClick={configure} title="配置常态专用柜">
                  {rackLabel} <SlidersHorizontal size={14} />
                </button>
              ) : (
                <strong>{rackLabel}</strong>
              )}
              {!sec.published && (
                <>
                  <span>保障 {day.protectedPool.length} 台</span>
                  <span>
                    其他柜 {day.groups.reduce((n, g) => n + g.count, 0)} / {day.flex.length} 台
                  </span>
                  {day.shortage > 0 && <b className="wm-error">超出 {day.shortage} 台</b>}
                  {day.noGuarantee && <b className="wm-error">专用柜无全时可用机器</b>}
                </>
              )}
            </div>
            <div className="wm-scroll wm-routine">
              <table>
                <thead>
                  <tr>
                    {["使用组", "本周需求", "申请", "协商台数", "专用柜保障", "其他柜分配"].map((x) => (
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
                          <span title={d?.title}>{d?.title || "—"}</span>
                        </td>
                        <td>{d?.desired ?? "—"}</td>
                        <td>
                          {manage && d ? (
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
                            g.count
                          )}
                        </td>
                        <td>{resourceNames(s, reserved) || "—"}</td>
                        <td className="wm-wrap">
                          {resourceNames(s, assigned) || "—"}
                          {!sec.published && g.count > assigned.length && (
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
                              {d ? "编辑" : "填写"}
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
      {multi && (
        <section className="panel wm-list">
          <div className="wm-board-head">
            <strong>{filter ? names(filter) + " · " : ""}任务明细</strong>
            {filter && (
              <button className="text-button" onClick={() => setFilter("")}>
                清除筛选
              </button>
            )}
          </div>
          <div className="wm-scroll">
            <table>
              <thead>
                <tr>
                  {["高优", "使用组 / 任务", "使用人", "安排时段", "申请 / 协商", "分配结果"].map((x) => (
                    <th key={x}>{x}</th>
                  ))}
                  {canEdit && <th />}
                </tr>
              </thead>
              <tbody>
                {[...drafts, ...sec.demands.filter((d) => d.publishedAt)]
                  .filter((d) => !filter || d.groupId === filter || result.live.get(d.id)?.some((b) => b.groupId === filter))
                  .map((d) => {
                    const times = w.slots.filter((x) => d.slotIds.includes(x.id));
                    const ids = d.publishedAt
                      ? [...new Set(result.live.get(d.id)?.map((x) => x.resourceId))]
                      : result.assignments.get(d.id);
                    const locked = !!d.publishedAt || !canEdit;
                    return (
                      <tr key={d.id}>
                        <td>
                          <button
                            className="wm-star"
                            aria-pressed={!!d.high}
                            aria-label={"高优 " + d.title}
                            disabled={locked || !admin || busy}
                            onClick={() => adjust(d, { high: !d.high })}
                          >
                            <Star size={17} fill={d.high ? "currentColor" : "none"} />
                          </button>
                        </td>
                        <td className="wm-wrap">
                          <strong>{publishedGroups(d) || names(d.groupId)}</strong>{" "}
                          {d.taskTags?.map((t) => (
                            <span key={t} className="wm-tag">
                              {t}
                            </span>
                          ))}
                          <small>{d.title}</small>
                        </td>
                        <td>
                          {d.operator?.name || "—"}
                          <small>{d.operator?.employeeId}</small>
                        </td>
                        <td>
                          {times.map((t) => (
                            <div key={t.id}>{slotLabel(t)}</div>
                          ))}
                          <small>
                            {duration(w.slots, d.slotIds)} 小时
                            {d.requestedSlotIds?.join() !== d.slotIds.join() && d.requestedSlotIds
                              ? " · 原选 " +
                                w.slots
                                  .filter((t) => d.requestedSlotIds!.includes(t.id))
                                  .map(slotLabel)
                                  .join("、")
                              : ""}
                          </small>
                        </td>
                        <td>
                          {d.desired} / {d.negotiated ?? d.desired} 台
                        </td>
                        <td>
                          {!!ids?.length ? (
                            <>
                              <b className="wm-positive">{d.publishedAt ? "已发布" : "拟分配"}</b>
                              <details>
                                <summary>{machines(s, ids)}</summary>
                                <small className="wm-wrap">{resourceNames(s, ids)}</small>
                              </details>
                            </>
                          ) : (
                            <span className="wm-error">
                              {d.publishedAt ? "已释放" : times[0]?.startAt < s.now ? "时段已开始" : "待协调"}
                            </span>
                          )}
                        </td>
                        {canEdit && (
                          <td>
                            {!locked && (
                              <div className="wm-line">
                                {admin && (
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
                      </tr>
                    );
                  })}
                {!sec.demands.length && (
                  <tr>
                    <td colSpan={7} className="wm-empty">
                      暂无多机任务
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {edit?.kind === "edit" && (
        <DemandForm
          s={s}
          p={p}
          multi={multi}
          slot={edit.slot}
          d={edit.d}
          busy={busy}
          close={close}
          save={async (items) => {
            if (await action("save", { items }, "需求已保存")) close();
          }}
        />
      )}
      {edit?.kind === "move" && (
        <Dialog title={"调整 · " + edit.d.title} close={close}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              if (await adjust(edit.d, { quantity: Number(form.get("count")), slotIds: edit.slots, high: form.has("high") }))
                close();
            }}
          >
            <div className="wm-line">
              {names(edit.d.groupId)} · 申请 {edit.d.desired} 台{" "}
              <label>
                协商台数{" "}
                <input
                  type="number"
                  required
                  min="0"
                  max={edit.d.desired}
                  name="count"
                  defaultValue={edit.d.negotiated ?? edit.d.desired}
                />
              </label>
              <label>
                <input type="checkbox" name="high" defaultChecked={!!edit.d.high} /> 高优
              </label>
            </div>
            <Slots now={s.now} slots={w.slots} ids={edit.slots} onChange={(slots) => setEdit({ ...edit, slots })} />
            <footer className="modal-footer">
              <span>原时长 {duration(w.slots, edit.d.slotIds)} 小时</span>
              <button className="button primary" disabled={busy || !consecutive(w.slots, edit.slots)}>
                确认调整
              </button>
            </footer>
          </form>
        </Dialog>
      )}
      {edit?.kind === "publish" && (
        <Dialog title={multi ? "发布多机任务" : "发布白天常态分配"} close={close}>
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
                      {w.slots
                        .filter((t) => d.slotIds.includes(t.id))
                        .map(slotLabel)
                        .join("、")}{" "}
                      · {result.assignments.get(d.id)!.length} 台
                    </small>
                    <small>{resourceNames(s, result.assignments.get(d.id)!)}</small>
                  </div>
                </label>
              ))}
            </>
          ) : (
            <>
              <strong>
                {chinaStamp(w.startAt)} 至 {chinaStamp(p.endAt!)}
              </strong>
              {day.groups.map((g) => (
                <div key={g.groupId} className="wm-review">
                  <strong>{names(g.groupId)}</strong>
                  <div>
                    {resourceNames(s, g.assigned) || "—"}
                    <small>专用柜　{resourceNames(s, g.reserved) || "—"}</small>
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
              disabled={busy || edit.revision !== s.revision || (multi && !selected.length)}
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
