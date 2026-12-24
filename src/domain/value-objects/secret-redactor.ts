/**
 * codeloop - SecretRedactor (issue #593)
 *
 * Pure redaction of tokens, credentials, secret query values and configured
 * patterns before text is persisted, posted, or printed. Never exposes the
 * matched secret. Preserves ordinary prose and non-secret URLs.
 */

export interface SecretRedactorOptions {
  readonly extraPatterns?: readonly string[];
  readonly replacement?: string;
}

const REDACTION = '[REDACTED]';

export const SECRET_REDACTION_REGEXES = Object.freeze({
  authorizationHeader: /(Authorization\s*:\s*(?:Bearer|token|Basic)\s+)[^\s'",;]+/gi,
  bearerToken: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi,
  urlUserinfo: /(https?:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi,
  secretQueryParam:
    /([?&](?:token|access_token|key|api_key|secret|signature|sig|auth|password)=)[^&#\s'"`]+/gi,
  githubToken: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9_]{8,}\b/g,
  githubPat: /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  skToken: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  secretAssignment:
    /\b(token|access_token|api_key|apikey|password|secret)\s*([:=])\s*[^\s,;'"`]+/gi,
  regexSpecialChars: /[.*+?^${}()|[\]\\]/g
});

function escapeRegExp(pattern: string): string {
  return pattern.replace(SECRET_REDACTION_REGEXES.regexSpecialChars, '\\$&');
}

export class SecretRedactor {
  public static redact(text: string, options: SecretRedactorOptions = {}): string {
    if (typeof text !== 'string' || text.length === 0) return text ?? '';
    const replacement = options.replacement ?? REDACTION;
    let output = text;

    output = output.replace(
      SECRET_REDACTION_REGEXES.authorizationHeader,
      (_m, prefix: string) => `${prefix}${replacement}`
    );
    output = output.replace(
      SECRET_REDACTION_REGEXES.bearerToken,
      (_m, prefix: string) => `${prefix}${replacement}`
    );
    output = output.replace(
      SECRET_REDACTION_REGEXES.urlUserinfo,
      (_m, scheme: string) => `${scheme}${replacement}@`
    );
    output = output.replace(
      SECRET_REDACTION_REGEXES.secretQueryParam,
      (_m, prefix: string) => `${prefix}${replacement}`
    );
    output = output.replace(SECRET_REDACTION_REGEXES.githubToken, replacement);
    output = output.replace(SECRET_REDACTION_REGEXES.githubPat, replacement);
    output = output.replace(SECRET_REDACTION_REGEXES.skToken, replacement);
    output = output.replace(
      SECRET_REDACTION_REGEXES.secretAssignment,
      (_m, key: string, sep: string) => `${key}${sep}${replacement}`
    );

    const extra = options.extraPatterns ?? [];
    for (const raw of extra) {
      try {
        const global = new RegExp(raw, 'g');
        output = output.replace(global, replacement);
      } catch {
        output = output.split(raw).join(replacement);
      }
    }
    for (const raw of extra) {
      if (raw.length > 0) {
        const literal = new RegExp(escapeRegExp(raw), 'g');
        output = output.replace(literal, replacement);
      }
    }
    return output;
  }

  public static redactValue(value: unknown, options: SecretRedactorOptions = {}): unknown {
    if (typeof value === 'string') return SecretRedactor.redact(value, options);
    if (Array.isArray(value)) return value.map((entry) => SecretRedactor.redactValue(entry, options));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = SecretRedactor.redactValue(entry, options);
      }
      return out;
    }
    return value;
  }
}

/** Convenience wrapper used by phase outputs. */
export function redactPhaseText(
  text: string,
  definition: { readonly reporting: { readonly redactPatterns: readonly string[] } }
): string {
  return SecretRedactor.redact(text, { extraPatterns: definition.reporting.redactPatterns });
}
