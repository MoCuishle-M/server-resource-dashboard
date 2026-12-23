"""Exercise the Windows bridge against test data without connecting to any hosts."""
import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch


path = Path(__file__).resolve().parents[1] / "scripts" / "server-schedule" / "windows_sync.py"
spec = importlib.util.spec_from_file_location("windows_sync", path)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class ServerScheduleTests(unittest.TestCase):
    def test_overlap_uses_weekly_sharing_and_priority(self):
        ip = "192.0.2.5"
        targets = {ip: {"id": "r1", "site_ip": ip}}
        resource = {"id": "r1", "ip": ip, "deleted": False, "status": "available"}
        common = {"requestId": "routine", "resourceId": "r1", "status": "scheduled"}
        first = "2030-01-07T13:00:00.000Z"
        middle = "2030-01-07T14:00:00.000Z"
        final = "2030-01-07T15:00:00.000Z"
        end = "2030-01-07T16:00:00.000Z"
        both = sorted(["甲组", "乙组"])
        for mode, weekly_share, promoted_groups in (
            ("exclusive", True, ["乙组"]),
            ("shared", False, ["乙组"]),
            ("exclusive", False, both),
        ):
            with self.subTest(mode=mode, weekly_share=weekly_share):
                shared_flag = {"sharedRoutine": True} if weekly_share else {}
                state = {
                    "requests": [{"id": "routine", "weeklySection": "day"}],
                    "groups": [{"id": "g1", "name": "甲组"}, {"id": "g2", "name": "乙组"}],
                    "resources": [{**resource, "sharingMode": mode}],
                    "bookings": [
                        {**common, **shared_flag, "groupId": "g1", "priority": "normal",
                         "startAt": first, "endAt": end},
                        *[{**common, **shared_flag, "groupId": "g2", "priority": priority,
                           "startAt": start, "endAt": stop}
                          for start, stop, priority in (
                              (first, middle, "normal"),
                              (middle, final, "high"),
                              (final, end, "normal"),
                          )],
                    ],
                }
                if promoted_groups == both:
                    expected = [[sync.epoch(first), sync.epoch(end), both, [], ""]]
                else:
                    expected = [
                        [sync.epoch(first), sync.epoch(middle), both, [], ""],
                        [sync.epoch(middle), sync.epoch(final), promoted_groups, [], ""],
                        [sync.epoch(final), sync.epoch(end), both, [], ""],
                    ]
                self.assertEqual(sync.project(state, targets)[ip]["slots"], expected)

    def test_weekly_multi_pauses_and_restores_routine(self):
        ip = "192.0.2.5"
        targets = {ip: {"id": "r1", "site_ip": ip}}
        common = {"resourceId": "r1", "status": "scheduled"}
        first, start, end, last = [f"2030-01-07T{hour}:00:00.000Z" for hour in (12, 13, 14, 15)]
        state = {
            "requests": [{"id": "routine", "weeklySection": "day"}, {"id": "task", "weeklySection": "multi"}],
            "groups": [{"id": f"g{i}", "name": f"组{i}"} for i in (1, 2, 3)],
            "resources": [{"id": "r1", "ip": ip, "deleted": False, "status": "available", "sharingMode": "exclusive"}],
            "bookings": [
                {**common, "requestId": "routine", "groupId": group, "priority": "normal",
                 "startAt": first, "endAt": last, "weeklyUse": "regular", "sharedRoutine": True}
                for group in ("g1", "g2")
            ] + [{**common, "requestId": "task", "groupId": "g3", "priority": "normal",
                  "startAt": start, "endAt": end, "weeklyUse": "multi"}],
        }
        self.assertEqual(sync.project(state, targets)[ip]["slots"], [
            [sync.epoch(first), sync.epoch(start), ["组1", "组2"], [], ""],
            [sync.epoch(start), sync.epoch(end), ["组3"], ["组3"], ""],
            [sync.epoch(end), sync.epoch(last), ["组1", "组2"], [], ""],
        ])
        state["bookings"][-1]["status"] = "cancelled"
        self.assertEqual(sync.project(state, targets)[ip]["slots"], [
            [sync.epoch(first), sync.epoch(last), ["组1", "组2"], [], ""],
        ])

    def test_urgent_exclusive_task_resumes_high_then_routine(self):
        ip = "192.0.2.6"
        targets = {ip: {"id": "r1", "site_ip": ip}}
        times = [f"2030-01-07T{hour:02}:00:00.000Z" for hour in (12, 13, 14, 15, 16, 17)]
        common = {"resourceId": "r1", "status": "scheduled"}
        state = {
            "requests": [],
            "groups": [{"id": f"g{i}", "name": f"组{i}"} for i in (1, 2, 3)],
            "resources": [{"id": "r1", "ip": ip, "deleted": False, "status": "available", "sharingMode": "exclusive"}],
            "bookings": [
                {**common, "requestId": "base", "groupId": "g1", "priority": "normal",
                 "weeklyUse": "regular", "startAt": times[0], "endAt": times[5]},
                {**common, "requestId": "high", "groupId": "g2", "priority": "high",
                 "weeklyUse": "multi", "startAt": times[1], "endAt": times[4]},
                {**common, "requestId": "urgent", "groupId": "g3", "priority": "urgent",
                 "weeklyUse": "multi", "startAt": times[2], "endAt": times[3]},
            ],
        }
        expected = [
            [sync.epoch(times[i]), sync.epoch(times[i + 1]), [name], [name] if i in (1, 2, 3) else [], ""]
            for i, name in enumerate(["组1", "组2", "组3", "组2", "组1"])
        ]
        self.assertEqual(sync.project(state, targets)[ip]["slots"], expected)
        state["bookings"][-1]["status"] = "cancelled"
        self.assertEqual(sync.project(state, targets)[ip]["slots"], [
            expected[0], [sync.epoch(times[1]), sync.epoch(times[4]), ["组2"], ["组2"], ""], expected[-1],
        ])

    @unittest.skipUnless(shutil.which("curl"), "requires curl for loopback HTTP verification")
    def test_sync_token_and_json_round_trip_through_curl(self):
        token = "local_test_token_" + "z" * 32
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def respond(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                seen.append((self.command, self.path, self.headers.get("Authorization"), body))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"published":[]}')

            do_GET = respond
            do_POST = respond

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                config = {"site": f"http://127.0.0.1:{server.server_port}", "curl": shutil.which("curl"),
                          "schedule_api_token": token}
                with patch.dict("os.environ", {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"}):
                    sync.load_site(config, {"192.0.2.5": {"id": "r1"}})
                    report = {"checkedAt": "2030-01-07T06:00:00.000Z", "receipts": [
                        {"planId": "p", "draftId": "d", "resourceId": "r1", "state": "success"},
                    ]}
                    sync.site_json(config, "/api/server-schedule", report)
                self.assertEqual(seen[0][:3], ("GET", "/api/server-schedule?bridge=1&targets=r1", f"Bearer {token}"))
                self.assertEqual(seen[1][:3], ("POST", "/api/server-schedule", f"Bearer {token}"))
                self.assertEqual(json.loads(seen[1][3]), report)
            finally:
                server.shutdown()
                thread.join(timeout=5)

    def test_bridge_partially_fails_retries_and_picks_up_site_changes(self):
        ips = ("192.0.2.10", "192.0.2.11")
        config = {"hosts": {ip: {"id": f"r{i}", "site_ip": ip} for i, ip in enumerate(ips)},
                  "schedule_api_token": "z" * 32}
        state = {
            "checkedAt": "2030-01-07T06:00:00.000Z",
            "published": [{"planId": "p", "draftId": "d", "hosts": ["r0", "r1", "r2"]}],
            "requests": [{"id": "multi", "weeklySection": "multi"}],
            "groups": [{"id": "g1", "name": "甲组"}, {"id": "g2", "name": "乙组"}],
            "resources": [{"id": f"r{i}", "ip": ip, "deleted": False, "status": "available",
                           "sharingMode": "exclusive"} for i, ip in enumerate(ips)],
            "bookings": [{"requestId": "multi", "resourceId": f"r{i}", "groupId": "g1",
                          "startAt": "2030-01-07T13:00:00.000Z", "endAt": "2030-01-08T01:00:00.000Z",
                          "status": "scheduled", "priority": "normal"} for i in range(len(ips))],
        }
        receipts, observed = [], {}
        fail_once = {ips[1]}

        def site_json(_, endpoint, body=None):
            if body is not None:
                self.assertEqual(endpoint, "/api/server-schedule")
                receipts.append(body["receipts"])
                return {"saved": len(body["receipts"])}
            self.assertIn("targets=", endpoint)
            return state

        def push(ip, snapshot, _config, _directory, _checked, _digest, changed):
            if ip in fail_once:
                fail_once.remove(ip)
                raise subprocess.TimeoutExpired("test only", 1)
            observed[ip] = snapshot
            return "pushed" if changed else "checked"

        with tempfile.TemporaryDirectory() as tmp, patch.object(sync, "site_json", site_json), patch.object(sync, "push", push):
            directory = Path(tmp)
            (directory / "config.json").write_text(json.dumps(config), encoding="utf-8")
            preview = sync.synchronize(directory, dry_run=True)
            self.assertEqual(preview["pending"], 2)
            self.assertFalse(receipts)
            with self.assertLogs(level="ERROR"):
                first = sync.synchronize(directory)
            self.assertEqual(first["failed"], 1)
            self.assertEqual({r["resourceId"]: r["state"] for r in receipts[-1]},
                             {"r0": "success", "r1": "failed", "r2": "unconfigured"})
            retry = sync.synchronize(directory, selected=ips[1])
            self.assertEqual(retry["pushed"], 1)
            self.assertEqual([r["resourceId"] for r in receipts[-1]], ["r1"])
            self.assertEqual(observed[ips[1]]["slots"][0][3], ["甲组"])
            state["bookings"][1]["groupId"] = "g2"
            state["resources"][0]["timeBlocks"] = [{
                "kind": "upgrade", "status": "active", "startAt": "2030-01-07T14:00:00.000Z",
                "endAt": "2030-01-07T15:00:00.000Z",
            }]
            changed = sync.synchronize(directory)
            self.assertEqual(changed["pushed"], 2)
            self.assertEqual(observed[ips[1]]["slots"][0][3], ["乙组"])
            self.assertEqual(observed[ips[0]]["slots"][1][4], "正在升级")
            self.assertEqual(sync.synchronize(directory)["checked"], 2)


if __name__ == "__main__":
    unittest.main()
