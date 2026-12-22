import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
mkdirSync(".sites-runtime/tests", { recursive: true });
for (const name of ["domain", "repository", "bulk-import", "schedule", "schedule-move", "resource-search", "settings", "audit-search", "lingshu", "resource-visibility", "request-draft", "request-assignment", "request-priority", "fault-extension", "resource-time-blocks", "weekly", "weekly-table", "weekly-workspace", "weekly-excel", "npu-usage", "npu-live", "state-patch", "state-sync"])
  await build({
    entryPoints: [`tests/${name}.test.ts`],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile: `.sites-runtime/tests/${name}.test.mjs`,
  });
const result = spawnSync(
  process.execPath,
  [
    "--test",
    ".sites-runtime/tests/weekly-workspace.test.mjs",
    ".sites-runtime/tests/weekly-excel.test.mjs",
    ".sites-runtime/tests/domain.test.mjs",
    ".sites-runtime/tests/repository.test.mjs",
    ".sites-runtime/tests/bulk-import.test.mjs",
    ".sites-runtime/tests/schedule.test.mjs",
    ".sites-runtime/tests/schedule-move.test.mjs",
    ".sites-runtime/tests/resource-search.test.mjs",
    ".sites-runtime/tests/settings.test.mjs",
    ".sites-runtime/tests/audit-search.test.mjs",
    ".sites-runtime/tests/lingshu.test.mjs",
    ".sites-runtime/tests/resource-visibility.test.mjs",
    ".sites-runtime/tests/request-draft.test.mjs",
    ".sites-runtime/tests/request-assignment.test.mjs",
    ".sites-runtime/tests/request-priority.test.mjs",
    ".sites-runtime/tests/fault-extension.test.mjs",
    ".sites-runtime/tests/resource-time-blocks.test.mjs",
    ".sites-runtime/tests/weekly.test.mjs",
    ".sites-runtime/tests/weekly-table.test.mjs",
    ".sites-runtime/tests/npu-usage.test.mjs",
    ".sites-runtime/tests/npu-live.test.mjs",
    ".sites-runtime/tests/state-patch.test.mjs",
    ".sites-runtime/tests/state-sync.test.mjs",
  ],
  { stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
);
process.exit(result.status ?? 1);
