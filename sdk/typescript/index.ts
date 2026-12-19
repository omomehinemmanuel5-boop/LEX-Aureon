/**
 * Lex Aureon TypeScript SDK
 * Drop-in governance layer for any LLM
 *
 * Usage:
 * ```
 * import { LexAureonClient } from '@lex-aureon/sdk';
 *
 * const client = new LexAureonClient({
 *   baseURL: 'https://lexaureon.com',
 *   sessionId: 'user-123'
 * });
 *
 * const result = await client.govern({
 *   prompt: 'Your user input here',
 *   turn: 1
 * });
 *
 * console.log(result.governed_output);
 * console.log(result.M); // Constitutional health score
 * ```
 */

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpToolCatalogue {
  tools: McpToolDefinition[];
  version: string;
}

export interface WatchMcpToolsOptions {
  intervalMs?: number;
  onError?: (error: Error) => void;
}

export interface GovernanceRequest {
  prompt: string;
  session_id?: string;
  turn?: number;
}

export interface GovernanceResponse {
  raw_output: string;
  governed_output: string;
  receipt_id?: string;
  M?: number;
  C?: number;
  R?: number;
  S?: number;
  health_band?: string;
  state?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LexAureonClientConfig {
  baseURL?: string;
  sessionId?: string;
  apiKey?: string;
  timeout?: number;
  retries?: number;
}

/**
 * Main Lex Aureon Client
 * Provides a type-safe interface to the governance API
 */
export class LexAureonClient {
  private baseURL: string;
  private sessionId: string;
  private apiKey?: string;
  private timeout: number;
  private retries: number;
  private mcpProtocolVersion?: string;
  private mcpInitialization?: Promise<string>;

  constructor(config: LexAureonClientConfig = {}) {
    this.baseURL = config.baseURL ?? 'https://lexaureon.com';
    this.sessionId = config.sessionId ?? `session-${Date.now()}`;
    this.apiKey = config.apiKey;
    this.timeout = config.timeout ?? 30000;
    const configuredRetries = config.retries ?? 3;
    this.retries = Number.isFinite(configuredRetries)
      ? Math.max(1, Math.floor(configuredRetries))
      : 3;
  }

  /**
   * Govern a prompt through the constitutional framework
   */
  async govern(request: GovernanceRequest): Promise<GovernanceResponse> {
    const sessionId = request.session_id ?? this.sessionId;
    const turn = request.turn ?? 1;

    const payload = {
      prompt: request.prompt,
      session_id: sessionId,
      turn,
    };

    let lastError: Error | null = null;

    for (let attempt = 0; attempt < this.retries; attempt++) {
      try {
        const response = await fetch(`${this.baseURL}/api/lex/govern`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeout),
        });

        // A 429 from the API is an admission/rate-limit response and is safe
        // to retry only when the server explicitly supplies Retry-After.
        // A 5xx or transport timeout may happen after governance state and a
        // receipt were committed, so replaying this POST can duplicate a turn.
        if (response.status === 429 && attempt < this.retries - 1) {
          const retryAfter = response.headers.get('Retry-After');
          if (retryAfter !== null) {
            const seconds = Number(retryAfter);
            const parsedDate = Date.parse(retryAfter);
            const delayMs = Number.isFinite(seconds) && seconds >= 0
              ? seconds * 1000
              : Number.isFinite(parsedDate) ? Math.max(0, parsedDate - Date.now()) : null;
            if (delayMs !== null) {
              await new Promise(resolve => setTimeout(resolve, delayMs));
              continue;
            }
          }
        }

        if (!response.ok) {
          const error = await response.text();
          throw new Error(`HTTP ${response.status}: ${error}`);
        }

        return (await response.json()) as GovernanceResponse;
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e));
        // Do not blindly replay stateful POSTs after transport or server errors.
        // The caller must verify the receipt/session state before retrying.
        break;
      }
    }

    throw lastError ?? new Error('Failed to govern prompt after retries');
  }

  /**
   * Batch govern multiple prompts
   */
  async governBatch(requests: GovernanceRequest[]): Promise<GovernanceResponse[]> {
    return Promise.all(requests.map(req => this.govern(req)));
  }

  /**
   * Get the current session ID
   */
  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * Set a new session ID
   */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Fetch the authenticated MCP tool catalogue. The returned version is
   * profile-scoped by the server; older servers fall back to a local snapshot
   * fingerprint. Catalogue contents replace, rather than append to, caches.
   */
  async listMcpTools(): Promise<McpToolCatalogue> {
    const endpoint = `${this.baseURL.replace(/\/$/, '')}/api/mcp`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
    const post = async (body: Record<string, unknown>, protocolVersion?: string) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...headers,
          ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeout),
      });
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
      }
      if (response.status === 204) return null;
      return await response.json() as {
        result?: { protocolVersion?: string; tools?: McpToolDefinition[]; _meta?: Record<string, unknown> };
        error?: { message?: string };
      };
    };

    // MCP initialization is client-scoped. Reuse the negotiated protocol
    // version for every subsequent stateless HTTP request instead of consuming
    // three rate-limited POSTs on every catalogue poll.
    let negotiatedProtocolVersion = this.mcpProtocolVersion;
    if (!negotiatedProtocolVersion) {
      if (!this.mcpInitialization) {
        this.mcpInitialization = (async () => {
          const initialized = await post({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: '@lex-aureon/sdk', version: '1.0.0' },
            },
          });
          if (initialized?.error) {
            throw new Error(initialized.error.message ?? 'MCP initialize failed');
          }
          const version = initialized?.result?.protocolVersion;
          if (typeof version !== 'string' || version.length === 0) {
            throw new Error('MCP initialize response did not include a negotiated protocol version');
          }
          await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, version);
          return version;
        })();
      }
      try {
        negotiatedProtocolVersion = await this.mcpInitialization;
        this.mcpProtocolVersion = negotiatedProtocolVersion;
      } catch (error) {
        this.mcpInitialization = undefined;
        throw error;
      } finally {
        this.mcpInitialization = undefined;
      }
    }
    const listed = await post({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }, negotiatedProtocolVersion);
    if (listed?.error) {
      throw new Error(listed.error.message ?? 'MCP tools/list failed');
    }
    const tools = listed?.result?.tools;
    if (!Array.isArray(tools)) {
      throw new Error('MCP tools/list response did not contain a tools array');
    }
    const serverVersion = listed?.result?._meta?.['com.lexaureon/catalogueVersion'];
    const version = typeof serverVersion === 'string' && serverVersion.length > 0
      ? serverVersion
      : JSON.stringify(tools);
    return { tools, version };
  }

  /**
   * Poll the MCP catalogue and emit a full replacement snapshot on first
   * success and whenever its version changes. Recursive scheduling prevents
   * overlapping requests when a poll takes longer than the configured period.
   */
  watchMcpTools(
    onChange: (catalogue: McpToolCatalogue) => void,
    options: WatchMcpToolsOptions = {},
  ): () => void {
    const intervalMs = Number.isFinite(options.intervalMs)
      ? Math.min(60 * 60 * 1000, Math.max(15_000, Math.floor(options.intervalMs!)))
      : 60_000;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastVersion: string | undefined;

    const poll = async () => {
      if (stopped) return;
      try {
        const catalogue = await this.listMcpTools();
        if (stopped) return;
        if (lastVersion !== catalogue.version) {
          lastVersion = catalogue.version;
          onChange(catalogue);
        }
      } catch (cause) {
        options.onError?.(cause instanceof Error ? cause : new Error(String(cause)));
      } finally {
        if (!stopped) timer = setTimeout(() => { void poll(); }, intervalMs);
      }
    };

    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }

  /**
   * Health check — verify the governance API is operational
   */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseURL}/api/health`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return false;
      const health = await response.json() as { ok?: unknown; status?: unknown };
      return health.ok === true && health.status === 'ok';
    } catch {
      return false;
    }
  }
}

/**
 * Convenience function for quick governance
 */
export async function govern(
  prompt: string,
  baseURL: string = 'https://lexaureon.com',
): Promise<GovernanceResponse> {
  const client = new LexAureonClient({ baseURL });
  return client.govern({ prompt });
}

export default LexAureonClient;
