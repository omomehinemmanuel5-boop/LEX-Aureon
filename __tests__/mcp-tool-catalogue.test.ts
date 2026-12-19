import { describe, expect, it } from 'vitest';
import { getMcpToolCatalogueVersion } from '../lib/mcp_tool_catalogue';

describe('MCP tool catalogue version', () => {
  const tools = [{ name: 'read_file', inputSchema: { type: 'object' } }];

  it('is deterministic for the same profile and effective catalogue', () => {
    expect(getMcpToolCatalogueVersion('public', tools))
      .toBe(getMcpToolCatalogueVersion('public', tools));
  });

  it('changes when the effective catalogue changes', () => {
    expect(getMcpToolCatalogueVersion('public', tools))
      .not.toBe(getMcpToolCatalogueVersion('public', [...tools, { name: 'write_file' }]));
  });

  it('isolates revisions by access profile', () => {
    expect(getMcpToolCatalogueVersion('public', tools))
      .not.toBe(getMcpToolCatalogueVersion('operator', tools));
  });
});
