/**
 * Secret detection for the Memory system (subtask 08).
 *
 * The task book forbids storing passwords, tokens and other secrets in normal
 * memory. Every write path (add / update / markdown import) runs the payload
 * through this detector FIRST; when anything is suspected, the write is
 * rejected with MemorySecretDetectedError and nothing is stored.
 *
 * The detector is deliberately conservative: it flags known credential shapes
 * and high-entropy token-like strings. It is a guardrail, not a proof of
 * "no secrets anywhere" — callers may add their own pre-filtering.
 */

export interface SecretMatch {
  /** Stable detector rule id (safe to log; the matched value itself is not). */
  pattern: string;
}

interface SecretRule {
  pattern: string;
  re: RegExp;
}

const RULES: SecretRule[] = [
  { pattern: "password-assignment", re: /passw(or)?ds?\s*[:=]\s*["\']?\S{4,}/i },
  { pattern: "token-assignment", re: /\b(access[_ ]?token|auth[_ ]?token|api[_ ]?key|apikey|apikey|secret[_ ]?key|private[_ ]?key|secret)\s*[:=]\s*["\']?[A-Za-z0-9\-_.~+/=]{8,}/i },
  { pattern: "bearer-token", re: /\bbearer\s+[A-Za-z0-9\-._~+/=]{16,}/i },
  { pattern: "openai-style-key", re: /\b[sp]k-[A-Za-z0-9_-]{16,}\b/ },
  { pattern: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/ },
  { pattern: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { pattern: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { pattern: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]{8,}\.[A-Za-z0-9_-]{4,}/ },
];

const TOKEN_LIKE = /[A-Za-z0-9+/=_-]{24,}/g;

/** Shannon entropy (bits per symbol) of a string. */
function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const n = s.length;
  let h = 0;
  for (const c of counts.values()) h -= (c / n) * Math.log2(c / n);
  return h;
}

/**
 * Detect suspected secrets in free text.
 * Returns the ids of the detector rules that matched (empty = clean).
 * Never returns the matched secret values themselves.
 */
export function detectSecrets(text: string): string[] {
  const hits: string[] = [];
  if (!text) return hits;
  for (const rule of RULES) {
    if (rule.re.test(text)) hits.push(rule.pattern);
  }
  // High-entropy token-like strings (long base64/hex keys, session tokens...).
  for (const m of text.matchAll(TOKEN_LIKE)) {
    const t = m[0];
    const entropy = shannonEntropy(t);
    const hasUpper = /[A-Z]/.test(t);
    const hasLower = /[a-z]/.test(t);
    const hasDigit = /\d/.test(t);
    const classes = Number(hasUpper) + Number(hasLower) + Number(hasDigit);
    // Mixed classes + high entropy: UUIDs (4.0) and ordinary words (low) pass.
    if (t.length >= 24 && entropy >= 4.5 && classes >= 2) {
      hits.push("high-entropy-token");
      break;
    }
  }
  return hits;
}

export class MemorySecretDetectedError extends Error {
  readonly patterns: readonly string[];
  readonly field: string;
  constructor(field: string, patterns: string[]) {
    super(
      `memory write rejected: suspected secret detected in "${field}" ` +
        `(rules: ${patterns.join(", ")}); secrets must not be stored in normal memory`,
    );
    this.name = "MemorySecretDetectedError";
    this.field = field;
    this.patterns = patterns;
  }
}