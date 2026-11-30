export class UnknownExternalSideEffectError extends Error {
  readonly executionStatus = 'unknown' as const;
  constructor(message: string) {
    super(message);
    this.name = 'UnknownExternalSideEffectError';
  }
}
