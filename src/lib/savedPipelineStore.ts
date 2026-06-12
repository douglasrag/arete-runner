/**
 * savedPipelineStore.ts — persisted pipelines the scheduler can run headlessly.
 *
 * The design canvas lives in memory (pipelineStore.ts); to run a pipeline on a
 * cron we need its full definition on disk. Each saved pipeline is one JSON file
 * at `.pipelines/<id>.json`, carrying the graph, config, contract, and schedule.
 *
 * Secrets are stripped on save — the GitHub Actions runner injects keys from
 * GitHub Secrets via process.env at run time, so credentials never touch the repo.
 *
 * The scheduled Action checks out the repo, runs due pipelines, records the last
 * fired slot back into these files, and commits — so both the schedule bookkeeping
 * and the dedup state (runStateStore) persist in git without any database.
 */

import { PipelineNode, PipelineEdge, PlanContract } from "./types";
import { StorageBackend } from "./storage/StorageBackend";
import { localBackend } from "./storage/LocalFsBackend";

const PIPELINES_DIR = ".pipelines";

export interface SavedPipeline {
  id: string;
  saved_at: string;
  updated_at: string;
  intent: string;
  originalPrompt: string;
  nodes: PipelineNode[];
  edges: PipelineEdge[];
  /** Config WITHOUT secret-bearing fields. Includes __schedule, __custom_instructions, __pipeline_id. */
  configValues: Record<string, string>;
  contract: PlanContract | null;
  /** Occurrence key of the last scheduled run that fired (see schedule.ts). */
  lastFiredKey?: string | null;
  /** ISO timestamp of the last run attempt. */
  lastRunAt?: string | null;
}

const SECRET_KEY_PATTERN = /(secret|token|api[_-]?key|password|credentials|service_account)/i;
function stripSecrets(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (SECRET_KEY_PATTERN.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function pipelineFilePath(id: string) {
  return `${PIPELINES_DIR}/${id}.json`;
}

function isValidId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,120}$/.test(id);
}

/**
 * Create or overwrite a saved pipeline. The id is stable (caller supplies the
 * pipeline's __pipeline_id) so re-saving updates the same file and preserves the
 * lastFiredKey bookkeeping.
 */
export async function savePipeline(
  args: {
    id: string;
    intent: string;
    originalPrompt: string;
    nodes: PipelineNode[];
    edges: PipelineEdge[];
    configValues: Record<string, string>;
    contract: PlanContract | null;
  },
  backend: StorageBackend = localBackend
): Promise<SavedPipeline> {
  if (!isValidId(args.id)) throw new Error(`Invalid pipeline id: ${args.id}`);
  const existing = await getPipeline(args.id, backend);
  const now = new Date().toISOString();
  const saved: SavedPipeline = {
    id: args.id,
    saved_at: existing?.saved_at ?? now,
    updated_at: now,
    intent: args.intent,
    originalPrompt: args.originalPrompt,
    nodes: args.nodes,
    edges: args.edges,
    configValues: stripSecrets(args.configValues),
    contract: args.contract,
    lastFiredKey: existing?.lastFiredKey ?? null,
    lastRunAt: existing?.lastRunAt ?? null,
  };
  await backend.write(
    pipelineFilePath(args.id),
    JSON.stringify(saved, null, 2) + "\n",
    `chore(pipeline): save ${args.id}`
  );
  return saved;
}

export async function getPipeline(
  id: string,
  backend: StorageBackend = localBackend
): Promise<SavedPipeline | null> {
  if (!isValidId(id)) return null;
  try {
    const raw = await backend.read(pipelineFilePath(id));
    return raw ? (JSON.parse(raw) as SavedPipeline) : null;
  } catch {
    return null;
  }
}

export async function listPipelines(backend: StorageBackend = localBackend): Promise<SavedPipeline[]> {
  const names = (await backend.list(PIPELINES_DIR)).filter((f) => f.endsWith(".json"));
  const loaded = await Promise.all(
    names.map(async (f) => {
      try {
        const raw = await backend.read(`${PIPELINES_DIR}/${f}`);
        return raw ? (JSON.parse(raw) as SavedPipeline) : null;
      } catch {
        return null;
      }
    })
  );
  return loaded.filter((p): p is SavedPipeline => p !== null);
}

export async function deletePipeline(
  id: string,
  backend: StorageBackend = localBackend
): Promise<boolean> {
  if (!isValidId(id)) return false;
  return backend.delete(pipelineFilePath(id), `chore(pipeline): delete ${id}`);
}

/** Record that a scheduled run fired for a given occurrence slot. */
export async function recordRun(
  id: string,
  lastFiredKey: string | null,
  ranAt: string,
  backend: StorageBackend = localBackend
): Promise<void> {
  const p = await getPipeline(id, backend);
  if (!p) return;
  p.lastFiredKey = lastFiredKey;
  p.lastRunAt = ranAt;
  p.updated_at = ranAt;
  await backend.write(
    pipelineFilePath(id),
    JSON.stringify(p, null, 2) + "\n",
    `chore(scheduler): record run ${id}`
  );
}
