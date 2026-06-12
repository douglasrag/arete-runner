/**
 * evalEngine.ts — append-only run log.
 *
 * Layout:
 *   evals/run_log.jsonl       append-only, one entry per pipeline run
 *
 * The EvalsPanel reads this directly via /api/evals. No aggregate scan endpoint —
 * the user reads runs directly when they care.
 */

import fs from "fs";
import path from "path";
import { PlanContract, VerifierResultPayload } from "./types";

const EVALS_ROOT = path.join(process.cwd(), "evals");
const RUN_LOG = path.join(EVALS_ROOT, "run_log.jsonl");

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RunLogEntry {
  request_id: string;
  timestamp: string;
  intent: string;
  plan: PlanContract;
  verifier_result?: VerifierResultPayload;
  skills_used: { id: string; version: string }[];
  tools_used: { id: string; version: string }[];
  user_feedback: null | { rating: "up" | "down"; note?: string };
  /** "shared:<id>" when triggered by a viewer of a shared pipeline */
  source?: string;
}

// ── Internals ─────────────────────────────────────────────────────────────────

function ensureRoot() {
  fs.mkdirSync(EVALS_ROOT, { recursive: true });
}

function newRequestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

export function appendRun(entry: Omit<RunLogEntry, "request_id" | "timestamp"> & {
  request_id?: string;
  timestamp?: string;
}): RunLogEntry {
  ensureRoot();
  const full: RunLogEntry = {
    request_id: entry.request_id ?? newRequestId(),
    timestamp: entry.timestamp ?? new Date().toISOString(),
    ...entry,
  } as RunLogEntry;
  fs.appendFileSync(RUN_LOG, JSON.stringify(full) + "\n", "utf-8");
  return full;
}

/** Read all run log entries. Cheap for prototype scale; paginate if needed later. */
export function readRunLog(): RunLogEntry[] {
  if (!fs.existsSync(RUN_LOG)) return [];
  const raw = fs.readFileSync(RUN_LOG, "utf-8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try { return JSON.parse(line) as RunLogEntry; }
      catch { return null; }
    })
    .filter((e): e is RunLogEntry => e !== null);
}

