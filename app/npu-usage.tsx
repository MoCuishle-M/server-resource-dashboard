"use client";

import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { chinaDate } from "@/lib/domain";
import { analyzeUsage, dayMs, minuteMs, usageRange, type MinuteSample, type NpuAnalysis, type NpuDay } from "@/lib/npu-usage";
import { excludedResourceIds } from "@/lib/resource-policy";
import type { UsageScope } from "@/lib/npu-usage-scope";
import { shiftDate } from "@/lib/schedule";
import type { Booking, State } from "@/lib/types";
import "./npu-usage.css";

type Metric = "occupied" | "compute";
type Cell = NpuAnalysis["fleet"];
const usageViews = [
  { id: "overall", label: "总体", title: "总体使用率" },
  { id: "exclusive", label: "多机独占", title: "多机任务独占时段" },
  { id: "shared", label: "共用时段", title: "共用时段" },
] as const;
type UsageView = typeof usageViews[number]["id"];

const scopeDescriptions: Record<UsageScope, string> = {
  exclusive: "含单独申请和多机排期",
  "shared-workday": "周一至周五 09:00–18:00，扣除独占时段",
  "shared-all": "所有常态分配时段，扣除独占时段",
};

const percent = (value: number | null) => value === null ? "—" : `${value.toFixed(1)}%`;
const hours = (minutes: number) => (minutes / 60).toFixed(1);
const valueOf = (item: Cell, metric: Metric) => metric === "occupied"
  ? item.observed ? 100 * item.occupied / item.observed : null
  : item.computeCount ? item.computeSum / item.computeCount : null;
const coverage = (item: Cell, metric: Metric) => item.expected
  ? 100 * (metric === "occupied" ? item.observed : item.computeCount) / item.expected : null;
const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const time = (at: number) => formatter.format(at);
const states: Record<string, string> = {
  idle: "空闲", active: "计算中", occupied_low: "占用 · 低计算", occupied_unknown: "占用 · 指标缺失",
  fault: "故障", smi_fail: "采集异常", missing: "缺卡", no_data: "缺测",
};

function demoAnalysis(state: State, start: string, end: string, groupId: string, resourceId: string, scope?: UsageScope) {
  const range = usageRange(start, end, Date.now());
  const hosts = [...state.resources.slice(0, 3), ...state.resources.filter(resource =>
    resource.id.startsWith("demo-fleet-") && resource.status === "available")];
  const groups = state.groups.slice(0, 3);
  const bookings: Booking[] = [];
  const routineBookingIds = new Set<string>();
  const days: NpuDay[] = [];
  const latest = hosts.map((resource, host) => ({
    resourceId: resource.id, expected: 8, snapshot: {
      at: Date.now(), cards: Array.from({ length: 8 }, (_, i) => {
        const active = i < 3 + host % 3;
        return { key: `${i}-0`, state: active ? "active" : "idle", util: active ? 48 + host % 3 * 12 : 0, hbm: active ? 68 : 0 };
      }),
    },
  }));
  for (let day = start, dayStart = range.start; dayStart < range.end; day = shiftDate(day, 1), dayStart += dayMs) {
    hosts.forEach((resource, host) => {
      const samples: Record<string, MinuteSample> = {};
      for (let minute = 0; minute < 1440 && dayStart + minute * minuteMs < range.end; minute++) {
        if (host === 2 && minute >= 660 && minute < 720) continue;
        const used = (Math.floor(minute / 90) + host * 2) % 9;
        samples[minute] = [8, used, 8, used * (44 + host % 3 * 12)];
      }
      days.push({ resourceId: resource.id, day, expected: 8, samples });
      const assign = (i: number, from: number, to: number, routine: boolean) => {
        if (!groups[i]) return;
        const id = `${day}-${host}-${i}-${from}`;
        if (routine) routineBookingIds.add(id);
        bookings.push({
          id, resourceId: resource.id, groupId: groups[i].id, requestId: "demo",
          startAt: new Date(dayStart + from * 3600000).toISOString(),
          endAt: new Date(dayStart + to * 3600000).toISOString(),
          purpose: "演示排期", priority: "normal", status: "scheduled", parentId: "",
          createdAt: new Date(dayStart).toISOString(), updatedAt: new Date(dayStart).toISOString(),
        });
      };
      assign(host % 3, 8, 21, true);
      if (host === 0) assign(1, 10, 14, true);
      if (host === 0 || host >= 3) assign((host + 2) % 3, 12, 14, false);
    });
  }
  return analyzeUsage({ resources: hosts, groups, bookings, settings: state.settings }, days, latest, range, groupId, resourceId, undefined,
    scope ? { scope, routineBookingIds } : undefined);
}

function Ranking({ rows, metric, descending, groups = false, crossGroup = false, machineIps, selected, onSelect }: {
  rows: (Cell & { id: string; name: string })[];
  metric: Metric;
  descending: boolean;
  groups?: boolean;
  crossGroup?: boolean;
  machineIps?: ReadonlyMap<string, string>;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const ranked = (item: Cell) => (coverage(item, metric) ?? 0) >= 80 && valueOf(item, metric) !== null;
  const sorted = [...rows].filter(row => !groups || row.expected > 0).sort((a, b) =>
    Number(ranked(b)) - Number(ranked(a)) ||
    ((valueOf(a, metric) ?? 0) - (valueOf(b, metric) ?? 0)) * (descending ? -1 : 1) ||
    a.name.localeCompare(b.name, "zh-CN"));
  if (!sorted.length) return <p className="npu-empty">该时段暂无{groups ? "有效排期" : "已同步的机器"}。</p>;
  const scrollable = !groups && sorted.length > 10;
  return <div className={scrollable ? "npu-table-wrap npu-machine-scroll" : "npu-table-wrap"}
    tabIndex={scrollable ? 0 : undefined} role={scrollable ? "region" : undefined}
    aria-label={scrollable ? "机器排行，可上下滚动" : undefined}><table className="npu-table">
    <thead><tr><th>名次</th><th className={groups ? undefined : "npu-machine-name"}>{groups ? "组别" : "服务器"}</th>
      {machineIps && <th scope="col">服务器 IP</th>}
      <th>卡占用率</th><th>计算利用率</th>
      <th>覆盖率</th><th>{groups ? "排期卡时" : "观测卡时"}</th>
      {crossGroup && <><th>跨组共用卡时</th><th>跨组共用占用率</th></>}</tr></thead>
    <tbody>{sorted.map((row, index) => <tr key={row.id} className={selected === row.id ? "npu-selected" : undefined}>
      <td>{ranked(row) ? index + 1 : "—"}</td>
      <th scope="row"><button className="text-button" onClick={() => onSelect(row.id)}>{groups ? <strong>{row.name}</strong> : row.name}</button></th>
      {machineIps && <td className="mono">{machineIps.get(row.id) || "—"}</td>}
      <td>{percent(valueOf(row, "occupied"))}</td><td>{percent(valueOf(row, "compute"))}</td>
      <td>{percent(coverage(row, metric))}</td><td>{hours(groups ? row.expected : row.observed)}</td>
      {crossGroup && <><td>{hours(row.shared)}</td>
        <td>{percent(row.sharedObserved ? 100 * row.sharedOccupied / row.sharedObserved : null)}</td></>}
    </tr>)}</tbody>
  </table></div>;
}

const trendLines = [
  { key: "compute", label: "计算利用率", color: "#16856b" },
  { key: "occupied", label: "卡占用率", color: "#c77a27" },
] as const;

function UsageTrend({ data, values }: { data: NpuAnalysis; values: Cell[] }) {
  const plot = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(700);
  const [active, setActive] = useState<number | null>(null);
  const [visible, setVisible] = useState({ compute: true, occupied: true });
  useEffect(() => {
    if (!plot.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.floor(entry.contentRect.width))));
    observer.observe(plot.current);
    return () => observer.disconnect();
  }, []);

  const height = 240, left = 43, right = width - 14, top = 12, bottom = height - 32;
  const step = (right - left) / Math.max(1, values.length);
  const x = (i: number) => left + (i + 0.5) * step;
  const y = (value: number) => bottom - value / 100 * (bottom - top);
  const ticks = Math.min(values.length, Math.max(2, Math.floor((right - left) / 100)));
  const tickIndices = Array.from({ length: ticks }, (_, i) => Math.round(i * (values.length - 1) / Math.max(1, ticks - 1)));
  const selected = active === null ? undefined : values[active];
  const hasSamples = values.some(cell => cell.observed > 0);
  function inspect(event: PointerEvent<SVGSVGElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const index = Math.floor(((event.clientX - bounds.left) * width / bounds.width - left) / step);
    setActive(index >= 0 && index < values.length ? index : null);
  }
  return <>
    <div className="npu-trend-controls">
      {trendLines.map(line => <label key={line.key} style={{ color: line.color }}>
        <input type="checkbox" checked={visible[line.key]}
          onChange={event => setVisible(previous => ({ ...previous, [line.key]: event.target.checked }))} />
        {line.label}
      </label>)}
      {values.some(cell => cell.shared > 0) && <span className="npu-trend-shared-key">含跨组共用时段</span>}
    </div>
    <p className="npu-legend">每点 {data.bucketMinutes} 分钟 · 缺测及排期外保留断点</p>
    <div ref={plot} className="npu-trend-plot">
      {hasSamples ? <svg viewBox={`0 0 ${width} ${height}`} role="img" tabIndex={0}
        aria-label="计算利用率与卡占用率折线图，使用左右方向键查看数据点"
        onPointerMove={inspect} onPointerDown={inspect}
        onPointerLeave={() => setActive(null)}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const delta = event.key === "ArrowLeft" ? -1 : 1;
          setActive(previous => Math.max(0, Math.min(values.length - 1, previous === null ? 0 : previous + delta)));
        }}>
        {values.map((cell, i) => cell.shared > 0 && <rect key={i} className="npu-trend-shared"
          x={left + i * step} y={top} width={step} height={bottom - top} />)}
        {[0, 25, 50, 75, 100].map(mark => <g key={mark}>
          <line x1={left} x2={right} y1={y(mark)} y2={y(mark)} stroke="#e2eaee" />
          <text x={left - 7} y={y(mark) + 4} textAnchor="end">{mark}%</text>
        </g>)}
        {tickIndices.map((i, index) => <text key={i}
          x={index === 0 ? left : index === tickIndices.length - 1 ? right : x(i)} y={height - 10}
          textAnchor={index === 0 ? "start" : index === tickIndices.length - 1 ? "end" : "middle"}>{time(data.buckets[i])}</text>)}
        {trendLines.filter(line => visible[line.key]).map(line => {
          const points = values.map(cell => valueOf(cell, line.key));
          const path = points.map((value, i) => value === null ? "" :
            `${i === 0 || points[i - 1] === null ? "M" : "L"}${x(i)},${y(value)}`).join(" ");
          return <g key={line.key}>
            <path className={`npu-trend-line npu-trend-${line.key}`} d={path} fill="none" stroke={line.color} strokeWidth={2} />
            {points.map((value, i) => value !== null && (points[i - 1] ?? null) === null &&
              (points[i + 1] ?? null) === null && <circle key={i} cx={x(i)} cy={y(value)} r={2.5} fill={line.color} />)}
          </g>;
        })}
        {selected && active !== null && <line x1={x(active)} x2={x(active)} y1={top} y2={bottom}
          stroke="#526a7c" strokeDasharray="4 4" />}
        <rect x={left} y={top} width={right - left} height={bottom - top} fill="transparent" />
      </svg> : <p className="npu-empty">该范围内暂无有效观测。</p>}
    </div>
    {selected && active !== null && <p className="npu-trend-detail">
      {time(data.buckets[active])} · {selected.expected === 0 ? "排期外" : selected.observed === 0 ? "缺测" :
        `计算 ${percent(valueOf(selected, "compute"))} · 占用 ${percent(valueOf(selected, "occupied"))}`}
      {selected.shared > 0 && " · 含跨组共用时段"}
    </p>}
  </>;
}

function UsageSection({ title, scope, controls, exampleState, machineIps, excludedMachineIds, start, end, metric, descending, refresh }: {
  title: string; scope?: UsageScope; controls?: ReactNode; exampleState: State | null;
  machineIps: ReadonlyMap<string, string>;
  excludedMachineIds: ReadonlySet<string>;
  start: string; end: string; metric: Metric; descending: boolean; refresh: number;
}) {
  const [group, setGroup] = useState("");
  const [groupMachine, setGroupMachine] = useState("");
  const [machine, setMachine] = useState("");
  const [result, setResult] = useState<{ rangeKey: string; group: string; machine: string; data: NpuAnalysis }>();
  const [failure, setFailure] = useState<{ requestKey: string; message: string }>();
  const rangeKey = JSON.stringify([start, end, scope, refresh, [...excludedMachineIds].sort()]);
  const requestKey = JSON.stringify([rangeKey, group, machine]);
  // Keep the ranking mounted when only the selected group or machine changes.
  const current = result?.rangeKey === rangeKey ? result : undefined;
  const data = current?.data;
  const error = failure?.requestKey === requestKey ? failure.message : "";

  useEffect(() => {
    const controller = new AbortController();
    setFailure(undefined);
    async function load() {
      try {
        let analysis: NpuAnalysis;
        if (exampleState) analysis = demoAnalysis(exampleState, start, end, group, machine, scope);
        else {
          const query = new URLSearchParams({ start, end, group, machine });
          if (scope) query.set("scope", scope);
          const response = await fetch(`/api/npu-usage?${query}`, { signal: controller.signal });
          const payload = await response.json() as NpuAnalysis & { error?: string };
          if (!response.ok) throw new Error(payload.error ?? "读取使用分析失败");
          analysis = payload;
        }
        if (!controller.signal.aborted) setResult({ rangeKey, group, machine, data: analysis });
      } catch (cause) {
        if (!controller.signal.aborted) setFailure({ requestKey, message: cause instanceof Error ? cause.message : "读取使用分析失败" });
      }
    }
    void load();
    return () => controller.abort();
  }, [exampleState, start, end, group, machine, scope, rangeKey, requestKey]);

  const visibleMachine = (row: { id: string }) => !excludedMachineIds.has(row.id);
  const machines = data?.machines.filter(visibleMachine) ?? [];
  const pendingMachines = data?.pendingMachines?.filter(visibleMachine) ?? [];
  const groupMachines = data?.groupHeatmap.filter(visibleMachine) ?? [];
  const selected = machines.find(row => row.id === machine);
  const selectedGroup = data?.groups.find(row => row.id === group && row.expected > 0);
  const selectedGroupMachine = groupMachines.find(row => row.id === groupMachine);
  const exclusive = scope === "exclusive";
  return <section className="npu-panel npu-scope" aria-label={title}>
    <header className="npu-scope-header">
      <div><h2>{title}</h2>{scope && <p className="npu-legend">{scopeDescriptions[scope]}</p>}</div>
      {controls}
    </header>
    {!data && error && <p role="alert" className="npu-empty">{error}</p>}
    {!error && !data && <p className="npu-empty" role="status">正在计算使用率…</p>}
    {data && <>
      <div className="npu-kpis">
        <div><span>{scope ? "统计服务器" : "已接入服务器"}</span><strong>{data.machines.length}</strong></div>
        <div><span>集群卡占用率</span><strong>{percent(valueOf(data.fleet, "occupied"))}</strong></div>
        <div><span>集群计算利用率</span><strong>{percent(valueOf(data.fleet, "compute"))}</strong></div>
        <div><span>采样覆盖率</span><strong>{percent(coverage(data.fleet, metric))}</strong></div>
      </div>
      <section className="npu-scope-ranking">
        <h3>组排行</h3>
        <Ranking rows={data.groups} metric={metric} descending={descending} groups crossGroup={!exclusive} selected={group} onSelect={id => {
          setGroup(id);
          setGroupMachine("");
        }} />
        {selectedGroup && <div className="npu-detail">
          <h4>{selectedGroup.name} · 有效排期使用率</h4>
          {current?.group === group ? <>
            <div className="npu-filters"><label>组内服务器<select value={selectedGroupMachine?.id ?? ""} onChange={e => setGroupMachine(e.target.value)}>
              <option value="">组内汇总</option>
              {groupMachines.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select></label></div>
            <UsageTrend key={`${scope}/${group}/${groupMachine}`} data={data} values={selectedGroupMachine?.values ?? data.groupTrend} />
          </> : <p role={error ? "alert" : "status"} className="npu-empty npu-detail-placeholder">{error || "正在加载组趋势…"}</p>}
        </div>}
      </section>
      <section className="npu-scope-ranking">
        <h3>机器排行</h3>
        <Ranking rows={machines} machineIps={machineIps} metric={metric} descending={descending} selected={machine} onSelect={setMachine} />
        {!exclusive && pendingMachines.length > 0 && <div className="npu-pending">
          <h3>待接入采集（{pendingMachines.length} 台）</h3>
          <p className="npu-legend">台账里已可用，尚未收到采样，不参与排行和覆盖率计算。</p>
          <ul>{pendingMachines.map(row => <li key={row.id}>{row.name}</li>)}</ul>
        </div>}
        {selected && <div className="npu-detail">
          <h4>{selected.name} · 选定时段</h4>
          {current?.machine === machine ? <UsageTrend key={`${scope}/${selected.id}`} data={data} values={data.machineTrend} /> :
            <p role={error ? "alert" : "status"} className="npu-empty npu-detail-placeholder">{error || "正在加载机器趋势…"}</p>}
          {selected.snapshot ? <>
            <h4>最新卡状态 · {time(selected.snapshot.at)}</h4>
            <div className="npu-cards">{selected.snapshot.cards.map(card => <div key={card.key}>
              <strong>卡 {card.key}</strong><span>{states[card.state] ?? card.state}</span>
              <small>计算 {percent(card.util)} · HBM {percent(card.hbm)}</small>
            </div>)}</div>
          </> : <p className="npu-empty">尚未上报卡状态快照，历史使用率仍正常统计。</p>}
        </div>}
      </section>
    </>}
  </section>;
}

export default function NpuUsage({ state, demo }: { state: State; demo: boolean }) {
  const today = chinaDate();
  const [start, setStart] = useState(shiftDate(today, -1));
  const [end, setEnd] = useState(today);
  const [metric, setMetric] = useState<Metric>("occupied");
  const [descending, setDescending] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [workdayOnly, setWorkdayOnly] = useState(true);
  const [view, setView] = useState<UsageView>("overall");
  const tabId = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const machineIps = new Map(state.resources.map(({ id, ip }) => [id, ip]));
  const excludedMachineIds = excludedResourceIds(state);
  const props = { start, end, metric, descending, refresh, machineIps, excludedMachineIds, exampleState: demo ? state : null };

  return <div className="npu-usage">
    <div className="npu-filters">
      <label>开始日期<input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
      <label>结束日期<input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
      <label>排行指标<select value={metric} onChange={e => setMetric(e.target.value as Metric)}>
        <option value="occupied">卡占用率</option><option value="compute">计算利用率</option>
      </select></label>
      <label>排序<select value={descending ? "desc" : "asc"} onChange={e => setDescending(e.target.value === "desc")}>
        <option value="desc">从高到低</option><option value="asc">从低到高</option>
      </select></label>
      <button className="button" onClick={() => setRefresh(value => value + 1)}>刷新数据</button>
    </div>
    <p className="npu-legend">北京时间 · 最多选择 7 天 · 覆盖率达到 80% 参与所选指标排名</p>
    <div className="npu-view-tabs" role="tablist" aria-label="使用率统计视图">
      {usageViews.map(({ id, label }, index) => <button key={id} type="button" role="tab"
        id={`${tabId}-${id}-tab`} aria-controls={`${tabId}-${id}-panel`} aria-selected={id === view}
        tabIndex={id === view ? 0 : -1} ref={node => { tabs.current[index] = node; }} onClick={() => setView(id)}
        onKeyDown={event => {
          let next: number;
          switch (event.key) {
            case "ArrowLeft": next = (index + usageViews.length - 1) % usageViews.length; break;
            case "ArrowRight": next = (index + 1) % usageViews.length; break;
            case "Home": next = 0; break;
            case "End": next = usageViews.length - 1; break;
            default: return;
          }
          event.preventDefault();
          setView(usageViews[next].id);
          tabs.current[next]?.focus();
        }}>{label}</button>)}
    </div>
    {usageViews.map(({ id, title }) => <div key={id} id={`${tabId}-${id}-panel`} role="tabpanel"
      aria-labelledby={`${tabId}-${id}-tab`} hidden={id !== view} tabIndex={0}>
      {id === view && <UsageSection {...props} title={title}
        scope={id === "exclusive" ? "exclusive" : id === "shared" ? (workdayOnly ? "shared-workday" : "shared-all") : undefined}
        controls={id === "shared" && <label className="npu-scope-toggle">
          <input type="checkbox" checked={workdayOnly} onChange={event => setWorkdayOnly(event.target.checked)} />仅统计工作时间
        </label>} />}
    </div>)}
    <details className="npu-panel npu-usage-notes">
      <summary>指标说明</summary>
      <dl className="npu-metric-notes">
        <div><dt>卡占用率</dt><dd>有效样本里被占用的卡分钟比例。卡上有进程，或显存占用超过 10%，就算占用。</dd></div>
        <div><dt>计算利用率</dt><dd>统计时段内，所有有效卡分钟的平均计算利用率。</dd></div>
        <div><dt>覆盖率</dt><dd>实际收到的有效卡分钟占应采卡分钟的比例，缺测会降低覆盖率。</dd></div>
        <div><dt>排期卡时</dt><dd>该统计口径下的有效排期时长乘以对应的卡数。</dd></div>
        <div><dt>跨组共用卡时</dt><dd>同一台机器分给多个组时，机器和集群只计一次，每个参与组都计入整机观测。</dd></div>
      </dl>
    </details>
  </div>;
}
