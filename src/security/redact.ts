// Strips secrets (API keys, tokens, passwords, connection strings, private
// keys) and personal details (email addresses, phone numbers, card numbers)
// out of text BEFORE it is saved or sent to an AI model.
//
// Error messages often contain the very key that failed ("Invalid API key
// sk-proj-..."), and imported logs and alert emails contain customer emails.
// Lessons are shared across projects, tools and (for team projects) people,
// so nothing secret may ever be stored in one.
//
// Each match is replaced by a short label such as [redacted: Stripe key], so
// the lesson still says WHICH key was wrong, just not its value.

interface Pattern {
  label: string;
  re: RegExp;
  /** Replace only this capture group (1-based); default: whole match. */
  group?: number;
}

const PATTERNS: Pattern[] = [
  // Private keys and certificates (multi-line blocks).
  { label: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },

  // Connection strings with a password: postgres://user:PASSWORD@host
  { label: 'password', re: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|sqlserver):\/\/[^:/\s@]+:)([^@\s]+)(@)/gi, group: 2 },
  // Any URL with user:password@
  { label: 'password', re: /\b(https?:\/\/[^:/\s@]+:)([^@\s]+)(@)/gi, group: 2 },

  // Provider-specific key formats (most specific first).
  { label: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { label: 'OpenAI key', re: /\bsk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{16,}/g },
  { label: 'Stripe key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g },
  { label: 'Stripe webhook secret', re: /\bwhsec_[A-Za-z0-9+/=]{16,}/g },
  { label: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { label: 'GitLab token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { label: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { label: 'Slack webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { label: 'Discord webhook', re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g },
  { label: 'AWS key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: 'AWS secret', re: /\b(aws_secret_access_key\s*[=:]\s*["']?)([A-Za-z0-9/+=]{40})/gi, group: 2 },
  { label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'Google OAuth secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { label: 'Sentry token', re: /\bsntr[ysu]_[A-Za-z0-9+/=_-]{20,}/g },
  { label: 'Supabase token', re: /\bsbp_[a-f0-9]{30,}\b/g },
  { label: 'Supabase key', re: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/g },
  { label: 'Resend key', re: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g },
  { label: 'Vercel token', re: /\b(?:vercel_[A-Za-z0-9_-]{20,}|vc[pakir]_[A-Za-z0-9]{20,})/g },
  { label: 'Twilio key', re: /\bSK[0-9a-f]{32}\b/g },
  { label: 'SendGrid key', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { label: 'Mailgun key', re: /\bkey-[0-9a-f]{32}\b/g },
  { label: 'Hugging Face token', re: /\bhf_[A-Za-z0-9]{30,}/g },
  { label: 'Replicate token', re: /\br8_[A-Za-z0-9]{30,}/g },
  { label: 'Groq key', re: /\bgsk_[A-Za-z0-9]{30,}/g },
  { label: 'xAI key', re: /\bxai-[A-Za-z0-9]{30,}/g },
  { label: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}/g },
  { label: 'Shopify token', re: /\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}\b/g },
  { label: 'Clerk key', re: /\bsk_(?:live|test)_[A-Za-z0-9]{20,}/g },
  { label: 'StackMinder key', re: /\b(?:smk|dfx)_[A-Za-z0-9_-]{20,}/g },
  // Generic "sk-" keys (OpenAI legacy, DeepSeek, OpenRouter "sk-or-v1-...").
  { label: 'API key', re: /\bsk-[A-Za-z0-9_-]{20,}/g },

  // JSON Web Tokens (Supabase anon/service keys, session tokens).
  { label: 'token', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },

  // "Authorization: Bearer xxx" / "Basic xxx".
  { label: 'token', re: /\b((?:authorization|proxy-authorization)\s*[:=]\s*["']?(?:bearer|basic|token)\s+)([A-Za-z0-9._~+/=-]{8,})/gi, group: 2 },
  { label: 'token', re: /\b(bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi, group: 2 },

  // KEY=value / "apiKey": "value" style assignments of secret-sounding names.
  {
    label: 'secret',
    re: /\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|passw(?:or)?d|pwd|token|auth[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key|signing[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;}{)]{6,})/gi,
    group: 2,
  },
  // Query string secrets: ?api_key=..., &token=...
  { label: 'secret', re: /([?&](?:api[_-]?key|key|token|access_token|secret|password|sig|signature)=)([^&\s#"']{6,})/gi, group: 2 },

  // Personal details.
  { label: 'card number', re: /\b(?:\d[ -]?){13,19}\b/g },
  { label: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { label: 'phone', re: /(?<![\w.])\+?\d{1,3}[ .-]?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\w.])/g },
];

// Emails that are fine to keep: placeholders and no-reply senders carry no
// personal data and are often part of the lesson ("set the from address").
const SAFE_EMAIL = /@(example\.(com|org|net)|test\.com|localhost)$|^(noreply|no-reply|do-not-reply|donotreply|support|hello|info|admin|postmaster)@/i;

// Values that look secret but are obviously placeholders.
const PLACEHOLDER = /^(\$\{?[A-Z_]+\}?|<[^>]+>|\[[^\]]+\]|x{4,}|\*{3,}|\.{3,}|your[_-]?.*|changeme|example|undefined|null|true|false|process\.env\..*|import\.meta\.env\..*|os\.environ.*|env\(.*)$/i;

function luhnOk(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

export interface RedactResult {
  text: string;
  /** Labels of what was removed, e.g. ["Stripe key", "email"]. */
  found: string[];
}

/** Remove secrets and personal details from one piece of text. */
export function redactSecrets(input: string): RedactResult {
  if (!input) return { text: input ?? '', found: [] };
  let text = input;
  const found = new Set<string>();
  for (const p of PATTERNS) {
    text = text.replace(p.re, (...args: unknown[]) => {
      const match = args[0] as string;
      const groups = args.slice(1, -2) as (string | undefined)[];
      if (p.label === 'email' && SAFE_EMAIL.test(match)) return match;
      if (p.label === 'card number') {
        const digits = match.replace(/\D/g, '');
        // Only real-looking card numbers (Luhn check) and not test cards
        // like 4242 4242 4242 4242, which appear in Stripe lessons.
        if (digits.length < 13 || !luhnOk(digits) || /^4242424242424242$|^4000/.test(digits)) return match;
      }
      if (p.group) {
        const value = groups[p.group - 1];
        if (!value || PLACEHOLDER.test(value) || value.startsWith('[redacted')) return match;
        found.add(p.label);
        const before = groups.slice(0, p.group - 1).join('');
        const after = groups.slice(p.group).join('');
        return `${before}[redacted ${p.label}]${after}`;
      }
      if (match.startsWith('[redacted')) return match;
      found.add(p.label);
      return `[redacted ${p.label}]`;
    });
  }
  return { text, found: [...found] };
}

/** Shorthand: the cleaned text only. */
export function redact(input: string | null | undefined): string {
  return input ? redactSecrets(input).text : (input ?? '');
}

/** Clean every string field of an object (one level deep). */
export function redactFields<T extends Record<string, unknown>>(obj: T, fields: (keyof T)[]): T {
  const out = { ...obj };
  for (const f of fields) {
    const v = out[f];
    if (typeof v === 'string') (out as Record<string, unknown>)[f as string] = redact(v);
  }
  return out;
}
