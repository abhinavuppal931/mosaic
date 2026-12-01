// Citation checks for a council session. Adapted from Roast Room's check_quotes.py
// (MIT, Copyright (c) 2026 AI Automation Society; see NOTICE): quotes attributed to a
// source id must appear verbatim in the seat's brain. Mosaic adds fact-id checks against
// the data pack, a check that a date or number quoted right before a fact id matches that fact,
// and a soft warning for numbers that carry no fact id.
import fs from 'node:fs';
import path from 'node:path';
import { splitCards, parseCard } from './cards.mjs';

export function norm(s) {
  return String(s)
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/'\s+(t|s|re|ll|ve|d|m)\b/g, "'$1")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const QUOTE = /["“]([^"“”\n]{20,400})["”][^\n"]{0,40}?[([](S\d{3,4})/g;
const FACT_IN_BRACKETS = /\[([^\]\n]*\bF\d{3,4}\b[^\]\n]*)\]/g;
const NUMBERISH = /(\$\s?\d|\d+(?:\.\d+)?\s?(?:%|x\b|bn\b|billion|million|trillion|B\b|M\b|T\b|bps\b|pts?\b))/i;

function readDirMd(dir) {
  if (!fs.existsSync(dir)) return null;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');
}

/**
 * @param {{
 *   session: string, brainsDir: string, roster: { seats: {key:string, slug:string}[] },
 *   resolve: (label:string)=>string|null,
 * }} o
 */
export function checkSession({ session, brainsDir, roster, resolve }) {
  const read = (f) => (fs.existsSync(path.join(session, f)) ? fs.readFileSync(path.join(session, f), 'utf8') : null);
  const packText = read('data-pack.json');
  const pack = packText ? JSON.parse(packText) : null;
  const facts = new Map((pack?.facts || []).map((f) => [f.id, f]));
  const errors = [];
  const warnings = [];
  const stats = { factCitations: 0, factIdsUnknown: 0, factIdsMissingData: 0, valuesChecked: 0, valueMismatches: 0, quotesVerified: 0, quotesInternal: 0, quotesUnverified: 0, uncitedNumbers: 0 };

  if (!pack) errors.push({ type: 'no_pack', file: 'data-pack.json', detail: 'data-pack.json not found: fact ids cannot be checked' });

  const brainCache = new Map();
  const brainOf = (seat) => {
    if (!brainCache.has(seat)) {
      const slug = roster.seats.find((s) => s.key === seat)?.slug;
      const text = slug ? readDirMd(path.join(brainsDir, slug)) : null;
      brainCache.set(seat, text === null ? null : { all: norm(text), sources: new Set(text.match(/\bS\d{3,4}\b/g) || []) });
    }
    return brainCache.get(seat);
  };
  const allBrains = () => {
    const texts = roster.seats.map((s) => brainOf(s.key)).filter(Boolean);
    return texts.length ? texts.map((b) => b.all).join(' ') : null;
  };

  const files = fs
    .readdirSync(session)
    .filter((f) => /^round-\d+\.md$/.test(f))
    .sort()
    .concat(['draft-resolution.md', 'verdict.md'].filter((f) => fs.existsSync(path.join(session, f))));
  const brief = norm(read('brief.md') || '');
  let seen = '';
  // verdict.json is checked as the text of all its string values.
  const verdictJson = read('verdict.json');
  if (verdictJson) files.push('verdict.json');
  const textOf = (file) => (file === 'verdict.json' ? jsonStrings(JSON.parse(verdictJson)).join('\n') : read(file));

  for (const file of files) {
    const text = textOf(file);
    // Fact ids
    const brackets = [...text.matchAll(FACT_IN_BRACKETS)];
    // Brackets side by side ("182.73 [F105] [F104]") are one citation: the value before the first
    // must match one of the facts in the run.
    for (let i = 0; pack && i < brackets.length; i++) {
      const start = brackets[i];
      const ids = [];
      let j = i;
      for (;;) {
        ids.push(...(brackets[j][1].match(/\bF\d{3,4}\b/g) || []));
        const next = brackets[j + 1];
        if (!next || text.slice(brackets[j].index + brackets[j][0].length, next.index).trim() !== '') break;
        j += 1;
      }
      i = j;
      const v = checkQuotedValue(text.slice(Math.max(0, start.index - 80), start.index), ids.map((id) => facts.get(id)).filter((f) => f && f.value !== null));
      if (!v) continue;
      stats.valuesChecked += 1;
      if (!v.ok) {
        stats.valueMismatches += 1;
        errors.push({ type: 'value_mismatch', file, id: ids.join(', '), quote: v.stated, detail: `says ${v.stated} but ${v.expected}` });
      }
    }
    for (const m of brackets) {
      const ids = m[1].match(/\bF\d{3,4}\b/g) || [];
      for (const id of ids) {
        stats.factCitations += 1;
        if (!pack) continue;
        const f = facts.get(id);
        if (!f) {
          stats.factIdsUnknown += 1;
          errors.push({ type: 'unknown_fact', file, id, detail: `${id} is not in data-pack.json` });
        } else if (f.value === null) {
          stats.factIdsMissingData += 1;
          warnings.push({ type: 'missing_fact_cited', file, id, detail: `${id} (${f.label}) is MISSING in the pack; a claim cannot rest on it` });
        }
      }
    }
    // Quotes: per seat inside round files, any brain elsewhere.
    const sections = /^round-/.test(file) ? splitCards(text, resolve).map((c) => ({ seat: c.seat, text: c.text })) : [{ seat: null, text }];
    if (/^round-/.test(file)) {
      const chair = text.split(/^#{2,3}[ \t]+.*chair.*$/im).slice(1).join('\n');
      if (chair) sections.push({ seat: null, text: chair });
    }
    for (const sec of sections) {
      for (const m of sec.text.matchAll(QUOTE)) {
        const q = norm(m[1]);
        if (q.split(' ').length < 6) continue;
        const sid = m[2];
        const brain = sec.seat ? brainOf(sec.seat) : null;
        const hay = sec.seat ? brain?.all : allBrains();
        if (hay && (hay.includes(q) || hay.replace(/ /g, '').includes(q.replace(/ /g, '')))) {
          stats.quotesVerified += 1;
          if (sec.seat && brain && !brain.sources.has(sid)) warnings.push({ type: 'source_id_unknown', file, seat: sec.seat, id: sid, detail: `quote verified but ${sid} is not listed in the seat's brain` });
        } else if (seen.includes(q) || brief.includes(q)) {
          stats.quotesInternal += 1;
        } else {
          stats.quotesUnverified += 1;
          errors.push({ type: 'unverified_quote', file, seat: sec.seat, id: sid, quote: m[1].slice(0, 200), detail: hay ? 'not found verbatim in the brain' : 'brain not available to check' });
        }
      }
      // Numbers in WHY points without a fact id (soft).
      if (sec.seat) {
        const card = parseCard(sec.text);
        for (const p of card.why) {
          if (NUMBERISH.test(p) && !/\bF\d{3,4}\b/.test(p) && !/outside the pack/i.test(p)) {
            stats.uncitedNumbers += 1;
            warnings.push({ type: 'uncited_number', file, seat: sec.seat, detail: p.slice(0, 160) });
          }
        }
      }
    }
    seen += ' ' + norm(text);
  }

  return { schema: 'mosaic.citations/1', ok: errors.length === 0, stats, errors, warnings, files, verdictChecked: files.some((f) => f.startsWith('verdict.')) };
}

// ------------------------------------------------------------------ quoted values

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const pad2 = (n) => String(n).padStart(2, '0');
const monthIndex = (w) => MONTHS.findIndex((m) => m.startsWith(String(w).toLowerCase().replace('.', '').slice(0, 3)));
// A date or number that ends the text right before the bracket (then only a closing parenthesis,
// quote, comma or space). Anything further back is a different claim.
const TAIL_ISO = /(\d{4}-\d{2}-\d{2})[\s"”'’),:;]*$/;
const TAIL_DMY = new RegExp(`\\b(\\d{1,2})\\s+(${MON})\\s+(\\d{4})[\\s"”'’),:;]*$`, 'i');
const TAIL_MDY = new RegExp(`\\b(${MON})\\s+(\\d{1,2}),?\\s+(\\d{4})[\\s"”'’),:;]*$`, 'i');
const TAIL_NUM = /(^|[^\w.$/:-])([-−+]?)(\$?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(%|percent\b|per cent\b|percentage points?\b|points?\b|pts?\b|x\b|times\b|trillion\b|tn\b|billion\b|bn\b|million\b|mn\b|thousand\b|[TBMk]\b)?[\s"”'’),:;]*$/i;
// Words that make the number a threshold, a target or a parameter, not the fact's value:
// "falls below 65% [F007]", "implied growth at 9% [F108]" (9% is the discount rate in the label).
const THRESHOLD = /\b(?:below|above|under|over|exceeds?|exceeding|beyond|less than|more than|fewer than|at least|at most|no more than|no less than|falls?|drops?|rises?|climbs?|reach(?:es)?|to|target|threshold|if|until|unless|before|after|by|from|between|and|or|than|at|per|with)\s*(?:to\s+|of\s+)?[-−+]?\$?$/i;
const HEDGE = /\b(?:about|around|roughly|nearly|almost|approximately|approx\.?|near|some|close to|circa|~)\s*[-−+]?\$?$/i;

function isoOf(text) {
  let m = text.match(TAIL_ISO);
  if (m) return { iso: m[1], raw: m[1], at: m.index };
  m = text.match(TAIL_DMY);
  if (m && monthIndex(m[2]) >= 0) return { iso: `${m[3]}-${pad2(monthIndex(m[2]) + 1)}-${pad2(m[1])}`, raw: m[0].trim().replace(/[\s"”'’),:;]+$/, ''), at: m.index };
  m = text.match(TAIL_MDY);
  if (m && monthIndex(m[1]) >= 0) return { iso: `${m[3]}-${pad2(monthIndex(m[1]) + 1)}-${pad2(m[2])}`, raw: m[0].trim().replace(/[\s"”'’),:;]+$/, ''), at: m.index };
  return null;
}

/** The values a fact can be written as, in the unit a suffix implies. */
function candidates(f, suffix) {
  const v = f.value;
  const sfx = String(suffix || '').toLowerCase();
  const scale = { trillion: 1e12, tn: 1e12, t: 1e12, billion: 1e9, bn: 1e9, b: 1e9, million: 1e6, mn: 1e6, m: 1e6, thousand: 1e3, k: 1e3 }[sfx];
  const pctLike = /^(%|percent|per cent|percentage points?|points?|pts?)$/.test(sfx);
  switch (f.unit) {
    case 'ratio': return pctLike ? [v * 100] : sfx ? [] : [v * 100, v];
    case 'percent': case 'percentage points': return pctLike || !sfx ? [v] : [];
    case 'x': return !sfx || sfx === 'x' || sfx === 'times' ? [v] : [];
    case 'USD': case 'shares': return scale ? [v / scale] : sfx ? [] : [v];
    default: return pctLike || scale ? [] : [v];
  }
}

/**
 * Check the date or number quoted immediately before a fact bracket against the cited facts.
 * Returns null when nothing checkable is quoted there (or it reads as a threshold), else
 * { ok, stated, expected }. Dates must match exactly; numbers within the precision they are
 * written to (a hedge such as "about" allows 5%).
 */
export function checkQuotedValue(before, facts) {
  if (!facts.length) return null;
  const text = String(before).split(/[\n]|[.!?](?=\s)/).pop();
  const dateFacts = facts.filter((f) => f.unit === 'date' && /^\d{4}-\d{2}-\d{2}/.test(String(f.value)));
  const d = isoOf(text);
  if (d) {
    if (!dateFacts.length) return null;
    if (THRESHOLD.test(text.slice(0, d.at).trimEnd())) return null;
    const ok = dateFacts.some((f) => String(f.value).slice(0, 10) === d.iso);
    return { ok, stated: d.raw, expected: dateFacts.map((f) => `${f.id} is ${String(f.value).slice(0, 10)}`).join('; ') };
  }
  const n = text.match(TAIL_NUM);
  if (!n) return null;
  const lead = text.slice(0, n.index + n[1].length).trimEnd();
  if (THRESHOLD.test(lead)) return null;
  const intPart = n[4].replace(/,/g, '');
  const decimals = n[5] || '';
  const suffix = n[6] || '';
  // A bare year ("in 2025 [F010]") is a period, not a value.
  if (!suffix && !decimals && !n[3] && /^(19|20)\d{2}$/.test(intPart)) return null;
  const numFacts = facts.filter((f) => typeof f.value === 'number' && Number.isFinite(f.value));
  if (!numFacts.length) return null;
  const sign = n[2] === '-' || n[2] === '−' ? -1 : 1;
  const stated = sign * Number(`${intPart}${decimals ? `.${decimals}` : ''}`);
  const signed = Boolean(n[2]);
  const hedged = HEDGE.test(lead);
  const tolFor = (x) => Math.max(0.5 * 10 ** -decimals.length, hedged ? Math.abs(x) * 0.05 : 0) + 1e-9;
  const checked = numFacts.map((f) => ({ f, c: candidates(f, suffix.trim()) })).filter((x) => x.c.length);
  if (!checked.length) return null;
  const ok = checked.some(({ c }) => c.some((x) => Math.abs((signed ? stated : Math.abs(stated)) - (signed ? x : Math.abs(x))) <= tolFor(x)));
  const raw = text.slice(n.index + n[1].length).trim().replace(/[\s"”'’),:;]+$/, '');
  return { ok, stated: raw, expected: checked.map(({ f }) => `${f.id} (${f.label}) is ${shown(f)}`).join('; ') };
}

function shown(f) {
  const v = f.value;
  const r = (x) => String(Number(x.toPrecision(4)));
  if (f.unit === 'ratio') return `${r(v * 100)}%`;
  if (f.unit === 'percent') return `${r(v)}%`;
  if (f.unit === 'x') return `${r(v)}x`;
  if (f.unit === 'USD' && Math.abs(v) >= 1e9) return `$${r(v / 1e9)} billion`;
  if (f.unit === 'USD' || f.unit === 'USD/share') return `$${r(v)}`;
  return `${r(v)}${f.unit && !['number', 'count'].includes(f.unit) ? ` ${f.unit}` : ''}`;
}

function jsonStrings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => jsonStrings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => jsonStrings(x, out));
  return out;
}
