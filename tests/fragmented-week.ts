import assert from "node:assert/strict";
import { demoAdmin } from "../lib/demo";
import { mutate } from "../lib/domain";
import { meetingDemo } from "../lib/meeting-demo";
import { meetingMulti } from "../lib/weekly-meeting";

export function fragmentedWeek(now: string) {
  const s = meetingDemo(now);
  for (const r of s.resources) r.type = "蓝区-" + r.rack + " 950DT · 8卡";
  s.resources.find(r => r.id === "server-02-7")!.status = "fault";
  const plan = s.weeklyPlans[0];
  const section = plan.v2!.sections.multi;
  const [big, small] = section.demands;
  big.desired = 16;
  small.desired = 4;
  section.demands = [small, big];
  const assigned = meetingMulti(s, plan, now).assignments;
  const hosts = (id: string) => assigned.get(id)!;
  assert.equal(hosts(small.id).length, 4);
  assert.ok(hosts(small.id).every(id => id.startsWith("server-02-")));
  assert.deepEqual(hosts(big.id).map(id => id.split("-")[1]), [...Array(8).fill("09"), ...Array(8).fill("11")]);
  const live = mutate(s, demoAdmin, { type: "weekly.meeting.publish", section: "multi",
    planId: plan.id, ids: [small.id, big.id], reviewedRevision: s.revision }, now);
  // Reproduce a previously published 7+8+1 split, with a smaller overnight job on the last rack.
  const moves = live.bookings.flatMap(b => {
    const id = b.resourceId;
    if (id.startsWith("server-02-")) return [{ bookingId: b.id, resourceId: id.replace("-02-", "-11-") }];
    if (id.startsWith("server-11-") && !id.endsWith("-7")) return [{ bookingId: b.id, resourceId: id.replace("-11-", "-02-") }];
    return [];
  });
  return mutate(live, demoAdmin, { type: "schedule.move", moves, draftRevision: live.revision }, now);
}
