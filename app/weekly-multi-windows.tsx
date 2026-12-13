"use client";

import { useState } from "react";
import { shiftDate } from "@/lib/schedule";
import { parseWeeklyExcelTime, weeklyFlexibleRange } from "@/lib/weekly-excel-plan";
import { chinaStamp } from "@/lib/weekly-workspace";
import type { WeeklyPeriod, WeeklyPlan } from "@/lib/types";

const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日", "下周一"];
const beijingWeekday = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", weekday: "short" });
const presets = [
  { label: "中午 12:00–14:00", from: "12:00", to: "14:00", overnight: 0 },
  { label: "21:00–次日 09:00", from: "21:00", to: "09:00", overnight: 1 },
  { label: "19:00–次日 09:00", from: "19:00", to: "09:00", overnight: 1 },
];

export function openingTime(iso: string) {
  const [date, time] = chinaStamp(iso).split(" ");
  return `${date}（${beijingWeekday.format(new Date(iso))}）${time}`;
}

type Edit = { index?: number; startDate: string; endDate: string; from: string; to: string };

export default function WeeklyMultiWindows({ plan, windows, hasMachines, busy, onChange, onEditing }: {
  plan: WeeklyPlan; windows: WeeklyPeriod[]; hasMachines: boolean; busy: boolean;
  onChange: (windows: WeeklyPeriod[]) => void; onEditing: (value: boolean) => void;
}) {
  const [day, setDay] = useState(0);
  const [editing, setEditing] = useState<Edit>();
  const [message, setMessage] = useState("");
  const dates = weekdays.map((_, i) => shiftDate(plan.weekStart, i));
  const range = weeklyFlexibleRange(plan);
  const dayOptions = (allowNextMonday: boolean) => dates.slice(0, allowNextMonday ? 8 : 7)
    .map((date, i) => <option key={date} value={date}>{weekdays[i]} · {date.slice(5)}</option>);

  function editSlot(value?: Edit) {
    setMessage("");
    setEditing(value);
    onEditing(!!value);
  }

  function saveSlot(edit: Edit) {
    const startAt = parseWeeklyExcelTime(`${edit.startDate} ${edit.from}`);
    const endAt = parseWeeklyExcelTime(`${edit.endDate} ${edit.to}`);
    if (!startAt || !endAt || startAt < range.startAt || startAt >= endAt || endAt > range.endAt) {
      setMessage("请填写本周一 12:00 至下周一 12:00 之间的有效起止时间。");
      return;
    }
    const remaining = windows.filter((_, i) => i !== edit.index);
    if (remaining.some(w => w.startAt <= startAt && w.endAt >= endAt)) {
      setMessage("这个时段已经包含在现有开放时段内。");
      return;
    }
    if (remaining.length >= 80) {
      setMessage("每个资源池最多可保存 80 个开放时段。");
      return;
    }
    onChange([...remaining, { startAt, endAt }].sort((a, b) => a.startAt.localeCompare(b.startAt)));
    editSlot();
  }

  return <section className="weekly-excel-open-hours weekly-window-editor" aria-label="多机开放时段（北京时间）">
    <h4>多机开放时段（北京时间）</h4>
    <p className="muted">{hasMachines ? "按星期添加时段。编辑或删除后，保存资源池配置即可生效。" : "此资源池尚未选择参与多机的机柜。"}</p>
    <div className="weekly-actions">
      <label className="field"><span>添加到</span><select aria-label="添加时段的星期" value={dates[day]} disabled={busy || !!editing}
        onChange={e => { setDay(dates.indexOf(e.target.value)); setMessage(""); }}>{dayOptions(false)}</select></label>
      {presets.map(slot => <button key={slot.label} className="button" type="button" disabled={busy || !!editing}
        onClick={() => saveSlot({ startDate: dates[day], endDate: dates[day + slot.overnight], from: slot.from, to: slot.to })}>{slot.label}</button>)}
      <button className="button" type="button" disabled={busy || !!editing}
        onClick={() => editSlot({ startDate: dates[day], endDate: dates[day], from: "", to: "" })}>自定义时段</button>
    </div>
    {editing && <div className="weekly-actions weekly-window-custom">
      <label className="field"><span>开始日期</span><select aria-label="开始日期" value={editing.startDate}
        onChange={e => setEditing({ ...editing, startDate: e.target.value })}>{dayOptions(false)}</select></label>
      <label className="field"><span>开始时间</span><input type="time" value={editing.from}
        onChange={e => setEditing({ ...editing, from: e.target.value })} /></label>
      <label className="field"><span>结束日期</span><select aria-label="结束日期" value={editing.endDate}
        onChange={e => setEditing({ ...editing, endDate: e.target.value })}>{dayOptions(true)}</select></label>
      <label className="field"><span>结束时间</span><input type="time" value={editing.to}
        onChange={e => setEditing({ ...editing, to: e.target.value })} /></label>
      <button className="button primary" type="button" onClick={() => saveSlot(editing)}>应用时段</button>
      <button className="button" type="button" onClick={() => editSlot()}>取消编辑</button>
    </div>}
    {message && <p className="notice" role="status">{message}</p>}
    {windows.length ? <ul>{windows.map((win, index) => {
      const label = `${openingTime(win.startAt)} 至 ${openingTime(win.endAt)}`;
      return <li key={`${win.startAt}/${win.endAt}/${index}`}>
        <span>{label}</span>
        <div className="weekly-actions">
          <button className="text-button" type="button" disabled={busy || !!editing} aria-label={`编辑 ${label}`}
            onClick={() => {
              const [startDate, from] = chinaStamp(win.startAt).split(" ");
              const [endDate, to] = chinaStamp(win.endAt).split(" ");
              editSlot({ index, startDate, endDate, from, to });
            }}>编辑</button>
          <button className="text-button danger-text" type="button" disabled={busy || !!editing} aria-label={`删除 ${label}`}
            onClick={() => { onChange(windows.filter((_, i) => i !== index)); setMessage(""); }}>删除</button>
        </div>
      </li>;
    })}</ul> : <p className="muted">本周没有开放多机时段。</p>}
  </section>;
}
