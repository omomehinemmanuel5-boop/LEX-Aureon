/**
 * Idempotent DDL for the immutable action-plan manifest store.
 * Feature-owned table: lib/agents/action_plan_manifest_store.ts is the only
 * runtime reader/writer. db.ts calls this during central schema init.
 */
export async function initializeActionPlanManifestSchema(
  client: { execute: (sql: string) => Promise<unknown> },
): Promise<void> {
  await client.execute(`CREATE TABLE IF NOT EXISTS action_plan_manifests (
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('internal_tool_batch', 'approved_durable_plan')),
    manifest_hash TEXT NOT NULL CHECK (length(manifest_hash) = 64),
    manifest_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, tenant_id, session_id, plan_id)
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifests_no_update
    BEFORE UPDATE ON action_plan_manifests BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifests_no_delete
    BEFORE DELETE ON action_plan_manifests BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_plan_manifests_scope ON action_plan_manifests(owner_id, tenant_id, session_id, created_at)',
  );
  await client.execute(`CREATE TABLE IF NOT EXISTS action_plan_manifest_coverage_loss (
    event_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifest_coverage_loss_no_update
    BEFORE UPDATE ON action_plan_manifest_coverage_loss BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_coverage_loss_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifest_coverage_loss_no_delete
    BEFORE DELETE ON action_plan_manifest_coverage_loss BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_coverage_loss_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_plan_manifest_coverage_loss_scope ON action_plan_manifest_coverage_loss(owner_id, tenant_id, session_id, created_at)',
  );
  await client.execute(`CREATE TABLE IF NOT EXISTS action_plan_manifest_coverage_incomplete (
    event_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifest_coverage_incomplete_no_update
    BEFORE UPDATE ON action_plan_manifest_coverage_incomplete BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_coverage_incomplete_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_plan_manifest_coverage_incomplete_no_delete
    BEFORE DELETE ON action_plan_manifest_coverage_incomplete BEGIN
      SELECT RAISE(ABORT, 'action_plan_manifest_coverage_incomplete_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_plan_manifest_coverage_incomplete_scope ON action_plan_manifest_coverage_incomplete(owner_id, tenant_id, session_id, created_at)',
  );
  await client.execute(`CREATE TABLE IF NOT EXISTS action_coverage_unavailable_evidence (
    event_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_coverage_unavailable_evidence_no_update
    BEFORE UPDATE ON action_coverage_unavailable_evidence BEGIN
      SELECT RAISE(ABORT, 'action_coverage_unavailable_evidence_immutable');
    END`);
  await client.execute(`CREATE TRIGGER IF NOT EXISTS action_coverage_unavailable_evidence_no_delete
    BEFORE DELETE ON action_coverage_unavailable_evidence BEGIN
      SELECT RAISE(ABORT, 'action_coverage_unavailable_evidence_immutable');
    END`);
  await client.execute(
    'CREATE INDEX IF NOT EXISTS idx_action_coverage_unavailable_evidence_scope ON action_coverage_unavailable_evidence(owner_id, tenant_id, session_id, created_at)',
  );
}
