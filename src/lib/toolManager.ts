/**
 * toolManager.ts — tool metadata + usage stats (server-side).
 *
 * Tools have static identity (id, label, description, icon — see toolRegistry.ts,
 * client-safe) plus growth state (version_history, usage_count — managed here).
 *
 * Tools are human-added: register in `toolRegistry.ts`, ship inline impl in
 * `simulator.ts` (or land a future version at `tools/<id>/impl/v<n>.ts`).
 * No auto-staging of scaffolds or proposals — tools are commitments, not guesses.
 *
 * Layout:
 *   tools/index.json                       [{ id, version }]
 *   tools/<id>/meta.json                   { id, version, history[], usage_count, last_updated, implRef }
 *   tools/<id>/impl/v<n>.ts                future versions (v1 lives inline in simulator.ts)
 */

import fs from "fs";
import path from "path";
import { TOOL_REGISTRY } from "./toolRegistry";

const TOOLS_ROOT = path.join(process.cwd(), "tools");
const INDEX_PATH = path.join(TOOLS_ROOT, "index.json");

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ToolIndexEntry {
  id: string;
  version: string;
}

export interface ToolVersionEntry {
  version: string;
  note: string;
  date: string;
  source?: "user" | "verifier" | "import";
  implRef?: string;
}

export interface ToolMeta {
  id: string;
  version: string;
  history: ToolVersionEntry[];
  usage_count: number;
  last_updated: string;
  /** "inline:simulator" for v1 of the seeded tools, else relative path to impl file */
  implRef: string;
}

/** Combined view: static registry def + dynamic meta. */
export interface ToolDetail {
  id: string;
  label: string;
  description: string;
  provider: string;
  secretKey?: string;
  version: string;
  usage_count: number;
  last_updated: string;
  history: ToolVersionEntry[];
  implRef: string;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function readJson<T>(p: string): T | null {
  try { return JSON.parse(fs.readFileSync(p, "utf-8")) as T; }
  catch { return null; }
}

function writeJson(p: string, value: unknown) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(value, null, 2) + "\n", "utf-8");
}

function toolDir(id: string) { return path.join(TOOLS_ROOT, id); }
function metaPath(id: string) { return path.join(toolDir(id), "meta.json"); }

function nowIso() { return new Date().toISOString(); }

/** Lazily create meta.json for a tool seeded from toolRegistry. */
function ensureMeta(id: string): ToolMeta | null {
  const exists = readJson<ToolMeta>(metaPath(id));
  if (exists) return exists;

  const def = TOOL_REGISTRY.find((t) => t.id === id);
  if (!def) return null;

  const seed: ToolMeta = {
    id,
    version: "1.0",
    history: [
      { version: "1.0", note: "initial", date: nowIso().slice(0, 10), source: "import", implRef: "inline:simulator" },
    ],
    usage_count: 0,
    last_updated: nowIso(),
    implRef: "inline:simulator",
  };
  writeJson(metaPath(id), seed);
  return seed;
}

function rebuildIndex(): ToolIndexEntry[] {
  const entries: ToolIndexEntry[] = TOOL_REGISTRY.map((def) => {
    const meta = ensureMeta(def.id)!;
    return { id: def.id, version: meta.version };
  });
  writeJson(INDEX_PATH, entries);
  return entries;
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Lightweight index for prompts and the architect. */
export function listToolIndex(): ToolIndexEntry[] {
  const cached = readJson<ToolIndexEntry[]>(INDEX_PATH);
  if (cached && cached.length === TOOL_REGISTRY.length) return cached;
  return rebuildIndex();
}

/** Full detail for every tool — registry def merged with dynamic meta. */
export function listTools(): ToolDetail[] {
  return TOOL_REGISTRY.map((def) => {
    const meta = ensureMeta(def.id)!;
    return {
      id: def.id,
      label: def.label,
      description: def.description,
      provider: def.provider,
      secretKey: def.secretKey,
      version: meta.version,
      usage_count: meta.usage_count,
      last_updated: meta.last_updated,
      history: meta.history,
      implRef: meta.implRef,
    };
  });
}

export function getTool(id: string): ToolDetail | null {
  const def = TOOL_REGISTRY.find((t) => t.id === id);
  if (!def) return null;
  const meta = ensureMeta(id);
  if (!meta) return null;
  return {
    id: def.id,
    label: def.label,
    description: def.description,
    provider: def.provider,
    secretKey: def.secretKey,
    version: meta.version,
    usage_count: meta.usage_count,
    last_updated: meta.last_updated,
    history: meta.history,
    implRef: meta.implRef,
  };
}

export function latestVersion(id: string): string | null {
  return ensureMeta(id)?.version ?? null;
}

/** Bump usage_count by 1 (per tool invocation). Cheap JSON write. */
export function incrementUsage(id: string): void {
  const meta = ensureMeta(id);
  if (!meta) return;
  meta.usage_count += 1;
  meta.last_updated = nowIso();
  writeJson(metaPath(id), meta);
}
