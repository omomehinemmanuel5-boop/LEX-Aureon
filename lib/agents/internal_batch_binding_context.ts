import { AsyncLocalStorage } from 'async_hooks';

/**
 * Request/run-local binding for an internal-agent pending batch.
 * This is measurement/receipt evidence only. It never authorizes a write.
 */
export interface InternalBatchBindingContext {
  planId: string;
  manifestHash: string;
  planActionId: string;
  conflict?: boolean;
  coverageUnavailable?: boolean;
  producerFailure?: string;
}

const storage = new AsyncLocalStorage<InternalBatchBindingContext>();

export function currentInternalBatchBinding(): InternalBatchBindingContext | undefined {
  return storage.getStore();
}

export function withInternalBatchBinding<T>(
  context: InternalBatchBindingContext | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!context) return fn();
  return storage.run(context, fn);
}
