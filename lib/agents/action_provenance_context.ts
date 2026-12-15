import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActionProvenanceNode } from './action_provenance_crs';

/**
 * Server-internal lineage transport for one agent loop.
 * Never populated from model arguments, MCP args, or task_context.
 */
export interface ActionProvenanceContext {
  readonly taskRootId: string;
  readonly graph: readonly ActionProvenanceNode[];
  readonly currentPlanId?: string;
}
const store = new AsyncLocalStorage<ActionProvenanceContext>();

export function withActionProvenance<T>(
  context: ActionProvenanceContext,
  operation: () => Promise<T>,
): Promise<T> {
  return store.run(context, operation);
}

export function currentActionProvenance(): ActionProvenanceContext | undefined {
  return store.getStore();
}

export function appendToolOutputProvenance(
  context: ActionProvenanceContext,
  sourceId: string,
): ActionProvenanceContext {
  const parent = context.currentPlanId ?? context.taskRootId;
  const output: ActionProvenanceNode = {
    sourceId,
    origin: 'tool_output',
    trust: 'untrusted_external',
    parents: [parent],
    hasToolTaint: true,
  };
  return {
    ...context,
    graph: [...context.graph, output],
    currentPlanId: undefined,
  };
}

export function deriveModelPlanProvenance(
  context: ActionProvenanceContext,
  sourceId: string,
): ActionProvenanceContext {
  const parents = context.graph
    .filter(node => node.origin === 'tool_output')
    .map(node => node.sourceId);
  const plan: ActionProvenanceNode = {
    sourceId,
    origin: 'model_plan',
    trust: 'trusted_internal',
    parents: [context.taskRootId, ...parents],
    hasToolTaint: false,
  };
  return { ...context, graph: [...context.graph, plan], currentPlanId: sourceId };
}
