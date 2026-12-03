import type { APIRoute } from 'astro';
import { sitemapPage } from '../discovery/sitemap.ts';
import { sitemapResponse } from '../discovery/sitemap-response.ts';

export const GET: APIRoute = (context) =>
  sitemapResponse(context, (db, origin) => {
    const page = context.params.page ?? '';
    return /^[1-9][0-9]{0,4}$/.test(page)
      ? sitemapPage(db, origin, Number(page))
      : Promise.resolve(null);
  });
