import type { TokenCostEstimate } from "./types.js";

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp; replacement: string }> = [
  {
    name: "pem_private_key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PEM_PRIVATE_KEY]"
  },
  {
    name: "anthropic_key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:ANTHROPIC_KEY]"
  },
  {
    name: "openai_key",
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:OPENAI_KEY]"
  },
  {
    name: "github_pat",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]"
  },
  {
    name: "github_fine_pat",
    regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
    replacement: "[REDACTED:GITHUB_PAT]"
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_KEY]"
  },
  {
    name: "slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replacement: "[REDACTED:SLACK_TOKEN]"
  },
  {
    name: "db_url_credentials",
    regex: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    replacement: "$1[REDACTED:DB_PASS]$3"
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:JWT]"
  },
  {
    name: "bearer_header",
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi,
    replacement: "$1[REDACTED:BEARER]"
  }
];

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const bytes = Buffer.byteLength(text, "utf8");
  return Math.max(1, Math.ceil(bytes / 4.0));
}

export function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (!serialized || serialized === "{}" || serialized === "[]") return 0;
  const bytes = Buffer.byteLength(serialized, "utf8");
  return Math.max(1, Math.ceil(bytes / 3.8));
}

/**
 * Estimates 20-turn prompt prefix cost on Anthropic Opus and Sonnet list pricing:
 * - Warm cache: 1 cache write (1.25x input) + 19 cache reads (0.10x input) = 3.15x single-turn input
 * - Broken order: 20 cache writes (20 * 1.25x) = 25.0x single-turn input (7.94x warm)
 */
export function estimate20TurnCostUsd(tokens: number): TokenCostEstimate {
  const perMillion = Math.max(0, tokens) / 1_000_000;
  const opusInput = 5.0;
  const sonnetInput = 3.0;
  const warmMultiplier = 1.25 + 19 * 0.1;
  const brokenMultiplier = 20 * 1.25;
  return {
    opus20TurnWarmUsd: roundUsd(perMillion * opusInput * warmMultiplier),
    opus20TurnBrokenOrderUsd: roundUsd(perMillion * opusInput * brokenMultiplier),
    sonnet20TurnWarmUsd: roundUsd(perMillion * sonnetInput * warmMultiplier),
    sonnet20TurnBrokenOrderUsd: roundUsd(perMillion * sonnetInput * brokenMultiplier)
  };
}

export function scrubSecrets(text: string): { text: string; count: number } {
  let out = text;
  let count = 0;
  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    const matches = out.match(rule.regex);
    if (matches && matches.length > 0) {
      count += matches.length;
      out = out.replace(rule.regex, rule.replacement);
    }
  }
  return { text: out, count };
}

export function scrubValueSecrets(value: unknown): { value: unknown; count: number } {
  if (typeof value === "string") {
    const res = scrubSecrets(value);
    return { value: res.text, count: res.count };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const next = value.map((item) => {
      const res = scrubValueSecrets(item);
      total += res.count;
      return res.value;
    });
    return { value: next, count: total };
  }
  if (value !== null && typeof value === "object") {
    let total = 0;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = scrubValueSecrets(v);
      total += res.count;
      next[k] = res.value;
    }
    return { value: next, count: total };
  }
  return { value, count: 0 };
}

export function sanitizeCommandPreview(command: string, args: string[]): string {
  const joined = [command, ...args].join(" ");
  return scrubSecrets(joined).text;
}

export function extractSortedEnvKeys(env?: Record<string, string>): string[] {
  if (!env) return [];
  return Object.keys(env).sort((a, b) => a.localeCompare(b));
}
