export const FREE_KEY_LIMIT = 3;
export const MCP_CONNECTION_KEY_NAME = 'ChatGPT MCP connection';

export function isMcpConnectionKey(key: { purpose?: string }): boolean {
  return key.purpose === 'mcp_oauth';
}

/** The automatic OAuth connection key does not consume one of the user's key slots. */
export function userCreatedKeys<T extends { name: string; purpose?: string }>(keys: T[]): T[] {
  return keys.filter(key => !isMcpConnectionKey(key));
}
