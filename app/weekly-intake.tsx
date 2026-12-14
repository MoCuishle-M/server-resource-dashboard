"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { PublicState, WeeklyExcelDemand, WeeklyPlan, WeeklyPoolId, WeeklySectionName } from "@/lib/types";
import { intakeMachines, intakePoolOf, intakePreviousGroups, intakeRackName, intakeSlots } from "@/lib/weekly-intake";
import { inferredWeeklyCards, rackKey, weeklyPools } from "@/lib/weekly-excel-plan";
import { chinaStamp, overlaps } from "@/lib/weekly-workspace";
import { Dialog, groupName, type Run } from "./meeting-forms";

const sections: { label: string; kind: WeeklySectionName; pools: WeeklyPoolId[] }[] = [
  { label: "蓝区 A5 常态占用", kind: "day", pools: ["blue-a5"] },
  { label: "蓝区 A5 多机使用", kind: "multi", pools: ["blue-a5"] },
  { label: "绿区 A3 多机使用", kind: "multi", pools: ["green-a3-bare", "green-a3-lingshu"] },
];
type Section = typeof sections[number];
type Props = { s: PublicState; p: WeeklyPlan; busy: boolean; run: Run; onDirty: (value: boolean) => void; openSchedule: () => void };
const value = (form: FormData, name: string) => String(form.get(name) ?? "").trim();
const field = (label: string, children: ReactNode) => <label className="field"><span>{label}</span>{children}</label>;
const write = (p: WeeklyPlan, run: Run, type: string, data = {}, message?: string) =>
  run({ type: `weekly.v3.${type}`, planId: p.id, ...data }, message);

export default function WeeklyIntake({ s, p, busy, run, onDirty, openSchedule }: Props) {
  const [index, setIndex] = useState(0);
  const [setup, setSetup] = useState<WeeklyPoolId>();
  const [editing, setEditing] = useState<WeeklyExcelDemand | "new">();
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState("");
  const w = p.v3!, admin = s.actor.role === "admin", section = sections[index];
  const active = !w.published && p.endAt! > s.now, collecting = active && p.status === "collecting";
  const enabled = section.pools.filter(id => section.kind === "day" ? w.pools[id]?.regularResourceIds?.length : w.pools[id]?.multiResourceIds?.length);
  const demands = w.demands.filter(d => d.kind === section.kind && section.pools.includes(d.poolId));
  const missing = w.demands.filter(d => d.kind === "day" && d.actual === undefined).length;
  const slots = section.kind === "multi" ? intakeSlots(p.weekStart, index === 1) : [];
  const dirty = !!setup || !!editing;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  async function download() {
    setDownloading(true);
    setError("");
    try {
      const { downloadWeeklyExcelWorkbook } = await import("@/lib/weekly-excel-file");
      await downloadWeeklyExcelWorkbook(s, p, s.now);
    } catch (err) {
      setError(err instanceof Error ? err.message : "导出失败，请重试");
    } finally {
      setDownloading(false);
    }
  }

  return <div className="weekly-intake">
    <section className="panel weekly-intake-head">
      <div><h2>每周需求与排期</h2><p className="muted">{w.summarySyncedAt ? "已同步简表" : w.published ? "正式排期已导入" : !active ? "本周已结束" : collecting ? "收集与协商" : "Excel 编排中"}</p></div>
      {admin && <div className="weekly-actions">
        {active && Object.keys(w.pools).length > 0 && <button type="button" className="button" disabled={busy || downloading} onClick={download}>导出 Excel</button>}
        {collecting && Object.keys(w.pools).length > 0 && <button type="button" className="button primary" disabled={busy || !!missing} onClick={() => write(p, run, "close", {}, "已结束收集，可以导出 Excel 编排")}>结束收集</button>}
        {active && !collecting && <button type="button" className="button" disabled={busy} onClick={() => write(p, run, "reopen", {}, "已重新开放收集")}>重新开放收集</button>}
        {w.published && <button type="button" className="button primary" disabled={busy} onClick={() => write(p, run, "syncSummary", {}, "已按使用排期同步简表")}>排期同步</button>}
      </div>}
      {error && <p role="alert" className="notice">{error}</p>}
      {admin && collecting && missing > 0 && <p className="muted">还有 {missing} 组常态诉求需要填写实际台数。</p>}
      {active && !collecting && <p className="muted">导出 Excel，请 AI 初排并人工复核。完成后到「使用排期」导入正式排期。</p>}
      {(w.published || (admin && active && !collecting)) && <button type="button" className="text-button" onClick={openSchedule}>前往使用排期</button>}
    </section>
    <nav className="weekly-table-tabs" aria-label="每周排期类别">{sections.map(({ label }, i) =>
      <button type="button" key={label} aria-pressed={i === index} className={i === index ? "active" : ""} onClick={() => setIndex(i)}>{label}</button>)}</nav>
    {w.summarySyncedAt && <IntakeSummary s={s} p={p} section={section} />}
    {w.published ? !w.summarySyncedAt && <section className="panel"><p>等待管理员同步本周排期简表。</p></section> :
      <section className="panel weekly-intake-content">
        <div className="weekly-intake-head">
          <div><h3>{section.label}</h3><p className="muted">
            {enabled.length ? enabled.map(id => `${weeklyPools[id]} ${intakeMachines(s, p, id, section.kind === "day" ? "regular" : "multi").length} 台`).join(" / ") : "管理员尚未设置参与服务器"}
          </p></div>
          <div className="weekly-actions">
            {admin && collecting && section.pools.map(id => <button type="button" key={id} className="button" disabled={busy} onClick={() => setSetup(id)}>
              {section.pools.length > 1 ? `设置${id === "green-a3-bare" ? "裸机" : "灵枢"}服务器` : "设置参与服务器"}
            </button>)}
            {collecting && enabled.length > 0 && <button type="button" className="button primary" disabled={busy} onClick={() => setEditing("new")}>填写诉求</button>}
          </div>
        </div>
        {section.kind === "multi" && <p className="muted">一项多机任务填写一条诉求，可选择多个时段。连续使用、可替换时段等要求请用自然语言描述。</p>}
        <div className="table-scroll"><table className="weekly-grid">
          <thead><tr><th>使用组</th><th>使用事项</th>{section.kind === "day"
            ? <><th>预期台数</th><th>实际台数</th></>
            : <><th>使用人 / 卡数</th><th>选择的时段（北京时间）</th><th>优先</th></>}
          {collecting && <th>操作</th>}</tr></thead>
          <tbody>{demands.map(d => <tr key={d.id}>
            <td>{groupName(s, d.groupId)}{index === 2 && <small>{weeklyPools[d.poolId]}</small>}</td>
            <td>{d.purpose}{d.timing && <small className="intake-note">{d.timing}</small>}</td>
            {d.kind === "day" ? <><td>{d.quantity}</td><td>{admin && collecting ?
              <form className="intake-inline" key={`${d.id}/${d.actual}`} onSubmit={async e => {
                e.preventDefault();
                await write(p, run, "review", { demandId: d.id, actual: Number(value(new FormData(e.currentTarget), "actual")) });
              }}>
                <input type="number" min={0} max={d.quantity} required name="actual" defaultValue={d.actual} aria-label={`${groupName(s, d.groupId)}实际台数`} />
                <button type="submit" className="button" disabled={busy}>保存</button>
              </form> : d.actual ?? "待协商"}</td></> :
              <><td>{d.user} / {d.quantity} 卡</td><td>{slots.filter(slot => d.slotIds?.includes(slot.id)).map(slot =>
                <small key={slot.id}>{slot.weekday} {slot.label}</small>)}</td>
              <td className={d.priority ? "intake-priority" : undefined}>{admin && collecting ?
                <label><input type="checkbox" checked={!!d.priority} disabled={busy} onChange={e => void write(p, run, "review", { demandId: d.id, priority: e.target.checked })} /> 优先满足</label>
                : d.priority ? "优先满足" : "普通"}</td></>}
            {collecting && <td><button type="button" className="text-button" disabled={busy} onClick={() => setEditing(d)}>编辑</button>{" "}
              <button type="button" className="text-button danger-text" disabled={busy} onClick={() => {
                if (window.confirm("撤回这条诉求？")) void write(p, run, "withdraw", { demandId: d.id }, "诉求已撤回");
              }}>撤回</button></td>}
          </tr>)}</tbody>
        </table></div>
        {!demands.length && <p className="muted">暂无诉求。</p>}
      </section>}
    {setup && <IntakeSetup key={setup} {...{ s, p, busy, run, section }} pool={setup} close={() => setSetup(undefined)} />}
    {editing && <IntakeDemand {...{ s, p, busy, run, section, enabled }} demand={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} />}
  </div>;
}

function IntakeSetup({ s, p, busy, run, section, pool, close }: Pick<Props, "s" | "p" | "busy" | "run"> & { section: Section; pool: WeeklyPoolId; close: () => void }) {
  const kind = section.kind === "day" ? "regular" : "multi";
  const config = p.v3!.pools[pool];
  const resources = s.resources.filter(r => intakePoolOf(r) === pool && (r.status === "available"
    || (kind === "regular" ? config?.regularResourceIds : config?.multiResourceIds)?.includes(r.id)));
  const [ids, setIds] = useState(new Set(intakeMachines(s, p, pool, kind).map(r => r.id)));
  const racks = [...new Set(resources.map(rackKey))];
  const selected = resources.filter(r => ids.has(r.id));
  function toggle(keys: string[], add: boolean) {
    const next = new Set(ids);
    for (const key of keys) if (add) next.add(key); else next.delete(key);
    setIds(next);
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const cards = kind === "multi" ? Object.fromEntries(selected.map(r => [r.id, Number(value(data, r.id))])) : {};
    if (await write(p, run, "intakeSetup", { setup: { poolId: pool, kind: section.kind, resources: [...ids], cards } }, "参与服务器已保存")) close();
  }
  return <Dialog title={`参与服务器 · ${weeklyPools[pool]}`} close={close}>
    <form className="intake-form" onSubmit={save}>
      <p>{selected.length} 台已选。{kind === "multi" && "请确认每台服务器可用卡数。"}</p>
      <div className="intake-racks">{racks.map(key => {
        const machines = resources.filter(r => rackKey(r) === key), eligible = machines.filter(r => r.status === "available");
        return <fieldset key={key}><legend>{intakeRackName(machines[0])}</legend>
          {!!eligible.length && <label><input type="checkbox" checked={eligible.every(r => ids.has(r.id))} onChange={e => toggle(eligible.map(r => r.id), e.target.checked)} /> 全选可用服务器</label>}
          {machines.map(r => <div className="intake-machine" key={r.id}>
            <label><input type="checkbox" checked={ids.has(r.id)} disabled={r.status !== "available" && !ids.has(r.id)} onChange={e => toggle([r.id], e.target.checked)} /> {r.name} <small>{r.ip}{r.status !== "available" ? "（不可用）" : ""}</small></label>
            {kind === "multi" && <input type="number" name={r.id} min={1} max={128} required={ids.has(r.id)} disabled={!ids.has(r.id)}
              defaultValue={config?.cards[r.id] ?? (inferredWeeklyCards(r) || "")} aria-label={`${r.name}卡数`} />}
          </div>)}
        </fieldset>;
      })}</div>
      {!resources.length && <p className="muted">此资源池暂无可选服务器。</p>}
      <div className="modal-footer"><button type="button" className="button" onClick={close}>取消</button><button className="button primary" disabled={busy}>保存参与服务器</button></div>
    </form>
  </Dialog>;
}

function IntakeDemand({ s, p, busy, run, section, enabled, demand, close }: Pick<Props, "s" | "p" | "busy" | "run"> & {
  section: Section; enabled: WeeklyPoolId[]; demand?: WeeklyExcelDemand; close: () => void;
}) {
  const multi = section.kind === "multi", slots = intakeSlots(p.weekStart, section.pools[0] === "blue-a5");
  const [selected, setSelected] = useState(demand?.slotIds ?? []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    if (await write(p, run, "demand", { demand: {
      id: demand?.id, poolId: value(data, "pool"), groupId: demand?.groupId ?? (value(data, "group") || undefined), kind: section.kind,
      quantity: Number(value(data, "quantity")), purpose: value(data, "purpose"),
      user: value(data, "user") || undefined, timing: value(data, "timing") || undefined, slotIds: multi ? selected : undefined,
    } }, "诉求已保存")) close();
  }
  return <Dialog title={`${demand ? "编辑" : "填写"}${section.label}诉求`} close={close}>
    <form className="intake-form" onSubmit={save}>
      {s.actor.role === "admin" && !demand && field("使用组", <select name="group" required defaultValue="">
        <option value="" disabled>请选择使用组</option>{s.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select>)}
      {enabled.length > 1 ? field("资源池", <select name="pool" defaultValue={demand?.poolId ?? enabled[0]}>
        {enabled.map(id => <option value={id} key={id}>{weeklyPools[id]}</option>)}</select>)
        : <input type="hidden" name="pool" value={demand?.poolId ?? enabled[0]} />}
      {multi && field("使用人", <input name="user" required maxLength={2000} defaultValue={demand?.user ?? s.actor.displayName} />)}
      {field(multi ? "所需卡数" : "预期台数", <input type="number" name="quantity" min={1} max={32768} required defaultValue={demand?.quantity} />)}
      {field("使用事项", <textarea name="purpose" required maxLength={2000} defaultValue={demand?.purpose} />)}
      {multi && <>
        <p>一项多机任务填一条，可选择多个时段。同一天 24:00 后的凌晨归在前一天。</p>
        <div className="intake-slots" aria-label="所选多机时段（北京时间）">
          {[...new Set(slots.map(slot => slot.day))].map(day => {
            const windows = slots.filter(slot => slot.day === day);
            return <fieldset key={day}><legend>{windows[0].weekday} {windows[0].date.slice(5)}</legend>
              {windows.map(slot => <label key={slot.id}><input type="checkbox" checked={selected.includes(slot.id)} onChange={e =>
                setSelected(e.target.checked ? [...selected, slot.id] : selected.filter(id => id !== slot.id))} /> {slot.label}</label>)}
            </fieldset>;
          })}
        </div>
        {field("特殊时间或使用要求", <textarea name="timing" maxLength={2000} placeholder="例如周三夜间到周四早上连续跑完，周五夜间可替换" defaultValue={demand?.timing} />)}
      </>}
      <div className="modal-footer"><button type="button" className="button" onClick={close}>取消</button><button className="button primary" disabled={busy || (multi && !selected.length)}>保存诉求</button></div>
    </form>
  </Dialog>;
}

function IntakeSummary({ s, p, section }: Pick<Props, "s" | "p"> & { section: Section }) {
  const summary = p.v3!.summary;
  if (!summary) return null;
  if (section.kind === "day") {
    const previous = intakePreviousGroups(s, p);
    const listed = new Set([...summary.regular.map(row => row.resourceId), ...intakeMachines(s, p, "blue-a5", "regular").map(r => r.id)]);
    const resources = s.resources.filter(r => listed.has(r.id));
    return <section className="panel"><h3>蓝区 A5 常态占用简表</h3>
      <div className="table-scroll"><table className="weekly-grid"><thead><tr><th>柜号</th><th>服务器</th><th>上一周使用情况</th><th>本周使用情况</th></tr></thead>
        <tbody>{resources.map(r => <tr key={r.id}><td>{intakeRackName(r)}</td><td>{r.name}</td>
          <td>{[...(previous.get(r.id) ?? [])].map(id => groupName(s, id)).join("、") || "—"}</td>
          <td>{summary.regular.find(row => row.resourceId === r.id)?.groupIds.map(id => groupName(s, id)).join("、") || "—"}</td>
        </tr>)}</tbody></table></div>
      {!resources.length && <p className="muted">暂无常态分配。</p>}
    </section>;
  }
  const blue = section.pools[0] === "blue-a5", slots = intakeSlots(p.weekStart, blue);
  const rows = summary.multi.filter(row => section.pools.includes(row.poolId));
  const labelOf = (row: typeof rows[number]) => blue ? row.rack : groupName(s, row.groupId);
  const days = [...new Set(slots.map(slot => slot.day))];
  return <section className="panel"><h3>{section.label}简表</h3>
    <p className="muted">北京时间。橙色为优先满足。</p>
    {!!rows.length && <div className="table-scroll"><table className="weekly-grid intake-matrix">
      <thead><tr><th rowSpan={2}>{blue ? "柜号" : "使用组"}</th>{days.map(day => {
        const windows = slots.filter(slot => slot.day === day);
        return <th key={day} colSpan={windows.length}>{windows[0].weekday} {windows[0].date.slice(5)}</th>;
      })}</tr><tr>{slots.map(slot => <th key={slot.id}>{slot.label}</th>)}</tr></thead>
      <tbody>{[...new Set(rows.map(labelOf))].flatMap(label => {
        const cells = slots.map(slot => {
          const entries = new Map<string, typeof rows>();
          for (const row of rows.filter(row => labelOf(row) === label && overlaps(slot, row))) {
            const key = JSON.stringify([row.demandId, row.groupId, row.purpose]);
            const group = entries.get(key) ?? [];
            group.push(row);
            entries.set(key, group);
          }
          return [...entries.values()];
        });
        return Array.from({ length: Math.max(...cells.map(cell => cell.length)) }, (_, i) =>
          <tr key={`${label}/${i}`}><th>{label}</th>{cells.map((cell, j) => {
            const parts = cell[i], row = parts?.[0], slot = slots[j];
            return <td key={slot.id} className={row?.priority ? "intake-priority" : undefined}>{row && <>
              <strong>{row.purpose}</strong><small>{row.user} · {groupName(s, row.groupId)}</small>
              <small>{blue ? "" : `${weeklyPools[row.poolId]} · `}需求 {row.quantity} 卡</small>
              {parts.map(part => {
                const start = part.startAt >= slot.startAt ? part.startAt : slot.startAt;
                const end = part.endAt <= slot.endAt ? part.endAt : slot.endAt;
                return <small key={start}>{chinaStamp(start).slice(11)}–{chinaStamp(end).endsWith("00:00") && chinaStamp(end).slice(0, 10) !== chinaStamp(start).slice(0, 10) ? "24:00" : chinaStamp(end).slice(11)}</small>;
              })}
            </>}</td>;
          })}</tr>);
      })}</tbody>
    </table></div>}
    {!rows.length && <p className="muted">暂无多机分配。</p>}
  </section>;
}
