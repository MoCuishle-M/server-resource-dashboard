"use client";

import { useState } from "react";
import type { PublicState } from "@/lib/types";
import type { readWeeklyExcelWorkbook } from "@/lib/weekly-excel-file";
import { canImportSchedule } from "@/lib/weekly-meeting";
import { validateIntakeWorkbook } from "@/lib/weekly-intake";
import { currentWeeklyWindowRules, weeklyRowLabels } from "@/lib/weekly-excel-plan";
import { Dialog, groupName, type Run } from "./meeting-forms";

type Workbook = Awaited<ReturnType<typeof readWeeklyExcelWorkbook>>;

export default function ScheduleWorkbookImport({ s, busy, run, close }: { s: PublicState; busy: boolean; run: Run; close: () => void }) {
  const [candidate, setCandidate] = useState<Workbook>();
  const [selected, setSelected] = useState("");
  const [reading, setReading] = useState(false), [error, setError] = useState("");
  const plans = s.weeklyPlans.filter(p => canImportSchedule(p, s.now))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  const plan = plans.find(p => p.id === (candidate?.planId ?? selected)) ?? plans[0];
  const saved = plan?.v3?.draft;
  const rows = candidate?.rows ?? saved?.rows;
  const result = plan && rows && validateIntakeWorkbook(s, plan, rows, s.now);
  const decisions = candidate ? Object.fromEntries(candidate.decisions.map(d => [d.demandId, d.reason])) : saved?.decisions;
  const isCurrent = plan && (candidate ? candidate.planId === plan.id && candidate.inputVersion === plan.v3!.inputVersion : saved?.inputVersion === plan.v3!.inputVersion)
    && (candidate?.windowRulesVersion ?? saved?.windowRulesVersion) === currentWeeklyWindowRules;
  const missing = result?.gaps.some(gap => !decisions?.[gap.id]?.trim());

  async function upload(file?: File) {
    if (!file) return;
    setCandidate(undefined);
    setReading(true);
    setError("");
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error("Excel 文件不能超过 8 MB");
      const { readWeeklyExcelWorkbook } = await import("@/lib/weekly-excel-file");
      const workbook = await readWeeklyExcelWorkbook(await file.arrayBuffer());
      if (!plans.some(p => p.id === workbook.planId)) throw new Error("该文件对应的周尚未结束收集，或已完成正式导入");
      setSelected(workbook.planId);
      setCandidate(workbook);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取 Excel");
    } finally {
      setReading(false);
    }
  }

  return <Dialog title="排期导入" close={close}>
    {!plan ? <p>请先在「每周需求与排期」结束收集，再上传已复核的 Excel。</p> : <>
      <div className="intake-form">
        <label className="field"><span>排期周</span><select value={plan.id} disabled={busy || reading} onChange={e => {
          setSelected(e.target.value); setCandidate(undefined); setError("");
        }}>{plans.map(p => <option key={p.id} value={p.id}>{p.weekStart} 周</option>)}</select></label>
        <label className="field"><span>已复核的 Excel 排期</span>
          <input key={plan.id} type="file" accept=".xlsx" disabled={busy || reading} onChange={e => {
            void upload(e.target.files?.[0]); e.target.value = "";
          }} />
        </label>
      </div>
      {reading && <p role="status">正在读取排期…</p>}
      {error && <p role="alert" className="notice">{error}</p>}
      {rows && result && <>
        <h3>{candidate ? "导入预览" : "已保存的核对稿"}</h3>
        <p>{rows.length} 条分配。确认导入后在「使用排期」生效。</p>
        {!isCurrent && <p role="alert" className="notice">Excel 版本已过期，请根据当前诉求重新导出和编排。</p>}
        {!!result.issues.length && <ul role="alert">{result.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
        {!!result.gaps.length && <ul>{result.gaps.map(gap =>
          <li key={gap.id}>{gap.label} · {gap.message} · {decisions?.[gap.id] || "请在 Excel 填写处置说明"}</li>)}</ul>}
        {!!rows.length && <div className="table-scroll intake-import-rows"><table className="weekly-grid"><thead>
          <tr><th>类型</th><th>服务器</th><th>使用组</th><th>开始（北京时间）</th><th>结束（北京时间）</th></tr></thead>
          <tbody>{rows.map((row, i) => <tr key={i}><td>{weeklyRowLabels[row.kind]}</td>
            <td>{s.resources.find(r => r.id === row.resourceId)?.name ?? row.resourceId}</td><td>{groupName(s, row.groupId)}</td>
            <td>{row.startAt || "常态交接起点"}</td><td>{row.endAt || "常态交接终点"}</td></tr>)}</tbody>
        </table></div>}
      </>}
      <div className="modal-footer">
        <button className="button" type="button" onClick={close}>关闭</button>
        {candidate ? <button className="button primary" disabled={busy || reading || !isCurrent || !!result?.issues.length}
          onClick={async () => {
            if (await run({ type: "weekly.v3.import", planId: plan.id, workbook: candidate }, "排期核对稿已保存")) setCandidate(undefined);
          }}>保存核对稿</button> : saved && <button className="button primary" disabled={busy || reading || !isCurrent || missing || !!result?.issues.length}
          onClick={async () => {
            if (await run({ type: "weekly.v3.publish", planId: plan.id, draftId: saved.id }, "排期已导入，可以在使用排期查看")) close();
          }}>确认导入正式排期</button>}
      </div>
    </>}
  </Dialog>;
}
