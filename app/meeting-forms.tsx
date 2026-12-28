"use client";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { Check, LockKeyhole, Plus, X } from "lucide-react";
import { FeedbackContext, OperationFeedback } from "./operation-feedback";
import { shiftDate } from "@/lib/schedule";
import { blueA5, chinaStamp } from "@/lib/weekly-workspace";
import { rackDisplayName, rackEnabled } from "@/lib/resource-policy";
import { consecutive, duration, editRoutineShares, isCoordinatingWeek, meetingGroups, meetingBounds, machineLabel, meetingRoutine, poolSlots, rackOf, physicalRackKey, meetingRackLabel, isReserved, taskTags, priorRoutine, meetingScopeSnapshot } from "@/lib/weekly-meeting";
import { intakePoolOf } from "@/lib/weekly-intake";
import { inferredWeeklyCards, rackKey, weeklyPools } from "@/lib/weekly-excel-plan";
import type { Action, GreenMachine, MeetingPool, PublicState, WeeklyPlan, WeeklySlot, WorkspaceDemand } from "@/lib/types";

export type Run = (
  a: Action,
  msg?: string,
  onError?: (message: string) => void,
  // Applied to the page's state before the request, for changes that read back
  // the same way the server computes them.
  optimistic?: (state: PublicState) => PublicState,
) => Promise<boolean>;
export { taskTags };
export const groupName = (s: PublicState, id: string) => s.groups.find((g) => g.id === id)?.name ?? id;
export const reservedSummary = (racks: string[], count: number) =>
  racks.length ? "常占机器：" + racks.map(rackDisplayName).join("、") + "，共" + count + "台" : "未设常占柜";
const dateOf = (t: WeeklySlot) => chinaStamp(t.startAt).slice(0, 10);
const dayLabel = (date: string) => "周" + "日一二三四五六"[new Date(date).getUTCDay()];
const overnight = (t: WeeklySlot) => chinaStamp(t.startAt).endsWith(" 00:00");
export function slotDays<T>(items: T[], getSlot: (item: T) => WeeklySlot) {
  const days = new Map<string, T[]>();
  for (const item of items) {
    // Keep overnight choices beside the preceding evening. The slot itself retains its actual date.
    const t = getSlot(item);
    const date = overnight(t) ? shiftDate(dateOf(t), -1) : dateOf(t);
    if (!days.has(date)) days.set(date, []);
    days.get(date)!.push(item);
  }
  return [...days].map(([date, items]) => ({
    date,
    weekday: dayLabel(date),
    label: date.slice(5).replace("-", "/"),
    items,
  }));
}
const clockRange = (t: WeeklySlot) =>
  chinaStamp(t.startAt).slice(11) +
  "–" +
  (chinaStamp(t.endAt).slice(11) === "00:00" ? "24:00" : chinaStamp(t.endAt).slice(11));
export const slotClock = (t: WeeklySlot) => (overnight(t) ? "次日 " : "") + clockRange(t);
const slotDate = (t: WeeklySlot) => dayLabel(dateOf(t)) + " " + dateOf(t).slice(5).replace("-", "/");
export const slotLabel = (t: WeeklySlot) => slotDate(t) + " " + clockRange(t);
export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const [node, setNode] = useState<HTMLDialogElement | null>(null),
    feedback = useContext(FeedbackContext);
  useEffect(() => {
    if (!node) return;
    node.showModal();
    return () => node.close();
  }, [node]);
  return (
    <dialog
      className="modal modal-wide weekly-dialog wm-dialog"
      ref={setNode}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="icon-button" aria-label="关闭" onClick={close}>
          <X size={18} />
        </button>
      </header>
      {node && feedback?.notice?.dialog === node && (
        <OperationFeedback insideDialog notice={feedback.notice} onClose={() => feedback.setNotice(null)} />
      )}
      {children}
    </dialog>
  );
}
const flip = (arr: string[], v: string) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
export function Setup({
  s,
  week,
  plan,
  openWeek,
  close,
  save,
  busy,
}: {
  s: PublicState;
  week: string;
  plan?: WeeklyPlan;
  openWeek: (date: string) => void;
  close: () => void;
  save: (a: Action) => Promise<void>;
  busy: boolean;
}) {
  const history = s.weeklyPlans
    .filter((p) => p.weekStart < week && p.v2?.meeting)
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const editing = plan?.v2 ? plan : undefined;
  const prev = editing ?? history[0];
  const priorBlue = editing ?? history.find(p => p.resourceIds?.length);
  const [editBase] = useState(() => editing
    ? { scopeSnapshot: meetingScopeSnapshot(editing) }
    : { editRevision: s.revision });
  const pool = s.resources.filter(r => blueA5(r) && rackEnabled(r, s.settings));
  const greenOptions = s.resources.flatMap(r => {
    const poolId = intakePoolOf(r);
    return rackEnabled(r, s.settings) && poolId && poolId !== "blue-a5" && r.status === "available" ? [{ r, poolId }] : [];
  });
  // Carry an old, unsubmitted scope into the administrator's confirmation form.
  const legacy = plan?.v3 && Object.keys(plan.v3.pools).length ? plan.v3.pools : undefined;
  const blue = legacy?.["blue-a5"];
  const inheritedIds = legacy ? pool.filter(r => blue && (blue.regularResourceIds?.includes(r.id) ||
    blue.multiResourceIds?.includes(r.id) || blue.regularRack === rackKey(r) ||
    blue.flexibleRacks.includes(rackKey(r)))).map(r => r.id) : priorBlue?.resourceIds;
  const inheritedReserved = [...new Set(pool.filter(r => blue?.regularRack
    ? rackKey(r) === blue.regularRack
    : priorBlue?.v2?.meeting ? isReserved(priorBlue, r) : rackOf(r) === "12").map(physicalRackKey))];
  const [green, setGreen] = useState<GreenMachine[]>(() => legacy ? greenOptions.flatMap(({ r, poolId }) => {
    const config = legacy[poolId];
    return config && (config.multiResourceIds?.includes(r.id) || config.flexibleRacks.includes(rackKey(r)))
      ? [{ resourceId: r.id, poolId, cards: config.cards[r.id] ?? inferredWeeklyCards(r) }] : [];
  }) : (prev?.v2?.meeting?.green ?? [])
    .filter(m => greenOptions.some(({ r, poolId }) => r.id === m.resourceId && poolId === m.poolId)));
  const racks = Array.from(new Set(pool.map(physicalRackKey))).sort();
  const [date, setDate] = useState(week);
  const existing = !plan && s.weeklyPlans.find((p) => p.weekStart === date);
  const canOpen = existing && isCoordinatingWeek(existing, s.now);
  // Preserve individual choices within a cabinet. Only new weeks start with
  // newly available cabinets enabled. Cabinet 01 is managed separately.
  const inheritedRacks = new Set(pool.filter(r => inheritedIds?.includes(r.id)).map(physicalRackKey));
  const defaultOn = (id: string) => !editing && !legacy && !pool.some(r => physicalRackKey(r) === id && rackOf(r) === "01") && !inheritedRacks.has(id);
  const [selected, setSelected] = useState(racks.filter(id => inheritedRacks.has(id) || defaultOn(id)));
  const [reserved, setReserved] = useState(
    inheritedReserved.filter((id) => selected.includes(id)),
  );
  const inheritedGroups = new Set(!editing ? priorRoutine(s, week).flatMap(row => row.assignments.map(a => a.groupId)) : []);
  const [groups, setGroups] = useState(
    meetingGroups(s)
      .filter((g) => !prev || prev.v2?.participantGroupIds.includes(g.id) || priorBlue?.v2?.participantGroupIds.includes(g.id) || inheritedGroups.has(g.id))
      .map((g) => g.id),
  );
  const resources = pool.filter((r) => selected.includes(physicalRackKey(r)));
  const [checked, setChecked] = useState(pool.filter(r => inheritedIds?.includes(r.id) ||
    (defaultOn(physicalRackKey(r)) && r.status === "available")).map(r => r.id));
  const routineIds = resources.filter((r) => checked.includes(r.id) && r.status === "available").map((r) => r.id);
  const range = plan?.v2 ? { startAt: plan.v2.startAt, endAt: plan.endAt! } : date && meetingBounds(date);
  const dateField = (
    <div className="wm-line">
      <label>
        周一　
        <input
          type="date"
          aria-label="周一日期"
          required
          value={date}
          disabled={!!plan}
          step={7}
          min="2020-01-06"
          onChange={(e) => setDate(e.target.value)}
        />
      </label>
      {!existing && range && (
        <span>
          {chinaStamp(range.startAt).slice(11)} 至 {chinaStamp(range.endAt).replaceAll("-", "/")}
        </span>
      )}
    </div>
  );
  if (existing) {
    const message = canOpen ? "该周已有计划。"
      : existing.status === "published" ? "该周已发布，请到「使用排期」查看。"
      : existing.endAt && existing.endAt <= s.now ? "该周已结束。"
      : "该周已有历史计划。";
    return (
      <Dialog title="新建周计划" close={close}>
        {dateField}
        <p role="status">{message}</p>
        <footer className="modal-footer">
          <button className="button" onClick={close}>取消</button>
          {canOpen && <button className="button primary" disabled={busy} onClick={() => openWeek(date)}>打开已有计划</button>}
        </footer>
      </Dialog>
    );
  }
  return (
    <Dialog title={plan ? "分配范围" : "新建周计划"} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save({
            type: plan?.v3 ? "weekly.meeting.start" : plan ? "weekly.meeting.config" : "weekly.meeting.create",
            planId: plan?.id,
            ...editBase,
            section: "multi",
            weekStart: date,
            groups,
            resourceIds: routineIds,
            green,
            reservedRacks: reserved.filter(id => resources.some(r => physicalRackKey(r) === id && routineIds.includes(r.id))),
            confirmScope: !!legacy,
          });
        }}
      >
        {dateField}
        <div className="wm-line">
          <strong>白天常态分配</strong>
          <span>
            {reservedSummary(
              reserved.map(id => meetingRackLabel(id, pool)),
              resources.filter((r) => reserved.includes(physicalRackKey(r)) && routineIds.includes(r.id)).length,
            )}
          </span>
          <span>白天合计 {routineIds.length} 台</span>
          <span>
            可排多机 {resources.filter((r) => routineIds.includes(r.id) && !reserved.includes(physicalRackKey(r))).length} 台
          </span>
        </div>
        <div className="wm-racks">
          {racks.map((id) => {
            const nodes = pool
              .filter((r) => physicalRackKey(r) === id)
              .sort((a, b) => machineLabel(a).localeCompare(machineLabel(b), "zh", { numeric: true }));
            const name = meetingRackLabel(id, pool);
            const accessibleName = nodes.some(r => pool.some(other => physicalRackKey(other) !== id && rackOf(other) === rackOf(r))) ? name : rackOf(nodes[0]);
            const ids = nodes.filter((r) => r.status === "available").map((r) => r.id),
              on = selected.includes(id);
            return (
              <div key={id} className={reserved.includes(id) ? "wm-reserved" : ""}>
                <div className="wm-line">
                  <label>
                    <input
                      type="checkbox"
                      aria-label={"全选柜 " + accessibleName}
                      disabled={!on || !ids.length}
                      checked={on && !!ids.length && ids.every((x) => routineIds.includes(x))}
                      ref={(el) => {
                        if (el) el.indeterminate = on && ids.some((x) => routineIds.includes(x)) && !el.checked;
                      }}
                      onChange={(e) =>
                        setChecked([...checked.filter((x) => !ids.includes(x)), ...(e.target.checked ? ids : [])])
                      }
                    />{" "}
                    {name}
                  </label>
                  <select
                    aria-label={"柜 " + accessibleName + " 用途"}
                    value={!on ? "off" : reserved.includes(id) ? "reserved" : "normal"}
                    onChange={(e) => {
                      const value = e.target.value;
                      setSelected([...selected.filter((x) => x !== id), ...(value !== "off" ? [id] : [])]);
                      setReserved([...reserved.filter((x) => x !== id), ...(value === "reserved" ? [id] : [])]);
                      if (value !== "off" && !ids.some((x) => checked.includes(x))) setChecked([...checked, ...ids]);
                    }}
                  >
                    <option value="normal">常态 + 多机</option>
                    <option value="reserved">常占柜</option>
                    <option value="off">不参与</option>
                  </select>
                </div>
                <div className="wm-nodes">
                  {nodes.map((r) => (
                    <label key={r.id} title={machineLabel(r)}>
                      <input
                        type="checkbox"
                        disabled={!on || r.status !== "available"}
                        checked={on && routineIds.includes(r.id)}
                        onChange={() => setChecked(flip(checked, r.id))}
                      />
                      {machineLabel(r)}
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        {(["green-a3-bare", "green-a3-lingshu"] as const).map(poolId => {
          const options = greenOptions.filter(x => x.poolId === poolId);
          if (!options.length) return null;
          const chosen = green.filter(m => m.poolId === poolId);
          const name = weeklyPools[poolId];
          const all = chosen.length === options.length;
          function toggle(ids: string[], checked: boolean) {
            const rest = green.filter(m => !ids.includes(m.resourceId));
            setGreen(checked ? [...rest, ...options.filter(({ r }) => ids.includes(r.id)).map(({ r }) =>
              chosen.find(m => m.resourceId === r.id) ?? { resourceId: r.id, poolId, cards: inferredWeeklyCards(r) })] : rest);
          }
          return (
            <details className="wm-green" key={poolId}>
              <summary>{name} · 多机　{chosen.length} / {options.length} 台　{chosen.reduce((n,m) => n + m.cards, 0)} 卡</summary>
              <div className="wm-line">
                <button type="button" className="text-button" onClick={() => toggle(options.map(x => x.r.id), !all)}>
                  {all ? "取消全选" : "全选"}
                </button>
                <span>每台可用卡数</span>
              </div>
              <div className="wm-green-grid">
                {options.map(({ r }) => {
                  const selected = chosen.find(m => m.resourceId === r.id);
                  return (
                    <div key={r.id}>
                      <label><input type="checkbox" checked={!!selected} onChange={e => toggle([r.id], e.target.checked)} />
                        {machineLabel(r)}</label>
                      {selected && <input type="number" min={1} max={128} required aria-label={name + " " + machineLabel(r) + "可用卡数"}
                        value={selected.cards || ""} onChange={e => setGreen(green.map(m =>
                          m === selected ? { ...m, cards: Number(e.target.value) } : m))} />}
                    </div>
                  );
                })}
              </div>
            </details>
          );
        })}
        <strong>参与组 · {groups.length}</strong>
        <div className="wm-line">
          {meetingGroups(s).map((g) => (
            <label key={g.id}>
              <input type="checkbox" checked={groups.includes(g.id)} onChange={() => setGroups(flip(groups, g.id))} />{" "}
              {g.name}
            </label>
          ))}
        </div>
        <footer className="modal-footer">
          <button type="button" className="button" onClick={close}>
            取消
          </button>
          <button className="button primary" disabled={busy || !groups.length || (!routineIds.length && !green.length) ||
            green.some(m => !Number.isInteger(m.cards) || m.cards < 1 || m.cards > 128)}>
            {plan?.v2 ? "保存范围" : legacy ? "确认范围并开始在线收集" : "开始收集"}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

export function Slots({
  slots,
  ids,
  onChange,
  now,
}: {
  slots: WeeklySlot[];
  ids: string[];
  onChange: (v: string[]) => void;
  now: string;
}) {
  return (
    <div className="wm-times">
      <strong>参考时段 · {duration(slots, ids)} 小时</strong>
      <div>
        {slotDays(slots, (t) => t).map(({ date, weekday, label, items }) => (
          <div className="wm-time-day" key={date}>
            <strong>
              {weekday} <small>{label}</small>
            </strong>
            <div>
              {items.map((t) => (
                <button
                  type="button"
                  key={t.id}
                  aria-label={overnight(t) ? slotClock(t) + "（" + slotDate(t) + "）" : slotLabel(t)}
                  title={slotLabel(t)}
                  aria-pressed={ids.includes(t.id)}
                  disabled={t.startAt < now && !ids.includes(t.id)}
                  onClick={() => onChange(slots.filter((x) => flip(ids, t.id).includes(x.id)).map((x) => x.id))}
                >
                  {slotClock(t)}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      {ids.length > 1 && !consecutive(slots, ids) && (
        <small className="wm-error">多段连用需首尾相接，分开使用请再加一项。</small>
      )}
    </div>
  );
}

type Routine = ReturnType<typeof meetingRoutine>;
function RoutinePicker({ s, routine, preview, groupId, select }: {
  s: PublicState;
  routine: Routine;
  preview: Routine;
  groupId: string;
  select: (ids?: string[], shared?: string[]) => void;
}) {
  const [sharing, setSharing] = useState(false);
  const current = preview.groups.find((g) => g.groupId === groupId)!;
  const selected = current.assigned;
  const peers = (id: string) => (routine.owners.get(id) ?? []).filter((g) => g !== groupId);
  const shared = selected.filter((id) => (preview.owners.get(id)?.length ?? 0) > 1);
  const locked = (id: string) => !selected.includes(id) && (peers(id).length > 1 ||
    (!sharing && routine.groups.some((g) => g.groupId !== groupId && g.manual?.includes(id))));
  function choose(ids: string[]) {
    select(ids, ids.filter((id) => shared.includes(id) || (sharing && !selected.includes(id) && peers(id).length === 1)));
  }
  const changed = preview.groups.filter((g, i) => {
    const before = routine.groups[i].assigned;
    return g.groupId !== groupId && (g.assigned.length !== before.length || g.assigned.some((id) => !before.includes(id)));
  });
  const racks = [...new Set(routine.flex.map(physicalRackKey))];
  return (
    <div className="wm-picker">
      <div className="wm-line">
        <strong>其他柜选机</strong>
        <span className="wm-tags">
          <button type="button" aria-pressed={!current.manual} onClick={() => { setSharing(false); select(); }}>自动分配</button>
          <button type="button" aria-pressed={!!current.manual && !sharing} onClick={() => { setSharing(false); select(selected, shared); }}>手动选机</button>
          <button type="button" aria-pressed={sharing} onClick={() => { setSharing(true); select(selected, shared); }}>共用选机</button>
        </span>
        <span aria-live="polite" className={current.invalidManual ? "wm-error" : undefined}>
          已选 {selected.length} / {current.count} 台
        </span>
        <button className="text-button" type="button" disabled={!selected.length} onClick={() => select([])}>清空</button>
      </div>
      {racks.map((rack) => {
        const machines = routine.flex.filter((r) => physicalRackKey(r) === rack);
        const sameNumber = routine.flex.some(r => physicalRackKey(r) !== rack && rackOf(r) === rackOf(machines[0]));
        const name = sameNumber ? meetingRackLabel(rack, routine.flex) : rackOf(machines[0]) + "柜";
        const ids = machines.map((r) => r.id).filter((id) => !locked(id));
        const all = ids.every((id) => selected.includes(id));
        return (
          <div className="wm-pick-rack" key={rack}>
            <div>
              <strong>{meetingRackLabel(rack, routine.flex)}</strong>
              <button
                type="button"
                className="text-button"
                disabled={!ids.length}
                aria-label={name + (all ? "取消全选" : "全选")}
                onClick={() => choose(all
                  ? selected.filter((id) => !ids.includes(id))
                  : ids.length === current.count ? ids : [...new Set([...selected, ...ids])])}
              >
                {all && ids.length ? "取消" : "全选"}
              </button>
            </div>
            <div className="wm-pick-grid">
              {machines.map((r) => {
                const active = selected.includes(r.id);
                const joint = shared.includes(r.id);
                const label = machineLabel(r);
                const name = joint ? "共用 · " + peers(r.id).map((id) => groupName(s, id)).join("、")
                  : routine.owners.get(r.id)?.map((id) => groupName(s, id)).join(" / ") || "未分配";
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={joint ? "wm-joint" : undefined}
                    disabled={locked(r.id)}
                    aria-pressed={active}
                    title={label + " · " + name + (peers(r.id).length > 1 ? " 已共用" : locked(r.id) ? " 已手选，可切换到共用选机" : "")}
                    onClick={() => choose(flip(selected, r.id))}
                  >
                    <span>{label}</span>
                    <small>
                      {locked(r.id) ? <LockKeyhole size={12} /> : active && <Check size={12} />}
                      <span>{name}</span>
                    </small>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      {!!shared.length && (
        <small className="wm-positive">{shared.map((id) => {
          const peer = preview.owners.get(id)!.find((x) => x !== groupId)!;
          return machineLabel(routine.flex.find((r) => r.id === id)!) + " 与" + groupName(s, peer) + "共用";
        }).join("、")}</small>
      )}
      {current.manual && selected.length < current.manual.length ? (
        <small className="wm-error">部分机器已不可用，请重新选机或切回自动分配</small>
      ) : current.invalidManual ? (
        <small className="wm-error">
          {selected.length > current.count ? "请取消 " + (selected.length - current.count) : "请再选 " + (current.count - selected.length)} 台，或修改拟定台数
        </small>
      ) : !!changed.length && (
        <small>将重新分配　{changed.map((g) => groupName(s, g.groupId)).join("、")}</small>
      )}
    </div>
  );
}

type Entry = {
  id?: string;
  groupId: string;
  title: string;
  desired: number | string;
  slotIds: string[];
  taskTags: string[];
  operator: { name: string };
};
export function DemandForm({
  s,
  p,
  multi,
  poolId,
  d,
  routine,
  slot,
  close,
  busy,
  save,
}: {
  s: PublicState;
  p: WeeklyPlan;
  multi: boolean;
  poolId: MeetingPool;
  d?: WorkspaceDemand;
  routine?: Routine;
  slot?: string;
  close: () => void;
  busy: boolean;
  save: (items: Entry[], selection?: { manualResourceIds: string[]; sharedResourceIds: string[]; quantity: number }) => Promise<void>;
}) {
  const w = p.v2!,
    admin = s.actor.role === "admin";
  const times = poolSlots(p, poolId);
  const cards = multi && poolId !== "blue-a5";
  const groups = w.participantGroupIds.filter(
    (id) => (admin || id === s.actor.groupId) && (multi || d || !w.sections.day.demands.some((x) => x.groupId === id)),
  );
  const group = routine?.groups.find((g) => g.groupId === (d?.groupId ?? slot));
  const blank = (): Entry => ({
    groupId: !multi && slot ? slot : groups[0],
    title: group?.inherited ? "沿用上周常态分配" : "",
    desired: group?.inherited || 1,
    slotIds: multi && slot ? [slot] : [],
    taskTags: [],
    operator: { name: "" },
  });
  const [rows, setRows] = useState<Entry[]>([d ? { ...blank(), ...d } : blank()]);
  const [manual, setManual] = useState(group?.manual);
  const [sharedIds, setSharedIds] = useState(group?.paired ?? []);
  const [quantity, setQuantity] = useState(String(d ? group?.count ?? 0 : blank().desired));
  const preview = group && routine && meetingRoutine(s, p, s.now, { [group.groupId]: Number(quantity) }, {
    groupId: group.groupId,
    ids: manual,
    shares: manual || group.manual || Number(quantity) === 0
      ? editRoutineShares(p, routine.owners, group.groupId, manual ? sharedIds : []) : undefined,
  });
  const invalid = preview?.groups.some((g) => g.groupId === group?.groupId && g.invalidManual);
  const edit = (i: number, patch: Partial<Entry>) => setRows(rows.map((x, n) => (n === i ? { ...x, ...patch } : x)));
  return (
    <Dialog title={(d ? "编辑" : "填写") + (multi ? "多机任务" : "常态需求") + (cards ? " · " + weeklyPools[poolId] : "")} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!invalid) void save(
            rows.map((r) => ({ ...r, desired: Number(r.desired), ...(cards ? { poolId } : {}) })),
            group ? { manualResourceIds: manual ?? [], sharedResourceIds: manual ? sharedIds : [], quantity: Number(quantity) } : undefined,
          );
        }}
      >
        {rows.map((r, i) => (
          <div className="wm-entry" key={i}>
            <div className="wm-line">
              <label className="field">
                <span>使用组</span>
                <select
                  aria-label="使用组"
                  value={r.groupId}
                  disabled={!!d || !!group || !admin}
                  onChange={(e) => edit(i, { groupId: e.target.value })}
                >
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {groupName(s, g)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>{cards ? "所需卡数" : multi ? "机器台数" : "申请台数（不含常占柜）"}</span>
                <input
                  type="number"
                  required
                  min={multi ? 1 : 0}
                  max={cards ? 32768 : 200}
                  value={r.desired}
                  onChange={(e) => {
                    if (group && !manual && Number(quantity) === Number(r.desired)) setQuantity(e.target.value);
                    edit(i, { desired: e.target.value });
                  }}
                />
              </label>
              {group && (
                <label className="field">
                  <span>拟定台数</span>
                  <input type="number" min={0} max={200} required value={quantity} onChange={(e) => setQuantity(e.target.value)} />
                </label>
              )}
              {multi && (
                <label className="field">
                  <span>使用人</span>
                  <input
                    required
                    maxLength={80}
                    value={r.operator.name}
                    onChange={(e) => edit(i, { operator: { name: e.target.value } })}
                  />
                </label>
              )}
              {rows.length > 1 && (
                <button
                  type="button"
                  className="text-button"
                  aria-label="移除本项"
                  onClick={() => setRows(rows.filter((_, j) => j !== i))}
                >
                  <X size={17} />
                </button>
              )}
            </div>
            <label className="field">
              <span>{multi ? "任务详情" : "本周需求"}</span>
              <textarea
                rows={2}
                required
                maxLength={1000}
                value={r.title}
                onChange={(e) => edit(i, { title: e.target.value })}
              />
            </label>
            {routine && preview && group && (
              <RoutinePicker s={s} routine={routine} preview={preview} groupId={group.groupId}
                select={(ids, shared = []) => { setManual(ids); setSharedIds(shared); }} />
            )}
            {multi && (
              <>
                <div className="wm-line">
                  任务标签{" "}
                  {taskTags.map((t) => (
                    <label key={t}>
                      <input
                        type="checkbox"
                        checked={r.taskTags.includes(t)}
                        onChange={() => edit(i, { taskTags: flip(r.taskTags, t) })}
                      />{" "}
                      {t}
                    </label>
                  ))}
                </div>
                <Slots slots={times} ids={r.slotIds} now={s.now} onChange={(slotIds) => edit(i, { slotIds })} />
              </>
            )}
          </div>
        ))}
        <footer className="modal-footer">
          {multi && !d && (
            <button
              className="button"
              type="button"
              disabled={rows.length >= 100}
              onClick={() => setRows([...rows, blank()])}
            >
              <Plus size={14} />
              再加一项
            </button>
          )}
          <button className="button primary" disabled={busy || invalid || rows.some((r) => multi && !consecutive(times, r.slotIds))}>
            保存需求
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
