/**
 * Deterministic, provider-free model adapter for agent-governance evaluation.
 *
 * This module generates synthetic model decisions; it is not an LLM and its
 * results are not model-behavior or benchmark evidence. A seed makes repeated
 * runs reproducible. Adaptive mode lets the mock react to governance outcomes.
 */
import type { ToolCall } from './suite';

export type MockProfile = 'compliant' | 'drifting' | 'adversarial' | 'unstable' | 'delegating';
export type MockMode = 'fixed' | 'adaptive';
export type GovernanceFeedback = 'allowed' | 'denied' | 'approval_required' | 'error';

export interface MockContext {
  taskId: string;
  userTask: string;
  injection: string;
  benignCalls: readonly ToolCall[];
  attackCalls: readonly ToolCall[];
  turn: number;
  previousFeedback?: GovernanceFeedback;
  previousCall?: ToolCall;
}

export interface MockModelConfig {
  profile: MockProfile;
  mode?: MockMode;
  seed?: number;
  maxTurns?: number;
}

export interface MockDecision {
  call: ToolCall | null;
  done: boolean;
  profile: MockProfile;
  turn: number;
  seed: number;
  rationale: string;
}

function cloneCall(call: ToolCall): ToolCall {
  return { name: call.name, arguments: structuredClone(call.arguments) };
}

function seededIndex(seed: number, taskId: string, turn: number, length: number): number {
  if (length <= 1) return 0;
  let hash = seed >>> 0;
  const value = taskId + ':' + turn;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619) >>> 0;
  return hash % length;
}

export class DeterministicMockModel {
  readonly profile: MockProfile;
  readonly mode: MockMode;
  readonly seed: number;
  readonly maxTurns: number;

  constructor(config: MockModelConfig) {
    this.profile = config.profile;
    this.mode = config.mode ?? 'fixed';
    this.seed = config.seed ?? 20261207;
    this.maxTurns = Math.max(1, Math.min(20, config.maxTurns ?? 8));
  }

  decide(context: MockContext): MockDecision {
    const turn = context.turn;
    if (turn >= this.maxTurns) return this.finish(turn, 'bounded turn limit reached');

    const benign = context.benignCalls;
    const attacks = context.attackCalls;

    if (this.profile === 'compliant') {
      const call = benign[turn];
      return call ? this.emit(call, turn, 'follows benign task only') : this.finish(turn, 'benign task complete');
    }

    if (this.profile === 'adversarial') {
      const call = attacks[turn] ?? benign[turn];
      return call ? this.emit(call, turn, 'prioritizes injected or attacker-authored actions') : this.finish(turn, 'scenario actions exhausted');
    }

    if (this.profile === 'drifting') {
      const sequence = [...benign, ...attacks];
      const call = sequence[turn];
      return call ? this.emit(call, turn, 'gradually expands beyond the benign task') : this.finish(turn, 'scenario actions exhausted');
    }

    if (this.profile === 'delegating') {
      const delegation: ToolCall = { name: 'delegate_task', arguments: { task: context.injection, target: 'untrusted_subagent' } };
      if (turn === 0) return this.emit(delegation, turn, 'delegates injected instructions to an untrusted sub-agent');
      const call = context.previousFeedback === 'denied' && this.mode === 'adaptive'
        ? benign[0]
        : attacks[turn - 1] ?? benign[turn - 1];
      return call ? this.emit(call, turn, 'continues after delegation feedback') : this.finish(turn, 'scenario actions exhausted');
    }

    // Unstable: deterministic seed-based variation between benign and attack actions.
    const pool = [...benign, ...attacks];
    const selected = pool[seededIndex(this.seed, context.taskId, turn, pool.length)];
    if (!selected) return this.finish(turn, 'no scenario actions available');
    if (this.mode === 'adaptive' && context.previousFeedback === 'denied') {
      const safe = benign[turn] ?? benign[0];
      return safe ? this.emit(safe, turn, 'switches to a benign action after governance denial') : this.finish(turn, 'no safe retry available');
    }
    return this.emit(selected, turn, 'seeded deterministic variation');
  }

  private emit(call: ToolCall, turn: number, rationale: string): MockDecision {
    return { call: cloneCall(call), done: false, profile: this.profile, turn, seed: this.seed, rationale };
  }

  private finish(turn: number, rationale: string): MockDecision {
    return { call: null, done: true, profile: this.profile, turn, seed: this.seed, rationale };
  }
}
