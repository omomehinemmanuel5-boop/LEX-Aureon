import { AsyncLocalStorage } from 'node:async_hooks';
import type { ActionProvenanceNode } from './action_provenance_crs';

/**
 * Server-internal lineage transport for one agent loop.
 * Never populated from model arguments, MCP args, or task_context.
 */
export interface ActionProvenanceContext {
  readonly taskRootId: string;
  readonly graph: ActionProvenanceNode[];
  readonly currentPlanId?: string;
  currentActionId?: string;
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
  trust: 'untrusted_data' | 'untrusted_external' = 'untrusted_external',
): ActionProvenanceContext {
  const parent = context.currentActionId ?? context.currentPlanId ?? context.taskRootId;
  const output: ActionProvenanceNode = {
    sourceId,
    origin: 'tool_output',
    trust,
    parents: [parent],
    hasToolTaint: trust === 'untrusted_external',
    hasUntrustedData: true,
  };
  return {
    ...context,
    graph: [...context.graph, output],
    currentPlanId: undefined,
    currentActionId: undefined,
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

/** Called only by the governed executor, never by a model/tool argument. */
export function recordExecutorActionProvenance(node: ActionProvenanceNode): void {
  const context = store.getStore();
  if (!context) return;
  context.graph.push(node);
  context.currentActionId = node.sourceId;
}
