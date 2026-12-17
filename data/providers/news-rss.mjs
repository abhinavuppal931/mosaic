// Headlines from two public RSS feeds, merged so no single feed decides what the council reads:
// Yahoo Finance's per-ticker headline feed and a Google News search for the company and ticker.
// No key. Both are unofficial for this use and best effort: no published limits, and either may
// rate-limit or change without notice. When one feed fails the other still answers, and the
// note says which feeds were used.
import { result } from '../lib/contract.mjs';

const YAHOO = 'https://feeds.finance.yahoo.com/rss/2.0/headline';
const GOOGLE = 'https://news.google.com/rss/search';
// Yahoo's feed answers 429 to some browser User-Agents; a plain client name works for both.
const HEADERS = { 'user-agent': 'Mozilla/5.0 (compatible; Mosaic/0.1; +https://github.com/abhinavuppal931/mosaic)', accept: 'application/rss+xml, application/xml, text/xml' };
const DAY = 86_400_000;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decode(m[1]) : null;
};

/**
 * Parse an RSS 2.0 document into headlines, newest first.
 * @param {string} xml
 * @param {string} via  the feed's name, kept on each item
 */
export function parseRss(xml, via) {
  const items = [];
  for (const block of String(xml || '').match(/<item>[\s\S]*?<\/item>/gi) || []) {
    let title = tag(block, 'title');
    const t = Date.parse(tag(block, 'pubDate') || '');
    if (!title || !Number.isFinite(t)) continue;
    const publisher = tag(block, 'source');
    // Google News appends " - Publisher" to every title.
    if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -(publisher.length + 3)).trim();
    items.push({ time: new Date(t).toISOString(), title, source: publisher || via.replace(/ RSS$/, ''), url: tag(block, 'link'), via });
  }
  return items.sort((a, b) => b.time.localeCompare(a.time));
}

/** "Broadcom Inc." to "Broadcom", "MICROSOFT CORP" to "MICROSOFT": the name a search wants. */
export function searchName(name) {
  return String(name || '')
    .replace(/[,.]/g, ' ')
    .replace(/\b(incorporated|inc|corporation|corp|company|co|ltd|limited|plc|holdings?|group|sa|nv|ag|se|class [a-z])\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Merge feeds: take turns between them (newest first within each), drop repeated titles,
 * then order the result by time. Each feed gets a fair share of the `limit`.
 */
export function mergeFeeds(feeds, limit) {
  const seen = new Set();
  const queues = feeds.map((f) => [...f]);
  const out = [];
  const key = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  while (out.length < limit && queues.some((q) => q.length)) {
    for (const q of queues) {
      while (q.length) {
        const it = q.shift();
        const k = key(it.title);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(it);
        break;
      }
      if (out.length >= limit) break;
    }
  }
  return out.sort((a, b) => b.time.localeCompare(a.time));
}

export default {
  id: 'news-rss',
  name: 'Yahoo Finance and Google News RSS (unofficial, best effort)',
  needsKey: false,
  keyEnv: null,
  capabilities: ['news'],
  cacheable: true,

  /** opts.name (the company name from the profile) sharpens the Google News search. */
  async getNews(symbol, { limit = 10, lookbackDays = 30, name } = {}, ctx) {
    const sym = String(symbol).toUpperCase();
    const q = [searchName(name), sym].filter(Boolean).join(' ');
    const sources = [
      { via: 'Yahoo Finance RSS', url: `${YAHOO}?${new URLSearchParams({ s: sym.replace('.', '-'), region: 'US', lang: 'en-US' })}` },
      { via: 'Google News RSS', url: `${GOOGLE}?${new URLSearchParams({ q: name ? q : `${sym} stock`, hl: 'en-US', gl: 'US', ceid: 'US:en' })}` },
    ];
    const cutoff = new Date(ctx.now() - lookbackDays * DAY).toISOString();
    const feeds = [];
    const used = [];
    const failed = [];
    let firstErr = null;
    for (const s of sources) {
      try {
        const xml = await ctx.http.getText(s.url, { headers: HEADERS, allow404: true });
        const items = parseRss(xml, s.via).filter((i) => i.time >= cutoff);
        feeds.push(items);
        if (items.length) used.push(`${s.via} (${items.length})`);
        else failed.push(`${s.via}: no recent headlines`);
      } catch (e) {
        firstErr = firstErr || e;
        failed.push(`${s.via}: ${e.message.replace(/^news-rss: /, '').replace(/ \(https?:[^)]*\)/, '')}`);
      }
    }
    if (!used.length && firstErr) throw firstErr;
    const items = mergeFeeds(feeds, limit).map(({ via, ...it }) => ({ ...it, feed: via }));
    if (!items.length) return result(null, { source: 'news-rss', note: failed.join('; ') || 'no recent headlines' });
    const note = ['unofficial feeds, best effort', `headlines from ${used.join(' and ')}`, failed.length ? `not used: ${failed.join('; ')}` : null].filter(Boolean).join('; ');
    return result(items, { source: 'news-rss', asOf: items[0].time.slice(0, 10), note });
  },
};
