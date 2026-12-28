import type { State } from "./types";
import { emptyState, DomainError } from "./domain";
import { platformGroup, PLATFORM_GROUP_ID } from "./lingshu";
import { currentGroupContacts } from "./group-contact";
import { classifyBookings } from "./priority";
const tables = [
  "resources",
  "groups",
  "accounts",
  "requests",
  "bookings",
  "invitations",
  "audits",
  "weeklyPlans",
  "weeklyDemands",
] as const;
const tableName = (name: typeof tables[number]) => (name === "invitations" ? "admin_invitations" : name === "weeklyPlans" ? "weekly_plans" : name === "weeklyDemands" ? "weekly_demands" : name);
const statePageRows = 2048;
const statePageBytes = 8 * 1024 * 1024;
type StateRow = { rowid: number; payload: string; candidate_count: number };
export type AuditAccess = "full" | "list" | "summary" | "none";

// Change snapshots dominate the audit payloads, and only an admin opening one
// record needs them. List reads drop them and flag the rows that have one.
const auditListPayload = `json_set(payload, '$.detail',
  json_extract(payload, '$.before') IS NOT NULL AND json_extract(payload, '$.before') <> '',
  '$.before', '', '$.after', '')`;

async function loadTable(db: D1Database, table: typeof tables[number], auditAccess: AuditAccess): Promise<unknown[]> {
  const name = tableName(table);
  const summary = table === "audits" && auditAccess === "summary";
  const payload = summary
    ? "json_remove(payload, '$.before', '$.after', '$.actorId')"
    : table === "audits" && auditAccess === "list"
      ? auditListPayload
      : "payload";
  const visibility = summary ? "AND COALESCE(json_extract(payload, '$.entityType'), '') NOT IN ('account', 'weekly')" : "";
  const records: unknown[] = [];
  let cursor = 0;
  while (true) {
    // Size the page in SQLite before sending it across the D1 RPC boundary.
    const page = await db.prepare(`
      WITH candidates AS (
        SELECT rowid, length(CAST(${payload} AS BLOB)) AS size
        FROM ${name} WHERE rowid > ? ${visibility} ORDER BY rowid LIMIT ?
      ), sized AS (
        SELECT rowid, SUM(size) OVER (ORDER BY rowid) AS bytes,
          COUNT(*) OVER () AS candidate_count FROM candidates
      )
      SELECT sized.rowid, ${payload} AS payload, sized.candidate_count
      FROM sized JOIN ${name} AS stored ON stored.rowid = sized.rowid
      WHERE sized.bytes <= ? ORDER BY sized.rowid
    `).bind(cursor, statePageRows, statePageBytes).all<StateRow>();
    const rows = page.results;
    if (!rows.length) return records;
    for (const row of rows) records.push(JSON.parse(row.payload));
    if (rows.length === rows[0].candidate_count && rows.length < statePageRows) return records;
    cursor = rows[rows.length - 1].rowid;
  }
}

async function readRevision(db: D1Database): Promise<number> {
  return (await db.prepare("SELECT revision FROM meta WHERE id='main'").first<number>("revision")) ?? 0;
}

export async function loadState(
  db: D1Database,
  auditAccessFor: (state: State) => AuditAccess = () => "full",
): Promise<State> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = emptyState();
    s.revision = await readRevision(db);
    for (const table of tables) {
      const auditAccess = table === "audits" ? auditAccessFor(s) : "full";
      if (auditAccess === "none") continue;
      const records = await loadTable(db, table, auditAccess);
      if (records.length || table !== "groups") (s[table] as unknown[]) = records;
    }
    const settings = await db.prepare("SELECT payload FROM site_settings WHERE id='main'").first<string>("payload");
    // Every state write updates the revision in the same batch as its data.
    if (await readRevision(db) !== s.revision) continue;
    return normalizeState(s, settings);
  }
  throw new DomainError(409, "数据刚刚发生变化，请刷新后重试");
}

function normalizeState(s: State, settings: string | null): State {
  if (!s.groups.some(g => g.id === PLATFORM_GROUP_ID)) s.groups.push(platformGroup());
  s.groups = currentGroupContacts(s);
  if (settings) s.settings = { ...s.settings, ...JSON.parse(settings) };
  s.resources = s.resources.map((r) => ({
    ...r,
    sharingMode: r.sharingMode ?? "exclusive",
    ...(r.accessMode === "lingshu" ? { lingshuStatus: r.lingshuStatus ?? "platform" } : {}),
  }));
  s.audits = s.audits.map((a) => (a.detail === undefined ? a : { ...a, detail: !!a.detail }));
  s.bookings = classifyBookings(s.bookings, s.requests, s.resources);
  s.audits.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  return s;
}

// One record's change snapshot, read only when an admin opens it.
export async function loadAuditDetail(db: D1Database, id: string) {
  const row = await db
    .prepare("SELECT json_extract(payload, '$.before') AS before, json_extract(payload, '$.after') AS after FROM audits WHERE id = ?")
    .bind(id)
    .first<{ before: string | null; after: string | null }>();
  return row && { before: row.before ?? "", after: row.after ?? "" };
}

export async function loadCurrentUseState(db: D1Database, userId: string | null, email: string | null, since: string): Promise<State> {
  const [resources, groups, accounts, invitations, requests, bookings, settings] = await db.batch<{ payload: string }>([
    db.prepare("SELECT payload FROM resources"),
    db.prepare("SELECT payload FROM groups"),
    db.prepare("SELECT payload FROM accounts WHERE json_extract(payload, '$.userId') = ?").bind(userId),
    db.prepare("SELECT payload FROM admin_invitations WHERE json_extract(payload, '$.status') = 'pending' AND json_extract(payload, '$.email') = ?")
      .bind(email),
    db.prepare(`SELECT json_object('id', id,
      'weeklySection', json_extract(payload, '$.weeklySection'),
      'weeklyPlanId', json_extract(payload, '$.weeklyPlanId'),
      'exclusiveUse', json_extract(payload, '$.exclusiveUse'),
      'sourceRequestId', json_extract(payload, '$.sourceRequestId')) AS payload FROM requests`),
    db.prepare("SELECT payload FROM bookings WHERE julianday(json_extract(payload, '$.endAt')) > julianday(?)").bind(since),
    db.prepare("SELECT json_extract(payload, '$.excludedRacks') AS payload FROM site_settings WHERE id='main'"),
  ]);
  const state = emptyState();
  if (settings.results[0]?.payload) state.settings.excludedRacks = JSON.parse(settings.results[0].payload);
  state.resources = resources.results.map(row => JSON.parse(row.payload));
  if (groups.results.length) state.groups = groups.results.map(row => JSON.parse(row.payload));
  if (!state.groups.some(group => group.id === PLATFORM_GROUP_ID)) state.groups.push(platformGroup());
  state.accounts = accounts.results.map(row => JSON.parse(row.payload));
  state.invitations = invitations.results.map(row => JSON.parse(row.payload));
  state.requests = requests.results.map(row => JSON.parse(row.payload));
  state.bookings = classifyBookings(bookings.results.map(row => JSON.parse(row.payload)), state.requests, state.resources);
  return state;
}
export class RevisionConflict extends DomainError {}

export async function saveState(db: D1Database, before: State, after: State) {
  const guard = crypto.randomUUID();
  const statements = [
    db
      .prepare(
        "INSERT INTO guards(id,valid) VALUES(?, COALESCE((SELECT revision FROM meta WHERE id='main'),0)=?)",
      )
      .bind(guard, before.revision),
  ];
  for (const t of tables) {
    const old = new Map(before[t].map((x) => [x.id, JSON.stringify(x)]));
    const changed = after[t].map(row => ({ id: row.id, data: JSON.stringify(row) }))
      .filter(row => (t === "groups" && before.revision === 0) || old.get(row.id) !== row.data);
    if ((t === "requests" || t === "bookings") && changed.length > 32) {
      // A weekly publication fans out to many bookings. Keep the revision guard
      // and payload writes in the same D1 transaction.
      for (let i = 0; i < changed.length; i += 96) statements.push(db.prepare(
        `INSERT INTO ${t}(id,payload) SELECT json_extract(value,'$.id'), value FROM json_each(?) WHERE 1 ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
      ).bind(`[${changed.slice(i, i + 96).map(row => row.data).join(",")}]`));
    } else for (const row of changed) {
      statements.push(db.prepare(
        `INSERT INTO ${tableName(t)}(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
      ).bind(row.id, row.data));
    }
  }
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings))
    statements.push(db.prepare("INSERT INTO site_settings(id,payload) VALUES('main',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").bind(JSON.stringify(after.settings)));
  statements.push(
    db
      .prepare(
        "INSERT INTO meta(id,revision) VALUES('main',?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",
      )
      .bind(after.revision),
  );
  statements.push(db.prepare("DELETE FROM guards WHERE id=?").bind(guard));
  try {
    await db.batch(statements);
  } catch (e) {
    if (
      String(e).includes("valid_revision") ||
      String(e).includes("CHECK constraint")
    )
      throw new RevisionConflict(
        409,
        "数据刚刚发生变化，请刷新后重试；本次操作未写入",
      );
    throw e;
  }
}
