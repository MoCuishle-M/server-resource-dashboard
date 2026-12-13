"use client";

import { cloneElement, useEffect, useId, useState, type FormEvent, type ReactElement } from "react";
import { calendarRange, shiftDate } from "@/lib/schedule";
import { chinaStamp } from "@/lib/weekly-workspace";
import {
  currentWeeklyWindowRules, inferredWeeklyCards, previousWeeklyRegular, rackKey, rackName, validateWeeklyExcel, weeklyBlockers, weeklyDayCapacity, weeklyDayShareCount,
  weeklyExcelRange, weeklyMachinePool, weeklyPoolIds, weeklyPoolOf, weeklyPools, weeklyRowLabels, weeklyWindowRules, weeklyWindows,
} from "@/lib/weekly-excel-plan";
import type { Action, PublicState, WeeklyExcelDemand, WeeklyExcelRow, WeeklyPlan, WeeklyPoolId } from "@/lib/types";
import type { readWeeklyExcelWorkbook } from "@/lib/weekly-excel-file";
import WeeklyMultiWindows, { openingTime } from "./weekly-multi-windows";

type Run = (action: Action, message?: string) => Promise<boolean>;
type Workbook = Awaited<ReturnType<typeof readWeeklyExcelWorkbook>>;
const field = (f: FormData, name: string) => String(f.get(name) ?? "");
const china = (iso: string) => chinaStamp(iso);
const groupName = (s: PublicState, id: string) => s.groups.find(g => g.id === id)?.name ?? id;
const groupOptions = (s: PublicState) => s.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>);
const rowKey = (row: WeeklyExcelRow) => JSON.stringify([row.kind, row.resourceId, row.groupId, row.demandId, row.startAt, row.endAt]);

function Field({ label, children }: { label: string; children: ReactElement<{ id?: string }> }) {
  const id = useId();
  return <div className="field weekly-excel-field"><label htmlFor={id}>{label}</label>{cloneElement(children, { id })}</div>;
}

export default function WeeklyExcelWorkspace({ state: s, busy, onAction: run, onDirty, onHistory }: {
  state: PublicState; busy: boolean; onAction: Run; onDirty: (value: boolean) => void; onHistory: () => void;
}) {
  const plans = s.weeklyPlans.filter(p => p.v3).sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const admin = s.actor.role === "admin";
  const [selection, select] = useState(() => admin ? "" : (plans.find(p =>
    p.status === "collecting" && !p.v3?.published && p.endAt! > s.now && weeklyPoolIds.some(id => p.v3?.pools[id])) ?? plans[0])?.id ?? "");
  const [dirty, setDirty] = useState(false);
  const p = plans.find(p => p.id === selection || p.weekStart === selection) ?? plans[0];
  let monday = china(calendarRange(china(s.now).slice(0, 10), "week").startAt).slice(0, 10);
  while (s.weeklyPlans.some(p => p.weekStart === monday)) monday = shiftDate(monday, 7);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);

  return <div className="weekly-workspace weekly-excel">
    <section className="panel workspace-hub">
      <div><h2>周需求与 Excel 排期</h2><p>{admin ? "填写诉求、协商和导出，在 Excel 编排后回传核对。" : "查看开放时段和本组排期，在收集期间填写或修改本组诉求。"}</p></div>
      <div className="weekly-actions">
        {!!plans.length && <Field label="排期周"><select value={p?.id} onChange={e => {
          if (!dirty || window.confirm("切换计划将放弃未保存的输入，是否继续？")) { setDirty(false); select(e.target.value); }
        }}>{plans.map(p => <option key={p.id} value={p.id}>{p.weekStart} 周{p.v3?.published ? " · 已发布" : ""}</option>)}</select></Field>}
        {s.weeklyPlans.some(p => p.v2) && <button className="button" disabled={dirty} onClick={onHistory}>旧版周计划</button>}
      </div>
    </section>
    {admin && <form className="panel weekly-excel-create" onSubmit={async e => {
      e.preventDefault();
      const weekStart = field(new FormData(e.currentTarget), "weekStart");
      if (await run({ type: "weekly.v3.create", weekStart }, "周计划已创建")) select(weekStart);
    }}>
      <Field label="新计划起始日期（周一）"><input type="date" name="weekStart" required defaultValue={monday} key={monday} /></Field>
      <button className="button primary" disabled={busy || dirty}>创建周计划</button>
    </form>}
    {p ? <WeeklyExcelPlan key={p.id} s={s} p={p} busy={busy} run={run} onDirty={setDirty} />
      : <section className="panel"><p className="muted">暂无 Excel 周计划。管理员启用资源池后，各组可在这里填写需求。</p></section>}
  </div>;
}

export function WeeklyExcelPlan({ s, p, busy, run, onDirty }: { s: PublicState; p: WeeklyPlan; busy: boolean; run: Run; onDirty: (value: boolean) => void }) {
  const w = p.v3!, admin = s.actor.role === "admin", active = !w.published && p.endAt! > s.now;
  const contact = s.actor.role === "contact";
  const collecting = active && p.status === "collecting", drafting = active && p.status === "draft";
  const range = weeklyExcelRange(p.weekStart);
  const enabled = weeklyPoolIds.filter(id => w.pools[id]);
  const [editing, edit] = useState<WeeklyExcelDemand | "day" | "multi" | null>(null);
  const [pool, choosePool] = useState<WeeklyPoolId>(enabled[0] ?? "blue-a5");
  const [candidate, setCandidate] = useState<Workbook | null>(null);
  const [fileBusy, setFileBusy] = useState(false), [fileError, setFileError] = useState("");
  const [setupDirty, setSetupDirty] = useState(false), [negotiating, setNegotiating] = useState("");
  const [focusPool, setFocusPool] = useState<WeeklyPoolId | "">("");
  const [focusGroup, setFocusGroup] = useState("");
  const [focusKind, setFocusKind] = useState("");
  const action = (type: string, data: Record<string, unknown> = {}, message?: string) => run({ type: `weekly.v3.${type}`, planId: p.id, ...data }, message);
  const dirty = !!editing || !!candidate || setupDirty || !!negotiating;
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const demands = w.demands.filter(d =>
    (!focusPool || d.poolId === focusPool) &&
    (!focusGroup || d.groupId === focusGroup) &&
    (!focusKind || d.kind === focusKind));
  const canWrite = collecting && enabled.length > 0 && (admin || contact);
  const contactEditHint = !collecting ? "本周诉求已停止收集。" : "资源池启用后即可填写诉求。";
  const summary = admin && w.draft && !w.published ? validateWeeklyExcel(s, p, w.draft.rows, s.now) : undefined;
  const outdatedDraft = !!w.draft && w.draft.windowRulesVersion !== currentWeeklyWindowRules;

  async function downloadExcel(mode: "demands" | "planning") {
    setFileBusy(true); setFileError("");
    try {
      const { downloadWeeklyExcelWorkbook } = await import("@/lib/weekly-excel-file");
      await downloadWeeklyExcelWorkbook(s, p, s.now, mode);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "Excel 导出失败");
    } finally {
      setFileBusy(false);
    }
  }

  return <>
    <section className="panel weekly-excel-overview">
      <div className="section-heading"><div><h3>{p.weekStart} 周</h3><p className="muted">计划周期 {china(range.collectionAt)} 至 {china(range.endAt)} · 北京时间</p></div>
        <span className="workspace-status">{w.published ? "网站已发布" : !active ? "已结束" : collecting ? "收集与协商" : w.draft ? "待确认发布" : "Excel 编排"}</span></div>
      {weeklyWindowRules(p) >= 3
        ? <p>常态分配在 {china(range.startAt)} 交接。本周一 12:00–14:00 的多机时段归本周。</p>
        : <p>本周 {china(range.startAt)} 接手，周一 09:00–14:00 执行上一周安排。</p>}
      {admin && w.published && <SyncProgress p={p} demo={s.demo} />}
    </section>

    {admin && collecting && <details className="panel weekly-excel-pool" open={!enabled.length || undefined}>
      <summary>资源池与时段</summary>
      <div className="weekly-table-tabs">{weeklyPoolIds.map(id => <button key={id} type="button" disabled={busy} className={pool === id ? "active" : ""} onClick={() => {
        if (setupDirty && !window.confirm("切换资源池将放弃未保存配置，是否继续？")) return;
        setSetupDirty(false); choosePool(id);
      }}>{weeklyPools[id]}{w.pools[id] ? " · 已启用" : ""}</button>)}</div>
      <PoolEditor key={`${pool}/${JSON.stringify(w.pools[pool])}`} s={s} p={p} id={pool} busy={busy}
        onDirty={setSetupDirty} save={async setup => { if (await action("setup", { setup }, "资源池配置已保存")) setSetupDirty(false); }} />
    </details>}

    <section className="panel">
      <div className="section-heading"><div><h3>需求收集与协商</h3><p className="muted">{admin ? "白天数量不含常态机。多机按卡提出、按整机分配。" : "这里显示本组诉求。白天填写额外台数，多机填写所需卡数与时间要求。"}</p></div>
        <div className="weekly-actions">
          {canWrite && <><button className="button" disabled={busy || dirty} onClick={() => edit("day")}>填写白天需求</button>
            <button className="button primary" disabled={busy || dirty} onClick={() => edit("multi")}>填写多机需求</button></>}
          {admin && <button className="button" disabled={busy || fileBusy} onClick={() => void downloadExcel("demands")}>导出需求 Excel</button>}
          {admin && collecting && <button className="button" disabled={busy || dirty || !enabled.length} onClick={() => action("close", {}, "需求已锁定，可导出 Excel")}>结束收集，进入 Excel 编排</button>}
        </div>
      </div>
      {contact && !canWrite && <p className="muted">{contactEditHint}</p>}
      <div className="weekly-actions">
        <Field label="筛选资源池"><select value={focusPool} disabled={!!negotiating} onChange={e => setFocusPool(e.target.value as WeeklyPoolId | "")}>
          <option value="">全部</option>{enabled.map(id => <option key={id} value={id}>{weeklyPools[id]}</option>)}
        </select></Field>
        {admin && <Field label="筛选使用组"><select value={focusGroup} disabled={!!negotiating} onChange={e => setFocusGroup(e.target.value)}>
          <option value="">全部</option>{groupOptions(s)}
        </select></Field>}
        <Field label="筛选需求类型"><select value={focusKind} disabled={!!negotiating} onChange={e => setFocusKind(e.target.value)}>
          <option value="">全部</option><option value="day">白天</option><option value="multi">多机</option>
        </select></Field>
      </div>
      {admin && active && enabled.length > 0 && focusKind !== "multi" && <DayCapacity s={s} p={p} pools={focusPool ? enabled.filter(id => id === focusPool) : enabled} />}
      {admin && !drafting && !w.published && fileError && <p className="notice" role="alert">{fileError}</p>}
      {editing && <DemandEditor key={typeof editing === "string" ? editing : editing.id} s={s} enabled={enabled} initial={editing} busy={busy} cancel={() => edit(null)}
        save={async demand => { if (await action("demand", { demand }, "诉求已保存")) edit(null); }} />}
      {demands.length ? <div className="table-wrap weekly-excel-demand-table"><table><thead><tr><th>使用组 / 资源池</th><th>类型与申请</th><th>事项与时间要求</th><th>协商结果 / 优先级</th><th>操作</th></tr></thead>
        <tbody>{demands.map(d => <tr key={d.id}><td>{groupName(s, d.groupId)}<small>{weeklyPools[d.poolId]}</small></td>
          <td>{d.kind === "day" ? `白天 · 额外 ${d.quantity} 台` : `多机 · ${d.quantity} 卡`}</td>
          <td className="weekly-excel-notes">{d.purpose}{d.user && <small>使用人 {d.user}</small>}{d.timing && <small>{d.timing}</small>}</td>
          <td>{negotiating === d.id && d.kind === "day" ? <DayNegotiation demand={d} busy={busy} cancel={() => setNegotiating("")}
            save={async (actual, shareCount) => {
              if (await action("review", { demandId: d.id, actual, shareCount }, "白天协商结果已保存")) setNegotiating("");
            }} />
            : d.kind === "day" ? (d.actual === undefined ? "待协商" : `${d.actual} 台 · 可共用 ${weeklyDayShareCount(d)} 台`)
              : <span className={d.priority ? "workspace-status" : "muted"}>{d.priority ? "优先满足" : "普通"}</span>}</td>
          <td><div className="weekly-actions">
            {canWrite && (admin || s.actor.groupId === d.groupId) && <>
              <button className="text-button" disabled={busy || dirty} onClick={() => edit(d)}>编辑诉求</button>
              <button className="text-button danger-text" disabled={busy || dirty} onClick={() => { if (window.confirm("撤回该诉求？")) void action("withdraw", { demandId: d.id }); }}>撤回</button></>}
            {admin && collecting && (d.kind === "day"
              ? <button className="text-button" disabled={busy || dirty} onClick={() => setNegotiating(d.id)}>填写协商结果</button>
              : <button className="text-button" disabled={busy || dirty} onClick={() => action("review", { demandId: d.id, priority: !d.priority })}>{d.priority ? "取消优先" : "标记优先满足"}</button>)}
          </div></td></tr>)}</tbody></table></div> : <p className="muted">暂无符合条件的诉求。</p>}
    </section>

    {admin && enabled.length > 0 && <Capacity s={s} p={p} focus={focusPool} />}
    {contact && enabled.length > 0 && <details className="panel weekly-excel-capacity">
      <summary>多机开放时段（北京时间）</summary>
      {enabled.map(id => {
        const windows = weeklyWindows(p, w.pools[id]!, "multi");
        return <div key={id} className="weekly-excel-pool-summary"><h4>{weeklyPools[id]}</h4>
          {windows.length ? <ul>{windows.map(win =>
            <li key={win.startAt}>{openingTime(win.startAt)} 至 {openingTime(win.endAt)}</li>)}</ul> : <p>本周暂无开放时段。</p>}
        </div>;
      })}
    </details>}
    {contact && w.published && <ContactSchedule s={s} p={p} />}

    {admin && (drafting || w.published) && <section className="panel">
      <div className="section-heading"><div><h3>Excel 编排与核对</h3><p className="muted">下载回传模板，填写「分配明细」后上传核对。有缺口时填写「处置说明」。</p></div><div className="weekly-actions">
        <button className="button" disabled={busy || fileBusy || !!candidate} onClick={() => void downloadExcel("planning")}>{w.published ? "下载已发布 Excel" : "下载回传模板"}</button>
        {drafting && <button className="button" disabled={busy || fileBusy || !!candidate} onClick={() => { if (window.confirm("重新收集将使已导出的 Excel 和当前草稿失效，是否继续？")) void action("reopen"); }}>重新开放收集</button>}
      </div></div>
      {drafting && <Field label="上传编排 Excel"><input type="file" aria-label="上传编排 Excel" accept=".xlsx" disabled={busy || fileBusy} onChange={async e => {
        const file = e.target.files?.[0]; e.target.value = ""; if (!file) return;
        setFileBusy(true); setFileError(""); setCandidate(null);
        try {
          const { readWeeklyExcelWorkbook } = await import("@/lib/weekly-excel-file");
          if (file.size > 8 * 1024 * 1024) throw new Error("Excel 文件不能超过 8 MB");
          const next = await readWeeklyExcelWorkbook(await file.arrayBuffer());
          if (next.planId !== p.id || next.inputVersion !== w.inputVersion) throw new Error("Excel 与当前计划不匹配或版本已过期，请重新导出");
          setCandidate(next);
        } catch (err) { setFileError(err instanceof Error ? err.message : "无法读取 Excel"); }
        finally { setFileBusy(false); }
      }} /></Field>}
      {fileError && <p className="notice" role="alert">{fileError}</p>}
      {candidate && <DraftPreview s={s} p={p} candidate={candidate} busy={busy} dismiss={() => setCandidate(null)} save={async () => {
        if (await action("import", { workbook: candidate }, "已保存 Excel 草稿，请确认后发布")) setCandidate(null);
      }} />}
      {drafting && w.draft && summary && <div className="weekly-excel-preview">
        <h4>已保存草稿 · {w.draft.rows.length} 条分配</h4>
        {outdatedDraft && <p className="notice">多机开放时段已更新，请重新导出 Excel，核对后再上传。</p>}
        <Checks result={summary} decisions={w.draft.decisions} />
        <AllocationRows rows={w.draft.rows} s={s} />
        <button className="button primary" disabled={busy || !!candidate || fileBusy || outdatedDraft || !!summary.issues.length || summary.gaps.some(g => !w.draft!.decisions[g.id])} onClick={() => {
          if (window.confirm("将已核对的白天与多机排期一次性发布到「使用排期」，并交由 Windows 同步到服务器。是否发布？")) void action("publish", { draftId: w.draft!.id }, "网站已发布，服务器等待同步");
        }}>同步发布</button>
      </div>}
      {w.published && <p>已于 {china(w.published.publishedAt)} 发布。后续调整请进入「使用排期」。</p>}
    </section>}
  </>;
}

function DayNegotiation({ demand, busy, save, cancel }: {
  demand: WeeklyExcelDemand; busy: boolean; save: (actual: number, shareCount: number) => Promise<void>; cancel: () => void;
}) {
  const [actual, setActual] = useState(String(demand.actual ?? demand.quantity));
  return <form className="weekly-excel-negotiation" onSubmit={e => {
    e.preventDefault();
    void save(Number(actual), Number(field(new FormData(e.currentTarget), "shareCount")));
  }}>
    <Field label="协商台数"><input type="number" min={0} max={demand.quantity} step={1} required value={actual} onChange={e => setActual(e.target.value)} /></Field>
    <Field label="可共用台数"><input name="shareCount" type="number" min={0} max={Number(actual)} step={1} required defaultValue={weeklyDayShareCount(demand)} /></Field>
    <button className="button" disabled={busy}>保存</button><button type="button" className="text-button" onClick={cancel}>取消</button>
  </form>;
}

function DayCapacity({ s, p, pools }: { s: PublicState; p: WeeklyPlan; pools: WeeklyPoolId[] }) {
  if (!pools.length) return null;
  return <section className="weekly-day-capacity" aria-label="白天需求与容量">
    <h4>白天需求与容量</h4>
    <p className="muted">按资源池汇总。全时段可排台数已扣除剩余白天时段内有预约、维护或不可用的机器，超出量按共用前计算。</p>
    <div className="table-wrap"><table>
      <thead><tr><th>资源池</th><th>已填需求</th><th>已协商</th><th>全时段可排 / 按需机器</th><th>申请超出</th><th>协商超出</th></tr></thead>
      <tbody>{pools.map(id => {
        const totals = weeklyDayCapacity(s, p, id, s.now);
        return <tr key={id}><th scope="row">{weeklyPools[id]}</th><td>{totals.requested} 台</td>
          <td>{totals.negotiated} 台{totals.pending > 0 && <small>{totals.pending} 项待协商</small>}</td>
          <td>{totals.available} / {totals.machines} 台</td>
          <td><span className={totals.requestedOver > 0 ? "weekly-day-over" : undefined}>{totals.requestedOver} 台</span></td>
          <td><span className={totals.negotiatedOver > 0 ? "weekly-day-over" : undefined}>{totals.negotiatedOver} 台</span></td></tr>;
      })}</tbody>
    </table></div>
  </section>;
}

function ContactSchedule({ s, p }: { s: PublicState; p: WeeklyPlan }) {
  const requestIds = new Set(s.requests.filter(r => r.weeklyPlanId === p.id).map(r => r.id));
  const resources = new Map(s.resources.map(r => [r.id, r]));
  const bookings = s.bookings.filter(b => b.groupId === s.actor.groupId && b.status === "scheduled" && requestIds.has(b.requestId))
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
  return <section className="panel">
    <h3>本组已发布排期</h3>
    {bookings.length ? <div className="table-wrap"><table>
      <thead><tr><th>服务器</th><th>使用事项</th><th>开始（北京时间）</th><th>结束（北京时间）</th></tr></thead>
      <tbody>{bookings.map(b => <tr key={b.id}>
        <td>{resources.get(b.resourceId)?.name ?? "历史资源"}</td><td>{b.purpose}</td>
        <td>{china(b.startAt)}</td><td>{china(b.endAt)}</td>
      </tr>)}</tbody>
    </table></div> : <p className="muted">本组在这一周暂无有效排期。</p>}
  </section>;
}

function PoolEditor({ s, p, id, busy, onDirty, save }: { s: PublicState; p: WeeklyPlan; id: WeeklyPoolId; busy: boolean; onDirty: (v: boolean) => void; save: (setup: unknown) => Promise<void> }) {
  const w = p.v3!, saved = w.pools[id];
  const [rack, setRack] = useState(saved?.regularRack ?? "");
  const [flexible, setFlexible] = useState<string[]>(saved?.flexibleRacks ?? []);
  const [inherit, setInherit] = useState(false);
  const [windows, setWindows] = useState(() => saved?.multiWindows ?? weeklyWindows(p, saved ?? { extraWindows: [] }, "multi"));
  const [editingWindow, setEditingWindow] = useState(false);
  const resources = s.resources.filter(r => weeklyPoolOf(r) === id);
  const racks = new Map(resources.map(r => [rackKey(r), rackName(r)]));
  const reference = previousWeeklyRegular(s, p, id, resources.filter(r => rackKey(r) === rack));
  const referenceCount = new Set(reference.map(row => row.resourceId)).size;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (editingWindow) return;
    const f = new FormData(e.currentTarget);
    const cards = rack ? Object.fromEntries(resources.filter(r => flexible.includes(rackKey(r))).map(r => [r.id, Number(field(f, `cards/${r.id}`))])) : {};
    const assignments = rack ? resources.filter(r => rackKey(r) === rack).flatMap(r => f.getAll(`regular/${r.id}`).filter(Boolean).map(groupId => ({ resourceId: r.id, groupId }))) : [];
    const multiWindows = windows.map(win => ({ startAt: china(win.startAt), endAt: china(win.endAt) }));
    void save({ poolId: id, regularRack: rack, flexibleRacks: rack ? flexible : [], cards, inherit, assignments, windows: [], multiWindows });
  }
  return <form className="weekly-excel-setup" onChange={() => onDirty(true)} onSubmit={submit}>
    <div className="weekly-actions">
      <Field label="常态柜"><select value={rack} onChange={e => { setRack(e.target.value); setInherit(false); setEditingWindow(false); setFlexible(flexible.filter(k => k !== e.target.value)); }}>
        <option value="">不启用此资源池</option>{[...racks].map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
      {rack && <Field label="常态分配方式"><select value={inherit ? "inherit" : "manual"} onChange={e => setInherit(e.target.value === "inherit")}><option value="manual">手动填写本周分配</option><option value="inherit">沿用上一次已发布分配</option></select></Field>}
    </div>
    {rack && <>
      {inherit && <p className="muted">{referenceCount ? `可沿用 ${referenceCount} 台机器的常态分配。` : "所选常态柜还没有可沿用的分配。"}</p>}
      {!inherit && <div className="weekly-excel-machine-grid" key={rack}>{resources.filter(r => rackKey(r) === rack).map(r => {
        const current = w.regular.filter(a => a.resourceId === r.id).map(a => a.groupId);
        const shared = r.sharingMode === "shared";
        return <Field key={r.id} label={`${r.name} · 常态使用组`}><select name={`regular/${r.id}`} multiple={shared} defaultValue={shared ? current : current[0] ?? ""}>
          {!shared && <option value="">未分配</option>}{groupOptions(s)}</select></Field>;
      })}</div>}
      <fieldset><legend>参与白天按需和夜间多机的机柜</legend><div className="weekly-excel-options">{[...racks].filter(([key]) => key !== rack).map(([key, label]) =>
        <label className="checkbox-label" key={key}><input type="checkbox" checked={flexible.includes(key)} onChange={e => setFlexible(e.target.checked ? [...flexible, key] : flexible.filter(k => k !== key))} />{label}</label>)}</div></fieldset>
      {flexible.length > 0 && <fieldset><legend>确认单机卡数</legend><div className="weekly-excel-machine-grid">{resources.filter(r => flexible.includes(rackKey(r))).map(r =>
        <Field key={r.id} label={r.name}><input name={`cards/${r.id}`} type="number" min={1} max={128} defaultValue={saved?.cards[r.id] ?? (inferredWeeklyCards(r) || "")} required /></Field>)}</div></fieldset>}
      <WeeklyMultiWindows key={rack} plan={p} windows={windows} hasMachines={flexible.length > 0} busy={busy}
        onChange={next => { setWindows(next); onDirty(true); }} onEditing={setEditingWindow} />
    </>}
    <div><button className="button primary" disabled={busy || editingWindow || (!rack && !saved) || (inherit && !referenceCount)}>保存{weeklyPools[id]}配置</button></div>
  </form>;
}

function DemandEditor({ s, enabled, initial, busy, save, cancel }: {
  s: PublicState; enabled: WeeklyPoolId[]; initial: WeeklyExcelDemand | "day" | "multi"; busy: boolean; save: (value: unknown) => Promise<void>; cancel: () => void;
}) {
  const old = typeof initial === "string" ? undefined : initial, kind = typeof initial === "string" ? initial : initial.kind;
  return <form className="weekly-excel-setup" onSubmit={e => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void save({ id: old?.id, kind, poolId: field(f, "pool"), groupId: old?.groupId || field(f, "group") || s.actor.groupId,
      quantity: Number(field(f, "quantity")), purpose: field(f, "purpose"),
      ...(kind === "multi" ? { user: field(f, "user"), timing: field(f, "timing") } : {}) });
  }}>
    <div className="weekly-actions">
      <Field label="资源池"><select name="pool" defaultValue={old?.poolId}>{enabled.map(id => <option key={id} value={id}>{weeklyPools[id]}</option>)}</select></Field>
      {s.actor.role === "admin" && <Field label="使用组"><select name="group" disabled={!!old} defaultValue={old?.groupId || s.actor.groupId}>{groupOptions(s)}</select></Field>}
      <Field label={kind === "day" ? "额外机器台数" : "所需卡数"}><input name="quantity" type="number" min={1} max={32768} required defaultValue={old?.quantity} /></Field>
      {kind === "multi" && <Field label="使用人"><input name="user" required maxLength={2000} defaultValue={old?.user} /></Field>}
    </div>
    <Field label={kind === "day" ? "额外用量理由" : "使用事项"}><textarea name="purpose" required maxLength={2000} defaultValue={old?.purpose} /></Field>
    {kind === "multi" && <Field label="日期、时间、使用天数及其他要求"><textarea name="timing" required maxLength={2000} defaultValue={old?.timing} /></Field>}
    <div className="weekly-actions"><button className="button primary" disabled={busy}>保存诉求</button><button className="button" type="button" onClick={cancel}>取消</button></div>
  </form>;
}

function Capacity({ s, p, focus }: { s: PublicState; p: WeeklyPlan; focus: WeeklyPoolId | "" }) {
  const w = p.v3!;
  return <details className="panel weekly-excel-capacity">
    <summary>资源池容量与多机时段</summary>
    {weeklyPoolIds.filter(id => (!focus || id === focus) && w.pools[id]).map(id => {
      const pool = w.pools[id]!, normal = weeklyMachinePool(s, id, pool, "regular"), machines = weeklyMachinePool(s, id, pool, "multi");
      const demand = w.demands.filter(d => d.poolId === id);
      return <div key={id} className="weekly-excel-pool-summary"><h4>{weeklyPools[id]}</h4>
        <p>常态 {normal.length} 台 · 按需 {machines.length} 台 / {machines.reduce((n, r) => n + (pool.cards[r.id] ?? 0), 0)} 卡 · 多机 {demand.filter(d => d.kind === "multi").length} 项</p>
        <ul>{weeklyWindows(p, pool, "multi").map(win => {
          const capacity = machines.filter(r => !weeklyBlockers(s, r, win, s.now).length).reduce((n, r) => n + (pool.cards[r.id] ?? 0), 0);
          return <li key={win.startAt}>{openingTime(win.startAt)} 至 {openingTime(win.endAt)} · 全时段可用 {capacity} 卡</li>;
        })}</ul>
      </div>;
    })}
  </details>;
}

function AllocationRows({ rows, s }: { rows: WeeklyExcelRow[]; s: PublicState }) {
  return <details className="weekly-excel-capacity"><summary>逐条查看分配（{rows.length}）</summary>
    <div className="table-wrap"><table><thead><tr><th>类型</th><th>机器</th><th>使用组</th><th>开始</th><th>结束</th></tr></thead><tbody>{rows.map((row, i) =>
      <tr key={i}><td>{weeklyRowLabels[row.kind]}</td><td>{s.resources.find(r => r.id === row.resourceId)?.name ?? row.resourceId}</td>
        <td>{groupName(s, row.groupId)}</td><td>{row.startAt || "按开放规则"}</td><td>{row.endAt || "按开放规则"}</td></tr>)}</tbody></table></div>
  </details>;
}

function Checks({ result, decisions }: { result: ReturnType<typeof validateWeeklyExcel>; decisions: Record<string, string> }) {
  if (!result.issues.length && !result.gaps.length) return <p>通过排期校验，所有协商通过的需求已安排。</p>;
  return <>
    {!!result.issues.length && <div role="alert"><h4>须修正的冲突（{result.issues.length}）</h4><ul>{result.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>}
    {!!result.gaps.length && <div><h4>未满足需求（{result.gaps.length}）</h4><ul>{result.gaps.map(g =>
      <li key={g.id}>{g.label} · {g.message} · {decisions[g.id] || "缺少处置说明"}</li>)}</ul></div>}
  </>;
}

function DraftPreview({ s, p, candidate, busy, dismiss, save }: { s: PublicState; p: WeeklyPlan; candidate: Workbook; busy: boolean; dismiss: () => void; save: () => Promise<void> }) {
  const previous = p.v3!.draft?.rows ?? p.v3!.regular;
  const after = new Set(candidate.rows.map(rowKey)), before = new Set(previous.map(rowKey));
  const added = candidate.rows.filter(a => !before.has(rowKey(a))), removed = previous.filter(a => !after.has(rowKey(a)));
  const result = validateWeeklyExcel(s, p, candidate.rows, s.now);
  const decisions = Object.fromEntries(candidate.decisions.map(d => [d.demandId, d.reason]));
  return <div className="weekly-excel-preview" aria-label="Excel 草稿预览">
    <h4>Excel 草稿预览</h4>
    <p>{candidate.rows.length} 条分配 · 新增 {added.length} · 移除 {removed.length}</p>
    <Checks result={result} decisions={decisions} />
    {!!added.length && <div><h5>新增分配</h5><AllocationRows rows={added} s={s} /></div>}
    {!!removed.length && <div><h5>移除分配</h5><AllocationRows rows={removed} s={s} /></div>}
    <div className="weekly-actions"><button className="button primary" disabled={busy || !!result.issues.length} onClick={save}>保存核对草稿</button>
      <button className="button" type="button" onClick={dismiss}>放弃本次上传</button></div>
  </div>;
}

type Host = { id: string; name: string; state: "pending" | "success" | "failed" | "unconfigured"; updatedAt?: string };
const hostLabels = { pending: "待同步", success: "成功", failed: "失败", unconfigured: "未接入" };

export function SyncProgress({ p, demo }: { p: WeeklyPlan; demo?: boolean }) {
  const [hosts, setHosts] = useState<Host[]>([]), [error, setError] = useState("");
  const count = p.v3!.published!.hosts.length;
  useEffect(() => {
    if (demo || !count) return;
    const abort = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(`/api/server-schedule?planId=${encodeURIComponent(p.id)}`, { signal: abort.signal, cache: "no-store" });
        if (!response.ok) throw new Error("暂时无法读取服务器同步回执");
        const result = await response.json() as { hosts: Host[] };
        if (!abort.signal.aborted) { setHosts(result.hosts); setError(""); }
      } catch (e) { if (!abort.signal.aborted) setError(e instanceof Error ? e.message : "读取同步状态失败"); }
    };
    void refresh();
    const interval = setInterval(refresh, 30000);
    return () => { abort.abort(); clearInterval(interval); };
  }, [p.id, count, demo]);
  if (!count) return <p>此版本没有需要同步的主机。</p>;
  return <div className="weekly-excel-capacity"><p>服务器同步 · {hosts.length ? Object.entries(hostLabels).map(([state, label]) =>
    `${label} ${hosts.filter(h => h.state === state).length}`).join(" · ") : `待同步 ${count}`}</p>
    {demo && <p className="muted">本地演示不连接真实主机。</p>}
    {error && <p role="status">{error}</p>}
    {!!hosts.length && <details><summary>逐主机同步状态</summary><ul>{hosts.map(h =>
      <li key={h.id}>{h.name} · {hostLabels[h.state]}{h.updatedAt && ` · ${china(h.updatedAt)}`}</li>)}</ul></details>}
  </div>;
}
