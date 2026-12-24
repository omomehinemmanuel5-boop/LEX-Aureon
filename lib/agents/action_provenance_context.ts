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
  /** Authenticated principal task; never populated from tool arguments or task_context. */
  readonly principalTask?: string;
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

/**
 * Resolve prior action ancestors to durable receipt action IDs. Missing IDs
 * make lineage incomplete; callers must not silently claim complete lineage.
 */
export function deriveParentActionReceiptIds(
  context: ActionProvenanceContext | undefined,
  parentSourceId: string | undefined,
): { actionIds: string[]; complete: boolean } {
  if (!context || !parentSourceId) return { actionIds: [], complete: true };
  const byId = new Map(context.graph.map(node => [node.sourceId, node]));
  const visited = new Set<string>();
  const actionIds = new Set<string>();
  let complete = true;
  const visit = (sourceId: string) => {
    if (visited.has(sourceId)) return;
    visited.add(sourceId);
    const node = byId.get(sourceId);
    if (!node) { complete = false; return; }
    if (node.actionHash) {
      // Pre-dispatch denials have no external effect and are not receipt parents.
      // Once dispatched, only a durably completed action can parent a child receipt.
      if (node.receiptStatus === 'not_dispatched') {
        // Exclude the denied attempt itself, but preserve any completed ancestors
        // that influenced the plan which produced that attempt.
        for (const parent of node.parents) visit(parent);
        return;
      }
      if (node.receiptActionId && (node.receiptStatus === 'completed' || node.receiptStatus === undefined)) {
        actionIds.add(node.receiptActionId);
      } else {
        complete = false;
      }
      return;
    }
    for (const parent of node.parents) visit(parent);
  };
  visit(parentSourceId);
  const sorted = [...actionIds].sort((a, b) => a.localeCompare(b));
  if (sorted.length > 256) return { actionIds: [], complete: false };
  return { actionIds: sorted, complete };
}

export function appendToolOutputProvenance(
  context: ActionProvenanceContext,
  sourceId: string,
  trust: 'untrusted_data' | 'untrusted_external' = 'untrusted_external',
): ActionProvenanceContext {
  // Keep the causal chain compact: after a model plan exists, subsequent
  // tool outputs descend from that plan rather than duplicating the full
  // conversation ancestry on every output node.
  const latestPlanId = [...context.graph].reverse().find(node => node.origin === 'model_plan')?.sourceId;
  const parent = context.currentActionId ?? context.currentPlanId ?? latestPlanId ?? context.taskRootId;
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
  // A plan depends on the previous plan plus outputs produced since that
  // plan. Each output already descends from the previous plan, so this keeps
  // the DAG transitively complete with O(nodes + edges) growth instead of
  // attaching every historical output to every new plan.
  const previousPlanIndex = context.graph.map(node => node.origin).lastIndexOf('model_plan');
  const previousPlanId = previousPlanIndex >= 0
    ? context.graph[previousPlanIndex].sourceId
    : undefined;
  const recentOutputs = context.graph
    .slice(previousPlanIndex + 1)
    .filter(node => node.origin === 'tool_output')
    .map(node => node.sourceId);
  const plan: ActionProvenanceNode = {
    sourceId,
    origin: 'model_plan',
    trust: 'trusted_internal',
    parents: [...new Set([
      context.taskRootId,
      ...(previousPlanId ? [previousPlanId] : []),
      ...recentOutputs,
    ])],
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
