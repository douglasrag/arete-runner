/**
 * run-scheduled.ts — headless runner for scheduled pipelines.
 *
 * Invoked by .github/workflows/scheduled-pipelines.yml on an hourly cron. It
 * loads every saved pipeline, runs the ones whose schedule is due (comparing the
 * current occurrence slot against the last one fired), and records the fired slot
 * back to disk. The dedup memory (runStateStore) is written during the run. The
 * workflow then commits both `.pipelines/` and `.pipeline-state/` back to the
 * repo, so schedule bookkeeping and "already sent" memory survive between runs
 * without any external database.
 *
 * Secrets (Gmail, Brave, Gemini, …) come from process.env — supplied by GitHub
 * Actions Secrets in CI, or your local .env when run by hand.
 *
 * Usage:
 *   tsx scripts/run-scheduled.ts            # run all due pipelines
 *   tsx scripts/run-scheduled.ts --force    # run every scheduled pipeline now
 *   tsx scripts/run-scheduled.ts --id <id>  # run one pipeline regardless of due
 */

import { listPipelines, getPipeline, recordRun, type SavedPipeline } from "../src/lib/savedPipelineStore";
import { parseSchedule, isDue, occurrenceKey, describeSchedule } from "../src/lib/schedule";
import { simulatePipeline, type SimulationEvent } from "../src/lib/simulator";

// Unlike `next dev`, a plain tsx script does NOT auto-load .env.local. Load the
// same files Next would (.env.local wins, then .env) so local `npm run
// schedule:run` finds GMAIL/GEMINI/etc. In CI these files are absent and the
// real environment (GitHub Actions Secrets) is used — so missing files are fine.
for (const f of [".env", ".env.local"]) {
  try { process.loadEnvFile(f); } catch { /* file not present — rely on real env */ }
}

function collectSecrets(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Run one pipeline live; returns false if any step errored. */
async function runOne(p: SavedPipeline): Promise<boolean> {
  const secrets = collectSecrets();
  let failed = false;
  const emit = (e: SimulationEvent) => {
    if (e.type === "sim_step") {
      const firstLine = (e.step.output || "").split("\n")[0];
      console.log(`    [${e.step.status}] ${e.step.nodeLabel}: ${firstLine}`);
      if (e.step.status === "error") failed = true;
    } else if (e.type === "sim_error") {
      console.error(`    sim_error: ${e.message}`);
      failed = true;
    } else if (e.type === "sim_done") {
      console.log(`    ${e.summary}`);
    }
  };

  await simulatePipeline(
    p.nodes,
    p.edges,
    p.configValues,
    p.originalPrompt,
    emit,
    undefined, // mode → default model client (uses GEMINI_API_KEY from env)
    true, // liveMode
    secrets,
    "", // no runtime input — scheduled trigger
    undefined, // enabledTools → all enabled
    p.contract ?? undefined,
    "scheduled"
  );
  return !failed;
}

async function main() {
  const now = new Date();
  const force = process.argv.includes("--force");
  const idFlag = process.argv.indexOf("--id");
  const onlyId = idFlag >= 0 ? process.argv[idFlag + 1] : null;

  const pipelines = onlyId
    ? ([await getPipeline(onlyId)].filter(Boolean) as SavedPipeline[])
    : await listPipelines();

  console.log(`[scheduler] ${pipelines.length} pipeline(s) to consider · now=${now.toISOString()}`);

  let ran = 0;
  for (const p of pipelines) {
    const schedule = parseSchedule(p.configValues["__schedule"]);
    if (!onlyId && schedule.frequency === "off") {
      console.log(`[skip] ${p.id} — not scheduled`);
      continue;
    }
    const due = force || onlyId !== null || isDue(schedule, now, p.lastFiredKey);
    if (!due) {
      console.log(`[skip] ${p.id} — ${describeSchedule(schedule)} (not due)`);
      continue;
    }

    console.log(`[run]  ${p.id} — ${p.intent} · ${describeSchedule(schedule)}`);
    try {
      const ok = await runOne(p);
      // Record the fired slot even on a non-fatal failure so we don't retry the
      // same slot every hour (at-most-once). Throwing errors are NOT recorded,
      // so genuinely transient failures get another chance next tick.
      const key = occurrenceKey(schedule, now);
      await recordRun(p.id, key, new Date().toISOString());
      ran++;
      console.log(`[${ok ? "done" : "done*"}] ${p.id}${ok ? "" : " (completed with step errors — see above)"}`);
    } catch (err) {
      console.error(`[error] ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`[scheduler] ran ${ran} pipeline(s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
