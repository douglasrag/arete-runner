/**
 * Robust JSON parser that handles common LLM response quirks:
 * markdown fences, trailing text, etc.
 */
export function safeJsonParse<T = unknown>(text: string): T {
  // 1. Try direct parse
  try {
    return JSON.parse(text) as T;
  } catch {
    // continue
  }

  // 2. Strip markdown fences (```json ... ``` or ``` ... ```)
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim()) as T;
    } catch {
      // continue
    }
  }

  // 3. Regex extract first { ... } or [ ... ] block
  const braceMatch = text.match(/(\{[\s\S]*\})/);
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[1]) as T;
    } catch {
      // continue
    }
  }

  const bracketMatch = text.match(/(\[[\s\S]*\])/);
  if (bracketMatch) {
    try {
      return JSON.parse(bracketMatch[1]) as T;
    } catch {
      // continue
    }
  }

  throw new Error(`Failed to parse JSON from response: ${text.slice(0, 200)}`);
}
