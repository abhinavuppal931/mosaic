// FRED's public graph download (fred.stlouisfed.org/graph/fredgraph.csv): the same series as the
// keyed FRED API, with no key. Best effort: it is the website's download link, not the API,
// and it has no published limits. Its server resets connections from browser and default
// Node User-Agents, so this adapter sends a plain client name. FRED's terms do not allow
// storing or caching its content, so, like the keyed adapter, this one is not cached.
import { result } from '../lib/contract.mjs';

const BASE = 'https://fred.stlouisfed.org/graph/fredgraph.csv';
const HEADERS = { 'user-agent': 'Mosaic/0.1 (+https://github.com/abhinavuppal931/mosaic)', accept: 'text/csv, text/plain' };

/** Parse fredgraph.csv ("observation_date,ID" then "YYYY-MM-DD,value"; blank or "." means no value). */
export function parseFredCsv(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  if (!lines.length || !/^(observation_date|DATE),/i.test(lines[0])) return null;
  const obs = [];
  for (const line of lines.slice(1)) {
    const [date, raw] = line.split(',');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || raw === undefined || raw === '' || raw === '.') continue;
    const value = Number(raw);
    if (Number.isFinite(value)) obs.push({ date, value });
  }
  return obs;
}

export default {
  id: 'fred-csv',
  name: 'FRED graph download (keyless, best effort)',
  needsKey: false,
  keyEnv: null,
  capabilities: ['macroSeries'],
  cacheable: false,

  async getMacroSeries(seriesId, { years = 3 } = {}, ctx) {
    const start = new Date(ctx.now() - years * 365.25 * 86_400_000).toISOString().slice(0, 10);
    const text = await ctx.http.getText(`${BASE}?${new URLSearchParams({ id: seriesId, cosd: start })}`, { headers: HEADERS, allow404: true });
    const obs = parseFredCsv(text);
    if (!obs?.length) return result(null, { source: 'fred-csv' });
    return result(
      { id: seriesId, title: `FRED ${seriesId}`, units: null, frequency: null, obs, url: `https://fred.stlouisfed.org/series/${seriesId}` },
      { source: 'fred-csv', asOf: obs[obs.length - 1].date, note: 'FRED website download, no key; best effort' },
    );
  },
};
