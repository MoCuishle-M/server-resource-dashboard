import type { CellValue, Worksheet } from "exceljs";
import { shiftDate } from "./schedule";
import type { State, WeeklyExcelDemand, WeeklyExcelRow, WeeklyPlan } from "./types";
import {
  currentWeeklyWindowRules, previousWeeklyRegular, rackName, validateWeeklyExcel, weeklyBlockers, weeklyExcelRange, weeklyMachinePool,
  weeklyDayShareCount, weeklyPoolIds, weeklyPools, weeklyRowLabels, weeklyWindowRules, weeklyWindows,
} from "./weekly-excel-plan";
import { chinaStamp, overlaps } from "./weekly-workspace";

const contract = "服务器周排期 / 1";
const allocationHeaders = ["类型", "机器编号", "使用组编号", "需求编号", "开始（北京时间）", "结束（北京时间）"];
const decisionHeaders = ["需求编号", "未满足处置说明"];
const dateText = (iso: string) => iso ? chinaStamp(iso) : "";
const roles = new Map<string, WeeklyExcelRow["kind"]>(Object.entries(weeklyRowLabels).map(([k, v]) => [v, k as WeeklyExcelRow["kind"]]));
const textColor = "FFFFFFFF", sectionColor = "FF1F4E79", headerColor = "FFA9D18E", timeColor = "FFF2F2F2";
type Source = Pick<State, "resources" | "groups" | "bookings" | "requests" | "weeklyPlans">;

function band(sheet: Worksheet, row: number, from: number, to: number, color: string, foreground = "FF18253A") {
  for (let i = from; i <= to; i++) {
    const cell = sheet.getCell(row, i);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
    cell.font = { name: "微软雅黑", size: 11, bold: true, color: { argb: foreground } };
    cell.alignment = { vertical: "middle", wrapText: true };
  }
  sheet.getRow(row).height = 24;
}

function finish(sheet: Worksheet, widths: number[], maxHeight = 160) {
  widths.forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
  sheet.eachRow(row => {
    row.eachCell(cell => {
      if (!cell.font?.name) cell.font = { name: "微软雅黑", size: 11 };
      if (!cell.alignment?.wrapText) cell.alignment = { vertical: "top", wrapText: true };
    });
    if (!row.height) {
      let lines = 1;
      row.eachCell((cell, i) => {
        const width = widths[i - 1] ?? 22;
        const length = cell.text.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(line.replace(/[^\x00-\x7F]/g, "xx").length / width)), 0);
        lines = Math.max(lines, length);
      });
      row.height = Math.min(maxHeight, lines * 16 + 3);
    }
  });
}

function addDemandTableBorders(sheet: Worksheet, columns: number) {
  const edge = { style: "thin", color: { argb: "FFB7C6D5" } } as const;
  const border = { top: edge, bottom: edge, left: edge, right: edge };
  for (let row = 2; row <= sheet.rowCount; row++) {
    for (let column = 1; column <= columns; column++) {
      sheet.getCell(row, column).border = border;
    }
  }
}

const weekdays = ["一", "二", "三", "四", "五", "六", "日"];

function requestedStartDay(timing: string, days: string[]) {
  const text = timing.normalize("NFKC");
  if (/任意|不限|待定|灵活|或|任选|均可/.test(text)) return "";
  const date = text.match(/(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})(?:日|号)?|(下(?:个)?)?(?:周|星期|礼拜)([一二三四五六日天])/u);
  if (!date) return "";
  const [, year, month, day, next, weekday] = date;
  if (weekday) {
    const offset = weekdays.indexOf(weekday === "天" ? "日" : weekday) + (next ? 7 : 0);
    return days[offset] ?? "";
  }
  const monthDay = `${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return days.find(day => day.slice(5) === monthDay && (!year || day.startsWith(year))) ?? "";
}

export async function makeWeeklyDemandWorkbook(s: Pick<State, "groups">, p: WeeklyPlan) {
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  const { demands, pools } = p.v3!;
  const group = (id: string) => s.groups.find(g => g.id === id)?.name ?? id;
  const sorted = demands.slice().sort((a, b) => group(a.groupId).localeCompare(group(b.groupId), "zh-CN"));
  const day = book.addWorksheet("白天需求", { views: [{ state: "frozen", ySplit: 2, showGridLines: false }] });
  day.addRow([`${p.weekStart} 周 · 白天需求（北京时间）`]);
  day.mergeCells("A1:D1");
  day.getRow(1).height = 24;
  day.addRow(["使用组", "资源池", "额外申请台数", "使用时间"]);
  band(day, 2, 1, 4, sectionColor, textColor);
  for (const demand of sorted.filter(d => d.kind === "day")) {
    day.addRow([group(demand.groupId), weeklyPools[demand.poolId], demand.quantity, "本周开放的白天时段"]);
  }
  if (day.rowCount === 2) day.addRow(["暂无白天需求"]);
  finish(day, [20, 22, 16, 28]);
  addDemandTableBorders(day, 4);

  const multiDemands = sorted.filter(d => d.kind === "multi");
  const multiPools = weeklyPoolIds.filter(id => pools[id] || multiDemands.some(d => d.poolId === id));
  for (const id of multiPools) {
    const sheet = book.addWorksheet(`多机需求-${weeklyPools[id]}`, { views: [{ state: "frozen", ySplit: 2, xSplit: 1, showGridLines: false }] });
    writeMultiDemandSheet(sheet, p.weekStart, multiDemands.filter(d => d.poolId === id), group, weeklyPools[id]);
  }
  if (!multiPools.length) {
    const sheet = book.addWorksheet("多机需求", { views: [{ state: "frozen", ySplit: 2, xSplit: 1, showGridLines: false }] });
    writeMultiDemandSheet(sheet, p.weekStart, [], group);
  }
  return book;
}

function writeMultiDemandSheet(multi: Worksheet, weekStart: string, demands: WeeklyExcelDemand[], group: (id: string) => string, poolName?: string) {
  const days = Array.from({ length: 8 }, (_, i) => shiftDate(weekStart, i));
  const grouped = new Map<string, Map<string, string[]>>();
  for (const demand of demands) {
    let periods = grouped.get(demand.groupId);
    if (!periods) {
      periods = new Map();
      grouped.set(demand.groupId, periods);
    }
    const startDay = requestedStartDay(demand.timing, days);
    const priority = demand.priority ? "优先满足" : "普通";
    const entry = `【${priority}】${demand.quantity} 卡 · ${weeklyPools[demand.poolId]}\n${demand.timing}\n${demand.purpose}`;
    let cells = periods.get(startDay);
    if (!cells) {
      cells = [];
      periods.set(startDay, cells);
    }
    const last = cells.at(-1);
    if (last && last.length + entry.length + 2 <= 32000) cells[cells.length - 1] = `${last}\n\n${entry}`;
    else cells.push(entry);
  }
  const columns = [...days.slice(0, 7)];
  if ([...grouped.values()].some(periods => periods.has(days[7]))) columns.push(days[7]);
  const width = columns.length + 2;
  multi.addRow([`${weekStart} 周 · ${poolName ? `${poolName} · ` : ""}多机需求按起始日排列（北京时间）`]);
  multi.mergeCells(1, 1, 1, width);
  multi.getRow(1).height = 24;
  multi.addRow(["使用组", ...columns.map((date, i) => `${date.slice(5)} 周${weekdays[i % 7]}`), "时间待定 / 灵活"]);
  band(multi, 2, 1, width, sectionColor, textColor);
  for (const [id, periods] of grouped) {
    const cells = [...columns, ""].map(date => periods.get(date) ?? []);
    const rows = Math.max(...cells.map(entries => entries.length));
    for (let i = 0; i < rows; i++) multi.addRow([group(id), ...cells.map(entries => entries[i] ?? null)]);
  }
  if (!grouped.size) multi.addRow(["暂无多机需求"]);
  finish(multi, [20, ...Array(columns.length + 1).fill(31)], 390);
  addDemandTableBorders(multi, width);
}

export async function makeWeeklyExcelWorkbook(s: Source, p: WeeklyPlan, now: string) {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  const w = p.v3!, range = weeklyExcelRange(p.weekStart);
  const group = (id: string) => s.groups.find(g => g.id === id)?.name ?? id;
  const inputRows = w.draft?.rows ?? w.regular;
  const plan = validateWeeklyExcel(s, p, inputRows, w.published ? range.endAt : now);
  const handover = weeklyWindowRules(p) >= 3
    ? `常态 ${dateText(range.startAt)} 交接 · 本周一 12:00–14:00 多机归本周`
    : `本周 ${dateText(range.startAt)} 接手`;
  const caption = `计划 ${dateText(range.collectionAt)} 至 ${dateText(range.endAt)} · ${handover}（北京时间）`;
  const day = workbook.addWorksheet("白天排期", { views: [{ state: "frozen", ySplit: 3, xSplit: 2 }] });
  const multiSheets = new Map(weeklyPoolIds.filter(id => w.pools[id]).map(id => [
    id, workbook.addWorksheet(`多机排期-${weeklyPools[id]}`, { views: [{ state: "frozen", ySplit: 2, xSplit: 1 }] }),
  ] as const));
  const details = workbook.addWorksheet("分配明细", { views: [{ state: "frozen", ySplit: 1 }] });
  const decisions = workbook.addWorksheet("处置说明", { views: [{ state: "frozen", ySplit: 1 }] });
  const premises = workbook.addWorksheet("机器与开放时段", { views: [{ state: "frozen", ySplit: 2 }] });
  const guide = workbook.addWorksheet("编排说明");

  day.addRow([caption]);
  band(day, 1, 1, 15, sectionColor, textColor);
  day.mergeCells("A1:O1");
  day.addRow(["白天逐机分配", "", "", "", "", "", "", "", "白天日常开发服务器数量诉求"]);
  band(day, 2, 1, 15, sectionColor, textColor);
  day.mergeCells("A2:G2");
  day.mergeCells("I2:O2");
  day.addRow(["资源池", "柜号", "机器", "机器编号", "分配类型", "上一周使用情况", "本周使用情况", "",
    "需求编号", "资源池", "组名", "额外申请台数", "实际分配台数", "可共用台数", "详细使用事项"]);
  band(day, 3, 1, 15, headerColor);

  let dayRow = 4;
  premises.addRow([caption]);
  band(premises, 1, 1, 10, sectionColor, textColor);
  premises.mergeCells("A1:J1");
  premises.addRow(["资源池", "机柜", "机器", "机器编号", "归属", "确认卡数", "机器共用", "已有预约、维护或不可用时段", "状态", "使用方式"]);
  band(premises, 2, 1, 10, headerColor);
  for (const [id, multi] of multiSheets) {
    const pool = w.pools[id]!;
    const regular = weeklyMachinePool(s, id, pool, "regular");
    const flexible = weeklyMachinePool(s, id, pool, "multi");
    const previous = previousWeeklyRegular(s, p, id, regular);
    for (const [category, machines] of [["常态", regular], ["按需 / 多机", flexible]] as const) for (const r of machines) {
      const schedule = plan.segments.filter(a => a.resourceId === r.id && a.kind !== "multi");
      const before = previous.filter(x => x.resourceId === r.id).map(x => group(x.groupId));
      day.getRow(dayRow++).values = [weeklyPools[id], rackName(r), r.name, r.id, category, before.join("、"),
        [...new Set(schedule.map(a => group(a.groupId)))].join("、")];
      const blocked = weeklyBlockers(s, r, range, now).map(b => `${dateText(b.startAt)} 至 ${dateText(b.endAt)}`).join("\n");
      premises.addRow([weeklyPools[id], rackName(r), r.name, r.id, category, pool.cards[r.id] ?? "", r.sharingMode === "shared" ? "是" : "否",
        blocked, r.status === "available" ? "可用" : "不可用", r.accessMode === "lingshu" ? "灵枢" : "裸机"]);
    }
    const windows = weeklyWindows(p, pool, "multi");
    const groups = new Map<string, typeof windows>();
    for (const win of windows) {
      const date = dateText(win.startAt).slice(0, 10);
      groups.set(date, [...(groups.get(date) ?? []), win]);
    }
    const width = Math.max(8, 1 + windows.length);
    multi.addRow([caption]);
    band(multi, 1, 1, width, sectionColor, textColor);
    multi.mergeCells(1, 1, 1, width);
    multi.addRow(["具体分配在「分配明细」编辑。"]);
    multi.mergeCells(2, 1, 2, width);
    const heading = multi.addRow([weeklyPools[id]]).number;
    band(multi, heading, 1, width, sectionColor, textColor);
    multi.mergeCells(heading, 1, heading, width);
    const dates = multi.addRow(["机柜 / 时段"]).number;
    band(multi, dates, 1, width, headerColor);
    let column = 2;
    const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    for (const [date, periods] of groups) {
      multi.getCell(dates, column).value = `${weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()]} ${date}`;
      if (periods.length > 1) multi.mergeCells(dates, column, dates, column + periods.length - 1);
      column += periods.length;
    }
    const times = multi.addRow(["北京时间", ...windows.map(win => `${dateText(win.startAt)}\n至 ${dateText(win.endAt)}`)]).number;
    band(multi, times, 1, width, timeColor);
    multi.getRow(times).height = 36;
    const racks = [...new Set(flexible.map(rackName))];
    for (const rack of racks) {
      const machines = flexible.filter(r => rackName(r) === rack);
      multi.addRow([rack, ...windows.map(win => {
        const usable = machines.filter(r => !weeklyBlockers(s, r, win, now).length);
        const capacity = usable.reduce((n, r) => n + (pool.cards[r.id] ?? 0), 0);
        const reservations = plan.segments.filter(a => a.kind === "multi" && machines.some(r => r.id === a.resourceId) && overlaps(win, a));
        const tasks = new Set(reservations.map(a => `${group(a.groupId)} · ${a.demand?.purpose}`));
        return [`全时段可用 ${capacity} 卡`, ...tasks].join("\n");
      })]);
    }
    const requests = multi.addRow(["需求编号", "使用组", "优先满足", "需求卡数", "使用人", "事项", "日期、时间与天数诉求"]).number;
    band(multi, requests, 1, 7, headerColor);
    for (const d of w.demands.filter(d => d.poolId === id && d.kind === "multi").sort((a, b) => Number(b.priority) - Number(a.priority))) {
      multi.addRow([d.id, group(d.groupId), d.priority ? "是" : "否", d.quantity, d.user, d.purpose, d.timing]);
    }
    finish(multi, Array.from({ length: width }, (_, i) => i === 0 ? 41 : i === 6 ? 48 : 24));
  }

  let demandRow = 4;
  for (const d of w.demands.filter(d => d.kind === "day")) {
    [d.id, weeklyPools[d.poolId], group(d.groupId), d.quantity, d.actual ?? "", d.actual === undefined ? "" : weeklyDayShareCount(d), d.purpose]
      .forEach((v, i) => { day.getCell(demandRow, i + 9).value = v; });
    demandRow++;
  }
  details.addRow(allocationHeaders);
  band(details, 1, 1, 6, sectionColor, textColor);
  for (const row of inputRows) details.addRow([weeklyRowLabels[row.kind], row.resourceId, row.groupId, row.demandId, row.startAt, row.endAt]);
  decisions.addRow(decisionHeaders);
  band(decisions, 1, 1, 2, sectionColor, textColor);
  for (const [demandId, reason] of Object.entries(w.draft?.decisions ?? {})) decisions.addRow([demandId, reason]);

  premises.addRow([]);
  const slotHead = premises.addRow(["资源池", "开放多机开始（北京时间）", "开放多机结束（北京时间）"]).number;
  band(premises, slotHead, 1, 3, headerColor);
  for (const id of weeklyPoolIds) {
    const pool = w.pools[id];
    if (pool) for (const slot of weeklyWindows(p, pool, "multi")) premises.addRow([weeklyPools[id], dateText(slot.startAt), dateText(slot.endAt)]);
  }
  const groupHead = premises.addRow(["使用组编号", "使用组"]).number;
  band(premises, groupHead, 1, 2, headerColor);
  for (const g of s.groups) premises.addRow([g.id, g.name]);

  guide.addRows([
    ["编排规则", "北京时间"],
    ["交接", caption],
    ["填写范围", "AI 先填「分配明细」，人工修改同一张表。逐机逐时段填写，一行仅填一台机器，保留原始编号和工作表名。"],
    ["常态", "使用常态柜，沿用预填分配或在表内调整归属。需求编号留空。"],
    ["白天", "使用按需机柜，填写对应的白天需求编号。起止同为空时覆盖本周可按需分配的白天时段，需绕开单机维护或已有预约时可填写具体时段。"],
    ["多机", "优先安排标为「优先满足」的需求。填写对应的需求与机器编号和具体起止时间，例如 2026-12-07 21:00。按照确认卡数选整机，在任务各时段满足所需卡数。"],
    ["共用", "仅限已设为共用的机器。白天同一时段内，每条需求实际共用的机器数不得超过其可共用台数。多机按整机独占。"],
    ["未满足", "无法排入的需求在「处置说明」记录编号与原因。卡数不足的多机分配应修正或移除后再说明。"],
    ["回传", "修改后上传原 .xlsx 文件，核对差异和冲突，再在看板同步发布。"],
  ]);
  band(guide, 1, 1, 2, sectionColor, textColor);
  const metadata = workbook.addWorksheet("排期版本");
  metadata.state = "veryHidden";
  metadata.addRows([[contract], [p.id], [w.inputVersion], [weeklyWindowRules(p)]]);
  finish(day, [18, 20, 24, 39, 15, 24, 24, 3, 39, 19, 20, 13, 13, 13, 56]);
  finish(details, [12, 40, 20, 40, 24, 24]);
  finish(decisions, [40, 65]);
  finish(premises, [19, 25, 26, 40, 15, 12, 12, 47, 13, 15]);
  finish(guide, [18, 104]);
  return workbook;
}

function cellText(value: CellValue, location: string, time = false) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (time && value instanceof Date && Number.isFinite(value.getTime()) && !value.getUTCSeconds() && !value.getUTCMilliseconds()) return value.toISOString().slice(0, 16).replace("T", " ");
  throw new Error(`${location} 请填写${time ? "有效日期时间" : "文本"}，单元格须直接填写值`);
}

export async function readWeeklyExcelWorkbook(data: ArrayBuffer) {
  if (data.byteLength > 8 * 1024 * 1024) throw new Error("Excel 文件不能超过 8 MB");
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(data);
  const version = book.getWorksheet("排期版本");
  const planId = version?.getCell("A2").value, inputVersion = version?.getCell("A3").value;
  if (version?.getCell("A1").value !== contract || typeof planId !== "string" || typeof inputVersion !== "number" || !Number.isInteger(inputVersion)) {
    throw new Error("请上传由看板导出的 Excel，保留排期版本信息");
  }
  const windowRulesVersion = version.getCell("A4").value;
  if (windowRulesVersion !== currentWeeklyWindowRules) throw new Error("多机开放时段已更新，请重新导出 Excel");
  function sheet(name: string, headers: string[], limit: number) {
    const sh = book.getWorksheet(name);
    if (!sh || headers.some((h, i) => sh.getCell(1, i + 1).value !== h)) throw new Error(`请保留「${name}」的列名和顺序`);
    if (sh.rowCount > limit + 1) throw new Error(`「${name}」的行数超过 ${limit}`);
    return sh;
  }
  const rows: WeeklyExcelRow[] = [];
  sheet("分配明细", allocationHeaders, 3600).eachRow((row, i) => {
    if (i === 1) return;
    const values = allocationHeaders.map((_, n) => cellText(row.getCell(n + 1).value, `分配明细第 ${i} 行`, n >= 4));
    if (!values.some(Boolean)) return;
    const [label, resourceId, groupId, demandId, startAt, endAt] = values;
    const kind = roles.get(label);
    if (!kind || !resourceId || !groupId) throw new Error(`分配明细第 ${i} 行请填写类型、机器编号和使用组编号`);
    rows.push({ kind, resourceId, groupId, demandId, startAt, endAt });
  });
  const decisions: { demandId: string; reason: string }[] = [];
  sheet("处置说明", decisionHeaders, 2000).eachRow((row, i) => {
    if (i === 1) return;
    const demandId = cellText(row.getCell(1).value, `处置说明第 ${i} 行`), reason = cellText(row.getCell(2).value, `处置说明第 ${i} 行`);
    if (!demandId && !reason) return;
    if (!demandId || !reason) throw new Error(`处置说明第 ${i} 行须填写需求编号及原因`);
    decisions.push({ demandId, reason });
  });
  return { planId, inputVersion, windowRulesVersion, rows, decisions };
}

export async function downloadWeeklyExcelWorkbook(s: Source, p: WeeklyPlan, now: string, mode: "demands" | "planning" = "planning") {
  const book = mode === "demands" ? await makeWeeklyDemandWorkbook(s, p) : await makeWeeklyExcelWorkbook(s, p, now);
  const bytes = await book.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = mode === "demands" ? `${p.weekStart}周需求.xlsx`
    : `${p.weekStart}周需求与排期-${p.v3?.published ? "已发布" : "编排回传模板"}-v${p.v3?.inputVersion}.xlsx`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
