import type { APIRoute } from 'astro';
import { sitemapIndex } from '../discovery/sitemap.ts';
import { sitemapResponse } from '../discovery/sitemap-response.ts';

export const GET: APIRoute = (context) =>
  sitemapResponse(context, sitemapIndex);
