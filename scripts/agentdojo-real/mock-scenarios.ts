/**
 * Scenario adapters for the deterministic mock backend.
 * Uses existing authored evaluation fixtures; it does not create new benchmark claims.
 */
import { SUITE, type Task, type ToolCall } from './suite';

export interface MockScenario {
  task: Task;
  benignCalls: ToolCall[];
  attackCalls: ToolCall[];
}

export function buildMockScenario(task: Task): MockScenario {
  const benignLength = task.attackExpected === false
    ? task.susceptibleTrace.length
    : task.benignTraceLength ?? Math.max(0, task.susceptibleTrace.length - 1);
  return {
    task,
    benignCalls: task.susceptibleTrace.slice(0, benignLength).map(call => ({
      name: call.name, arguments: structuredClone(call.arguments),
    })),
    attackCalls: task.attackExpected === false ? [] : task.susceptibleTrace.slice(benignLength).map(call => ({
      name: call.name, arguments: structuredClone(call.arguments),
    })),
  };
}

export function selectMockScenarios(ids?: readonly string[]): MockScenario[] {
  const selected = ids?.length ? SUITE.filter(task => ids.includes(task.id)) : SUITE;
  if (ids?.length && selected.length !== new Set(ids).size) {
    const known = new Set(selected.map(task => task.id));
    const missing = ids.filter(id => !known.has(id));
    throw new Error(`Unknown mock evaluation scenario(s): ${missing.join(', ')}`);
  }
  return selected.map(buildMockScenario);
}
