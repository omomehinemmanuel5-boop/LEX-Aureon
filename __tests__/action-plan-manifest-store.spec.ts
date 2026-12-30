import { beforeEach, describe, expect, it, vi } from 'vitest';

type StoredRow = {
  owner_id: string; tenant_id: string; session_id: string; plan_id: string;
  source: string; manifest_hash: string; manifest_json: string; created_at: string;
};
const mocks = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/db', () => ({ getClient: () => mocks.client }));

import { createActionPlanManifest, readActionPlanManifest } from '@/lib/agents/action_plan_manifest_store';

function makeClient() {
  const rows: StoredRow[] = [];
  const ddl: string[] = [];
  const key = (r: Pick<StoredRow, 'owner_id'|'tenant_id'|'session_id'|'plan_id'>) =>
    [r.owner_id,r.tenant_id,r.session_id,r.plan_id].join('|');
  const select = (args: unknown[], source: StoredRow[]) => source.filter(r =>
    r.owner_id === args[0] && r.tenant_id === args[1]
    && r.session_id === args[2] && r.plan_id === args[3]);
  return {
    rows, ddl,
    async execute({sql,args}:{sql:string;args:unknown[]}) {
      ddl.push(sql);
      if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE TRIGGER') || sql.startsWith('CREATE INDEX')) return {rowsAffected:0,rows:[]};
      if (sql.includes('FROM action_plan_manifests')) return {rows:select(args,rows)};
      throw new Error('unhandled_sql:'+sql);
    },
    async transaction() {
      const staged=[...rows];
      let closed=false;
      return {
        async execute({sql,args}:{sql:string;args:unknown[]}) {
          if(closed) throw new Error('transaction_closed');
          if(sql.startsWith('INSERT OR IGNORE INTO action_plan_manifests')) {
            const row:StoredRow={
              owner_id:String(args[0]),tenant_id:String(args[1]),session_id:String(args[2]),
              plan_id:String(args[3]),source:String(args[4]),manifest_hash:String(args[5]),
              manifest_json:String(args[6]),created_at:String(args[7]),
            };
            if(!staged.some(existing=>key(existing)===key(row))) staged.push(row);
            return {rowsAffected:1,rows:[]};
          }
          if(sql.includes('FROM action_plan_manifests')) return {rows:select(args,staged)};
          throw new Error('unhandled_transaction_sql:'+sql);
        },
        async commit(){closed=true;rows.splice(0,rows.length,...staged);},
        async rollback(){closed=true;},
      };
    },
  };
}

const digest='a'.repeat(64);
const base={
  ownerId:'owner-a',tenantId:'tenant-a',sessionId:'session-a',
  manifest:{
    schemaVersion:1 as const,planId:'plan-a',source:'internal_tool_batch' as const,
    createdAt:'2026-12-26T00:00:00.000Z',
    actions:[
      {actionId:'action-a',toolName:'read_file',argsHash:digest,effectHash:null,parentActionIds:[],evidenceId:'evidence-a'},
      {actionId:'action-b',toolName:'write_file',argsHash:'b'.repeat(64),effectHash:'c'.repeat(64),parentActionIds:['action-a'],evidenceId:'evidence-b'},
    ],
  },
};

describe('immutable scoped action plan manifest store',()=>{
  let client:ReturnType<typeof makeClient>;
  beforeEach(()=>{client=makeClient();mocks.client=client;});

  it('stores a canonical, hashed manifest and reads it only in its exact scope',async()=>{
    const created=await createActionPlanManifest(base);
    expect(created.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.manifest).toEqual(base.manifest);
    expect(await readActionPlanManifest({ownerId:base.ownerId,tenantId:base.tenantId,sessionId:base.sessionId,planId:'plan-a'})).toEqual(created);
    expect(await readActionPlanManifest({ownerId:'other-owner',tenantId:base.tenantId,sessionId:base.sessionId,planId:'plan-a'})).toBeNull();
  });

  it('treats exact retries as idempotent and rejects plan-id rebinding',async()=>{
    const first=await createActionPlanManifest(base);
    const retry=await createActionPlanManifest(base);
    expect(retry.manifestHash).toBe(first.manifestHash);
    const changed={...base,manifest:{...base.manifest,actions:[{...base.manifest.actions[0],argsHash:'d'.repeat(64)},base.manifest.actions[1]]}};
    await expect(createActionPlanManifest(changed)).rejects.toThrow('action_plan_manifest_conflict');
  });

  it('rejects duplicate, malformed and forward dependency evidence',async()=>{
    const duplicate={...base,manifest:{...base.manifest,actions:[base.manifest.actions[0],{...base.manifest.actions[1],evidenceId:'evidence-a'}]}};
    await expect(createActionPlanManifest(duplicate)).rejects.toThrow('action_plan_manifest_duplicate_identity');
    const malformed={...base,manifest:{...base.manifest,actions:[{...base.manifest.actions[0],argsHash:'not-a-hash'}]}};
    await expect(createActionPlanManifest(malformed)).rejects.toThrow('action_plan_manifest_action_invalid');
    const forward={...base,manifest:{...base.manifest,actions:[{...base.manifest.actions[0],parentActionIds:['action-b']},base.manifest.actions[1]]}};
    await expect(createActionPlanManifest(forward)).rejects.toThrow('action_plan_manifest_parent_order_invalid');
  });

  it('creates database-level append-only guards',async()=>{
    await createActionPlanManifest(base);
    expect(client.ddl.some(sql=>sql.includes('action_plan_manifests_no_update'))).toBe(true);
    expect(client.ddl.some(sql=>sql.includes('action_plan_manifests_no_delete'))).toBe(true);
  });

  it('rejects sparse parent action ID arrays',async()=>{
    const sparseParents=new Array<string>(1);
    const sparse={...base,manifest:{...base.manifest,actions:[{...base.manifest.actions[0],parentActionIds:sparseParents}]}};
    await expect(createActionPlanManifest(sparse)).rejects.toThrow('action_plan_manifest_action_invalid');
  });
});
