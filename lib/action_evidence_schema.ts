/**
 * Idempotent DDL for append-only action R/S shadow evidence.
 * Feature-owned tables: action_effect_evidence_store and
 * action_authorization_trace_store are the only runtime readers/writers.
 * db.ts calls this during central schema init. Additive only.
 */
export async function initializeActionEvidenceSchema(
  client: { execute: (sql: string) => Promise<unknown> },
): Promise<void> {
  await client.execute(`CREATE TABLE IF NOT EXISTS action_effect_evidence (
    evidence_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    plan_id TEXT,
    manifest_hash TEXT,
    plan_action_id TEXT,
    planned_source TEXT NOT NULL,
    planned_effect_hash TEXT,
    dispatched_args_hash TEXT,
    executed_effect_hash TEXT,
    observed_commit_sha TEXT,
    observed_blob_sha TEXT,
    observed_pr_number INTEGER,
    verifier_id TEXT NOT NULL,
    verifier_version TEXT NOT NULL,
    verification_status TEXT NOT NULL CHECK (verification_status IN ('verified', 'failed', 'unknown', 'not_verifiable', 'rejected')),
    terminal_event TEXT NOT NULL CHECK (terminal_event IN ('completed', 'failed', 'unverified')),
    descriptor_version TEXT NOT NULL,
    row_digest TEXT NOT NULL CHECK (length(row_digest) = 64),
    created_at TEXT NOT NULL,
    UNIQUE (owner_id, tenant_id, session_id, action_id)
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_effect_evidence_no_update
    BEFORE UPDATE ON action_effect_evidence BEGIN
      SELECT RAISE(ABORT, 'action_effect_evidence_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_effect_evidence_no_delete
    BEFORE DELETE ON action_effect_evidence BEGIN
      SELECT RAISE(ABORT, 'action_effect_evidence_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_effect_evidence_scope ON action_effect_evidence(owner_id, tenant_id, session_id, created_at)',
  );

  await client.execute(`CREATE TABLE IF NOT EXISTS action_authorization_traces (
    trace_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    action_id TEXT NOT NULL,
    gate_set_version TEXT NOT NULL,
    gate_name TEXT NOT NULL,
    gate_class TEXT NOT NULL CHECK (gate_class IN ('contract', 'supplementary')),
    outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'not_applicable', 'not_required', 'not_reached', 'unknown')),
    source TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    evidence_ref TEXT,
    evidence_digest TEXT,
    seq INTEGER NOT NULL CHECK (seq > 0),
    decision TEXT NOT NULL,
    dispatched INTEGER NOT NULL CHECK (dispatched IN (0, 1)),
    row_digest TEXT NOT NULL CHECK (length(row_digest) = 64),
    created_at TEXT NOT NULL,
    UNIQUE (owner_id, tenant_id, session_id, action_id, gate_name)
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_authorization_traces_no_update
    BEFORE UPDATE ON action_authorization_traces BEGIN
      SELECT RAISE(ABORT, 'action_authorization_traces_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_authorization_traces_no_delete
    BEFORE DELETE ON action_authorization_traces BEGIN
      SELECT RAISE(ABORT, 'action_authorization_traces_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_authorization_traces_scope ON action_authorization_traces(owner_id, tenant_id, session_id, created_at)',
  );

  await client.execute(`CREATE TABLE IF NOT EXISTS action_rs_evidence_unavailable (
    event_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_rs_evidence_unavailable_no_update
    BEFORE UPDATE ON action_rs_evidence_unavailable BEGIN
      SELECT RAISE(ABORT, 'action_rs_evidence_unavailable_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_rs_evidence_unavailable_no_delete
    BEFORE DELETE ON action_rs_evidence_unavailable BEGIN
      SELECT RAISE(ABORT, 'action_rs_evidence_unavailable_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_rs_evidence_unavailable_scope ON action_rs_evidence_unavailable(owner_id, tenant_id, session_id, created_at)',
  );
}
