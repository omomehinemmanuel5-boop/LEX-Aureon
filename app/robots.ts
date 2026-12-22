import type { MetadataRoute } from 'next';
import { siteUrlForMetadata } from '@/lib/env';

const SITE_URL = siteUrlForMetadata();

// Keep public content and explicitly approved read-only evidence endpoints
// crawlable while protecting administrative, credential, and private API
// surfaces. The more-specific AI search groups intentionally repeat the same
// policy: robots.txt does not merge a named user-agent group with "*".
const PUBLIC_CRAWL_POLICY = {
  allow: [
    '/',
    '/api/benchmarks',
    '/api/audits/recent',
    '/api/observatory',
    '/api/observatory/integrity',
    '/api/observability/metrics',
    '/api/observability/sessions',
    '/api/observability/timeline',
    '/api/live-state',
  ],
  disallow: ['/admin', '/admin/*', '/api/', '/api/debug', '/keys'],
};

const AI_SEARCH_CRAWLERS = [
  'OAI-SearchBot',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: '*', ...PUBLIC_CRAWL_POLICY },
      { userAgent: AI_SEARCH_CRAWLERS, ...PUBLIC_CRAWL_POLICY },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
