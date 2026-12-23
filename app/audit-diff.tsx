"use client";
import { useState } from "react";
import type { Audit } from "@/lib/types";

const format = (raw: string) => {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
};

// List responses carry no change snapshots; one record's pair loads on opening.
export default function AuditDiff({ audit }: { audit: Audit }) {
  const [snapshot, setSnapshot] = useState(
    audit.before ? { before: audit.before, after: audit.after } : null,
  );
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function load() {
    if (snapshot || loading) return;
    setLoading(true);
    setError("");
    try {
      const r = await fetch("/api/audits?id=" + encodeURIComponent(audit.id), { cache: "no-store" });
      const d = (await r.json()) as { before?: string; after?: string; error?: string };
      if (!r.ok) throw new Error(d.error);
      setSnapshot({ before: d.before ?? "", after: d.after ?? "" });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "读取失败，请重试");
    } finally {
      setLoading(false);
    }
  }
  return (
    <details onToggle={(e) => e.currentTarget.open && load()}>
      <summary>查看变更前后</summary>
      {error ? (
        <p className="muted">{error}</p>
      ) : !snapshot ? (
        <p className="muted">读取中…</p>
      ) : (
        <div className="diff-grid">
          <div>
            <small>变更前</small>
            <pre>{format(snapshot.before)}</pre>
          </div>
          <div>
            <small>变更后</small>
            <pre>{format(snapshot.after)}</pre>
          </div>
        </div>
      )}
    </details>
  );
}
