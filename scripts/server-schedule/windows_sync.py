"""Poll the dashboard and push changed per-host schedules over SSH."""
import argparse
import hashlib
import json
import logging
import re
import subprocess
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path
from urllib.parse import urlencode

PRIORITY = {"normal": 0, "high": 1, "urgent": 2}
STATUS = {"available": "可申请", "maintenance": "维护中", "unavailable": "不可用", "fault": "故障中"}
BLOCK = {"emergency": "紧急占用", "upgrade": "正在升级"}


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def label(value):
    # Keep website-provided names on one terminal line and strip control characters.
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", value).strip()


def epoch(value):
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def site_json(config, endpoint, report=None):
    command = [config["curl"], "--fail", "--silent", "--show-error", "--max-time", "15",
               "--retry", "2", "--retry-delay", "1", "--retry-max-time", "25"]
    if config.get("proxy"):
        command.extend(["--proxy", config["proxy"], "--noproxy", ""])
    token = config.get("schedule_api_token")
    options = None
    if token:
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,200}", token):
            raise ValueError("Invalid schedule_api_token")
        entries = [f'header = "Authorization: Bearer {token}"']
        if report is not None:
            entries.append('header = "Content-Type: application/json"')
            entries.append("data-binary = " + json.dumps(encode(report).decode("utf-8"), ensure_ascii=False))
        options = ("\n".join(entries) + "\n").encode("utf-8")
        command.extend(["--config", "-"])
    command.append(config["site"].rstrip("/") + endpoint)
    result = subprocess.run(command, input=options, capture_output=True, timeout=45,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise OSError("Website request failed: " + result.stderr.decode("utf-8", "replace").strip())
    return json.loads(result.stdout)


def load_site(config, targets):
    if not config.get("schedule_api_token"):
        return site_json(config, "/api/state")
    query = urlencode({"bridge": "1", "targets": ",".join(dict.fromkeys(target["id"] for target in targets.values()))})
    return site_json(config, "/api/server-schedule?" + query)


def report_statuses(config, site, targets, outcomes, selected):
    if not config.get("schedule_api_token"):
        return
    configured = {target["id"] for target in config["hosts"].values()}
    by_resource = {target["id"]: outcomes.get(ip, "failed") for ip, target in targets.items()}
    receipts = []
    for plan in site["published"]:
        for resource in plan["hosts"]:
            status = by_resource.get(resource)
            if not status and not selected and resource not in configured:
                status = "unconfigured"
            if status:
                receipts.append({"planId": plan["planId"], "draftId": plan["draftId"],
                                 "resourceId": resource, "state": status})
    for offset in range(0, len(receipts), 500):
        site_json(config, "/api/server-schedule",
                  {"checkedAt": site["checkedAt"], "receipts": receipts[offset:offset + 500]})


def segments(bookings, blocks, status, shared):
    boundaries = sorted({t for item in [*bookings, *blocks] for t in item[:2]})
    slots = []
    for start, end in zip(boundaries, boundaries[1:]):
        blocked = sorted({kind for first, last, kind in blocks if first <= start < last})
        active = [(rank, name, multi, shared_routine, weekly_use)
                  for first, last, rank, name, multi, shared_routine, weekly_use in bookings if first <= start < last]
        if blocked:
            details = [[], [], "、".join(blocked)]
        elif status == "available" and active:
            # Like the website, apply priority to week-only sharing even on an exclusive server.
            multi_open = any(item[4] == "multi" or item[2] and item[0] > 0 for item in active)
            peers = [item for item in active if not (multi_open and item[4] == "regular" and item[0] == 0)]
            effective = [(name, multi) for priority, name, multi, shared_routine, use in peers
                         if not any(other[0] > priority and (shared or shared_routine or use == "multi" or other[4] == "multi")
                                    for other in peers)]
            details = [sorted({name for name, _ in effective}), sorted({name for name, multi in effective if multi}), ""]
        else:
            continue
        if slots and slots[-1][1] == start and slots[-1][2:] == details:
            slots[-1][1] = end
        else:
            slots.append([start, end, *details])
    return slots


def project(state, targets):
    requests = {item["id"]: item for item in state["requests"]}
    groups = {item["id"]: label(item["name"]) for item in state["groups"]}
    by_resource = defaultdict(list)
    for item in state["bookings"]:
        if item["status"] == "scheduled":
            by_resource[item["resourceId"]].append(item)

    inventory = {item["id"]: item for item in state["resources"] if not item["deleted"] and not item.get("hidden")}
    snapshots = {}
    for ip, target in targets.items():
        resource = inventory.get(target["id"])
        if resource and resource["ip"] not in (target["site_ip"], ip):
            continue
        if not resource:
            snapshots[ip] = {"schema": 2, "ip": ip, "status": "unavailable",
                             "status_label": "网站未公开本机排期", "slots": []}
            continue
        bookings = []
        for booking in by_resource[resource["id"]]:
            request = requests.get(booking["requestId"], {})
            section = request.get("weeklySection")
            # Legacy schedules show high and urgent bookings on the multi-machine timeline.
            multi = booking.get("weeklyUse") == "multi" or (section == "multi" if section in ("day", "multi")
                else booking["priority"] != "normal" or booking.get("dedicated", False))
            bookings.append((epoch(booking["startAt"]), epoch(booking["endAt"]), PRIORITY[booking["priority"]],
                             groups.get(booking["groupId"]) or "未公开使用组", multi,
                             booking.get("sharedRoutine", False), booking.get("weeklyUse")))
        blocks = [(epoch(block["startAt"]), epoch(block["endAt"]), BLOCK[block["kind"]])
                  for block in resource.get("timeBlocks", []) if block["status"] == "active"]
        status = resource["status"]
        snapshots[ip] = {"schema": 2, "ip": ip, "status": status, "status_label": STATUS[status],
                         "slots": segments(bookings, blocks, status, resource["sharingMode"] == "shared")}
    return snapshots


def push(ip, snapshot, config, directory, checked_at, digest, changed):
    account = config["hosts"][ip].get("user", "server-schedule")
    command = [config["ssh"], "-F", "NUL", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
               "-o", "StrictHostKeyChecking=yes", "-o", f'UserKnownHostsFile="{directory / "known_hosts"}"',
               "-o", "ConnectTimeout=15", "-i", str(directory / "sync_key"), f"{account}@{ip}"]

    def send(update):
        return subprocess.run(command, input=encode({**update, "checked_at": checked_at}),
                              capture_output=True, timeout=45, creationflags=subprocess.CREATE_NO_WINDOW)

    if not changed:
        result = send({"schema": snapshot["schema"], "ip": ip, "kind": "check",
                       "sent_at": int(datetime.now().timestamp()), "digest": digest})
        if result.returncode != 75:
            result.check_returncode()
            return "checked"
    result = send({**snapshot, "synced_at": int(datetime.now().timestamp())})
    result.check_returncode()
    return "pushed"


def synchronize(directory, selected=None, dry_run=False, force=False):
    config = json.loads((directory / "config.json").read_text(encoding="utf-8"))
    targets = config["hosts"]
    if selected:
        targets = {selected: targets[selected]}
    site = load_site(config, targets)
    snapshots = project(site, targets)
    checkpoint = directory / "pushed.json"
    previous = json.loads(checkpoint.read_text(encoding="utf-8")) if checkpoint.exists() else {}
    hashes = {ip: hashlib.sha256(encode(snapshot)).hexdigest() for ip, snapshot in snapshots.items()}
    pending = [(ip, snapshots[ip]) for ip, digest in hashes.items() if force or previous.get(ip) != digest]
    results = Counter(unchanged=len(snapshots) - len(pending), missing=len(targets) - len(snapshots))
    if dry_run:
        results["pending"] = len(pending)
        logging.info("%s", dict(results))
        return results

    checked_at = int(datetime.now().timestamp())
    changed_ips = {ip for ip, _ in pending}
    reported = {}
    live_ids = {resource["id"] for resource in site["resources"]}
    with ThreadPoolExecutor(max_workers=6) as workers:
        jobs = {workers.submit(push, ip, snapshot, config, directory, checked_at, hashes[ip], ip in changed_ips): ip
                for ip, snapshot in snapshots.items()}
        for job, ip in jobs.items():
            try:
                action = job.result()
            except subprocess.CalledProcessError as error:
                reported[ip] = "failed"
                results["failed"] += 1
                logging.error("%s: %s", ip, error.stderr.decode("utf-8", "replace").strip() or error)
            except (OSError, subprocess.TimeoutExpired) as error:
                reported[ip] = "failed"
                results["failed"] += 1
                logging.error("%s: %s", ip, error)
            else:
                results[action] += 1
                previous[ip] = hashes[ip]
                reported[ip] = "success" if targets[ip]["id"] in live_ids else "failed"
    pending_checkpoint = checkpoint.with_suffix(".tmp")
    pending_checkpoint.write_bytes(encode(previous))
    pending_checkpoint.replace(checkpoint)
    report_statuses(config, site, targets, reported, selected)
    logging.info("%s", dict(results))
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--only")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--force", action="store_true", help="resend even when the schedule is unchanged")
    args = parser.parse_args()
    logfile = RotatingFileHandler(args.directory / "sync.log", maxBytes=256 * 1024, backupCount=2, encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logfile, logging.StreamHandler()])
    try:
        results = synchronize(args.directory, args.only, args.dry_run, args.force)
        return int(bool(results["missing"] or results["failed"]))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        logging.error("Sync stopped: %s", error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
