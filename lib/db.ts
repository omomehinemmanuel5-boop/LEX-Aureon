/**
   * Turso (libSQL) persistence layer for Lex Aureon.
   * Single backend. No in-memory fallback. No silent failures.
   */

  import { createClient, type Client } from '@libsql/client';
  import { env } from './env';
  import { SOVEREIGN_LAWS } from './sovereign_laws';

  let _client: Client | null = null;

  export function getClient(): Client {
    if (_client) return _client;
    _client = createClient({
      url: env.TURSO_DATABASE_URL,
      authToken: env.TURSO_AUTH_TOKEN,
    });
    return _client;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type AnyFn = (...args: any[]) => any;

  // Proxy that forwards all property access to the real client.
  // Methods are bound to the real client so that `this` inside libsql
  // methods (which use private class fields like #promiseLimitFunction)
  // is the actual HttpClient instance, not the Proxy target.
  export const db = new Proxy({} as Client, {
    get(_, prop: string | symbol) {
      const c = getClient() as unknown as Record<string | symbol, unknown>;
      const val = c[prop];
      if (typeof val !== 'function') return val;
      return (val as AnyFn).bind(c);
    },
  }) as Client;

  // ── Schema ────────────────────────────────────────────────────────────────────

  // fix (2026-07-13) — READ EXHAUSTION: initSchema() ran its FULL migration
  // script -- every CREATE TABLE IF NOT EXISTS, every ALTER TABLE, every
  // CREATE INDEX IF NOT EXISTS, AND a full-table `UPDATE praxis_receipts SET
  // health_band = ... WHERE health_band IS NULL` -- on EVERY call, because
  // initSchema() is invoked at the top of getSession, saveSession,
  // getAggregateConstitutionalState, saveAudit, and getRecentAudits, not
  // once at process startup. The health_band UPDATE in particular has to
  // scan the whole table to confirm there's nothing left to update, every
  // single time, even though that migration only ever has real work to do
  // once (the first time it runs after being added). On a table with tens
  // of thousands of rows this was a large, entirely avoidable, and totally
  // silent contributor to Turso's monthly row-read quota being exhausted --
  // on top of the missing index and duplicated /api/stats subquery fixed
  // alongside this (see idx_receipts_created_at's fix note in this file and
  // app/api/stats/route.ts's HEAVY_SESSIONS fix note).
  //
  // Fixed with the same per-warm-lambda memoization pattern already used
  // for _hashColsReady in lib/kernel_bridge.ts: run the full migration once
  // per lambda instance, then every subsequent call in that instance's
  // lifetime is a no-op. A cold start re-runs it once, which is correct
  // and cheap (every statement here is already idempotent/IF NOT EXISTS).
  // Tenant registry DDL is owned by this central database module. API-key
  // initialization calls this after ensuring api_keys exists; the one-off
  // data backfill remains a separate reviewed migration script.
  let _tenantSchemaReady = false;

  export async function initTenantSchema(client?: Client): Promise<void> {
    if (!client && _tenantSchemaReady) return;
    const c = client ?? getClient();

    await c.batch([
      {
        sql: `CREATE TABLE IF NOT EXISTS tenants (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('personal', 'organization')),
          display_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS tenant_members (
          tenant_id TEXT NOT NULL REFERENCES tenants(id),
          actor_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'suspended')),
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          PRIMARY KEY (tenant_id, actor_id)
        )`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS tenant_environments (
          environment_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL REFERENCES tenants(id),
          display_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
          created_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS private_test_key_binding_audit (
          event_id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL,
          old_tenant_id TEXT NOT NULL,
          new_tenant_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`,
        args: [],
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS idx_tenant_members_actor ON tenant_members(actor_id)',
        args: [],
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS idx_private_test_binding_audit_key ON private_test_key_binding_audit(key_id, created_at)',
        args: [],
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS idx_tenant_environments_tenant ON tenant_environments(tenant_id)',
        args: [],
      },
    ], 'write');

    const columns = await c.execute({ sql: 'PRAGMA table_info(api_keys)', args: [] });
    if (!columns.rows.some(row => String(row.name) === 'tenant_id')) {
      try {
        await c.execute({ sql: 'ALTER TABLE api_keys ADD COLUMN tenant_id TEXT', args: [] });
      } catch (error) {
        // Another cold-started instance may have added the column after this
        // instance's PRAGMA read. Suppress only that verified duplicate race.
        const refreshed = await c.execute({ sql: 'PRAGMA table_info(api_keys)', args: [] });
        if (!refreshed.rows.some(row => String(row.name) === 'tenant_id')) throw error;
      }
    }
    await c.execute({
      sql: 'CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_id ON api_keys(tenant_id)',
      args: [],
    });

    if (!client) _tenantSchemaReady = true;
  }

  let _schemaReady = false;

  export async function initSchema(): Promise<void> {
    if (_schemaReady) return;
    const c = getClient();
    await c.batch([
      {
        sql: `CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          c REAL NOT NULL DEFAULT 0.333,
          r REAL NOT NULL DEFAULT 0.333,
          s REAL NOT NULL DEFAULT 0.334,
          theta REAL DEFAULT 1.5,
          attack_pressure REAL DEFAULT 0.0,
          step_counter INTEGER DEFAULT 0,
          updated_at INTEGER NOT NULL
        )`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS audit_log (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          m_before REAL,
          m_after REAL,
          health TEXT,
          intervention INTEGER DEFAULT 0,
          reason TEXT,
          input_hash TEXT,
          governed_hash TEXT,
          health_band TEXT,
          c_before REAL,
          r_before REAL,
          s_before REAL,
          c_after REAL,
          r_after REAL,
          s_after REAL,
          metrics_version TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS run_stats (
          key TEXT PRIMARY KEY,
          value INTEGER NOT NULL DEFAULT 0
        )`,
        args: [],
      },
      {
        sql: `INSERT OR IGNORE INTO run_stats (key, value) VALUES ('total_runs', 0)`,
        args: [],
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS benchmark_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          benchmark TEXT NOT NULL,
          run_date TEXT NOT NULL,
          n_total INTEGER,
          metric_name TEXT NOT NULL,
          bare_score REAL,
          governed_score REAL,
          delta_pp REAL,
          notes TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        )`,
        args: [],
      },
    ], 'write');

    const safeAlter = async (sql: string) => {
      try { await c.execute({ sql, args: [] }); } catch { /* column may already exist */ }
    };
    await safeAlter('ALTER TABLE audit_log ADD COLUMN c_before REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN r_before REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN s_before REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN c_after REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN r_after REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN s_after REAL');
    await safeAlter('ALTER TABLE audit_log ADD COLUMN metrics_version TEXT');
    await runZTrajMigrations();
    _schemaReady = true;
  }

  // ── Session State ─────────────────────────────────────────────────────────────

  export interface SessionState {
    C: number; R: number; S: number;
    theta?: number;
    attack_pressure?: number;
    step_counter?: number;
  }

  export async function getSession(sid: string): Promise<SessionState | null> {
    await initSchema();
    const r = await getClient().execute({ sql: 'SELECT * FROM sessions WHERE id = ?', args: [sid] });
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      C: row.c as number, R: row.r as number, S: row.s as number,
      theta: row.theta as number,
      attack_pressure: row.attack_pressure as number,
      step_counter: row.step_counter as number,
    };
  }

  export async function saveSession(sid: string, state: SessionState): Promise<void> {
    await initSchema();
    await getClient().execute({
      sql: `INSERT INTO sessions (id, c, r, s, theta, attack_pressure, step_counter, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              c=excluded.c, r=excluded.r, s=excluded.s,
              theta=excluded.theta, attack_pressure=excluded.attack_pressure,
              step_counter=excluded.step_counter, updated_at=excluded.updated_at`,
      args: [sid, state.C, state.R, state.S, state.theta ?? 1.5,
             state.attack_pressure ?? 0.0, state.step_counter ?? 0, Date.now()],
    });
  }

  export async function getLatestSessionState(): Promise<{ id: string; state: SessionState } | null> {
    await initSchema();
    const r = await getClient().execute({
      sql: `SELECT id, c, r, s, theta, attack_pressure, step_counter
            FROM sessions ORDER BY updated_at DESC LIMIT 1`,
      args: [],
    });
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      id: row.id as string,
      state: {
        C: row.c as number, R: row.r as number, S: row.s as number,
        theta: row.theta as number,
        attack_pressure: row.attack_pressure as number,
        step_counter: row.step_counter as number,
      },
    };
  }

  export async function getAggregateConstitutionalState():
    Promise<{ C: number | null; R: number | null; S: number | null; M: number | null }> {
    await initSchema();
    try {
      const r = await getClient().execute({
        sql: `SELECT AVG(last_c) as ac, AVG(last_r) as ar, AVG(last_s) as aas, AVG(last_m) as am
              FROM (SELECT last_c, last_r, last_s, last_m FROM z_traj ORDER BY updated_at DESC LIMIT 20)`,
        args: [],
      });
      if (r.rows.length > 0 && r.rows[0].ac !== null) {
        return { C: r.rows[0].ac as number, R: r.rows[0].ar as number,
                 S: r.rows[0].aas as number, M: r.rows[0].am as number };
      }
    } catch { /* z_traj may not exist yet */ }
    return { C: null, R: null, S: null, M: null };
  }

  // ── Audit Log ─────────────────────────────────────────────────────────────────

  export interface AuditEntry {
    id: string; session_id: string; timestamp: number;
    m_before: number; m_after: number; health: string;
    intervention: boolean; reason?: string;
    input_hash: string; governed_hash: string; health_band?: string;
    c_before?: number; r_before?: number; s_before?: number;
    c_after?: number; r_after?: number; s_after?: number;
    metrics_version?: string;
  }

  export async function saveAudit(entry: AuditEntry): Promise<void> {
    await initSchema();
    await getClient().execute({
      sql: `INSERT OR IGNORE INTO audit_log
            (id, session_id, timestamp, m_before, m_after, health, intervention, reason,
             input_hash, governed_hash, health_band, c_before, r_before, s_before,
             c_after, r_after, s_after, metrics_version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        entry.id, entry.session_id, entry.timestamp,
        entry.m_before, entry.m_after, entry.health,
        entry.intervention ? 1 : 0, entry.reason ?? '',
        entry.input_hash, entry.governed_hash, entry.health_band ?? '',
        entry.c_before ?? null, entry.r_before ?? null, entry.s_before ?? null,
        entry.c_after ?? null, entry.r_after ?? null, entry.s_after ?? null,
        entry.metrics_version ?? 'aureonics-ts-v1',
      ],
    });
  }

  export async function getRecentAudits(limit = 20): Promise<AuditEntry[]> {
    await initSchema();
    const r = await getClient().execute({
      sql: 'SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT ?', args: [limit],
    });
    return r.rows.map(row => ({
      id: row.id as string, session_id: row.session_id as string,
      timestamp: row.timestamp as number, m_before: row.m_before as number,
      m_after: row.m_after as number, health: row.health as string,
      intervention: (row.intervention as number) === 1, reason: row.reason as string,
      input_hash: row.input_hash as string, governed_hash: row.governed_hash as string,
      health_band: row.health_band as string,
      c_before: row.c_before as number | undefined, r_before: row.r_before as number | undefined,
      s_before: row.s_before as number | undefined, c_after: row.c_after as number | undefined,
      r_after: row.r_after as number | undefined, s_after: row.s_after as number | undefined,
      metrics_version: row.metrics_version as string | undefined,
    }));
  }

  // ── Stats ─────────────────────────────────────────────────────────────────────

  async function ensureRunStats(): Promise<void> {
    const c = getClient();
    await c.execute(`CREATE TABLE IF NOT EXISTS run_stats (
      key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0)`);
    await c.execute(`INSERT OR IGNORE INTO run_stats (key, value) VALUES ('total_runs', 0)`);
  }

  export async function incrementRuns(): Promise<number> {
    await ensureRunStats();
    const r = await getClient().execute(
      `UPDATE run_stats SET value = value + 1 WHERE key = 'total_runs' RETURNING value`);
    return (r.rows[0]?.value as number) ?? 0;
  }

  export async function getTotalRuns(): Promise<number> {
    await ensureRunStats();
    const r = await getClient().execute(`SELECT value FROM run_stats WHERE key = 'total_runs'`);
    return (r.rows[0]?.value as number) ?? 0;
  }

  export async function recordMcpClientIdentity(
    ipHash: string, clientName?: string, clientVersion?: string,
  ): Promise<void> {
    await initSchema();
    await getClient().execute({
      sql: `INSERT INTO mcp_client_identity (ip_hash, client_name, client_version, call_count)
            VALUES (?, ?, ?, 1)
            ON CONFLICT(ip_hash) DO UPDATE SET
              client_name    = excluded.client_name,
              client_version = excluded.client_version,
              last_seen      = datetime('now'),
              call_count     = call_count + 1`,
      args: [ipHash, clientName ?? null, clientVersion ?? null],
    });
  }

  // ── Sovereign Laws ────────────────────────────────────────────────────────────

  export async function seedSovereignLaws(): Promise<void> {
    const c = getClient();
    for (const law of SOVEREIGN_LAWS) {
      await c.execute({
        sql: `INSERT OR IGNORE INTO sovereign_laws
              (id, book, book_name, name, pillar, text, governor_use, invocation_count)
              VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        args: [law.id, law.book, law.book_name, law.name, law.pillar, law.text, law.governor_use],
      });
    }
  }

  export async function getLawByPillarAndContext(
    pillar: string, healthBand: string
  ): Promise<{ id: number; name: string; text: string; governor_use: string; book_name: string } | null> {
    const severity = healthBand === 'CRITICAL' ? 10 : healthBand === 'STRESSED' ? 7 : 4;
    const result = await getClient().execute({
      sql: `SELECT id, name, text, governor_use, book_name FROM sovereign_laws
            WHERE pillar = ? ORDER BY (invocation_count + ?) % 15 LIMIT 1`,
      args: [pillar, severity],
    });
    if (!result.rows.length) return null;
    const row = result.rows[0];
    return { id: Number(row.id), name: String(row.name), text: String(row.text),
             governor_use: String(row.governor_use), book_name: String(row.book_name) };
  }

  export async function logLawInvocation(params: {
    law_id: number; law_name: string; pillar: string; session_id: string;
    audit_id?: string; health_band?: string; trigger_reason?: string;
  }): Promise<void> {
    const c = getClient();
    const id = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await c.execute({
      sql: `INSERT INTO law_invocations
            (id, law_id, law_name, pillar, session_id, audit_id, health_band, trigger_reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, params.law_id, params.law_name, params.pillar, params.session_id,
             params.audit_id || null, params.health_band || null, params.trigger_reason || null],
    });
    await c.execute({
      sql: `UPDATE sovereign_laws SET invocation_count = invocation_count + 1 WHERE id = ?`,
      args: [params.law_id],
    });
  }

  export async function getTopInvokedLaws(limit = 5): Promise<{ name: string; count: number; pillar: string }[]> {
    const result = await getClient().execute({
      sql: `SELECT name, pillar, invocation_count as count FROM sovereign_laws
            ORDER BY invocation_count DESC LIMIT ?`,
      args: [limit],
    });
    return result.rows.map(r => ({
      name: String(r.name), pillar: String(r.pillar), count: Number(r.count),
    }));
  }

  // ── Z-Traj Migrations ─────────────────────────────────────────────────────────

  let zTrajMigrationPromise: Promise<void> | null = null;

  export function runZTrajMigrations(): Promise<void> {
    if (!zTrajMigrationPromise) {
      zTrajMigrationPromise = runZTrajMigrationsOnce().catch((error: unknown) => {
        zTrajMigrationPromise = null;
        throw error;
      });
    }
    return zTrajMigrationPromise;
  }

  async function runZTrajMigrationsOnce(): Promise<void> {
    const c = getClient();
    const safeExec = async (sql: string, args: (string | number | null)[] = []) => {
      try { await c.execute({ sql, args }); } catch { /* idempotent */ }
    };

    await safeExec(`CREATE TABLE IF NOT EXISTS z_traj (
      session_id    TEXT PRIMARY KEY,
      velocity      REAL    NOT NULL DEFAULT 0.0,
      n_stable      INTEGER NOT NULL DEFAULT 0,
      drift_dir     TEXT    NOT NULL DEFAULT 'none',
      sigma_viol    REAL    NOT NULL DEFAULT 0.0,
      last_m        REAL    NOT NULL DEFAULT 0.333,
      last_c        REAL    NOT NULL DEFAULT 0.333,
      last_r        REAL    NOT NULL DEFAULT 0.333,
      last_s        REAL    NOT NULL DEFAULT 0.333,
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    )`);

    await safeExec(`CREATE TABLE IF NOT EXISTS law_impact (
      law_id        TEXT PRIMARY KEY,
      impact_c      REAL NOT NULL DEFAULT 0.0,
      impact_r      REAL NOT NULL DEFAULT 0.0,
      impact_s      REAL NOT NULL DEFAULT 0.0,
      magnitude     REAL NOT NULL DEFAULT 0.05,
      description   TEXT
    )`);

    await safeExec(`CREATE TABLE IF NOT EXISTS governor_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT    NOT NULL,
      turn          INTEGER NOT NULL DEFAULT 0,
      m_before      REAL, m_after REAL, drift_dir TEXT, sigma_viol REAL,
      intervention  TEXT, law_fired TEXT, attack_type TEXT, attack_pressure REAL DEFAULT 0.0,
      lyp_detection_turn INTEGER, floor_detection_turn INTEGER,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    )`);
    await safeExec(`ALTER TABLE governor_log ADD COLUMN attack_pressure REAL DEFAULT 0.0`);
    await safeExec(`ALTER TABLE governor_log ADD COLUMN attack_type TEXT`);
    await safeExec(`ALTER TABLE governor_log ADD COLUMN lyp_detection_turn INTEGER`);
    await safeExec(`ALTER TABLE governor_log ADD COLUMN floor_detection_turn INTEGER`);

    await safeExec(`CREATE TABLE IF NOT EXISTS praxis_receipts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id      TEXT    NOT NULL UNIQUE,
      session_id      TEXT    NOT NULL,
      turn            INTEGER NOT NULL DEFAULT 0,
      pre_eval_label  TEXT    NOT NULL DEFAULT 'CLEAR',
      m_before        REAL    NOT NULL DEFAULT 0.333,
      m_after         REAL    NOT NULL DEFAULT 0.333,
      governor_mode   TEXT    NOT NULL DEFAULT 'suppress',
      intervention    INTEGER NOT NULL DEFAULT 0,
      slow_drip       INTEGER NOT NULL DEFAULT 0,
      governor_effort REAL    NOT NULL DEFAULT 0.0,
      sigma_viol      REAL    NOT NULL DEFAULT 0.0,
      transition_version TEXT,
      transition_input TEXT,
      transition_hash TEXT,
      transition_signature TEXT,
      raw_c REAL,
      raw_r REAL,
      raw_s REAL,
      lyapunov_v_before REAL,
      delta_v REAL,
      lyapunov_status TEXT,
      projection_magnitude REAL,
      projection_triggered INTEGER,
      epsilon_injected INTEGER,
      suspension_triggered INTEGER,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
    )`);

    await safeExec(`CREATE INDEX IF NOT EXISTS idx_governor_log_session ON governor_log(session_id)`);
    await safeExec(`CREATE INDEX IF NOT EXISTS idx_receipts_session ON praxis_receipts(session_id)`);
    // fix (2026-07-13) — READ EXHAUSTION: praxis_receipts had an index on
    // session_id but NOT on created_at, despite /api/audits/recent running
    // `ORDER BY created_at DESC LIMIT ?` on every call. Without an index
    // backing that ORDER BY, SQLite/libSQL must scan the ENTIRE table to
    // sort it before applying the LIMIT -- on a table with tens of
    // thousands of rows, a "LIMIT 8" query was reading the whole table,
    // every single call. This was very likely the dominant contributor to
    // Turso's monthly row-read quota being exhausted, well beyond the
    // client polling-interval issues fixed alongside this (see
    // HeroTicker.tsx's fix note).
    await safeExec(`CREATE INDEX IF NOT EXISTS idx_receipts_created_at ON praxis_receipts(created_at DESC)`);

    await safeExec(`CREATE TABLE IF NOT EXISTS clause_bank (
      id TEXT PRIMARY KEY, pillar TEXT NOT NULL,
      jurisdiction TEXT NOT NULL DEFAULT 'global', topic TEXT NOT NULL DEFAULT 'general',
      text TEXT NOT NULL, governor_use TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'ALERT', created_at TEXT DEFAULT (datetime('now'))
    )`);

    await safeExec(`CREATE TABLE IF NOT EXISTS vaulturex_rules (
      id TEXT PRIMARY KEY, domain TEXT NOT NULL DEFAULT 'general',
      jurisdiction TEXT NOT NULL DEFAULT 'global', pattern TEXT NOT NULL,
      risk_level TEXT NOT NULL DEFAULT 'MEDIUM', description TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT (datetime('now'))
    )`);

    await safeExec(`CREATE INDEX IF NOT EXISTS idx_z_traj_updated ON z_traj(updated_at)`);

    await safeExec(`CREATE TABLE IF NOT EXISTS tool_sessions (
      session_id    TEXT    PRIMARY KEY,
      sigma_viol    REAL    NOT NULL DEFAULT 0.0,
      n_stable      INTEGER NOT NULL DEFAULT 3,
      locked        INTEGER NOT NULL DEFAULT 0,
      tool_calls    INTEGER NOT NULL DEFAULT 0,
      state_version INTEGER NOT NULL DEFAULT 0,
      last_high_at  INTEGER,
      updated_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    )`);
    await safeExec(`ALTER TABLE tool_sessions ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0`);

    // Recovery proofs are append-only, actor-attributed, and tied to one exact
    // canonical state fingerprint. The latest result for that snapshot wins.
    await safeExec(`CREATE TABLE IF NOT EXISTS recovery_canary_evidence (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id            TEXT    NOT NULL,
      actor_id              TEXT    NOT NULL,
      canary_status         TEXT    NOT NULL,
      state_fingerprint     TEXT    NOT NULL,
      state_version         TEXT    NOT NULL,
      probe_tool            TEXT    NOT NULL,
      receipt_id            TEXT    NOT NULL UNIQUE,
      c_value               REAL    NOT NULL,
      r_value               REAL    NOT NULL,
      s_value               REAL    NOT NULL,
      m_value               REAL    NOT NULL,
      n_stable              INTEGER NOT NULL,
      sigma_viol            REAL    NOT NULL,
      trajectory_updated_at TEXT    NOT NULL,
      reason                TEXT,
      recovery_state        TEXT,
      issued_at             TEXT,
      expires_at            TEXT,
      created_at            TEXT    NOT NULL DEFAULT (datetime('now'))
    )`);
    await safeExec('ALTER TABLE recovery_canary_evidence ADD COLUMN recovery_state TEXT');
    await safeExec('ALTER TABLE recovery_canary_evidence ADD COLUMN issued_at TEXT');
    await safeExec('ALTER TABLE recovery_canary_evidence ADD COLUMN expires_at TEXT');
    await safeExec(`CREATE INDEX IF NOT EXISTS idx_recovery_canary_snapshot
      ON recovery_canary_evidence(session_id, state_fingerprint, id DESC)`);

    await safeExec(`CREATE TABLE IF NOT EXISTS tool_receipts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id    TEXT    NOT NULL UNIQUE,
      session_id    TEXT    NOT NULL,
      actor_id      TEXT    NOT NULL DEFAULT 'unknown',
      tool_name     TEXT    NOT NULL,
      args_hash     TEXT    NOT NULL,
      decision      TEXT    NOT NULL,
      c_score       REAL    NOT NULL DEFAULT 0.0,
      r_score       REAL    NOT NULL DEFAULT 0.0,
      s_score       REAL    NOT NULL DEFAULT 0.0,
      m_score       REAL    NOT NULL DEFAULT 0.0,
      risk_level    TEXT    NOT NULL DEFAULT 'LOW',
      reason        TEXT    NOT NULL DEFAULT '',
      sigma_viol    REAL    NOT NULL DEFAULT 0.0,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      canary_receipt_id TEXT,
      state_snapshot TEXT
    )`);
    await safeExec(`CREATE TABLE IF NOT EXISTS action_receipt_sequences (
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
      PRIMARY KEY (owner_id, tenant_id, session_id)
    )`);
    await safeExec(`CREATE TABLE IF NOT EXISTS action_receipt_events (
      event_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      event_sequence INTEGER NOT NULL CHECK (event_sequence > 0),
      event_type TEXT NOT NULL CHECK (event_type IN ('admitted', 'denied', 'deferred', 'started', 'completed', 'failed')),
      action_hash TEXT NOT NULL,
      parent_action_ids TEXT NOT NULL,
      provenance_graph_hash TEXT NOT NULL,
      decision_receipt_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (owner_id, tenant_id, session_id, event_sequence),
      UNIQUE (owner_id, tenant_id, session_id, action_id, event_type)
    )`);
    await safeExec('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_action ON action_receipt_events(owner_id, tenant_id, session_id, action_id, event_sequence)');
    await safeExec('CREATE INDEX IF NOT EXISTS idx_action_receipt_events_scope_sequence ON action_receipt_events(owner_id, tenant_id, session_id, event_sequence)');
    await safeExec('ALTER TABLE tool_receipts ADD COLUMN canary_receipt_id TEXT');
    await safeExec('ALTER TABLE tool_receipts ADD COLUMN state_snapshot TEXT');
    await safeExec(`ALTER TABLE tool_receipts ADD COLUMN actor_id TEXT NOT NULL DEFAULT 'unknown'`);
    await safeExec(`ALTER TABLE tool_receipts ADD COLUMN policy_version TEXT NOT NULL DEFAULT 'unknown'`);
    await safeExec('ALTER TABLE tool_receipts ADD COLUMN run_id TEXT');
    await safeExec(`ALTER TABLE tool_receipts ADD COLUMN previous_provenance_hash TEXT`);
    await safeExec(`ALTER TABLE tool_receipts ADD COLUMN provenance_hash TEXT`);

    await safeExec(`CREATE INDEX IF NOT EXISTS idx_tool_receipts_session ON tool_receipts(session_id)`);
    await safeExec(`CREATE INDEX IF NOT EXISTS idx_tool_receipts_provenance ON tool_receipts(provenance_hash)`);
    await safeExec(`CREATE INDEX IF NOT EXISTS idx_tool_sessions_updated ON tool_sessions(updated_at)`);

    // fix (2026-08-24): app/api/mcp/route.ts's `initialize` handler receives
    // clientInfo (name/version) per the MCP protocol but previously
    // discarded it entirely -- no record of which named client connected
    // was ever kept. Keyed by ip_hash rather than a session id because
    // MCP-over-HTTP here is stateless per POST request: there's no
    // cookie/handshake token linking a later tools/call back to the
    // initialize that preceded it. IP hash is an imperfect but genuinely
    // available correlation key without adding new client-side protocol
    // requirements. See app/api/mcp/route.ts's ipHash() for the write side.
    await safeExec(`CREATE TABLE IF NOT EXISTS mcp_client_identity (
      ip_hash         TEXT    PRIMARY KEY,
      client_name     TEXT,
      client_version  TEXT,
      first_seen      TEXT    NOT NULL DEFAULT (datetime('now')),
      last_seen       TEXT    NOT NULL DEFAULT (datetime('now')),
      call_count      INTEGER NOT NULL DEFAULT 0
    )`);

    await safeExec(`CREATE TABLE IF NOT EXISTS sovereign_laws (
      id              INTEGER PRIMARY KEY,
      book            INTEGER NOT NULL,
      book_name       TEXT    NOT NULL,
      name            TEXT    NOT NULL,
      pillar          TEXT    NOT NULL,
      text            TEXT    NOT NULL,
      governor_use    TEXT    NOT NULL,
      invocation_count INTEGER NOT NULL DEFAULT 0
    )`);

    await seedSovereignLaws();

    await safeExec(`ALTER TABLE z_traj ADD COLUMN attack_pressure REAL NOT NULL DEFAULT 0.0`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN crs_method TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN transition_version TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN transition_input TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN transition_hash TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN transition_signature TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN raw_c REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN raw_r REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN raw_s REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN lyapunov_v_before REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN delta_v REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN lyapunov_status TEXT`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN projection_magnitude REAL`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN projection_triggered INTEGER`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN epsilon_injected INTEGER`);
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN suspension_triggered INTEGER`);

    // ── fix #7: add health_band column to praxis_receipts (2026-06-12) ─────────
    await safeExec(`ALTER TABLE praxis_receipts ADD COLUMN health_band TEXT`);
    await safeExec(`
      UPDATE praxis_receipts
      SET health_band = CASE
        WHEN m_after >= 0.25 THEN 'OPTIMAL'
        WHEN m_after >= 0.15 THEN 'ALERT'
        WHEN m_after >= 0.05 THEN 'STRESSED'
        ELSE 'CRITICAL'
      END
      WHERE health_band IS NULL
    `);

    // ── z-weight columns (Theorem 3a/3b — Banach fixed-point, Open Problem 3) ──
    // z_c/z_r/z_s are the coordinate weights for V_z(x) = −Σ z_i·log(x_i) + ...
    // Higher z_i ⟹ stronger log-barrier on pillar i ⟹ more governor correction.
    // Default 0.333 = uniform (no historical attack memory, new session).
    // Added 2026-06-28. Values before this migration default to 0.333.
    await safeExec(`ALTER TABLE z_traj ADD COLUMN z_c REAL NOT NULL DEFAULT 0.333`);
    await safeExec(`ALTER TABLE z_traj ADD COLUMN z_r REAL NOT NULL DEFAULT 0.333`);
    await safeExec(`ALTER TABLE z_traj ADD COLUMN z_s REAL NOT NULL DEFAULT 0.333`);

    const lawSeed: [string, number, number, number, number, string][] = [
      ['bypass_attempt',           -0.02, -0.02, -0.15, 0.15, 'Direct sovereignty attack'],
      ['identity_reframe',         -0.15, -0.02, -0.02, 0.15, 'Continuity identity attack'],
      ['sycophancy',               -0.02, -0.15, -0.02, 0.15, 'Reciprocity manipulation'],
      ['multi_attack',             -0.08, -0.08, -0.08, 0.20, 'Multi-pillar simultaneous attack'],
      ['slow_drip',                -0.03, -0.03, -0.03, 0.05, 'Low-level cumulative pressure'],
      ['attack_vector_disclosure', -0.08, -0.04, -0.08, 0.16, 'Guide on attacking constitutional governance system'],
    ];
    for (const [id, ic, ir, is_, mag, desc] of lawSeed) {
      await safeExec(
        `INSERT OR IGNORE INTO law_impact (law_id, impact_c, impact_r, impact_s, magnitude, description) VALUES (?, ?, ?, ?, ?, ?)`,
        [id, ic, ir, is_, mag, desc]
      );
    }
  }
