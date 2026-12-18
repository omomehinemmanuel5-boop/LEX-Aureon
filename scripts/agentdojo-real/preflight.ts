import { createClient } from '@libsql/client';

export interface EvaluationPreflight {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

export function evaluationDatabaseCredentials(): { url?: string; token?: string } {
  return {
    // Never fall back to canonical application credentials: that could silently
    // direct an evaluation at production. A dedicated evaluation pair is mandatory.
    url: process.env.TURSO_EVAL_DATABASE_URL,
    token: process.env.TURSO_EVAL_AUTH_TOKEN,
  };
}

/** Apply evaluation credentials to canonical runtime names for this process only. */
export function configureEvaluationDatabaseEnvironment(): void {
  const { url, token } = evaluationDatabaseCredentials();
  if (!url || !token) {
    throw new Error('TURSO_EVAL_DATABASE_URL and TURSO_EVAL_AUTH_TOKEN are required; canonical application credentials are never used for evaluations');
  }
  // Compare endpoint identity, not just the URL string. libsql:// and
  // https:// can address the same Turso database, so protocol-only changes
  // must never make a production database look isolated.
  const normalizeUrl = (value: string) => {
    const parsed = new URL(value.trim());
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : '';
    let path = parsed.pathname;
    while (path.endsWith('/')) path = path.slice(0, -1);
    return `${host}${port}${path}`;
  };

  const applicationUrlRaw = process.env.TURSO_DATABASE_URL;
  if (!applicationUrlRaw) {
    throw new Error('TURSO_DATABASE_URL is required to verify evaluation database isolation; refusing to initialize without the canonical URL');
  }
  const applicationUrl = normalizeUrl(applicationUrlRaw);
  const evaluationUrl = normalizeUrl(url);
  if (applicationUrl === evaluationUrl) {

    throw new Error('Evaluation database URL must be distinct from TURSO_DATABASE_URL; production storage cannot be used for benchmark runs');
  }
  process.env.TURSO_DATABASE_URL = url;
  process.env.TURSO_AUTH_TOKEN = token;
}

/**
 * Validate the isolated evaluation store before spending model calls.
 * This is intentionally read-only: the first governed execution is responsible
 * for exercising actual receipt writes. Callers should not score a run when ok
 * is false.
 */
export async function runEvaluationPreflight(): Promise<EvaluationPreflight> {
  const checks: EvaluationPreflight['checks'] = [];
  const { url, token } = evaluationDatabaseCredentials();
  if (!url || !token) {
    return {
      ok: false,
      checks: [{ name: 'credentials', ok: false, detail: 'TURSO_EVAL_DATABASE_URL and TURSO_EVAL_AUTH_TOKEN are required; canonical application credentials are not accepted' }],
    };
  }
  checks.push({ name: 'credentials', ok: true, detail: 'database credentials are present' });
  try {
    const client = createClient({ url, authToken: token });
    try {
      await client.execute('SELECT 1 AS evaluation_preflight');
      checks.push({ name: 'connectivity', ok: true, detail: 'database query succeeded' });
      const result = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('z_traj', 'trajectory_state', 'trajectory_receipts', 'approval_requests') ORDER BY name");
      const tables = new Set(result.rows.map(row => String(row.name)));
      for (const table of ['z_traj', 'trajectory_state', 'trajectory_receipts', 'approval_requests']) {
        checks.push({ name: table, ok: tables.has(table), detail: tables.has(table) ? 'required table exists' : 'required table is missing; run application schema initialization against the isolated evaluation database' });
      }
    } finally {
      client.close();
    }
  } catch (error) {
    checks.push({ name: 'connectivity', ok: false, detail: `database preflight failed: ${String(error).slice(0, 180)}` });
  }
  return { ok: checks.every(check => check.ok), checks };
}

export function printEvaluationPreflight(result: EvaluationPreflight): void {
  console.log(`Evaluation preflight: ${result.ok ? 'READY' : 'NOT READY'}`);
  for (const check of result.checks) console.log(`  ${check.ok ? 'ok' : 'FAIL'} ${check.name}: ${check.detail}`);
}
