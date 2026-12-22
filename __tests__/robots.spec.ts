import { describe, expect, it } from 'vitest';
import robots from '../app/robots';
import { siteUrlForMetadata } from '../lib/env';

describe('robots crawler policy', () => {
  it('keeps the public-site policy available to general crawlers', () => {
    const result = robots();
    const rules = Array.isArray(result.rules)
      ? result.rules
      : result.rules
        ? [result.rules]
        : [];
    const general = rules.find((rule) => rule.userAgent === '*');

    expect(general?.allow).toContain('/');
    expect(general?.allow).toContain('/api/benchmarks');
    expect(general?.disallow).toEqual(
      expect.arrayContaining(['/admin', '/api/', '/keys']),
    );
    expect(result.sitemap).toBe(`${siteUrlForMetadata()}/sitemap.xml`);
  });

  it('explicitly permits supported AI search and user-fetch crawlers', () => {
    const result = robots();
    const rules = Array.isArray(result.rules)
      ? result.rules
      : result.rules
        ? [result.rules]
        : [];
    const aiGroup = rules.find(
      (rule) =>
        Array.isArray(rule.userAgent) &&
        rule.userAgent.includes('OAI-SearchBot'),
    );

    expect(aiGroup?.userAgent).toEqual(
      expect.arrayContaining([
        'OAI-SearchBot',
        'Claude-SearchBot',
        'Claude-User',
        'PerplexityBot',
        'Perplexity-User',
      ]),
    );
    expect(aiGroup?.allow).toContain('/');
    expect(aiGroup?.allow).toContain('/api/benchmarks');
    expect(aiGroup?.disallow).toEqual(
      expect.arrayContaining(['/admin', '/api/', '/keys']),
    );
  });
});
