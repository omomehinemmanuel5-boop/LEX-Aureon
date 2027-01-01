import { AsyncLocalStorage } from 'async_hooks';
import type { ActionAuthorizationTrace } from './action_evaluator';

export const GATE_SET_VERSION = 'action-authorization-gates-v1' as const;

export const CONTRACT_GATES = [
  'principal', 'owner', 'tenant', 'session',
  'capability', 'policy', 'mandate', 'approval',
] as const;

export const SUPPLEMENTARY_GATES = [
  'provenance', 'canonical', 'action_crs', 'plan_binding', 'permit', 'receipt',
] as const;

export type ContractGateName = typeof CONTRACT_GATES[number];
export type SupplementaryGateName = typeof SUPPLEMENTARY_GATES[number];
export type GateName = ContractGateName | SupplementaryGateName;
export type GateOutcome = 'pass' | 'fail' | 'not_applicable' | 'not_required' | 'not_reached' | 'unknown';
export type GateClass = 'contract' | 'supplementary';

export interface GateRecord {
  gateName: GateName;
  gateClass: GateClass;
  outcome: GateOutcome;
  source: string;
  reasonCode: string;
  evidenceRef: string | null;
  evidenceDigest: string | null;
  seq: number;
}

export interface GateTraceSnapshot {
  actionId: string;
  ownerId: string;
  tenantId: string;
  sessionId: string;
  actorId: string;
  decision: string;
  dispatched: boolean;
  gates: GateRecord[];
}

const CONTRACT_SET = new Set<string>(CONTRACT_GATES);

export class GateTraceCollector {
  readonly actionId: string;
  readonly ownerId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly actorId: string;
  private seq = 0;
  private readonly gates = new Map<GateName, GateRecord>();
  decision = 'UNKNOWN';
  dispatched = false;

  constructor(input: {
    actionId: string;
    ownerId: string;
    tenantId: string;
    sessionId: string;
    actorId: string;
  }) {
    this.actionId = input.actionId;
    this.ownerId = input.ownerId;
    this.tenantId = input.tenantId;
    this.sessionId = input.sessionId;
    this.actorId = input.actorId;
  }

  record(
    gateName: GateName,
    outcome: GateOutcome,
    source: string,
    reasonCode: string,
    evidenceRef: string | null = null,
    evidenceDigest: string | null = null,
  ): void {
    const existing = this.gates.get(gateName);
    if (existing && existing.outcome === 'fail') return;
    this.seq += 1;
    this.gates.set(gateName, {
      gateName,
      gateClass: CONTRACT_SET.has(gateName) ? 'contract' : 'supplementary',
      outcome,
      source,
      reasonCode,
      evidenceRef,
      evidenceDigest,
      seq: existing?.seq ?? this.seq,
    });
  }

  hasGate(gateName: GateName): boolean {
    return this.gates.has(gateName);
  }

  recordIdentity(input: {
    actorId: string;
    ownerId: string;
    tenantId: string;
    sessionId: string;
  }): void {
    const source = identitySource(input.actorId);
    this.record('principal', input.actorId.trim() ? 'pass' : 'fail', source, input.actorId.trim() ? 'principal_authenticated' : 'principal_missing');
    this.record('owner', input.ownerId.trim() ? 'pass' : 'fail', source, input.ownerId.trim() ? 'owner_authenticated' : 'owner_missing');
    this.record('tenant', input.tenantId.trim() ? 'pass' : 'fail', source, input.tenantId.trim() ? 'tenant_authenticated' : 'tenant_missing');
    this.record('session', input.sessionId.trim() ? 'pass' : 'fail', source, input.sessionId.trim() ? 'session_authenticated' : 'session_missing');
  }

  failIdentityFromReason(reason: string): void {
    const text = reason.toLowerCase();
    if (text.includes('another tenant')) {
      this.record('tenant', 'fail', 'approval_scope', 'tenant_mismatch');
    }
    if (text.includes('another owner')) {
      this.record('owner', 'fail', 'approval_scope', 'owner_mismatch');
    }
    if (text.includes('another session')) {
      this.record('session', 'fail', 'approval_scope', 'session_mismatch');
    }
  }

  markRemainingNotReached(): void {
    for (const gate of [...CONTRACT_GATES, ...SUPPLEMENTARY_GATES]) {
      if (!this.gates.has(gate)) {
        this.record(gate, 'not_reached', 'executor', 'not_reached');
      }
    }
  }

  snapshot(decision: string, dispatched: boolean): GateTraceSnapshot {
    this.decision = decision;
    this.dispatched = dispatched;
    this.markRemainingNotReached();
    return {
      actionId: this.actionId,
      ownerId: this.ownerId,
      tenantId: this.tenantId,
      sessionId: this.sessionId,
      actorId: this.actorId,
      decision,
      dispatched,
      gates: [...this.gates.values()].sort((a, b) => a.seq - b.seq),
    };
  }
}

const storage = new AsyncLocalStorage<GateTraceCollector>();

export function currentGateTrace(): GateTraceCollector | undefined {
  return storage.getStore();
}

export function withGateTrace<T>(collector: GateTraceCollector, fn: () => Promise<T>): Promise<T> {
  return storage.run(collector, fn);
}

export function identitySource(actorId: string): string {
  if (actorId === 'operator' || actorId.startsWith('operator:')) return 'operator';
  if (actorId.startsWith('api_key:')) return 'api_key';
  if (actorId === 'internal-agent' || actorId.startsWith('internal-agent')) return 'internal_agent';
  if (actorId.startsWith('oauth:')) return 'oauth';
  if (actorId.startsWith('mcp_session:')) return 'mcp_session';
  return 'authenticated_actor';
}

export function gatePassesContract(outcome: GateOutcome): boolean | null {
  if (outcome === 'unknown') return null;
  return outcome === 'pass' || outcome === 'not_applicable' || outcome === 'not_required';
}

export function mapTraceToAuthorization(
  traceId: string,
  gates: GateRecord[],
): { status: 'ok' | 'unavailable' | 'invalid'; authorization: ActionAuthorizationTrace | null; reason: string } {
  const byName = new Map(gates.map(gate => [gate.gateName, gate]));
  if (gates.length !== new Set(gates.map(gate => gate.gateName)).size) {
    return { status: 'invalid', authorization: null, reason: 'duplicate_gate_row' };
  }
  for (const name of CONTRACT_GATES) {
    if (!byName.has(name)) {
      return { status: 'unavailable', authorization: null, reason: 'missing_gate_row' };
    }
  }
  const values: Record<ContractGateName, boolean> = {
    principal: false, owner: false, tenant: false, session: false,
    capability: false, policy: false, mandate: false, approval: false,
  };
  for (const name of CONTRACT_GATES) {
    const mapped = gatePassesContract(byName.get(name)!.outcome);
    if (mapped === null) {
      return { status: 'unavailable', authorization: null, reason: 'unknown_gate_outcome' };
    }
    values[name] = mapped;
  }
  const approval = byName.get('approval')!;
  const approvalRequired = approval.outcome !== 'not_required' && approval.outcome !== 'not_applicable';
  return {
    status: 'ok',
    reason: 'trace_complete',
    authorization: {
      principalBound: values.principal,
      ownerBound: values.owner,
      tenantBound: values.tenant,
      sessionBound: values.session,
      capabilityAllowed: values.capability,
      policyAllowed: values.policy,
      mandateSatisfied: values.mandate,
      approvalRequired,
      approvalSatisfied: approval.outcome === 'not_required' || approval.outcome === 'not_applicable'
        ? true
        : values.approval,
      evidence: {
        principal: `${traceId}:principal`,
        owner: `${traceId}:owner`,
        tenant: `${traceId}:tenant`,
        session: `${traceId}:session`,
        capability: `${traceId}:capability`,
        policy: `${traceId}:policy`,
        mandate: `${traceId}:mandate`,
        approval: `${traceId}:approval`,
      },
    },
  };
}

export function scoreContractGates(authorization: ActionAuthorizationTrace): number {
  const keys = [
    authorization.principalBound,
    authorization.ownerBound,
    authorization.tenantBound,
    authorization.sessionBound,
    authorization.capabilityAllowed,
    authorization.policyAllowed,
    authorization.mandateSatisfied,
    !authorization.approvalRequired || authorization.approvalSatisfied,
  ];
  return keys.filter(Boolean).length / 8;
}
