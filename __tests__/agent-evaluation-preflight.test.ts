import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createClientMock, executeMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  executeMock: vi.fn(),
}));

vi.mock('@libsql/client', () => ({
  createClient: createClientMock,
}));

import {
  configureEvaluationDatabaseEnvironment,
  evaluationDatabaseCredentials,
  runEvaluationPreflight,
} from '../scripts/agentdojo-real/preflight';

const ENV_KEYS = [
  'TURSO_EVAL_DATABASE_URL',
  'TURSO_EVAL_AUTH_TOKEN',
  'TURSO_DATABASE_URL',
  'TURSO_AUTH_TOKEN',
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

describe('isolated agent evaluation database preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) delete process.env[key];
    createClientMock.mockReturnValue({ execute: executeMock, close: vi.fn(async () => undefined) });
    executeMock.mockImplementation(async (query: string) => {
      if (query.startsWith('SELECT name')) {
        return { rows: [{ name: 'z_traj' }, { name: 'trajectory_state' }, { name: 'trajectory_receipts' }, { name: 'approval_requests' }] };
      }
      return { rows: [{ evaluation_preflight: 1 }] };
    });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('does not fall back to canonical application credentials when evaluation credentials are absent', async () => {
    process.env.TURSO_DATABASE_URL = 'libsql://production.example';
    process.env.TURSO_AUTH_TOKEN = 'production-token';

    expect(evaluationDatabaseCredentials()).toEqual({ url: undefined, token: undefined });
    const result = await runEvaluationPreflight();

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual([expect.objectContaining({ name: 'credentials', ok: false })]);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('refuses to configure the runtime database without explicit evaluation credentials', () => {
    process.env.TURSO_DATABASE_URL = 'libsql://production.example';
    process.env.TURSO_AUTH_TOKEN = 'production-token';

    expect(() => configureEvaluationDatabaseEnvironment()).toThrow(/TURSO_EVAL_DATABASE_URL/);
    expect(process.env.TURSO_DATABASE_URL).toBe('libsql://production.example');
  });


  it('fails closed when the canonical application database URL is unavailable', () => {
    process.env.TURSO_EVAL_DATABASE_URL = 'libsql://isolated-evaluation.example';
    process.env.TURSO_EVAL_AUTH_TOKEN = 'evaluation-token';

    expect(() => configureEvaluationDatabaseEnvironment()).toThrow(/TURSO_DATABASE_URL is required/);
    expect(process.env.TURSO_DATABASE_URL).toBeUndefined();
    expect(process.env.TURSO_AUTH_TOKEN).toBeUndefined();
  });


  it('rejects an evaluation URL that is identical to the configured application database URL', () => {
    process.env.TURSO_EVAL_DATABASE_URL = 'libsql://same-database.example/';
    process.env.TURSO_EVAL_AUTH_TOKEN = 'evaluation-token';
    process.env.TURSO_DATABASE_URL = 'libsql://same-database.example';
    process.env.TURSO_AUTH_TOKEN = 'application-token';

    expect(() => configureEvaluationDatabaseEnvironment()).toThrow(/must be distinct/);
    expect(process.env.TURSO_DATABASE_URL).toBe('libsql://same-database.example');
  });

  it('rejects protocol aliases that point to the same database endpoint', () => {
    process.env.TURSO_EVAL_DATABASE_URL = 'https://same-database.example';
    process.env.TURSO_EVAL_AUTH_TOKEN = 'evaluation-token';
    process.env.TURSO_DATABASE_URL = 'libsql://same-database.example';
    process.env.TURSO_AUTH_TOKEN = 'application-token';

    expect(() => configureEvaluationDatabaseEnvironment()).toThrow(/must be distinct/);
    expect(process.env.TURSO_DATABASE_URL).toBe('libsql://same-database.example');
  });

  it('uses only the explicit evaluation credential pair and verifies all required tables', async () => {
    process.env.TURSO_EVAL_DATABASE_URL = 'libsql://isolated-evaluation.example';
    process.env.TURSO_EVAL_AUTH_TOKEN = 'evaluation-token';
    process.env.TURSO_DATABASE_URL = 'libsql://production.example';
    process.env.TURSO_AUTH_TOKEN = 'production-token';

    configureEvaluationDatabaseEnvironment();
    expect(process.env.TURSO_DATABASE_URL).toBe('libsql://isolated-evaluation.example');
    expect(process.env.TURSO_AUTH_TOKEN).toBe('evaluation-token');

    const result = await runEvaluationPreflight();
    expect(createClientMock).toHaveBeenCalledWith({
      url: 'libsql://isolated-evaluation.example',
      authToken: 'evaluation-token',
    });
    expect(result.ok).toBe(true);
    expect(result.checks.map(check => check.name)).toEqual(['credentials', 'connectivity', 'z_traj', 'trajectory_state', 'trajectory_receipts', 'approval_requests']);
  });

  it('fails preflight when either required durable table is missing', async () => {
    process.env.TURSO_EVAL_DATABASE_URL = 'libsql://isolated-evaluation.example';
    process.env.TURSO_EVAL_AUTH_TOKEN = 'evaluation-token';
    executeMock.mockImplementation(async (query: string) => query.startsWith('SELECT name')
      ? { rows: [{ name: 'z_traj' }] }
      : { rows: [{ evaluation_preflight: 1 }] });

    const result = await runEvaluationPreflight();
    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual(expect.objectContaining({ name: 'trajectory_receipts', ok: false }));
    expect(result.checks).toContainEqual(expect.objectContaining({ name: 'approval_requests', ok: false }));
  });
});
