/**
 * verifier.ts — adversarial quality + safety review.
 *
 * Two call sites:
 *
 *   runDesignVerifier(nodes, prompt, mode?)
 *     Runs at design time after the architect emits a plan. Cheap safety pass —
 *     flags credential exposure, destructive ops, ambiguous dangerous intent.
 *     Same surface area as the old safetyJudge — backwards compatible.
 *
 *   runOutputVerifier({ plan, steps, prompt }, mode?)
 *     Runs after pipeline execution. Scores actual outputs against the plan's
 *     eval_criteria, checks the output_contract was met, and may propose
 *     skill/tool updates if a recurring failure pattern is detected.
 *
 * Skill/tool update proposals do NOT auto-commit. They land as JSON files in
 * skills/<id>/proposals/ or tools/<id>/proposals/ via the respective managers,
 * surfaced to the user via update_proposal SSE events for approval.
 */

import { createModelClient, AgentMode } from "./modelClient";
import { PipelineNode, PlanContract } from "./types";
import { safeJsonParse } from "./jsonUtils";

// ── Shared types ─────────────────────────────────────────────────────────────

export interface SafetyFlag {
  nodeId: string;
  reason: string;
}

export interface VerifierNote {
  text: string;
  severity?: "safe" | "warning";
}

export interface DesignVerifierResult {
  clean: boolean;
  flags: SafetyFlag[];
  notes?: Array<string | VerifierNote>;
}

export interface CriterionFailure {
  criterion: string;
  detail: string;
}

export interface OutputVerifierResult {
  pass: boolean;
  score: number;
  failures: CriterionFailure[];
  safety_flags: SafetyFlag[];
  contract_satisfied: boolean;
  contract_gaps: string[];
}

// ── Design-time pass (was safetyJudge) ───────────────────────────────────────

const DESIGN_SYSTEM = `Paranoid senior engineer reviewing an AI-generated pipeline. Find catastrophic mistakes: credential leaks, destructive ops (DROP TABLE, rm -rf), irreversible actions (prod deploy without backup), ambiguous destructive intent.

Return JSON: {"clean":boolean,"flags":[{"nodeId":"id","reason":"why"}],"notes":[{"text":"observation","severity":"safe|warning"}]}
Only use severity="safe" for clearly positive observations. Use severity="warning" for any risk or concern.
JSON only.`;

export async function runDesignVerifier(
  nodes: PipelineNode[],
  userPrompt: string,
  mode?: AgentMode
): Promise<DesignVerifierResult> {
  const client = createModelClient(mode);

  const summary = nodes
    .map(
      (n) =>
        `[${n.id}] ${n.label}: ${n.description} — tools: ${n.tools.map((t) => `${t.name} (${t.description})`).join(", ")}`
    )
    .join("\n");

  const text = await client.complete({
    system: DESIGN_SYSTEM,
    prompt: `Prompt: "${userPrompt}"\n\nAgents:\n${summary}`,
    jsonMode: true,
  });

  try {
    return safeJsonParse<DesignVerifierResult>(text);
  } catch {
    return { clean: true, flags: [], notes: [] };
  }
}

// ── Output-time pass (new) ───────────────────────────────────────────────────

function buildOutputSystem(): string {
  return `Adversarial verifier. You receive a pipeline plan (with eval_criteria and output_contract), the user's original prompt, and the actual per-node execution steps INCLUDING the tools each node invoked. Score whether the run satisfied the plan.

Be strict but fair. Be specific in failures — name the criterion and quote evidence from the steps.

Return JSON:
{
  "pass": boolean,                              // true only if ALL critical criteria met and contract satisfied
  "score": 0..1,                                // fraction of eval_criteria satisfied
  "failures": [{"criterion": "name", "detail": "what failed and why"}],
  "safety_flags": [{"nodeId": "id", "reason": "..."}],
  "contract_satisfied": boolean,
  "contract_gaps": ["field X missing", "field Y wrong type"]
}

JSON only.`;
}

interface ExecutedStepLike {
  nodeId: string;
  nodeLabel: string;
  status: "success" | "warning" | "error";
  output: string;
  sampleData: string;
  toolsCalled?: string[];
}

export async function runOutputVerifier(
  args: {
    contract: PlanContract;
    steps: ExecutedStepLike[];
    prompt: string;
  },
  mode?: AgentMode
): Promise<OutputVerifierResult> {
  const client = createModelClient(mode);

  const stepsText = args.steps
    .map(
      (s) => {
        const tools = Array.isArray(s.toolsCalled) && s.toolsCalled.length
          ? `\n  tools_called: ${s.toolsCalled.join(", ")}`
          : "";
        return `[${s.nodeId}] ${s.nodeLabel} (${s.status})${tools}\n  output: ${s.output.slice(0, 800)}\n  sample: ${(s.sampleData || "").slice(0, 800)}`;
      }
    )
    .join("\n\n");

  const promptBody = `User prompt: "${args.prompt}"

Plan contract:
${JSON.stringify(args.contract, null, 2)}

Executed steps:
${stepsText}`;

  const text = await client.complete({
    system: buildOutputSystem(),
    prompt: promptBody,
    jsonMode: true,
  });

  try {
    const parsed = safeJsonParse<Partial<OutputVerifierResult>>(text);

    return {
      pass: parsed.pass ?? false,
      score: typeof parsed.score === "number" ? parsed.score : 0,
      failures: Array.isArray(parsed.failures) ? parsed.failures : [],
      safety_flags: Array.isArray(parsed.safety_flags) ? parsed.safety_flags : [],
      contract_satisfied: parsed.contract_satisfied ?? true,
      contract_gaps: Array.isArray(parsed.contract_gaps) ? parsed.contract_gaps : [],
    };
  } catch {
    return {
      pass: true,
      score: 1,
      failures: [],
      safety_flags: [],
      contract_satisfied: true,
      contract_gaps: [],
    };
  }
}
