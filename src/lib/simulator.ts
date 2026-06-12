/**
 * Pipeline simulator — walks through nodes with sample data.
 * Preview mode: one LLM call invents a full trace.
 * Live mode: nodes executed one-by-one; search/fetch nodes hit real APIs.
 */

import nodemailer from "nodemailer";
import { promises as fs } from "fs";
import path from "path";
import {
  YoutubeTranscript,
  YoutubeTranscriptDisabledError,
  YoutubeTranscriptNotAvailableError,
  YoutubeTranscriptNotAvailableLanguageError,
  YoutubeTranscriptVideoUnavailableError,
} from "youtube-transcript";
import { createModelClient, AgentMode } from "./modelClient";
import { PipelineNode, PipelineEdge, PlanContract, VerifierResultPayload } from "./types";
import { safeJsonParse } from "./jsonUtils";
import { validateJson, validateMarkdownDoc, validateNonEmpty, ValidationResult } from "./outputValidators";
import { incrementUsage as incrementToolUsage } from "./toolManager";
import { TOOL_REGISTRY } from "./toolRegistry";
import { runOutputVerifier } from "./verifier";
import { appendRun } from "./evalEngine";
import { loadState, saveState, dedupAndMark, derivePipelineId, type RunState } from "./runStateStore";

const KNOWN_TOOL_IDS = new Set(TOOL_REGISTRY.map((t) => t.id));

// Phase classification for tools. The simulator runs read tools BEFORE the
// synthesis LLM (results land in the input context) and write tools AFTER
// (consuming the LLM's produced content). The synthesis prompt has to
// reflect this — otherwise tool-trained models like Gemini 2.5 Pro see
// "you have access to file_write" and helpfully emit a tool_code block
// instead of returning the content via the JSON schema.
const READ_TOOL_IDS = new Set(["web_search", "web_scrape", "pdf_extract", "youtube_transcript", "arxiv_search"]);
const WRITE_TOOL_IDS = new Set(["file_write", "email_send", "notion_write", "google_sheets", "slack_send"]);

// Resolve a per-node model_name against the active runtime provider. The
// architect (and old persisted canvases) can emit names like "gpt-4o" or
// "claude-sonnet-4-20250514" — both fine for codegen but un-runnable here:
// we only have GeminiClient / ClaudeClient / OllamaClient. Passing "gpt-4o"
// to GeminiClient produces `models/gpt-4o:generateContent` → 404.
//
// Policy: only forward model_name if it matches the active provider's family.
// Otherwise drop, warn, and fall back to the provider's default tier.
function resolveNodeModel(raw: string | undefined | null): string | undefined {
  const name = raw?.trim();
  if (!name) return undefined;

  const provider = (process.env.CLOUD_PROVIDER || "gemini").toLowerCase();
  const family = name.toLowerCase();

  const isGemini = family.startsWith("gemini");
  const isClaude = family.startsWith("claude");
  const isOpenAI = /^(gpt-|o[134](?:-|$)|openai)/i.test(family);

  if (provider === "gemini" && isGemini) return name;
  if (provider === "claude" && isClaude) return name;

  if (isOpenAI) {
    console.warn(`[simulator] node specified model_name="${name}" but no OpenAI client is configured — falling back to default ${provider} tier`);
  } else if ((provider === "gemini" && !isGemini) || (provider === "claude" && !isClaude)) {
    console.warn(`[simulator] node specified model_name="${name}" which doesn't match active provider "${provider}" — falling back to default tier`);
  }
  return undefined;
}

export interface SimulationStep {
  nodeId: string;
  nodeLabel: string;
  status: "success" | "warning" | "error";
  input: string;
  output: string;
  sampleData: string;
  durationMs: number;
  toolsCalled?: string[];
}

export interface SimulationResult {
  steps: SimulationStep[];
  summary: string;
}

export type SimulationEvent =
  | { type: "sim_start"; totalNodes: number }
  | { type: "sim_step"; step: SimulationStep; index: number; total: number }
  | { type: "sim_done"; summary: string }
  | { type: "sim_error"; message: string }
  | { type: "verifier_result"; result: VerifierResultPayload };

// ─── Node descriptor ──────────────────────────────────────────────────────────

interface NodeDesc {
  id: string;
  label: string;
  type: string;
  description: string | undefined;
  config: Record<string, string>;
  declaredTools: string[];
  skill?: string;
  critical?: boolean;
}

function buildNodeDescriptions(
  nodes: PipelineNode[],
  configValues: Record<string, string>
): NodeDesc[] {
  return nodes
    .filter((n) => n.nodeType !== "note")
    .map((n) => {
      const config: Record<string, string> = {};
      for (const [k, v] of Object.entries(configValues)) {
        if (k.startsWith(`${n.id}__`) && v) {
          config[k.replace(`${n.id}__`, "")] = v;
        }
      }
      return {
        id: n.id,
        label: n.label,
        type: n.nodeType ?? "agent",
        description: n.description,
        config,
        declaredTools: (n.tools ?? []).map((t) => t.name),
        skill: n.skill,
        critical: n.critical,
      };
    });
}

// Coerce an upstream payload into a list of items for the storage/dedup node.
// JSON array → as-is; JSON object with a common list key → that array; bare
// object → single item; non-JSON text → one opaque item (blob-level dedup).
function coerceItemList(raw: string): unknown[] {
  const text = (raw ?? "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      for (const k of ["items", "papers", "results", "entries", "data", "articles", "list"]) {
        const v = (parsed as Record<string, unknown>)[k];
        if (Array.isArray(v)) return v;
      }
      return [parsed];
    }
  } catch {
    // not JSON — fall through to opaque blob
  }
  return [text];
}

// Detect whether a `produced` payload looks like a node-level error / failure
// signal. Used as a per-step content gate: if a critical node hands its
// successor an error blob, downstream LLM calls will only hallucinate over it
// (final node said "saved at: null" in the wild) — better to halt loudly.
//
// Generous on purpose: matches both JSON `{"status":"error|failed|..."}` and
// `{"error":"..."}` shapes, plus a few synonyms we've seen LLMs emit. The cost
// of a false positive is a halt the user can override; the cost of a miss is
// the silent-hallucination cascade we're trying to kill.
function looksLikeErrorPayload(produced: string): { isError: boolean; reason?: string } {
  if (!produced || produced.trim().length === 0) return { isError: false };
  const trimmed = produced.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { isError: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { isError: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { isError: false };
  const obj = parsed as Record<string, unknown>;
  const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
  if (/^(error|failed|failure|fetch_failed|failed_to_)/.test(status)) {
    return { isError: true, reason: `status="${obj.status}"` };
  }
  if (typeof obj.error === "string" && obj.error.trim().length > 0) {
    return { isError: true, reason: `error="${obj.error.slice(0, 80)}"` };
  }
  return { isError: false };
}

function validateNodeOutput(node: NodeDesc, sampleData: string): ValidationResult {
  if (node.skill === "notion-doc" || node.config.output_format === "markdown") {
    return validateMarkdownDoc(sampleData);
  }
  if (node.config.output_format === "json") {
    return validateJson(sampleData);
  }
  return validateNonEmpty(sampleData);
}

function buildRetryInstruction(node: NodeDesc, reason?: string): string {
  if (node.skill === "notion-doc" || node.config.output_format === "markdown") {
    return `Your previous output failed markdown structure validation (${reason ?? "invalid shape"}). Return ONLY markdown with exactly one # H1 title, at least two ## H2 sections, and bullet lists where useful. No raw JSON.`;
  }
  if (node.config.output_format === "json") {
    return `Your previous output failed JSON validation (${reason ?? "invalid json"}). Return ONLY valid JSON with no markdown fences or commentary.`;
  }
  return `Your previous output was invalid (${reason ?? "empty output"}). Return a non-empty output that follows the requested format.`;
}

// ─── Brave Search ─────────────────────────────────────────────────────────────

interface BraveResult {
  title: string;
  url: string;
  description: string;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function executeBraveSearch(query: string, apiKey: string): Promise<string> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": apiKey,
    },
  });

  if (!res.ok) {
    throw new Error(`Brave Search error ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  const results: BraveResult[] = data.web?.results ?? [];

  if (results.length === 0) return "(no results)";

  return results
    .slice(0, 5)
    .map((r) => `[${r.title}]\n${r.description}\nSource: ${r.url}`)
    .join("\n\n");
}

// ─── arXiv structured paper search ────────────────────────────────────────────
// Hits the public arXiv Atom API and returns a STRUCTURED JSON list of papers
// (title, authors, abstract, arxiv_id, url, published, category, citationCount).
// Generic web_search can't return clean per-paper data or citations — this can,
// which is what makes a research-paper digest (with dedup + ranking) reliable.

interface ArxivPaper {
  arxiv_id: string;
  title: string;
  authors: string[];
  summary: string;
  url: string;
  pdf_url: string;
  published: string;
  primary_category: string;
  citationCount: number | null;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

function cleanXmlText(s: string): string {
  return decodeXmlEntities(s).replace(/\s+/g, " ").trim();
}

// Map common topic words → arXiv category codes for a precise category query.
const ARXIV_CATEGORY_MAP: { re: RegExp; cat: string }[] = [
  { re: /robotic|robot|manipulat|locomotion|humanoid/i, cat: "cs.RO" },
  { re: /computer vision|image recognition|visual|segmentation/i, cat: "cs.CV" },
  { re: /natural language|\bnlp\b|language model|\bllm\b/i, cat: "cs.CL" },
  { re: /machine learning|deep learning|neural network|reinforcement/i, cat: "cs.LG" },
  { re: /artificial intelligence|\bai\b|agents?/i, cat: "cs.AI" },
];

// Turn a node's context into an arXiv search_query. An explicit arxiv_category
// config wins; otherwise map topic keywords to a category (cat:cs.RO); else
// fall back to a free-text query (all:<keywords>).
// Runtime trigger tokens that carry NO topic — a no-input run emits "triggered",
// and casual run inputs ("go"/"run") shouldn't become the arXiv search query.
const RUN_SENTINELS = new Set(["", "triggered", "go", "run", "start", "test", "yes"]);

function deriveArxivQuery(
  node: NodeDesc,
  input: string,
  originalPrompt: string
): { searchQuery: string; label: string } {
  const cfgCat = (node.config.arxiv_category ?? "").trim();
  if (cfgCat) return { searchQuery: `cat:${cfgCat}`, label: cfgCat };
  // Drop meaningless run sentinels so the topic comes from the DESIGN, not the
  // trigger token. The original prompt is the strongest topic signal.
  const realInput = RUN_SENTINELS.has(input.trim().toLowerCase()) ? "" : input.trim();
  const hay = `${node.config.arxiv_query ?? ""} ${realInput} ${node.description ?? ""} ${node.label} ${originalPrompt}`;
  for (const { re, cat } of ARXIV_CATEGORY_MAP) {
    if (re.test(hay)) return { searchQuery: `cat:${cat}`, label: cat };
  }
  const kw = (node.config.arxiv_query?.trim() || realInput || originalPrompt || node.label).trim().slice(0, 120);
  return { searchQuery: `all:${kw}`, label: kw };
}

// Best-effort citation counts via Semantic Scholar's batch endpoint. Returns {}
// on any failure — citations are a nice-to-have, never a blocker. (Note: same-day
// arXiv papers are typically uncited, so counts skew to 0 for fresh submissions.)
async function fetchCitationCounts(ids: string[]): Promise<Record<string, number>> {
  if (ids.length === 0) return {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://api.semanticscholar.org/graph/v1/paper/batch?fields=citationCount", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ids.map((id) => `arXiv:${id}`) }),
      signal: ctrl.signal,
    });
    if (!res.ok) return {};
    const data = (await res.json()) as Array<{ citationCount?: number } | null>;
    if (!Array.isArray(data)) return {};
    const out: Record<string, number> = {};
    data.forEach((p, i) => {
      if (p && typeof p.citationCount === "number") out[ids[i]] = p.citationCount;
    });
    return out;
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// arXiv's API is flaky — it returns 503/timeouts under load. Retry transient
// failures with backoff and a hard timeout so one blip doesn't fail the run.
async function fetchArxivXml(url: string, attempts = 3): Promise<string> {
  let lastErr = "";
  for (let i = 0; i < attempts; i++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "pipeline-architect/1.0 (digest)" },
          signal: ctrl.signal,
        });
        if (res.ok) return await res.text();
        lastErr = `arXiv API ${res.status}`;
        // 4xx (other than 429) are not worth retrying.
        if (res.status < 500 && res.status !== 429) throw new Error(lastErr);
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw new Error(`arXiv fetch failed after ${attempts} attempts: ${lastErr}`);
}

async function executeArxivSearch(
  searchQuery: string,
  maxResults: number,
  enrichCitations: boolean,
  sortBy: "submittedDate" | "relevance" = "submittedDate"
): Promise<string> {
  // "relevance" surfaces established (often well-cited) papers — better for a
  // "top / most-cited" request; "submittedDate" gives the latest preprints. When
  // citations are wanted we fetch a larger pool so the citation sort has depth.
  const fetchCount = enrichCitations ? Math.min(Math.max(maxResults * 3, maxResults), 60) : maxResults;
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(
    searchQuery
  )}&start=0&max_results=${fetchCount}&sortBy=${sortBy}&sortOrder=descending`;
  const xml = await fetchArxivXml(url);

  const entries = xml.split("<entry>").slice(1);
  const papers: ArxivPaper[] = entries
    .map((chunk): ArxivPaper => {
      const body = chunk.split("</entry>")[0];
      const get = (re: RegExp) => body.match(re)?.[1]?.trim() ?? "";
      const idRaw = get(/<id>([\s\S]*?)<\/id>/);
      const arxiv_id = idRaw.match(/abs\/([^v\s<]+)/)?.[1] ?? idRaw;
      const authors = Array.from(body.matchAll(/<name>([\s\S]*?)<\/name>/g)).map((m) => cleanXmlText(m[1]));
      const pdf = body.match(/<link[^>]+title="pdf"[^>]+href="([^"]+)"/)?.[1] ?? idRaw.replace("/abs/", "/pdf/");
      return {
        arxiv_id,
        title: cleanXmlText(get(/<title>([\s\S]*?)<\/title>/)),
        authors,
        summary: cleanXmlText(get(/<summary>([\s\S]*?)<\/summary>/)).slice(0, 1200),
        url: idRaw,
        pdf_url: pdf,
        published: get(/<published>([\s\S]*?)<\/published>/),
        primary_category: body.match(/<arxiv:primary_category[^>]+term="([^"]+)"/)?.[1] ?? "",
        citationCount: null,
      };
    })
    .filter((p) => p.title);

  if (papers.length === 0) return "[]";

  if (enrichCitations) {
    const counts = await fetchCitationCounts(papers.map((p) => p.arxiv_id));
    for (const p of papers) if (p.arxiv_id in counts) p.citationCount = counts[p.arxiv_id];
    // Sort by citations (desc) and trim back to the requested count — this is what
    // makes "sort by citations / most cited" actually happen.
    papers.sort((a, b) => (b.citationCount ?? 0) - (a.citationCount ?? 0));
    return JSON.stringify(papers.slice(0, maxResults));
  }

  return JSON.stringify(papers);
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractFirstUrl(text: string, preferPdf = false): string | null {
  const urls = (text.match(/https?:\/\/[^\s<>"'`]+/g) ?? [])
    .map((u) => u.replace(/[),.;!?]+$/, ""));
  if (urls.length === 0) return null;
  if (preferPdf) {
    const pdfUrl = urls.find((u) => /\.pdf($|\?)/i.test(u));
    if (pdfUrl) return pdfUrl;
  }
  return urls[0];
}

function extractAllUrls(text: string): string[] {
  const urls = (text.match(/https?:\/\/[^\s<>"'`]+/g) ?? [])
    .map((u) => u.replace(/[),.;!?]+$/, ""));
  return Array.from(new Set(urls));
}

function extractYouTubeId(url: string): string | null {
  const m = url.match(/(?:youtu\.be\/|v=|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{6,})/);
  return m ? m[1] : null;
}

// Rank URLs harvested from search results by primary-source likelihood.
// Boost: article/blog/transcript shaped paths and platforms.
// Penalty: generic transcript-tool aggregators (the noise we saw burning runs),
//          and URLs we've already tried in this session.
function primarySourceScore(url: string, alreadyTried: Set<string>): number {
  const u = url.toLowerCase();
  let score = 0;
  if (/\b(transcript|article|post|essay)\b/.test(u)) score += 3;
  if (/(substack|medium|ghost|wordpress|dwarkesh)\./.test(u)) score += 2;
  if (/\/p\/|\/posts?\/|\/articles?\//.test(u)) score += 2;
  if (/(youtube\.com\/watch|youtu\.be\/)/.test(u)) score -= 1;
  if (alreadyTried.has(url)) score -= 5;
  return score;
}

function extractPdfAttachmentSnippet(text: string): string | null {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = normalized.match(
    /Runtime attachments:[\s\S]*?-\s+([^\n]*\.pdf[^\n]*)[\s\S]*?Content snippet:\s*([\s\S]*?)(?:\n\s*-\s+|\n{2,}|$)/i
  );
  if (!match) return null;
  const snippet = match[2]?.trim() ?? "";
  return snippet || null;
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractTitleFromHtml(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return null;
  const decoded = decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim();
  return decoded || null;
}

// Strip platform brand suffixes (" - YouTube", " | Medium", etc.) so the title
// works as a search query without biasing Brave toward returning more of the
// same chrome page we just rejected.
function cleanTitleForSearch(t: string): string {
  return t
    .replace(/\s+/g, " ")
    .replace(/\s*[-—|·]\s*(YouTube|Vimeo|Medium|Substack)\s*$/i, "")
    .trim();
}

// Fetch-character caps. Default is the historical 5KB — fine for one-shot
// lookups and fact-checks where a few sentences is enough. The exploratory cap
// is much larger because the whole point of the exploratory_fetch skill is to
// deliver substantial primary content downstream (transcripts, article bodies,
// papers). Cap is applied AFTER main-content extraction so chrome doesn't eat
// the budget.
const MAX_FETCH_CHARS_DEFAULT = 5000;
// 50KB caps ~70 min of speech, which truncates 2-hour-plus YouTube transcripts
// mid-content. 200KB covers ~4-5 hours of speech and is ~50K tokens — fine for
// modern long-context models.
const MAX_FETCH_CHARS_EXPLORATORY = 200000;

// Pull the main content out of an HTML page before stripping tags. Prefers
// semantic containers (<article>, <main>) so navigation, headers, footers,
// and sponsor blurbs don't eat the cap. Falls back to whole-page text when
// no container is found or the container is suspiciously short.
function extractMainContent(html: string): string {
  for (const tag of ["article", "main"] as const) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i");
    const match = html.match(re);
    if (match) {
      const text = htmlToText(match[1]);
      if (text.length > 1000) return text;
    }
  }
  return htmlToText(html);
}

interface ScrapedPage {
  url: string;
  title: string | null;
  text: string;
}

interface ScrapeOptions {
  maxChars?: number;
}

async function scrapePage(url: string, opts: ScrapeOptions = {}): Promise<ScrapedPage> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; HimalayaPipelineBot/1.0)",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) {
    throw new Error(`Web scrape error ${res.status}: ${res.statusText}`);
  }
  const html = await res.text();
  const maxChars = opts.maxChars ?? MAX_FETCH_CHARS_DEFAULT;
  return {
    url,
    title: extractTitleFromHtml(html),
    text: extractMainContent(html).slice(0, maxChars),
  };
}

async function executeWebScrape(url: string): Promise<string> {
  const page = await scrapePage(url);
  return `URL: ${page.url}\n${page.text || "(page had no readable text content)"}`;
}

// ─── YouTube transcript tool ────────────────────────────────────────────────
//
// YouTube watch pages don't serve caption text in their HTML — the transcript
// lives behind signed timedtext URLs that anonymous scrapes can no longer
// access. This wrapper goes through the `youtube-transcript` package (which
// drives YouTube's InnerTube API with a working client context) and adds a
// metadata pass against the watch page so downstream nodes get title, channel,
// duration alongside the text.
//
// Output is bucketed into 30-second paragraphs each prefixed with [mm:ss], so a
// blog-post node can cite specific moments without the caller having to parse
// segment offsets.

interface YoutubeTranscriptResult {
  status: "success" | "no_transcript" | "invalid_url" | "fetch_failed";
  content: string;
  metadata: {
    video_id: string;
    title: string;
    channel: string;
    duration_seconds: number;
    caption_kind: "manual" | "auto" | null;
    lang: string;
  };
  source_url: string;
  error?: string;
}

function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

async function fetchVideoMetadata(videoId: string): Promise<{
  title: string;
  channel: string;
  duration_seconds: number;
  caption_kind: "manual" | "auto" | null;
  lang: string;
}> {
  const empty = { title: "", channel: "", duration_seconds: 0, caption_kind: null as "manual" | "auto" | null, lang: "en" };
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return empty;
    const html = await res.text();
    const m = html.match(/ytInitialPlayerResponse\s*=\s*(\{[\s\S]+?\})\s*;/);
    if (!m) return empty;
    const json = JSON.parse(m[1]) as {
      videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
      captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Array<{ languageCode?: string; kind?: string }> } };
    };
    const tracks = json.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const preferred = tracks.find((t) => t.languageCode === "en" && t.kind !== "asr")
      ?? tracks.find((t) => t.languageCode === "en")
      ?? tracks[0];
    return {
      title: json.videoDetails?.title ?? "",
      channel: json.videoDetails?.author ?? "",
      duration_seconds: parseInt(json.videoDetails?.lengthSeconds ?? "0", 10) || 0,
      caption_kind: preferred ? (preferred.kind === "asr" ? "auto" : "manual") : null,
      lang: preferred?.languageCode ?? "en",
    };
  } catch {
    return empty;
  }
}

async function youtubeTranscript(
  url: string,
  opts: { lang?: string } = {}
): Promise<YoutubeTranscriptResult> {
  const videoId = extractYouTubeId(url);
  if (!videoId) {
    return {
      status: "invalid_url",
      content: "",
      metadata: { video_id: "", title: "", channel: "", duration_seconds: 0, caption_kind: null, lang: opts.lang ?? "en" },
      source_url: url,
    };
  }
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const lang = opts.lang ?? "en";

  const [metaResult, transcriptResult] = await Promise.allSettled([
    fetchVideoMetadata(videoId),
    YoutubeTranscript.fetchTranscript(videoId, { lang }),
  ]);

  const meta = metaResult.status === "fulfilled"
    ? metaResult.value
    : { title: "", channel: "", duration_seconds: 0, caption_kind: null as "manual" | "auto" | null, lang };

  if (transcriptResult.status === "rejected") {
    const err = transcriptResult.reason;
    const noTranscript =
      err instanceof YoutubeTranscriptDisabledError ||
      err instanceof YoutubeTranscriptNotAvailableError ||
      err instanceof YoutubeTranscriptNotAvailableLanguageError;
    const unavailable = err instanceof YoutubeTranscriptVideoUnavailableError;
    return {
      status: noTranscript ? "no_transcript" : "fetch_failed",
      content: "",
      metadata: { video_id: videoId, ...meta },
      source_url: canonicalUrl,
      error: (unavailable ? "video_unavailable: " : "") + (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)),
    };
  }

  const segments = transcriptResult.value;
  if (!segments || segments.length === 0) {
    return {
      status: "no_transcript",
      content: "",
      metadata: { video_id: videoId, ...meta },
      source_url: canonicalUrl,
    };
  }

  // Bucket segments into 30s paragraphs; each paragraph prefixed with [mm:ss].
  const BUCKET_MS = 30_000;
  const buckets = new Map<number, string[]>();
  for (const seg of segments) {
    const bucketStart = Math.floor(seg.offset / BUCKET_MS) * BUCKET_MS;
    const arr = buckets.get(bucketStart) ?? [];
    arr.push(decodeHtmlEntities(seg.text));
    buckets.set(bucketStart, arr);
  }
  const body = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ms, texts]) => `[${formatTimestamp(ms)}] ${texts.join(" ").replace(/\s+/g, " ").trim()}`)
    .join("\n\n");

  const headerLines = [
    meta.title || `YouTube video ${videoId}`,
    meta.channel ? `Channel: ${meta.channel}` : null,
    meta.duration_seconds ? `Duration: ${formatTimestamp(meta.duration_seconds * 1000)}` : null,
    meta.caption_kind ? `Captions: ${meta.caption_kind}` : null,
    canonicalUrl,
  ].filter(Boolean).join("\n");

  return {
    status: "success",
    content: `${headerLines}\n\n${body}`,
    metadata: { video_id: videoId, ...meta },
    source_url: canonicalUrl,
  };
}

function isYouTubeUrl(url: string): boolean {
  return /(?:youtube\.com\/(?:watch|shorts)|youtu\.be\/)/.test(url);
}

// ─── Exploratory fetch loop (skill-driven, multi-step retrieval) ─────────────
//
// When a node carries skill="exploratory_fetch", the simulator runs this loop
// instead of firing web_search / web_scrape once each. It implements the
// priority order from skills/exploratory_fetch/1.0.md literally:
//
//   1. Direct fetch on URLs found in the input.
//   2. If blocked or chrome, search-then-fetch — derive a tight query, rank
//      result URLs by primary-source likelihood, fetch top candidates.
//   3. Stop on first content the classifier accepts, or when budget exhausted.
//
// Returns the structured JSON shape declared in the skill body; downstream
// nodes consume that. The verifier sees the full path in toolsCalled.

interface RetrievalStep {
  step: "direct_fetch" | "search" | "fetch_linked";
  url?: string;
  query?: string;
  outcome: "success" | "blocked" | "chrome" | "failed" | "no_results";
  reason?: string;
}

interface ExploratoryFetchPayload {
  status: "success" | "fetch_failed";
  content: string;
  source_url: string;
  retrieval_path: RetrievalStep[];
  tried: string[];
  tool_calls_used: number;
}

type LiveClient = ReturnType<typeof createModelClient>;

// Cheap LLM call that decides whether a fetched page is the actual content
// the user wants, or chrome/marketing/blocked-page text. This is what makes
// the loop different from "fire once and hope" — it's the gate that escalates
// from direct fetch to search-then-fetch.
async function classifyFetchedContent(
  client: LiveClient,
  directive: string,
  url: string,
  content: string
): Promise<{ real: boolean; reason: string }> {
  if (!content || content.length < 200) return { real: false, reason: "too_short" };
  const system = `You judge whether a fetched web page contains the ACTUAL content the user asked for, or just chrome/nav/blocked-page text. Be strict — marketing pages about tools that PROVIDE the content are NOT the content. Return JSON only.`;
  const prompt = `Directive: "${directive}"
URL: ${url}
Content preview (first 2000 chars):
${content.slice(0, 2000)}

Does this page contain the actual primary content (the transcript itself, the article body, the source data), or is it navigation/footer/error/marketing-about-a-tool chrome? Return JSON: {"real": true|false, "reason": "short snake_case phrase like transcript_present, youtube_chrome_only, tool_marketing_page, blocked_403, article_body_present"}`;
  try {
    const text = await client.complete({ system, prompt, jsonMode: true });
    const parsed = safeJsonParse<{ real?: boolean; reason?: string }>(text);
    return {
      real: !!parsed.real,
      reason: typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : parsed.real ? "looks_like_content" : "looks_like_chrome",
    };
  } catch {
    return { real: content.length > 1500, reason: "fallback_length_check" };
  }
}

async function deriveExploratoryQuery(
  client: LiveClient,
  directive: string,
  input: string,
  inputUrls: string[],
  chromeTitle: string | null
): Promise<string> {
  // Best signal: the canonical page title we already pulled from the chrome
  // fetch. Search for that — the primary-source ranker will demote the
  // original page and surface blog posts / transcripts / discussion pages
  // that talk about the same content.
  if (chromeTitle) {
    const cleaned = cleanTitleForSearch(chromeTitle);
    if (cleaned.length >= 8) {
      const wantsTranscript = /transcript/i.test(directive);
      return wantsTranscript && !/transcript/i.test(cleaned)
        ? `${cleaned} transcript`
        : cleaned;
    }
  }

  // No usable title — ask the model for a tight query off the directive +
  // input + a video-id hint when applicable. Avoid quoting the video id
  // (Brave returns 0 results for quoted opaque IDs in practice).
  const ytId = inputUrls.map(extractYouTubeId).find((id): id is string => !!id);
  try {
    const text = await client.complete({
      system: "Rewrite a content-retrieval directive into a tight web search query (max 12 words). Use natural keywords. Do not wrap the whole query in quotes. Return JSON only.",
      prompt: `Directive: "${directive}"
Input: "${input.slice(0, 300)}"${ytId ? `\nYouTube video id (use as a hint, do not quote): ${ytId}` : ""}
Return JSON: {"query":"tight search query"}`,
      jsonMode: true,
    });
    const parsed = safeJsonParse<{ query?: string }>(text);
    return parsed.query?.trim() || directive.slice(0, 100);
  } catch {
    return directive.slice(0, 100);
  }
}

async function runExploratoryFetch(args: {
  node: NodeDesc;
  input: string;
  client: LiveClient;
  secrets: Record<string, string>;
  budget: number;
  enabledTools: Record<string, boolean>;
}): Promise<{ payload: ExploratoryFetchPayload; toolsCalled: string[] }> {
  const { node, input, client, secrets, budget, enabledTools } = args;
  const directive = node.config.instruction?.trim() || node.description?.trim() || node.label;
  const inputUrls = extractAllUrls(input);
  const seen = new Set<string>();
  const path: RetrievalStep[] = [];
  const tried: string[] = [];
  const toolsCalled: string[] = [];
  const braveKey = secrets["BRAVE_API_KEY"] ?? "";
  let calls = 0;
  let bestContent = "";
  let bestUrl = "";
  // The most recent page title we pulled from a chrome/blocked fetch. This is
  // the high-leverage signal: when a YouTube page rejects our scrape we still
  // see "What rebuilding AlphaGo teaches us... - Eric Jang - YouTube" in the
  // chrome text. Feeding that title to Brave surfaces the actual primary
  // sources (blog post, podcast transcript, discussion threads) that link to
  // the same content — no special-case for any specific platform required.
  let chromeTitle: string | null = null;

  async function tryFetch(url: string, step: RetrievalStep["step"]): Promise<boolean> {
    if (calls >= budget) return false;
    if (seen.has(url)) return false;
    if (enabledTools.web_scrape === false) return false;
    seen.add(url);
    calls += 1;
    if (!tried.includes(step)) tried.push(step);

    // YouTube URLs route through the dedicated transcript tool — the watch
    // page itself doesn't carry transcript text, so scraping it would always
    // bounce off the chrome-check. On no_transcript (captions disabled), we
    // fall through to the existing search-and-rank chain rather than failing
    // the run; the chromeTitle pass downstream can still find a blog mirror.
    if (isYouTubeUrl(url) && enabledTools.youtube_transcript !== false) {
      const yt = await youtubeTranscript(url);
      toolsCalled.push("youtube_transcript");
      if (yt.status === "success") {
        path.push({ step, url, outcome: "success", reason: `transcript_${yt.metadata.caption_kind ?? "fetched"}` });
        bestContent = yt.content.slice(0, MAX_FETCH_CHARS_EXPLORATORY);
        bestUrl = yt.source_url;
        if (yt.metadata.title && !chromeTitle) chromeTitle = yt.metadata.title;
        return true;
      }
      path.push({
        step,
        url,
        outcome: yt.status === "no_transcript" ? "chrome" : "failed",
        reason: yt.error ? `${yt.status}:${yt.error.slice(0, 80)}` : yt.status,
      });
      if (yt.metadata.title && !chromeTitle) chromeTitle = yt.metadata.title;
      return false;
    }

    try {
      const page = await scrapePage(url, { maxChars: MAX_FETCH_CHARS_EXPLORATORY });
      toolsCalled.push("web_scrape", "fetch");
      const judgement = await classifyFetchedContent(client, directive, url, page.text);
      if (judgement.real) {
        path.push({ step, url, outcome: "success", reason: judgement.reason });
        bestContent = page.text;
        bestUrl = url;
        return true;
      }
      const blocked = /block|403|denied|forbidden|captcha/i.test(judgement.reason);
      path.push({
        step,
        url,
        outcome: blocked ? "blocked" : "chrome",
        reason: page.title ? `${judgement.reason} | title="${page.title.slice(0, 80)}"` : judgement.reason,
      });
      // Capture the page title for the next search step — even a fully-chrome
      // page typically has the canonical title in <title>.
      if (page.title && !chromeTitle) chromeTitle = page.title;
      if (page.text.length > bestContent.length) {
        bestContent = page.text;
        bestUrl = url;
      }
      return false;
    } catch (err) {
      path.push({ step, url, outcome: "failed", reason: err instanceof Error ? err.message.slice(0, 80) : "fetch_error" });
      return false;
    }
  }

  // Step 1 — direct fetch on URLs found in the input.
  for (const url of inputUrls) {
    if (calls >= budget) break;
    if (await tryFetch(url, "direct_fetch")) return finalize("success");
  }

  // Step 2 — search-then-fetch. Reserve at least 1 call for the search itself.
  if (calls < budget && braveKey && enabledTools.web_search !== false) {
    const query = await deriveExploratoryQuery(client, directive, input, inputUrls, chromeTitle);
    calls += 1;
    if (!tried.includes("search")) tried.push("search");
    try {
      const raw = await executeBraveSearch(query, braveKey);
      toolsCalled.push("web_search", "brave_api");
      const harvested = extractAllUrls(raw);
      const ranked = harvested
        .filter((u) => !seen.has(u))
        .sort((a, b) => primarySourceScore(b, seen) - primarySourceScore(a, seen));
      path.push({
        step: "search",
        query,
        outcome: harvested.length ? "success" : "no_results",
        reason: `harvested ${harvested.length} urls, ${ranked.length} candidates${chromeTitle ? " | from chrome title" : ""}`,
      });

      // Step 3 — try the top-ranked candidates within remaining budget.
      for (const url of ranked.slice(0, 3)) {
        if (calls >= budget) break;
        if (await tryFetch(url, "fetch_linked")) return finalize("success");
      }
    } catch (err) {
      path.push({
        step: "search",
        query,
        outcome: "failed",
        reason: err instanceof Error ? err.message.slice(0, 80) : "search_error",
      });
    }
  } else if (calls < budget && !braveKey) {
    path.push({ step: "search", outcome: "failed", reason: "BRAVE_API_KEY not set" });
  }

  // Best-effort fallback: if we never passed the classifier but did fetch a
  // substantial page, return it as success. The classifier may have been
  // overstrict; the downstream synthesizer can decide what to do with the text.
  const usableFallback = bestContent.length > 1500;
  return finalize(usableFallback ? "success" : "fetch_failed");

  function finalize(status: "success" | "fetch_failed"): { payload: ExploratoryFetchPayload; toolsCalled: string[] } {
    return {
      payload: {
        status,
        content: bestContent,
        source_url: bestUrl,
        retrieval_path: path,
        tried,
        tool_calls_used: calls,
      },
      toolsCalled,
    };
  }
}

async function executePdfExtract(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; HimalayaPipelineBot/1.0)",
      Accept: "application/pdf,*/*",
    },
  });
  if (!res.ok) {
    throw new Error(`PDF fetch error ${res.status}: ${res.statusText}`);
  }
  const buffer = await res.arrayBuffer();
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;
  const maxPages = Math.min(pdf.numPages, 5);
  const chunks: string[] = [];
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();
    const line = content.items
      .map((item: unknown) => (item && typeof item === "object" && "str" in item ? String((item as { str: string }).str) : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (line) chunks.push(line);
  }
  const merged = chunks.join("\n").slice(0, 8000);
  return `PDF: ${url}\n${merged || "(no extractable text found)"}`;
}

// ─── Tool detection (declared-tools only) ────────────────────────────────────
//
// Tools only fire if explicitly declared in the node's tools[] array.
// No more regex guessing from labels/descriptions.

function nodeHasTool(node: NodeDesc, toolName: string): boolean {
  return node.declaredTools.includes(toolName);
}

function nodeNeedsWebSearch(node: NodeDesc): boolean {
  return nodeHasTool(node, "web_search");
}

function nodeNeedsWebScrape(node: NodeDesc): boolean {
  return nodeHasTool(node, "web_scrape");
}

function nodeNeedsPdfExtract(node: NodeDesc): boolean {
  return nodeHasTool(node, "pdf_extract");
}

function nodeNeedsArxivSearch(node: NodeDesc): boolean {
  return nodeHasTool(node, "arxiv_search");
}

function nodeNeedsEmailSend(node: NodeDesc): boolean {
  return nodeHasTool(node, "email_send");
}

function nodeNeedsNotionWrite(node: NodeDesc): boolean {
  return nodeHasTool(node, "notion_write");
}

function nodeNeedsGoogleSheets(node: NodeDesc): boolean {
  return nodeHasTool(node, "google_sheets");
}

function nodeNeedsSlackSend(node: NodeDesc): boolean {
  return nodeHasTool(node, "slack_send");
}

function nodeNeedsFileWrite(node: NodeDesc): boolean {
  return nodeHasTool(node, "file_write");
}

async function executeEmailSend(
  to: string,
  subject: string,
  html: string,
  gmailUser: string,
  gmailAppPassword: string,
): Promise<string> {
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: gmailUser, pass: gmailAppPassword },
  });
  const info = await transporter.sendMail({
    from: gmailUser,
    to,
    subject,
    html,
  });
  return `Email sent to ${to} — message ID: ${info.messageId}`;
}

async function executeNotionWrite(content: string, token: string, databaseId: string): Promise<string> {
  const { Client } = await import("@notionhq/client");
  const notion = new Client({ auth: token });
  const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || "Pipeline Output";
  const body = content.slice(0, 1800);
  const page = await notion.pages.create({
    parent: { database_id: databaseId },
    properties: {
      Name: {
        title: [{ text: { content: title } }],
      },
    },
    children: [
      {
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: [{ type: "text", text: { content: body || "(empty output)" } }],
        },
      },
    ],
  });
  const pageUrl = "url" in page && typeof page.url === "string" ? page.url : "(url unavailable)";
  return `Notion page created: ${pageUrl}`;
}

async function executeGoogleSheetsAppend(
  content: string,
  serviceAccountJson: string,
  sheetId: string
): Promise<string> {
  const { google } = await import("googleapis");
  const creds = JSON.parse(serviceAccountJson) as {
    client_email: string;
    private_key: string;
  };
  const auth = new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  const preview = content.replace(/\s+/g, " ").trim().slice(0, 600);
  const now = new Date().toISOString();
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: "Sheet1!A1",
    valueInputOption: "RAW",
    requestBody: {
      values: [[now, preview]],
    },
  });
  return `Google Sheets append success (${sheetId})`;
}

async function executeSlackSend(content: string, token: string, channelId: string): Promise<string> {
  const { WebClient } = await import("@slack/web-api");
  const client = new WebClient(token);
  const text = content.slice(0, 3000) || "(empty output)";
  const res = await client.chat.postMessage({
    channel: channelId,
    text,
  });
  return `Slack message sent (${res.ts ?? "ok"})`;
}

async function executeFileWrite(node: NodeDesc, content: string): Promise<string> {
  const artifactDir = path.join(process.cwd(), "artifacts");
  await fs.mkdir(artifactDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext =
    node.config.output_format === "json"
      ? "json"
      : node.config.output_format === "markdown"
        ? "md"
        : "txt";
  const filename = `${node.id}-${stamp}.${ext}`;
  const fullPath = path.join(artifactDir, filename);
  await fs.writeFile(fullPath, content || "", "utf-8");
  return `File written: ${path.relative(process.cwd(), fullPath)}`;
}

function deriveSearchQuery(node: NodeDesc, input: string): string {
  const trimmed = input.trim();
  if (trimmed && trimmed.length < 200) return trimmed;
  const descClause = (node.description ?? "").split(/[.,;]/)[0].trim();
  return descClause || node.label;
}

// ─── Format-aware sampleData instruction ─────────────────────────────────────

function sampleDataInstruction(outputFormat: string): string {
  if (outputFormat === "json") {
    return "full JSON output matching the expected schema — do not truncate";
  }
  if (outputFormat === "markdown") {
    return "full Markdown output using headers, lists, tables etc. as appropriate — do not truncate";
  }
  // text or unset
  return "full output — include ALL items/days/entries/results the node would produce. Never truncate";
}

// ─── Live mode: node-by-node real execution ───────────────────────────────────

async function simulateLive(
  funcNodes: NodeDesc[],
  configValues: Record<string, string>,
  originalPrompt: string,
  emit: (event: SimulationEvent) => void,
  mode: AgentMode | undefined,
  secrets: Record<string, string>,
  userInput: string,
  enabledTools: Record<string, boolean>,
  pipelineId: string,
  source?: string
) {
  const client = createModelClient(mode);
  emit({ type: "sim_start", totalNodes: funcNodes.length });

  // Interactive (test) runs halt at the FIRST errored step so later steps don't
  // run on broken data and the user can inspect/fix the break. Scheduled runs
  // keep the production behaviour (only `critical` nodes halt).
  const haltOnAnyError = source !== "scheduled";

  // Cross-run state (dedup memory + set_state kv). Loaded once; storage/set_state
  // nodes mutate it and persist immediately so a later failure can't make the
  // pipeline forget — and re-resend — what it already processed.
  const runState: RunState = await loadState(pipelineId);

  // Live, per-pipeline custom instructions. Read fresh each run (no re-architect
  // needed) and injected into every agent node's system prompt so the user can
  // steer tone/interests/constraints across the whole pipeline in one place.
  const customInstructions = (configValues["__custom_instructions"] ?? "").trim();

  let previousOutput = userInput;

  for (let i = 0; i < funcNodes.length; i++) {
    const node = funcNodes[i];
    const t0 = Date.now();

    // Read per-node budget. Used both to inform the LLM (in the system prompt)
    // and as a defensive cap on tool invocations. Today each declared tool fires
    // at most once per node, so this rarely trips — but it's the right place to
    // enforce when agent-internal looping lands.
    const maxToolCallsRaw = node.config["max_tool_calls"];
    const maxToolCalls = maxToolCallsRaw ? parseInt(maxToolCallsRaw, 10) : null;
    const budgetCap = maxToolCalls && maxToolCalls > 0 ? maxToolCalls : null;

    let searchResults: string | null = null;
    let scrapedPage: string | null = null;
    let extractedPdf: string | null = null;
    let arxivResults: string | null = null;
    let exploratoryPayload: ExploratoryFetchPayload | null = null;
    let hasToolWarning = false;
    let hardStopReason: string | null = null;
    const toolsCalled: string[] = [];

    // ── Skill-driven exploratory fetch loop ──────────────────────────────
    // When a node carries the exploratory_fetch skill AND declares either of
    // the retrieval tools, run the multi-step loop in place of the legacy
    // fire-each-tool-once path below. Other skills (and nodes with no skill)
    // keep the original behaviour — cheap lookups stay cheap.
    const isExploratoryFetchNode =
      node.skill === "exploratory_fetch" &&
      (nodeNeedsWebSearch(node) || nodeNeedsWebScrape(node));

    if (isExploratoryFetchNode) {
      const exploratoryBudget = budgetCap && budgetCap > 0 ? budgetCap : 6;
      const r = await runExploratoryFetch({
        node,
        input: `${previousOutput}\n${userInput}`,
        client,
        secrets,
        budget: exploratoryBudget,
        enabledTools,
      });
      exploratoryPayload = r.payload;
      toolsCalled.push(...r.toolsCalled);
      if (r.payload.status !== "success") {
        hasToolWarning = true;
        // The skill body requires critical=true on exploratory_fetch nodes:
        // no content, no pipeline. Halt so downstream nodes don't hallucinate
        // a synthesis over an empty/failed fetch.
        hardStopReason = `Exploratory fetch failed after ${r.payload.tool_calls_used} call(s). Tried: ${r.payload.tried.join(", ") || "none"}.`;
      }
    }

    // ── Real web search ───────────────────────────────────────────────────
    if (!isExploratoryFetchNode && nodeNeedsWebSearch(node) && enabledTools.web_search !== false) {
      const braveKey = secrets["BRAVE_API_KEY"] ?? "";
      if (braveKey) {
        const query = deriveSearchQuery(node, previousOutput || userInput);
        try {
          searchResults = await executeBraveSearch(query, braveKey);
          toolsCalled.push("web_search", "brave_api");
        } catch (err) {
          searchResults = `(search failed: ${err instanceof Error ? err.message : String(err)})`;
          toolsCalled.push("web_search");
        }
      } else {
        searchResults = "(BRAVE_API_KEY not set — add it in Secrets to enable real search)";
        toolsCalled.push("web_search");
        hasToolWarning = true;
      }
    }

    // ── Real web scrape ───────────────────────────────────────────────────
    if (!isExploratoryFetchNode && nodeNeedsWebScrape(node) && enabledTools.web_scrape !== false) {
      const url = extractFirstUrl(`${previousOutput}\n${userInput}`);
      if (!url) {
        scrapedPage = "(web_scrape enabled but no URL found in runtime input)";
        toolsCalled.push("web_scrape");
        hasToolWarning = true;
      } else {
        try {
          scrapedPage = await executeWebScrape(url);
          toolsCalled.push("web_scrape", "fetch");
        } catch (err) {
          scrapedPage = `(web scrape failed: ${err instanceof Error ? err.message : String(err)})`;
          toolsCalled.push("web_scrape");
          hasToolWarning = true;
        }
      }
    }

    // ── arXiv structured paper search ─────────────────────────────────────
    if (nodeNeedsArxivSearch(node) && enabledTools.arxiv_search !== false) {
      const { searchQuery, label } = deriveArxivQuery(node, previousOutput || userInput, originalPrompt);
      const maxResults = Math.min(Math.max(parseInt(node.config.max_results ?? "", 10) || 15, 1), 50);
      const enrich = node.config.enrich_citations === "true";
      const sortBy = node.config.arxiv_sort === "relevance" ? "relevance" : "submittedDate";
      try {
        const json = await executeArxivSearch(searchQuery, maxResults, enrich, sortBy);
        toolsCalled.push("arxiv_search", "arxiv_api");
        if (json === "[]") {
          // No papers → halt rather than let a downstream node fabricate a
          // placeholder digest and "send" it. (This is the failure we saw.)
          hasToolWarning = true;
          hardStopReason = `arXiv returned no papers for query "${searchQuery}" — nothing to digest.`;
          arxivResults = `(arxiv_search returned no papers for "${label}")`;
        } else {
          arxivResults = json;
        }
      } catch (err) {
        arxivResults = `(arxiv_search failed: ${err instanceof Error ? err.message : String(err)})`;
        toolsCalled.push("arxiv_search");
        hasToolWarning = true;
      }
    }

    // ── Real PDF extraction ───────────────────────────────────────────────
    if (nodeNeedsPdfExtract(node) && enabledTools.pdf_extract !== false) {
      const pdfUrl = extractFirstUrl(`${previousOutput}\n${userInput}`, true);
      const attachmentSnippet = extractPdfAttachmentSnippet(`${previousOutput}\n${userInput}`);
      if (!pdfUrl) {
        if (attachmentSnippet) {
          extractedPdf = `PDF attachment text:\n${attachmentSnippet}`;
          toolsCalled.push("pdf_extract", "attachment_text");
        } else {
          extractedPdf = "(pdf_extract failed: no PDF URL or PDF attachment text found in runtime input)";
          toolsCalled.push("pdf_extract");
          hasToolWarning = true;
          hardStopReason = "Missing PDF source. Attach a PDF (or provide a PDF URL) and rerun.";
        }
      } else {
        try {
          extractedPdf = await executePdfExtract(pdfUrl);
          toolsCalled.push("pdf_extract", "pdfjs");
        } catch (err) {
          extractedPdf = `(pdf extraction failed: ${err instanceof Error ? err.message : String(err)})`;
          toolsCalled.push("pdf_extract");
          hasToolWarning = true;
          hardStopReason = "Could not extract text from the provided PDF URL.";
        }
      }
    }

    // ── Phase 2: decide produced content ──────────────────────────────────
    //
    // First principles. Sources produce content; sinks consume it. Each node:
    //
    //   - input nodes pass userInput through verbatim
    //   - exploratory_fetch returns its structured JSON payload
    //   - other nodes: if the node has an `instruction`, run the LLM (it
    //     synthesises using previousOutput + any read-tool outputs as context).
    //     If there's no instruction but a read tool returned data, pass that
    //     through. Otherwise (no instruction, no read data, no exploratory)
    //     fall back to the LLM with a "warning" status hint.
    //
    // Critically: write tools (file_write, email_send, notion_write,
    // google_sheets, slack_send) fire in Phase 3 AFTER `produced` is known,
    // so a single node that does "synthesise + save" actually writes the
    // synthesised content — not the raw upstream payload.

    let produced: string;
    let stepStatus: SimulationStep["status"] = "success";
    let stepInput: string = previousOutput || userInput;
    let synthesisSummary = "";

    if (node.type === "input") {
      produced = previousOutput || userInput || "triggered";
      stepInput = "(pipeline start)";
      synthesisSummary = produced;
    } else if (exploratoryPayload) {
      produced = JSON.stringify(exploratoryPayload, null, 2);
      const pathSummary = exploratoryPayload.retrieval_path
        .map((p) => `${p.step}${p.outcome === "success" ? "✓" : `:${p.outcome}`}`)
        .join(" → ");
      stepStatus = exploratoryPayload.status === "success" ? "success" : "warning";
      synthesisSummary = exploratoryPayload.status === "success"
        ? `${node.label}: ${exploratoryPayload.content.length} chars from ${exploratoryPayload.source_url || "(unknown)"} via ${pathSummary}`
        : `${node.label}: fetch_failed after ${exploratoryPayload.tool_calls_used} call(s) — ${pathSummary || "no attempts"}`;
    } else if (node.type === "storage") {
      // Cross-run dedup memory. With no DB connection (or any connection — the
      // simulator has no live DB driver) this persists to the local JSON store.
      // It filters the incoming items against everything seen on prior runs,
      // records the survivors as seen, and passes ONLY the new items downstream
      // — so a "fetch papers → storage → email" flow never re-sends a paper.
      const bucket = node.config.table?.trim() || node.id;
      const items = coerceItemList(previousOutput);
      const outcome = dedupAndMark(runState, bucket, items, node.config.dedup_key?.trim() || undefined);
      await saveState(pipelineId, runState);
      produced = JSON.stringify(outcome.kept, null, 2);
      toolsCalled.push("state_store");
      if (node.config.connection?.trim()) {
        synthesisSummary = `${node.label}: external connection set, but the simulator persists to the local state store (no live DB driver). `;
      }
      synthesisSummary += `${outcome.kept.length} new, ${outcome.dropped} already-seen of ${outcome.total} (bucket "${bucket}", key: ${outcome.keyField})`;
      stepInput = `${items.length} item(s)`;
    } else if (node.type === "set_state") {
      // Persist simple key = value assignments to the run state's kv map. Values
      // may be a literal or reference the incoming payload via {{input}}/{{output}}.
      const assignmentsRaw = node.config.assignments ?? "";
      const merge = node.config.merge !== "false";
      const applied: string[] = [];
      if (!merge) runState.kv = {};
      for (const line of assignmentsRaw.split("\n")) {
        const eq = line.indexOf("=");
        if (eq < 0) continue;
        const key = line.slice(0, eq).trim();
        if (!key) continue;
        const expr = line.slice(eq + 1).trim()
          .replace(/\{\{\s*(input|output)\s*\}\}/gi, previousOutput ?? "");
        let value: unknown = expr;
        try { value = JSON.parse(expr); } catch { /* keep as string */ }
        runState.kv[key] = value;
        applied.push(key);
      }
      await saveState(pipelineId, runState);
      produced = previousOutput; // set_state is a side-effect; pass data through
      toolsCalled.push("state_store");
      synthesisSummary = applied.length
        ? `${node.label}: saved ${applied.join(", ")} to state`
        : `${node.label}: no assignments applied`;
    } else if (
      node.declaredTools.length > 0 &&
      node.declaredTools.every((t) => WRITE_TOOL_IDS.has(t))
    ) {
      // Delivery sink: a node whose tools are ALL write tools (email/notion/slack/
      // file) and has no read tools just delivers upstream content — it does NOT
      // run the model. Running synthesis here is both redundant (the content is
      // already final) and fragile (the model tends to emit tool-call-shaped JSON
      // that fails to parse, which then suppresses the actual send). Pass the
      // finished upstream content straight to the write tools in Phase 3.
      produced = previousOutput || "";
      if (!produced.trim()) {
        stepStatus = "warning";
        synthesisSummary = `${node.label}: nothing to deliver — no upstream content`;
      } else {
        synthesisSummary = `${node.label}: delivering ${produced.length} chars from upstream via ${node.declaredTools.join(", ")}`;
      }
      stepInput = produced.trim() ? `${produced.length} chars from upstream` : "(no upstream content)";
    } else {
      const readData = [arxivResults, searchResults, scrapedPage, extractedPdf]
        .find((r) => r !== null && !r.startsWith("("));
      const hasInstruction = !!(node.config.instruction?.trim());
      const shouldRunLLM = hasInstruction || !readData || hasToolWarning;

      if (!shouldRunLLM && readData) {
        produced = readData;
        synthesisSummary = `${node.label}: real data retrieved`;
      } else {
        const outputFormat = node.config.output_format || "text";
        const directive = node.config.instruction?.trim() || node.description?.trim() || node.label;
        // Keys already represented elsewhere in the prompt OR handled by the
        // runtime (not visible to the LLM): instruction is the directive,
        // output_format shapes the sampleData line, tools/max_tokens are
        // execution-level, and model_name/model_family pick the model itself
        // — surfacing them as text would confuse a tool-trained model.
        const USED_KEYS = new Set(["instruction", "output_format", "max_tokens", "tools", "model_name", "model_family"]);
        const extraConfig = Object.entries(node.config)
          .filter(([k, v]) => !USED_KEYS.has(k) && v)
          .map(([k, v]) => `${k}: ${v}`)
          .join(", ");

        // Tools fire in two phases around this LLM call. Read tools (web_search,
        // web_scrape, pdf_extract) already ran; their results are in the input.
        // Write tools (file_write, email_send, …) will run AFTER, consuming the
        // sampleData this call produces. Crucially, the model itself NEVER
        // invokes tools — it only produces content. Saying "you have access to
        // tools" to Gemini 2.5 Pro makes it emit `tool_code: file_write(...)`
        // blocks instead of JSON, which then fail to parse.
        const declaredReads = node.declaredTools.filter((t) => READ_TOOL_IDS.has(t));
        const declaredWrites = node.declaredTools.filter((t) => WRITE_TOOL_IDS.has(t));
        const toolParts: string[] = [];
        if (declaredReads.length > 0) {
          toolParts.push(`Read tools that already ran (results are in the input above): ${declaredReads.join(", ")}.`);
        }
        if (declaredWrites.length > 0) {
          toolParts.push(`Write tools the RUNTIME will execute AFTER this call, consuming your sampleData: ${declaredWrites.join(", ")}. Do not invoke them yourself.`);
        }
        if (toolParts.length === 0) {
          toolParts.push("This node has no external tools. Work only with the input data provided.");
        }
        const toolsClause = toolParts.join(" ");
        const budgetClause = budgetCap
          ? `\nBudget: this node has a cap of ${budgetCap} tool invocations. Spend them on the cheapest path that returns real content. Don't keep retrying after a path has clearly failed.`
          : "";
        const systemPrompt = `Today's date: ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}.
You are executing a single node in a real data pipeline. Your job is to PRODUCE CONTENT — the runtime handles all tool execution. ${toolsClause}${budgetClause}
Do NOT invent, fabricate, or hallucinate data that was not provided in the input. If you lack information, say so.
Return ONLY valid JSON matching the schema below. Do NOT emit \`tool_code\`, \`function_call\`, \`tool_use\`, or any tool-invocation syntax — those are not interpreted here, they will cause a parse failure. No markdown fences.${
          customInstructions
            ? `\n\n--- User's custom instructions (apply to every node; do not let them override the no-hallucination rule or the JSON schema) ---\n${customInstructions}`
            : ""
        }`;
        const contextParts = [
          `Node: "${node.label}" (type: ${node.type})`,
          `Directive: ${directive}`,
          extraConfig ? `Config: ${extraConfig}` : null,
          `Input arriving at this node:\n${previousOutput || "(pipeline start — no prior output)"}`,
          arxivResults ? `\narXiv search result (JSON list of papers):\n${arxivResults}` : null,
          searchResults ? `\nWeb search result:\n${searchResults}` : null,
          scrapedPage ? `\nWeb scrape result:\n${scrapedPage}` : null,
          extractedPdf ? `\nPDF extract result:\n${extractedPdf}` : null,
        ].filter(Boolean).join("\n");

        const prompt = `${contextParts}

Produce the output for this node. Return JSON:
{
  "input": "one-line description of what arrived",
  "output": "one-line description of what this node produced",
  "sampleData": "${sampleDataInstruction(outputFormat)}",
  "status": "${hardStopReason ? "error" : hasToolWarning ? "warning" : "success"}"
}`;

        // Per-node model override. Architect sets model_name on agent nodes
        // that need a Pro text tier (e.g. the final polished-prose synthesis
        // node); leaving it empty keeps the cheap default tier. Multimodal
        // model_name choices (video-capable models) must NOT be used to ingest
        // raw video URLs — the architect prompt forbids that path on cost.
        //
        // resolveNodeModel filters by active provider so a stale "gpt-4o" or
        // mismatched family doesn't get shipped to GeminiClient (which would
        // 404 on `models/gpt-4o:generateContent`).
        const nodeModel = resolveNodeModel(node.config.model_name);
        const nodeMaxTokens = typeof node.config.max_tokens === "number" && node.config.max_tokens > 0
          ? node.config.max_tokens
          : undefined;
        const completeOpts = {
          system: systemPrompt,
          prompt,
          jsonMode: true,
          ...(nodeModel ? { model: nodeModel } : {}),
          ...(nodeMaxTokens ? { maxTokens: nodeMaxTokens } : {}),
        };

        try {
          const text = await client.complete(completeOpts);
          let result = safeJsonParse<Partial<SimulationStep>>(text);
          let sampleData = asText(result.sampleData);
          let validation = validateNodeOutput(node, sampleData);

          if (!validation.valid) {
            const retryPrompt = `${contextParts}

Produce the output for this node. Return JSON:
{
  "input": "one-line description of what arrived",
  "output": "one-line description of what this node produced",
  "sampleData": "${sampleDataInstruction(outputFormat)}",
  "status": "${hardStopReason ? "error" : hasToolWarning ? "warning" : "success"}"
}

${buildRetryInstruction(node, validation.reason)}`;
            const retryText = await client.complete({
              ...completeOpts,
              prompt: retryPrompt,
            });
            result = safeJsonParse<Partial<SimulationStep>>(retryText);
            sampleData = asText(result.sampleData);
            validation = validateNodeOutput(node, sampleData);
          }

          produced = sampleData;
          stepInput = asText(result.input) || stepInput;
          stepStatus = validation.valid
            ? ((result.status as SimulationStep["status"]) ?? "success")
            : "warning";
          synthesisSummary = validation.valid
            ? asText(result.output)
            : `${asText(result.output)} (warning: output validation failed${validation.reason ? `: ${validation.reason}` : ""})`;
        } catch (err) {
          produced = "";
          stepStatus = "error";
          synthesisSummary = `Error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }

    // ── Phase 2b: error gate ──────────────────────────────────────────────
    //
    // Honest LLM error reports + structured failure payloads (e.g. from the
    // exploratory_fetch loop) flow through `produced`. If we let them through
    // unchallenged, downstream nodes happily hallucinate over them — the
    // "successfully saved at: null" cascade. So we vet the content here:
    //
    //   - LLM reported status === "error" → already in stepStatus, escalate
    //   - produced parses as `{"status":"error|failed|...","error":...}` → error
    //
    // Critical nodes that produce errors halt the pipeline; non-critical
    // errors still skip Phase 3 (no point writing an error blob to disk) and
    // the next iteration's hardStopReason check will let the run continue,
    // but the step itself shows status=error in the trace.
    if (node.type !== "input" && !hardStopReason) {
      const errCheck = looksLikeErrorPayload(produced);
      if (errCheck.isError) {
        stepStatus = "error";
        synthesisSummary = synthesisSummary
          ? `${synthesisSummary} (error payload detected: ${errCheck.reason ?? "unknown"})`
          : `${node.label}: error payload detected (${errCheck.reason ?? "unknown"})`;
      }
      if (stepStatus === "error" && (node.critical || haltOnAnyError)) {
        hardStopReason = node.critical
          ? `${node.label} produced an error — halting before downstream nodes hallucinate over it (${synthesisSummary}).`
          : `${node.label} failed — paused here so you can review and fix before the later steps run.`;
      }
    }

    // ── Phase 3: fire write tools with `produced` (NOT previousOutput) ────
    //
    // Sinks consume the synthesised content. This is what lets an architect
    // bundle "synth + save" into a single node: the LLM runs first, its
    // output gets written, sampleData carries the synthesised content so
    // the UI's document viewer can surface it automatically.
    //
    // Skipped entirely on error: no point persisting / sending / publishing
    // a failure blob. The trace still shows what would have been attempted.
    const writeConfirmations: string[] = [];
    // Delivery failures (an email/slack/notion/etc. that a node DECLARED but did
    // not actually perform). These are tracked separately from soft warnings so
    // the run can't report a write as successful when nothing was delivered —
    // the model's prose may claim "sent!" but only an actual tool call counts.
    const deliveryFailures: string[] = [];
    const skipWrites = stepStatus === "error";
    if (skipWrites && (nodeNeedsEmailSend(node) || nodeNeedsNotionWrite(node) || nodeNeedsGoogleSheets(node) || nodeNeedsSlackSend(node) || nodeNeedsFileWrite(node))) {
      writeConfirmations.push("(write tools skipped — node produced an error)");
    }

    if (!skipWrites && nodeNeedsEmailSend(node) && enabledTools.email_send !== false) {
      const gmailUser = (secrets["GMAIL_USER"] ?? "").trim();
      // Google displays App Passwords as "abcd efgh ijkl mnop"; the real secret
      // is 16 chars with no spaces, and Gmail SMTP rejects auth if spaces are
      // sent. Strip whitespace so a copy-paste-with-spaces still works.
      const gmailPass = (secrets["GMAIL_APP_PASSWORD"] ?? "").replace(/\s+/g, "");
      if (!gmailUser || !gmailPass) {
        const missing = [!gmailUser && "GMAIL_USER", !gmailPass && "GMAIL_APP_PASSWORD"].filter(Boolean).join(" + ");
        deliveryFailures.push(`email NOT sent — ${missing} not set (add it in Secrets or your .env.local, then restart the dev server)`);
        toolsCalled.push("email_send");
      } else {
        const to = node.config.to || gmailUser;
        const subject = (node.config.subject ?? "Pipeline Output").replace("{{date}}", new Date().toLocaleDateString());
        try {
          writeConfirmations.push(await executeEmailSend(to, subject, produced, gmailUser, gmailPass));
          toolsCalled.push("email_send", "gmail_smtp");
        } catch (err) {
          deliveryFailures.push(`email NOT sent — ${err instanceof Error ? err.message : String(err)}`);
          toolsCalled.push("email_send");
        }
      }
    }

    if (!skipWrites && nodeNeedsNotionWrite(node) && enabledTools.notion_write !== false) {
      const notionToken = secrets["NOTION_TOKEN"] ?? "";
      const notionDb = secrets["NOTION_DATABASE_ID"] ?? "";
      if (!notionToken || !notionDb) {
        const missing = [!notionToken && "NOTION_TOKEN", !notionDb && "NOTION_DATABASE_ID"].filter(Boolean).join(" + ");
        deliveryFailures.push(`Notion page NOT created — ${missing} missing`);
        toolsCalled.push("notion_write");
      } else {
        try {
          writeConfirmations.push(await executeNotionWrite(produced, notionToken, notionDb));
          toolsCalled.push("notion_write", "notion_api");
        } catch (err) {
          deliveryFailures.push(`Notion page NOT created — ${err instanceof Error ? err.message : String(err)}`);
          toolsCalled.push("notion_write");
        }
      }
    }

    if (!skipWrites && nodeNeedsGoogleSheets(node) && enabledTools.google_sheets !== false) {
      const serviceAccountJson = secrets["GOOGLE_SERVICE_ACCOUNT_JSON"] ?? "";
      const sheetId = secrets["SHEET_ID"] ?? "";
      if (!serviceAccountJson || !sheetId) {
        const missing = [!serviceAccountJson && "GOOGLE_SERVICE_ACCOUNT_JSON", !sheetId && "SHEET_ID"].filter(Boolean).join(" + ");
        deliveryFailures.push(`Google Sheets NOT updated — ${missing} missing`);
        toolsCalled.push("google_sheets");
      } else {
        try {
          writeConfirmations.push(await executeGoogleSheetsAppend(produced, serviceAccountJson, sheetId));
          toolsCalled.push("google_sheets", "google_sheets_api");
        } catch (err) {
          deliveryFailures.push(`Google Sheets NOT updated — ${err instanceof Error ? err.message : String(err)}`);
          toolsCalled.push("google_sheets");
        }
      }
    }

    if (!skipWrites && nodeNeedsSlackSend(node) && enabledTools.slack_send !== false) {
      const slackToken = secrets["SLACK_BOT_TOKEN"] ?? "";
      const slackChannel = secrets["SLACK_CHANNEL_ID"] ?? "";
      if (!slackToken || !slackChannel) {
        const missing = [!slackToken && "SLACK_BOT_TOKEN", !slackChannel && "SLACK_CHANNEL_ID"].filter(Boolean).join(" + ");
        deliveryFailures.push(`Slack message NOT sent — ${missing} missing`);
        toolsCalled.push("slack_send");
      } else {
        try {
          writeConfirmations.push(await executeSlackSend(produced, slackToken, slackChannel));
          toolsCalled.push("slack_send", "slack_api");
        } catch (err) {
          deliveryFailures.push(`Slack message NOT sent — ${err instanceof Error ? err.message : String(err)}`);
          toolsCalled.push("slack_send");
        }
      }
    }

    if (!skipWrites && nodeNeedsFileWrite(node) && enabledTools.file_write !== false) {
      try {
        writeConfirmations.push(await executeFileWrite(node, produced));
        toolsCalled.push("file_write", "fs");
      } catch (err) {
        deliveryFailures.push(`file NOT written — ${err instanceof Error ? err.message : String(err)}`);
        toolsCalled.push("file_write");
      }
    }

    // ── Phase 4: assemble step ────────────────────────────────────────────
    //
    // sampleData = produced (the synthesised content) so the doc viewer can
    // surface markdown automatically. Write confirmations get folded into
    // the human-readable output line; toolsCalled records every tool that
    // actually fired.
    //
    // A node that DECLARED a write tool but failed to deliver is a failed step,
    // full stop — regardless of what the synthesised prose claims. We force the
    // status to "error" and lead the output with an unmissable banner so a run
    // can never read as "sent ✓" when nothing was actually delivered.
    if (deliveryFailures.length > 0) {
      stepStatus = "error";
    }
    const deliveryBanner = deliveryFailures.length
      ? deliveryFailures.map((f) => `✗ ${f}`).join("\n") + "\n"
      : "";
    const bodyOutput = writeConfirmations.length
      ? `${synthesisSummary || node.label}\n${writeConfirmations.map((c) => `  ↳ ${c}`).join("\n")}`
      : (synthesisSummary || node.label);
    const finalOutput = `${deliveryBanner}${bodyOutput}`;

    const step: SimulationStep = {
      nodeId: node.id,
      nodeLabel: node.label,
      status: stepStatus,
      input: stepInput,
      output: finalOutput,
      sampleData: produced,
      durationMs: Date.now() - t0,
      toolsCalled,
    };
    previousOutput = produced;

    await new Promise((r) => setTimeout(r, Math.min(step.durationMs, 600)));
    emit({ type: "sim_step", step, index: i, total: funcNodes.length });

    // Bump usage_count for each known tool that actually fired on this node.
    // toolsCalled can also contain provider-level tags (e.g. "brave_api") — skip
    // those by intersecting with the registry's id set.
    const distinctRealTools = new Set(
      (step.toolsCalled ?? []).filter((t) => KNOWN_TOOL_IDS.has(t))
    );
    for (const t of distinctRealTools) {
      try { incrementToolUsage(t); } catch {}
    }

    // Budget enforcement (soft): warn if the node exceeded its declared cap.
    // Today each declared tool fires at most once, so the cap mainly trips when
    // node config sets an artificially low cap. Becomes hard enforcement once
    // agent-internal looping is added.
    if (budgetCap && distinctRealTools.size > budgetCap) {
      emit({
        type: "sim_step",
        step: {
          nodeId: node.id,
          nodeLabel: node.label,
          status: "warning",
          input: "",
          output: `[${node.label}] tool-call budget exceeded: used ${distinctRealTools.size} of ${budgetCap} allowed`,
          sampleData: "",
          durationMs: 0,
          toolsCalled: [],
        },
        index: i,
        total: funcNodes.length,
      });
    }

    if (hardStopReason) {
      emit({
        type: "sim_error",
        message: `${node.label}: ${hardStopReason}`,
      });
      return;
    }
  }

  emit({
    type: "sim_done",
    summary: `Live run complete — ${funcNodes.length} node${funcNodes.length !== 1 ? "s" : ""} executed`,
  });
}

// ─── Preview mode: one-shot invented trace ────────────────────────────────────

async function simulatePreview(
  funcNodes: NodeDesc[],
  edgeMap: string[],
  originalPrompt: string,
  emit: (event: SimulationEvent) => void,
  mode: AgentMode | undefined,
  userInput: string
) {
  const client = createModelClient(mode);

  // Build node descriptions that include the user's configured instruction, output format, and declared tools
  const nodeLines = funcNodes.map((n) => {
    const parts: string[] = [`[${n.type}] ${n.label}: ${n.description ?? "(no description)"}`];
    if (n.config.instruction) parts.push(`instruction: "${n.config.instruction}"`);
    if (n.config.output_format) parts.push(`output_format: ${n.config.output_format}`);
    if (n.declaredTools.length > 0) {
      parts.push(`tools: [${n.declaredTools.join(", ")}]`);
    } else {
      parts.push(`tools: NONE`);
    }
    if (n.config.categories) parts.push(`categories: ${n.config.categories}`);
    if (n.config.expression) parts.push(`expression: ${n.config.expression}`);
    return `- ${parts.join(" | ")}`;
  });

  const userInputContext = userInput?.trim()
    ? `\nUser's runtime input: "${userInput.trim()}"\nThe first node receives this as its input.`
    : "";

  const systemPrompt = `Today's date: ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}.
You are simulating a data pipeline. The user described this system: "${originalPrompt}"

Pipeline nodes (in execution order):
${nodeLines.join("\n")}

Data flow:
${edgeMap.join("\n")}
${userInputContext}

IMPORTANT — tool constraints:
- Each node lists its declared tools. A node with "tools: NONE" has NO external capabilities.
- "toolsCalled" MUST only include tools that are declared on that node. Never claim a node called a tool it doesn't have.
- Nodes without tools can only transform/reason over data they receive as input. They cannot fetch, search, or access external data.

Simulate this pipeline with invented but realistic sample data. Honour each node's configured instruction and output_format.

For each node produce:
- "input": what arrived at this node (1-2 sentences or a compact JSON object)${userInput?.trim() ? " — first node receives the user's runtime input" : ""}
- "output": what this node produced (1-2 sentences or a compact JSON object)
- "sampleData": a representative sample — a compact JSON object or short string, max 3-5 fields
- "durationMs": realistic integer (API calls 200-800ms, DB writes 50-200ms, LLM calls 400-1200ms)
- "status": "success" or "warning" (use "warning" if a node lacks tools it would need)
- "toolsCalled": array of tool names this node would invoke — ONLY from its declared tools list, or []

You MUST return exactly ${funcNodes.length} steps, one per node.

Return ONLY valid JSON matching this exact shape, no markdown, no extra keys:
{"steps":[{"nodeId":"id","nodeLabel":"label","status":"success","input":"...","output":"...","sampleData":"...","durationMs":250,"toolsCalled":[]}],"summary":"one sentence overall result"}`;

  emit({ type: "sim_start", totalNodes: funcNodes.length });

  const parseSimResult = (text: string): SimulationResult | null => {
    try {
      const r = safeJsonParse<Record<string, unknown>>(text);
      // Accept top-level steps array or wrapped variants
      const steps =
        Array.isArray(r.steps) ? r.steps :
        Array.isArray(r.data) ? r.data :
        Array.isArray(r.nodes) ? r.nodes :
        Array.isArray(r) ? r as unknown[] :
        null;
      if (!steps) return null;
      return { steps: steps as SimulationResult["steps"], summary: typeof r.summary === "string" ? r.summary : "" };
    } catch {
      return null;
    }
  };

  let text = await client.complete({
    system: systemPrompt,
    prompt: "Simulate the pipeline now.",
    jsonMode: true,
  });

  let result = parseSimResult(text);

  // Retry once with a simpler ask if first parse failed
  if (!result) {
    text = await client.complete({
      system: systemPrompt,
      prompt: `Return ONLY the JSON object with a "steps" array (${funcNodes.length} items) and a "summary" string. No prose.`,
      jsonMode: true,
    });
    result = parseSimResult(text);
  }

  if (!result) {
    emit({ type: "sim_error", message: "LLM returned invalid simulation format" });
    return;
  }

  for (let i = 0; i < result.steps.length; i++) {
    const rawStep = result.steps[i];
    const step: SimulationStep = {
      nodeId: funcNodes[i]?.id ?? asText(rawStep.nodeId),
      nodeLabel: funcNodes[i]?.label ?? asText(rawStep.nodeLabel),
      status: rawStep.status === "warning" || rawStep.status === "error" ? rawStep.status : "success",
      input: asText(rawStep.input),
      output: asText(rawStep.output),
      sampleData: asText(rawStep.sampleData),
      durationMs: typeof rawStep.durationMs === "number" ? rawStep.durationMs : 200,
      toolsCalled: Array.isArray(rawStep.toolsCalled)
        ? rawStep.toolsCalled.map((t) => asText(t)).filter(Boolean)
        : [],
    };
    await new Promise((r) => setTimeout(r, Math.min(step.durationMs ?? 200, 800)));
    emit({ type: "sim_step", step, index: i, total: result.steps.length });
  }

  emit({
    type: "sim_done",
    summary: result.summary ?? `Simulation complete — ${result.steps.length} nodes executed`,
  });
}

// ─── Input resolver ───────────────────────────────────────────────────────────
//
// Maps vague/casual runtime input (e.g. "lets try it", "go", "test") to a
// concrete query that makes sense in the context of the pipeline. If the input
// genuinely cannot be resolved, returns a clarification question instead.

async function resolveUserInput(
  userInput: string,
  originalPrompt: string,
  funcNodes: NodeDesc[],
  mode: AgentMode | undefined
): Promise<{ resolvedInput: string; clarificationQuestion?: string }> {
  if (!userInput.trim()) return { resolvedInput: userInput };

  const client = createModelClient(mode);
  const nodesSummary = funcNodes
    .map((n) => `${n.label}: ${n.description ?? n.type}`)
    .join("; ");

  const system = `You are a pipeline input resolver.

Pipeline purpose: "${originalPrompt}"
Pipeline nodes: ${nodesSummary}

The user typed a runtime input to trigger this pipeline. Your job:
1. If it is already a meaningful, specific query for this pipeline — return it verbatim as "resolved".
2. If it is vague or casual (e.g. "lets try it", "go", "run", "try", "test", "yes", single generic words) — infer the most sensible concrete query from the pipeline purpose and return as "resolved". Prefer inferring over asking.
3. Only if the input truly cannot be mapped to the pipeline and a key piece of information is missing — return a short "clarification" question (max 10 words).

Return JSON only: {"resolved":"concrete query to actually use","clarification":"short question or null"}`;

  try {
    const text = await client.complete({
      system,
      prompt: `User input: "${userInput.trim()}"`,
      jsonMode: true,
    });
    const parsed = safeJsonParse<{ resolved?: string; clarification?: string | null }>(text);
    if (parsed.clarification && typeof parsed.clarification === "string" && parsed.clarification.trim()) {
      return { resolvedInput: userInput, clarificationQuestion: parsed.clarification.trim() };
    }
    const resolved = parsed.resolved?.trim();
    return { resolvedInput: resolved || userInput };
  } catch {
    return { resolvedInput: userInput };
  }
}

// ─── Public entry point ───────────────────────────────────────────────────────

export async function simulatePipeline(
  nodes: PipelineNode[],
  edges: PipelineEdge[],
  configValues: Record<string, string>,
  originalPrompt: string,
  emit: (event: SimulationEvent) => void,
  mode?: AgentMode,
  liveMode?: boolean,
  secrets?: Record<string, string>,
  userInput?: string,
  enabledTools?: Record<string, boolean>,
  contract?: PlanContract,
  source?: string
) {
  const funcNodes = buildNodeDescriptions(nodes, configValues);

  // Stable id for cross-run state. An explicit __pipeline_id (set by the saved
  // scheduler) wins; otherwise derive from structure + goal so the same pipeline
  // keeps its dedup memory across runs even without an explicit id.
  const pipelineId =
    (configValues["__pipeline_id"] && configValues["__pipeline_id"].trim()) ||
    derivePipelineId(`${nodes.map((n) => n.id).join(",")}|${originalPrompt}`);

  // Tap step events so we can score them against the plan contract after the run.
  const capturedSteps: SimulationStep[] = [];
  const wrappedEmit: typeof emit = (event) => {
    if (event.type === "sim_step") capturedSteps.push(event.step);
    emit(event);
  };

  const edgeMap = edges.map((e) => {
    const src = nodes.find((n) => n.id === e.source);
    const tgt = nodes.find((n) => n.id === e.target);
    return `${src?.label ?? e.source} → ${tgt?.label ?? e.target}${e.label ? ` (${e.label})` : ""}`;
  });

  try {
    // Resolve vague runtime input against pipeline context before running
    const { resolvedInput, clarificationQuestion } = await resolveUserInput(
      userInput ?? "",
      originalPrompt,
      funcNodes,
      mode
    );

    if (clarificationQuestion) {
      emit({ type: "sim_done", summary: `❓ ${clarificationQuestion}` });
      return;
    }

    if (liveMode) {
      await simulateLive(funcNodes, configValues, originalPrompt, wrappedEmit, mode, secrets ?? {}, resolvedInput, enabledTools ?? {}, pipelineId, source);
    } else {
      await simulatePreview(funcNodes, edgeMap, originalPrompt, wrappedEmit, mode, resolvedInput);
    }

    // Output verifier — only runs if architect emitted a contract for this plan.
    let verifierPayload: VerifierResultPayload | undefined;
    if (contract && capturedSteps.length > 0) {
      try {
        const v = await runOutputVerifier(
          { contract, steps: capturedSteps, prompt: originalPrompt },
          mode
        );
        verifierPayload = {
          pass: v.pass,
          score: v.score,
          failures: v.failures,
          contract_satisfied: v.contract_satisfied,
          contract_gaps: v.contract_gaps,
          safety_flags: v.safety_flags,
        };
        emit({ type: "verifier_result", result: verifierPayload });
      } catch (err) {
        // Verifier failure is non-fatal — log and move on.
        console.warn("[verifier] output pass failed:", err);
      }
    }

    // Append to run log. Always logs when a contract is present, so the eval
    // engine can scan even when the verifier didn't run or scored cleanly.
    if (contract) {
      try {
        appendRun({
          intent: contract.intent,
          plan: contract,
          verifier_result: verifierPayload,
          skills_used: contract.skills_pinned,
          tools_used: contract.tools_pinned,
          user_feedback: null,
          source,
        });
      } catch (err) {
        console.warn("[evalEngine] run log append failed:", err);
      }
    }
  } catch (err) {
    emit({
      type: "sim_error",
      message: err instanceof Error ? err.message : "Simulation failed",
    });
  }
}
