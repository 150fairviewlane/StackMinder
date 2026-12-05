// All settings come from environment variables (Replit Secrets).
// Nothing secret is ever written in the code.

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : undefined;
}

export const config = {
  /** How many proxies sit in front of the app (Replit: 1). */
  get trustProxy() {
    const v = env('TRUST_PROXY');
    return v === undefined ? 1 : /^\d+$/.test(v) ? Number(v) : v === 'true';
  },
  /** Supabase's CA certificate (PEM). When set, the database connection is fully verified. */
  get databaseCaCert() {
    return env('SUPABASE_DB_CA_CERT')?.replace(/\\n/g, '\n');
  },
  /** Voyage AI key for semantic search (optional). */
  get voyageApiKey() {
    return env('VOYAGE_API_KEY');
  },
  get embeddingModel() {
    return env('EMBEDDING_MODEL') ?? 'voyage-4-lite';
  },
  /** Lessons found only by meaning must be at least this similar (0 to 1). */
  get semanticMinSimilarity() {
    return Number(env('SEMANTIC_MIN_SIMILARITY') ?? 0.55);
  },
  get port() {
    return Number(env('PORT') ?? 3000);
  },
  /** Supabase Postgres connection string (Session pooler). */
  get databaseUrl() {
    return env('SUPABASE_DB_URL') ?? env('DATABASE_URL');
  },
  get supabaseUrl() {
    return env('SUPABASE_URL');
  },
  get supabaseAnonKey() {
    return env('SUPABASE_ANON_KEY');
  },
  /** Public address of the app, e.g. https://dejafixed.replit.app */
  get appUrl() {
    return (env('APP_URL') ?? `http://localhost:${this.port}`).replace(/\/$/, '');
  },
  /** 32+ character secret used to encrypt third-party tokens at rest. */
  get encryptionKey() {
    return env('ENCRYPTION_KEY');
  },
  get cronSecret() {
    return env('CRON_SECRET');
  },
  get anthropicApiKey() {
    return env('ANTHROPIC_API_KEY');
  },
  get extractionModel() {
    return env('EXTRACTION_MODEL') ?? 'claude-haiku-5-5';
  },
  get stripeSecretKey() {
    return env('STRIPE_SECRET_KEY');
  },
  get stripeWebhookSecret() {
    return env('STRIPE_WEBHOOK_SECRET');
  },
  stripePrice(key: 'builder_monthly' | 'builder_yearly' | 'founding_monthly'): string | undefined {
    return env(`STRIPE_PRICE_${key.toUpperCase()}`);
  },
  get resendApiKey() {
    return env('RESEND_API_KEY');
  },
  get digestFrom() {
    return env('DIGEST_FROM_EMAIL') ?? 'DejaFixed <digest@dejafixed.com>';
  },
  /** How far back importers look, in days (brief: 60 to 90). */
  get importWindowDays() {
    return Math.min(90, Math.max(1, Number(env('IMPORT_WINDOW_DAYS') ?? 90)));
  },
  get runBackgroundJobs() {
    return env('RUN_BACKGROUND_JOBS') !== 'false';
  },
};
