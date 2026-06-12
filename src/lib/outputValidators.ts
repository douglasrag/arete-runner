export interface ValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateMarkdownDoc(text: string): ValidationResult {
  const content = text.trim();
  if (!content) return { valid: false, reason: "empty markdown output" };

  const h1Count = (content.match(/^#\s+/gm) ?? []).length;
  const h2Count = (content.match(/^##\s+/gm) ?? []).length;
  const hasList = /^(\s*[-*]\s+|\s*\d+\.\s+)/m.test(content);
  const hasTable = /^\|.+\|\s*$/m.test(content);

  if (h1Count < 1) return { valid: false, reason: "missing H1 heading" };
  if (h2Count >= 2) return { valid: true };
  if (h2Count >= 1 && (hasList || hasTable)) return { valid: true };
  return { valid: false, reason: "insufficient section hierarchy" };
}

export function validateJson(text: string, requiredKeys?: string[]): ValidationResult {
  const content = text.trim();
  if (!content) return { valid: false, reason: "empty json output" };
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (requiredKeys?.length) {
      for (const key of requiredKeys) {
        if (!(key in parsed)) {
          return { valid: false, reason: `missing key: ${key}` };
        }
      }
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: "invalid json" };
  }
}

export function validateNonEmpty(text: string): ValidationResult {
  return text.trim() ? { valid: true } : { valid: false, reason: "empty output" };
}
