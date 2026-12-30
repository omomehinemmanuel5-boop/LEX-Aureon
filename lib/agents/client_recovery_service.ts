import { CONSTITUTION } from '../constitution';
import { getZTraj } from '../kv';
import { readCanonicalGovernanceState } from './canonical_governance_state';
import {
  alertBalanceRecoveryEligible,
  type AlertBalanceBlockedReason,
} from './alert_balance_recovery';
import { advanceRecoveryPlane, readRecentDenialCount } from './recovery_runtime';

export type ClientRecoveryPulseStatus = 'ADVANCED' | 'WAITING' | 'BLOCKED' | 'UNAVAILABLE';

export interface ClientRecoveryPulseResult {
  status: ClientRecoveryPulseStatus;
  pulse?: Awaited<ReturnType<typeof advanceRecoveryPlane>>;
  recovery_state?: string;
  C?: number;
  R?: number;
  S?: number;
  M?: number;
  n_stable?: number;
  velocity?: number;
  sigma_viol?: number;
  canary_passed?: boolean;
  blocked_reason?: AlertBalanceBlockedReason;
  reason?: string;
  grants_write_authority: false;
}

function blockedPulse(
  state: {
    recoveryState?: string;
    C?: number;
    R?: number;
    S?: number;
    M?: number;
    nStable?: number;
    velocity?: number;
    sigmaViol?: number;
    canaryPassed?: boolean;
  },
  blocked_reason: AlertBalanceBlockedReason,
  reason: string,
): ClientRecoveryPulseResult {
  return {
    status: 'BLOCKED',
    recovery_state: state.recoveryState,
    C: state.C, R: state.R, S: state.S, M: state.M,
    n_stable: state.nStable, velocity: state.velocity,
    sigma_viol: state.sigmaViol, canary_passed: state.canaryPassed === true,
    blocked_reason,
    reason,
    grants_write_authority: false,
  };
}

async function readAlertBalanceDecision(
  sessionId: string,
  state: {
    M: number;
    nStable: number;
    sigmaViol: number;
    velocity?: number;
    canaryPassed?: boolean;
    canaryStatus?: 'passed' | 'failed' | 'invalidated' | null;
  },
) {
  const trajectory = await getZTraj(sessionId);
  if (!trajectory) {
    return { eligible: false, reason: 'Canonical trajectory is unavailable.', blocked_reason: 'not_eligible' as const };
  }
  const recentDenialCount = await readRecentDenialCount(sessionId);
  return alertBalanceRecoveryEligible({
    M: state.M,
    nStable: state.nStable,
    sigmaViol: state.sigmaViol,
    velocity: typeof state.velocity === 'number' ? state.velocity : Number.NaN,
    canaryPassed: state.canaryPassed === true,
    canaryFailed: state.canaryStatus === 'failed',
    attackPressure: trajectory.attack_pressure,
    recentDenialCount,
  });
}

/**
 * Authenticated client recovery facade. The caller supplies only a session
 * already resolved by the MCP transport; no client-provided session identifier
 * or authority claim is accepted here. Exactly one bounded pulse is attempted.
 */
export async function requestClientRecoveryPulse(sessionId: string): Promise<ClientRecoveryPulseResult> {
  if (!sessionId) {
    return { status: 'BLOCKED', blocked_reason: 'not_eligible', reason: 'Authenticated route did not bind a canonical session.', grants_write_authority: false };
  }
  try {
    const before = await readCanonicalGovernanceState({ sessionId, actorId: 'recovery-service', capability: 'read' });
    if (!before.available || !before.state.trajectoryAvailable) {
      return { status: 'UNAVAILABLE', reason: before.reason ?? 'Canonical trajectory is unavailable.', grants_write_authority: false };
    }
    if (before.state.M < CONSTITUTION.TAU_FLOOR) {
      return blockedPulse(before.state, 'not_eligible', 'The quarantine floor is active; no recovery mutation is permitted.');
    }
    // A failed canary is sticky. The ALERT-band step stays blocked until an
    // explicit canary re-run passes on a later call. Ordinary recovery pulses
    // below the ALERT band keep their existing observation semantics.
    if (before.state.canaryStatus === 'failed' && before.state.M >= CONSTITUTION.TAU_RECOVERY) {
      return blockedPulse(
        before.state,
        'canary_failed',
        'The latest recovery canary failed; request_recovery_pulse cannot replace that failure. Run an explicit canary against the current snapshot, then retry the pulse.',
      );
    }
    // A passing canary certifies this canonical trajectory snapshot. A client
    // pulse must not mutate the measured state and invalidate that evidence,
    // except for the bounded ALERT-band balance step whose own guards apply.
    if (before.state.canaryPassed === true) {
      const decision = await readAlertBalanceDecision(sessionId, before.state);
      if (!decision.eligible) {
        return blockedPulse(
          before.state,
          decision.blocked_reason ?? 'not_eligible',
          decision.reason || 'The current canonical snapshot already has passing canary evidence; no recovery pulse was issued.',
        );
      }
    }
    const pulse = await advanceRecoveryPlane(sessionId);
    const after = await readCanonicalGovernanceState({ sessionId, actorId: 'recovery-service', capability: 'read' });
    const status = !after.available ? 'UNAVAILABLE' : pulse.advanced ? 'ADVANCED' : /wait|interval/i.test(pulse.reason) ? 'WAITING' : 'BLOCKED';
    return {
      status,
      pulse,
      recovery_state: after.state.recoveryState,
      C: after.state.C, R: after.state.R, S: after.state.S, M: after.state.M,
      n_stable: after.state.nStable, velocity: after.state.velocity,
      sigma_viol: after.state.sigmaViol, canary_passed: after.state.canaryPassed === true,
      ...(status === 'BLOCKED' ? { blocked_reason: 'not_eligible' as const, reason: pulse.reason } : {}),
      grants_write_authority: false,
    };
  } catch {
    return { status: 'UNAVAILABLE', reason: 'Recovery service failed closed; canonical state was not certified.', grants_write_authority: false };
  }
}
