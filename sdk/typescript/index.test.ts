import { afterEach, describe, expect, it, vi } from 'vitest';
import { LexAureonClient } from './index';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('LexAureonClient HTTP contract', () => {
  it('sends the optional API key as a bearer token', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      raw_output: 'raw',
      governed_output: 'governed',
      receipt_id: 'receipt-1',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const client = new LexAureonClient({
      baseURL: 'https://example.test',
      sessionId: 'sdk-session',
      apiKey: 'lex_sk_test',
      retries: 1,
    });
    const response = await client.govern({ prompt: 'hello', turn: 2 });

    expect(response.receipt_id).toBe('receipt-1');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: {
        Authorization: 'Bearer lex_sk_test',
        'Content-Type': 'application/json',
      },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      prompt: 'hello',
      session_id: 'sdk-session',
      turn: 2,
    });
  });

  it('retries an explicit rate-limit response only when Retry-After is supplied', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        raw_output: 'raw',
        governed_output: 'governed',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const client = new LexAureonClient({
      baseURL: 'https://example.test',
      retries: 2,
    });
    const response = await client.govern({ prompt: 'retry me' });

    expect(response.governed_output).toBe('governed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not replay a stateful governance POST after a server error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('temporary server failure', { status: 503 }));

    const client = new LexAureonClient({
      baseURL: 'https://example.test',
      retries: 3,
    });

    await expect(client.govern({ prompt: 'may already have executed' })).rejects.toThrow('HTTP 503');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('reports HTTP-200 degraded health as unhealthy', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      ok: false, status: 'degraded',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const client = new LexAureonClient({ baseURL: 'https://example.test' });
    await expect(client.healthCheck()).resolves.toBe(false);
  });

  it('reports healthy status only when the health payload is healthy', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      ok: true, status: 'ok',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const client = new LexAureonClient({ baseURL: 'https://example.test' });
    await expect(client.healthCheck()).resolves.toBe(true);
  });
});


describe('MCP catalogue synchronization', () => {
  const tool = { name: 'read_file', inputSchema: { type: 'object' } };
  const json = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const sequence = (version: string) => [
    json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'lex', version: '1' } } }),
    new Response(null, { status: 204 }),
    json({ jsonrpc: '2.0', id: 2, result: { tools: [tool], _meta: { 'com.lexaureon/catalogueVersion': version } } }),
  ];

  it('initializes and retrieves the authenticated full catalogue', async () => {
    const responses = sequence('revision-a');
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(responses[0])
      .mockResolvedValueOnce(responses[1])
      .mockResolvedValueOnce(responses[2]);
    const client = new LexAureonClient({
      baseURL: 'https://example.test/',
      apiKey: 'lex_test_key',
    });

    await expect(client.listMcpTools()).resolves.toEqual({
      tools: [tool],
      version: 'revision-a',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://example.test/api/mcp');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).method).toBe('initialize');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).method).toBe('notifications/initialized');
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ 'MCP-Protocol-Version': '2025-11-25' });
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)).method).toBe('tools/list');
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer lex_test_key',
      'MCP-Protocol-Version': '2025-11-25',
    });
  });

  it('uses a local fingerprint when an older server omits catalogue metadata', async () => {
    const responses = sequence('unused');
    responses[2] = json({ jsonrpc: '2.0', id: 2, result: { tools: [tool] } });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(responses[0])
      .mockResolvedValueOnce(responses[1])
      .mockResolvedValueOnce(responses[2]);

    const catalogue = await new LexAureonClient().listMcpTools();
    expect(catalogue.version).toBe(JSON.stringify([tool]));
  });

  it('emits only changed full snapshots and stops polling on cleanup', async () => {
    vi.useFakeTimers();
    // Initialization happens once; each later poll is a single tools/list POST.
    const responses = [
      ...sequence('revision-a'),
      json({ jsonrpc: '2.0', id: 2, result: { tools: [tool], _meta: { 'com.lexaureon/catalogueVersion': 'revision-b' } } }),
      json({ jsonrpc: '2.0', id: 2, result: { tools: [tool], _meta: { 'com.lexaureon/catalogueVersion': 'revision-c' } } }),
    ];
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(responses.shift() as Response));
    const onChange = vi.fn();
    const stop = new LexAureonClient().watchMcpTools(onChange, { intervalMs: 15_000 });

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onChange.mock.calls.map(([snapshot]) => snapshot.version))
      .toEqual(['revision-a', 'revision-b']);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const call of fetchMock.mock.calls.slice(3)) {
      expect(JSON.parse(String(call[1]?.body)).method).toBe('tools/list');
      expect(call[1]?.headers).toMatchObject({ 'MCP-Protocol-Version': '2025-11-25' });
    }
  });
});
