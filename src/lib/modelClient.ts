import Anthropic from "@anthropic-ai/sdk";
import {
  GoogleGenerativeAI,
  HarmCategory,
  HarmBlockThreshold,
} from "@google/generative-ai";

export type AgentMode = "cloud" | "local";

export interface CompletionOptions {
  system: string;
  prompt: string;
  jsonMode?: boolean;
  model?: string;
  /** Use the thinking/reasoning model tier (higher quality, slower). */
  thinking?: boolean;
  /** Max output tokens. Falls back to a generous provider default if unset. */
  maxTokens?: number;
}

// Default headroom for synthesis calls. The historic 8192 cap on Claude was
// truncating verbose blog-post outputs mid-JSON; 32K is plenty for long-form
// content while still being well under the per-request ceilings of current
// Gemini Pro / Claude Sonnet models.
const DEFAULT_MAX_OUTPUT_TOKENS = 32000;

export interface ModelClient {
  complete(options: CompletionOptions): Promise<string>;
  readonly mode: AgentMode;
}

/** Gemini via Google Generative AI SDK (default cloud) */
class GeminiClient implements ModelClient {
  readonly mode: AgentMode = "cloud";
  private genAI: GoogleGenerativeAI;
  private defaultModel: string;
  private thinkingModel: string;

  constructor() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is required when using cloud mode. Add it to .env.local."
      );
    }
    this.genAI = new GoogleGenerativeAI(apiKey);
    this.defaultModel = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite-preview";
    this.thinkingModel = process.env.GEMINI_THINKING_MODEL || "gemini-2.5-pro";
  }

  async complete({ system, prompt, jsonMode, model, thinking, maxTokens }: CompletionOptions): Promise<string> {
    const resolvedModel = model || (thinking ? this.thinkingModel : this.defaultModel);
    const maxOutputTokens = maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const m = this.genAI.getGenerativeModel({
      model: resolvedModel,
      systemInstruction: system,
      generationConfig: {
        maxOutputTokens,
        ...(jsonMode && { responseMimeType: "application/json" }),
      },
      safetySettings: [
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
      ],
    });

    const result = await m.generateContent(prompt);
    return result.response.text();
  }
}

/** Claude via Anthropic SDK */
class ClaudeClient implements ModelClient {
  readonly mode: AgentMode = "cloud";
  private client: Anthropic;
  private defaultModel: string;
  private thinkingModel: string;

  constructor() {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is required. Add it to .env.local or switch CLOUD_PROVIDER=gemini."
      );
    }
    this.client = new Anthropic({ apiKey });
    this.defaultModel = process.env.CLAUDE_MODEL || "claude-sonnet-4-20250514";
    this.thinkingModel = process.env.CLAUDE_THINKING_MODEL || this.defaultModel;
  }

  async complete({ system, prompt, jsonMode, model, thinking, maxTokens }: CompletionOptions): Promise<string> {
    const resolvedModel = model || (thinking ? this.thinkingModel : this.defaultModel);
    const systemText = jsonMode
      ? `${system}\n\nIMPORTANT: Return ONLY valid JSON. No markdown fences, no explanation.`
      : system;

    const response = await this.client.messages.create({
      model: resolvedModel,
      max_tokens: maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      system: systemText,
      messages: [{ role: "user", content: prompt }],
    });

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");

    if (jsonMode) {
      return text.replace(/^```(?:json)?\n?/m, "").replace(/\n?```$/m, "").trim();
    }

    return text;
  }
}

/** Ollama via HTTP API (local dev — free, no API key) */
class OllamaClient implements ModelClient {
  readonly mode: AgentMode = "local";
  private host: string;
  private defaultModel: string;
  private thinkingModel: string;

  constructor() {
    this.host = process.env.OLLAMA_HOST || "http://localhost:11434";
    this.defaultModel = process.env.OLLAMA_MODEL || "llama3";
    this.thinkingModel = process.env.OLLAMA_THINKING_MODEL || this.defaultModel;
  }

  async complete({ system, prompt, jsonMode, model, thinking, maxTokens }: CompletionOptions): Promise<string> {
    const resolvedModel = model || (thinking ? this.thinkingModel : this.defaultModel);
    const res = await fetch(`${this.host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: resolvedModel,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        options: { num_predict: maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS },
        ...(jsonMode && { format: "json" }),
        stream: false,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Ollama error ${res.status}: ${body}`);
    }

    const data = await res.json();
    return data.message?.content ?? "";
  }
}

/** Create a model client for the given mode (or fall back to AGENT_MODE env var).
 *  Cloud defaults to Gemini. Set CLOUD_PROVIDER=claude to use Claude instead. */
export function createModelClient(mode?: AgentMode): ModelClient {
  const resolvedMode = mode ?? ((process.env.AGENT_MODE || "cloud") as AgentMode);
  console.log(`[modelClient] using ${resolvedMode} mode`);

  if (resolvedMode === "local") return new OllamaClient();

  const provider = process.env.CLOUD_PROVIDER || "gemini";
  return provider === "claude" ? new ClaudeClient() : new GeminiClient();
}
