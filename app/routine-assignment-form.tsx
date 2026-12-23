"use client";

import { useState } from "react";
import type { Group } from "@/lib/types";
import type { RoutineAssignment } from "@/lib/routine-assignment";

export default function RoutineAssignmentForm({ assignment, groups, now, busy, onClose, onSave }: {
  assignment: RoutineAssignment;
  groups: Group[];
  now: string;
  busy: boolean;
  onClose: () => void;
  onSave: (groupIds: string[]) => Promise<void>;
}) {
  const [selected, setSelected] = useState(assignment.groupIds);
  const changed = selected.length !== assignment.groupIds.length ||
    selected.some(id => !assignment.groupIds.includes(id));
  const fmt = (iso: string) => new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(iso));

  return <form onSubmit={e => { e.preventDefault(); void onSave(selected); }}>
    <div className="assignment-selected">
      <strong>{assignment.startAt > now ? fmt(assignment.startAt) : "保存后立即生效"} 至 {fmt(assignment.endAt)}</strong>
    </div>
    <fieldset className="assignment-resources">
      <legend>常态使用组</legend>
      {groups.map(group => <label key={group.id}>
        <input type="checkbox" checked={selected.includes(group.id)} disabled={busy}
          onChange={e => setSelected(current => e.target.checked ? [...current, group.id] : current.filter(id => id !== group.id))} />
        <span>{group.name}</span>
      </label>)}
    </fieldset>
    <div className="assignment-result">{selected.length ? `已选择 ${selected.length} 个使用组` : "清空常态使用组"}</div>
    <div className="modal-footer">
      <button type="button" className="button" onClick={onClose}>取消</button>
      <button className="button primary" disabled={busy || !changed}>保存常态分配</button>
    </div>
  </form>;
}
