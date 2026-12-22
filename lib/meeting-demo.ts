import { demoAdmin, demoContact, demoState } from "./demo";
import { mutate } from "./domain";
import { calendarRange, shiftDate } from "./schedule";
import { chinaStamp } from "./weekly-workspace";
import type { PublicState } from "./types";

/** Optional local-only scenario at /demo?meeting. No real names, IDs, schedules or requests. */
export function meetingDemo(clock?: string, contact = false, allAreas = false): PublicState {
  const s = demoState(true);
  if (clock) s.now = clock;
  const monday = shiftDate(chinaStamp(calendarRange(chinaStamp(s.now).slice(0, 10), "week").startAt).slice(0, 10), 7);
  const racks = ["01", "02", "09", "11", "12"];
  if (allAreas) racks.push("13", "14", "15", "16", "03", "04");
  const base = s.resources.find((r) => r.id === "demo-fleet-11-1")!;
  s.resources = racks.flatMap((rack, i) =>
    Array.from({ length: 8 }, (_, j) => ({
      ...base,
      name: "演示柜" + rack + "-CPU" + (j + 1),
      id: (allAreas ? "demo-fleet-" : "server-") + rack + "-" + j,
      rack: "计算柜" + rack,
      location: allAreas ? "乌兰" : "演示区",
      accessMode: "bare" as const,
      ip: "192.0.2." + (i * 8 + j + 1),
    })),
  );
  if (allAreas) {
    s.settings.excludedRacks = ["blue:A5:03", "blue:A5:04"];
    for (const r of s.resources) if (r.rack === "计算柜03") r.status = "unavailable";
    for (let i = 0; i < 40; i++) {
      const a3 = i < 32;
      s.resources.push({
        ...base, id: "green-demo-" + i, zone: "green", location: "苏州",
        name: a3 ? "苏州绿区超一A3-" + (101 + i) : "绿区A5-C04-B03-CPU" + (i - 31),
        family: a3 ? "A3" : "A5", type: a3 ? "Ascend 910B · 8卡" : "Ascend 950 · 8卡",
        rack: a3 ? "苏州超一" : "C04-B03", accessMode: i < 16 || !a3 ? "bare" : "lingshu",
        ip: "198.51.100." + (i + 1),
      });
    }
  }
  s.bookings = [];
  s.requests = [];
  s.audits = [];
  const names = ["LLM", "RL1", "RL2", "MM1", "MM2", "VLLM", "多模态", "平台", "算子", "推理"];
  s.groups.forEach((g, i) => {
    if (names[i]) g.name = names[i];
  });
  const apply = (type: string, data: Record<string, unknown>) =>
    Object.assign(s, mutate(s, demoAdmin, { type: "weekly.meeting." + type, planId: s.weeklyPlans[0]?.id, ...data }, s.now));
  apply("create", {
    weekStart: monday,
    groups: names.map((_, i) => "g" + (i + 1)),
    resourceIds: s.resources.filter(r => r.zone === "blue" && !["计算柜01", "计算柜03", "计算柜04"].includes(r.rack!)).map(r => r.id),
    green: s.resources.filter(r => r.zone === "green" && r.family === "A3").map(r => ({
      resourceId: r.id, poolId: "green-a3-" + r.accessMode, cards: 8,
    })),
    reservedRacks: ["12"],
  });
  const tasks: [number, string, number, string[]][] = [
    [1, "上下文扩展", 8, ["0-晚上"]],
    [3, "强化训练", 12, ["0-晚上", "0-凌晨"]],
    [2, "奖励模型", 8, ["0-晚上"]],
    [4, "图文对齐", 8, ["1-凌晨"]],
    [6, "吞吐测试", 16, ["2-晚上"]],
    [5, "视频理解", 8, ["3-晚上"]],
    [2, "推理加速", 8, ["4-凌晨"]],
    [1, "长序列回归", 16, ["5-晚上"]],
    [7, "精度验收", 4, ["6-上午", "6-午间"]],
    [3, "策略测试", 8, ["6-凌晨"]],
  ];
  apply("save", {
    section: "multi",
    items: tasks.map(([g, title, desired, slotIds], i) => ({
      groupId: "g" + g,
      title,
      desired,
      slotIds,
      operator: { name: "演示用户" + (i + 1) },
      taskTags: [i % 2 ? "过点" : "开箱"],
    })),
  });
  if (!contact) {
    apply("negotiate", { section: "multi" });
    apply("adjust", { section: "multi", items: [{ id: s.weeklyPlans[0].v2!.sections.multi.demands[1].id, high: true }] });
  }
  apply("save", {
    section: "day",
    items: names
      .map((_, i) => ({
        groupId: "g" + (i + 1),
        title: ["模型训练及调试", "推理性能复测", "日常回归验证"][i % 3],
        desired: i < 4 ? 3 : 2,
      }))
      .filter((d) => !contact || d.groupId !== demoContact.groupId),
  });
  if (contact) s.actor = demoContact;
  return s;
}
