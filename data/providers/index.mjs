// Built-in providers plus any custom adapters named in mosaic.config.json.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateAdapter } from '../lib/contract.mjs';
import secEdgar from './sec-edgar.mjs';
import yahoo from './yahoo.mjs';
import treasury from './treasury.mjs';
import bls from './bls.mjs';
import nyfed from './nyfed.mjs';
import fred from './fred.mjs';
import fmp from './fmp.mjs';
import massive from './massive.mjs';
import finnhub from './finnhub.mjs';
import nasdaq from './nasdaq.mjs';
import newsRss from './news-rss.mjs';
import fredCsv from './fred-csv.mjs';

export const BUILT_IN = Object.freeze([secEdgar, yahoo, treasury, bls, nyfed, fred, fmp, massive, finnhub, nasdaq, newsRss, fredCsv]);

/**
 * Load every adapter. Custom entries: { id, module } where module is resolved from `baseDir`
 * (the folder of the config file that listed it). Bad custom adapters are reported, not loaded.
 *
 * Custom adapters run code, so they load only when MOSAIC_ALLOW_CUSTOM=1 is set in the real
 * process environment. A config entry alone is not enough: the agent can write files in the
 * Mosaic home without a prompt, and must never be able to turn that into running code.
 * The opt-in is read from process.env only, never from .env.local, for the same reason.
 * @returns {Promise<{ adapters: Map<string, object>, problems: string[] }>}
 */
export async function loadAdapters(config, { baseDir = process.cwd(), allowCustom = process.env.MOSAIC_ALLOW_CUSTOM === '1' } = {}) {
  const adapters = new Map(BUILT_IN.map((a) => [a.id, a]));
  const problems = [];
  const custom = config.custom || [];
  if (custom.length && !allowCustom) {
    problems.push(`custom providers are off (${custom.map((c) => c?.id || '?').join(', ')}): set MOSAIC_ALLOW_CUSTOM=1 in your shell to load them`);
    return { adapters, problems };
  }
  for (const entry of custom) {
    if (!entry?.module) {
      problems.push(`custom provider ${entry?.id || '?'}: "module" is required`);
      continue;
    }
    const file = path.resolve(entry.baseDir || baseDir, entry.module);
    try {
      const mod = await import(pathToFileURL(file).href);
      const a = mod.default;
      const issues = validateAdapter(a);
      if (entry.id && a?.id !== entry.id) issues.push(`id "${a?.id}" does not match config id "${entry.id}"`);
      if (issues.length) {
        problems.push(`custom provider ${entry.id || file}: ${issues.join('; ')}`);
        continue;
      }
      if (adapters.has(a.id) && BUILT_IN.some((b) => b.id === a.id)) {
        problems.push(`custom provider ${a.id}: id clashes with a built-in provider`);
        continue;
      }
      adapters.set(a.id, a);
    } catch (err) {
      problems.push(`custom provider ${entry.id || file}: could not load (${err.message})`);
    }
  }
  return { adapters, problems };
}
