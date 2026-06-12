/**
 * runStateStore.ts — cross-run persistence for live pipeline runs.
 *
 * The design canvas (pipelineStore.ts) is an in-memory singleton that resets on
 * restart. That's fine for editing a pipeline, but it can't remember anything
 * BETWEEN runs — so a "fetch papers every morning, don't repeat" flow has no way
 * to know what it already sent yesterday.
 *
 * This store fills that gap with a plain JSON file per pipeline, keyed by a
 * stable pipeline id, at `.pipeline-state/<id>.json`. It's deliberately
 * file-based (not a DB) so it works locally AND inside GitHub Actions, where the
 * scheduler checks out the repo, runs, and commits the updated state back —
 * giving free durable memory without wiring up a third-party database. (Vercel's
 * serverless filesystem is ephemeral, so this is NOT meant to persist there.)
 *
 * Shape:
 *   {
 *     kv:      { [key]: jsonValue },              // set_state assignments
 *     buckets: { [bucket]: { seen: string[] } },  // dedup memory (e.g. sent papers)
 *     updatedAt: ISO string
 *   }
 */

import crypto from "crypto";
import { StorageBackend } from "./storage/StorageBackend";
import { localBackend } from "./storage/LocalFsBackend";

const STATE_DIR = ".pipeline-state";

export interface DedupBucket {
  /** Identifier keys already seen (e.g. arXiv ids / urls already emailed). */
  seen: string[];
}

export interface RunState {
  kv: Record<string, unknown>;
  buckets: Record<string, DedupBucket>;
  updatedAt: string;
}

function emptyState(): RunState {
  return { kv: {}, buckets: {}, updatedAt: new Date().toISOString() };
}

function fileFor(pipelineId: string): string {
  const safe = pipelineId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "default";
  return `${STATE_DIR}/${safe}.json`;
}

/** Stable id derived from pipeline structure, used when no explicit id is set.
 *  Same structure + goal → same id → memory carries across runs. */
export function derivePipelineId(seed: string): string {
  return "auto-" + crypto.createHash("sha1").update(seed).digest("hex").slice(0, 16);
}

export async function loadState(
  pipelineId: string,
  backend: StorageBackend = localBackend
): Promise<RunState> {
  try {
    const raw = await backend.read(fileFor(pipelineId));
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<RunState>;
    return {
      kv: parsed.kv ?? {},
      buckets: parsed.buckets ?? {},
      updatedAt: parsed.updatedAt ?? "",
    };
  } catch {
    return emptyState();
  }
}

export async function saveState(
  pipelineId: string,
  state: RunState,
  backend: StorageBackend = localBackend
): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await backend.write(
    fileFor(pipelineId),
    JSON.stringify(state, null, 2),
    `chore(state): update ${pipelineId}`
  );
}

function getBucket(state: RunState, name: string): DedupBucket {
  if (!state.buckets[name]) state.buckets[name] = { seen: [] };
  return state.buckets[name];
}

export interface DedupOutcome {
  /** Items not seen before (in original shape). */
  kept: unknown[];
  /** How many incoming items were dropped as already-seen. */
  dropped: number;
  /** Total incoming items considered. */
  total: number;
  /** The field used to identify each item ("(content hash)" when no field matched). */
  keyField: string;
}

const DEFAULT_KEY_CANDIDATES = ["id", "url", "arxiv_id", "arxivId", "link", "doi", "guid", "title"];

/** Stable identifier for one item. Objects use the first present candidate key;
 *  strings use themselves; anything else hashes its JSON. */
function itemKey(item: unknown, candidates: string[]): { key: string; field: string } {
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    for (const c of candidates) {
      const v = obj[c];
      if (typeof v === "string" && v.trim()) return { key: v.trim(), field: c };
      if (typeof v === "number") return { key: String(v), field: c };
    }
  }
  if (typeof item === "string" && item.trim()) return { key: item.trim(), field: "(string)" };
  const hash = crypto.createHash("sha1").update(JSON.stringify(item)).digest("hex").slice(0, 16);
  return { key: hash, field: "(content hash)" };
}

/**
 * Filter `items` against a bucket's seen set, then record the survivors as seen.
 * Mutates `state` in place (caller saves). Returns what was kept/dropped.
 *
 * @param dedupKey optional explicit field to dedup on; otherwise auto-detected.
 */
export function dedupAndMark(
  state: RunState,
  bucketName: string,
  items: unknown[],
  dedupKey?: string
): DedupOutcome {
  const bucket = getBucket(state, bucketName);
  const seen = new Set(bucket.seen);
  const candidates = dedupKey ? [dedupKey, ...DEFAULT_KEY_CANDIDATES] : DEFAULT_KEY_CANDIDATES;

  const kept: unknown[] = [];
  let keyField = dedupKey ?? "(auto)";
  for (const item of items) {
    const { key, field } = itemKey(item, candidates);
    keyField = field;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }
  bucket.seen = Array.from(seen);
  return { kept, dropped: items.length - kept.length, total: items.length, keyField };
}
