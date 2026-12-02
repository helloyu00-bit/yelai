import { pinyin } from './vendor/pinyin-pro.mjs';

const han = /\p{Script=Han}/u;
const labelKeys = new Map();
const readings = new Map();

function memo(cache, key, compute, limit) {
  if (cache.has(key)) return cache.get(key);
  const value = compute(key);
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function keysFor(text) {
  const parts = [];
  let chinese = false;
  for (const token of text.match(/[\p{Script=Han}]+|[a-z]+|[0-9]+/gu) || []) {
    if (han.test(token)) {
      chinese = true;
      parts.push(...memo(readings, token,
        word => pinyin(word, { type: 'array', toneType: 'none', v: true }), 2048));
    } else parts.push(token);
  }
  return { initials: parts.map(part => part[0]).join(''), parts, chinese };
}

export function searchTerms(query) {
  if (!query) return [];
  return query.split(/\s+/).map(text => ({
    text,
    phonetic: /^[a-z][a-z0-9]{1,47}$/.test(text),
    ideographs: /^[\p{Script=Han}]{2,16}$/u.test(text),
  }));
}

// Try each possible start. For a fixed start the earliest subsequence has the fewest gaps.
function skippedCost(label, word, maxSkips) {
  let best = Infinity;
  for (let start = label.indexOf(word[0]); start >= 0; start = label.indexOf(word[0], start + 1)) {
    let end = start;
    for (let i = 1; i < word.length; i++) {
      end = label.indexOf(word[i], end + 1);
      if (end < 0 || end - start - i > maxSkips) break;
      if (i === word.length - 1) best = Math.min(best, end - start - i + (start ? 0.5 : 0));
    }
  }
  return best;
}

// Each syllable may contribute any nonempty prefix. Keep every viable input
// offset: greedily taking "hu" could steal the first letter of the next syllable.
function mixedReading(parts, word, initials) {
  const first = initials.indexOf(word[0]);
  if (first < 0) return 0;
  let states = new Map(), skippedMatch = false;
  for (let i = first; i < parts.length; i++) {
    const part = parts[i];
    if (part[0] === word[0]) states.set(0, 0);
    if (!states.size) continue;
    const next = new Map();
    for (const [offset, skips] of states) {
      if (offset && !skips && word.length >= 4 && !next.has(offset)) next.set(offset, 1);
      for (let j = 0; j < part.length && part[j] === word[offset + j]; j++) {
        const end = offset + j + 1;
        if (end === word.length) {
          if (!skips) return 26;
          skippedMatch = true;
          break;
        }
        if (!next.has(end) || !skips) next.set(end, skips);
      }
    }
    states = next;
  }
  return skippedMatch ? 12 : 0;
}

function shorthand(label, term) {
  // Leave addresses, opaque IDs and single-letter queries to literal matching.
  if (label.length > 512 || /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/.test(label)) return 0;
  const word = term.text;
  if (term.ideographs) {
    if (!label.includes(word[0])) return 0;
    const cost = skippedCost(label, word, Math.min(3, word.length - 1));
    return Number.isFinite(cost) ? 12 - cost : 0;
  }
  const { initials, parts, chinese } = memo(labelKeys, label, keysFor, 8192);
  if (initials === word) return 36;
  if (initials.includes(word)) return initials.startsWith(word) ? 32 : 28;
  const reading = chinese && word.length >= 3 ? mixedReading(parts, word, initials) : 0;
  if (reading === 26) return reading;
  // Two initials are useful when anchored at the start with just one skipped word.
  if (word.length === 2) return initials[0] === word[0] && initials[2] === word[1] ? 11 : 0;
  const cost = skippedCost(initials, word, Math.min(3, word.length - 1));
  return Math.max(reading, Number.isFinite(cost) ? 12 - cost : 0);
}

// Literal scores retain their original weights. An abbreviation can add a result,
// but cannot outrank an existing literal match in the global picker.
export function matchFields(fields, terms) {
  let score = 0, tier = 0;
  for (const term of terms) {
    const word = term.text;
    let best = 0;
    for (const [label, weight] of fields) {
      if (label.includes(word))
        best = Math.max(best, weight * 10 + (label === word ? 12 : label.startsWith(word) ? 5 : 1));
    }
    if (best) { score += best; continue; }
    if (!term.phonetic && !term.ideographs) return null;
    let bestTier = Infinity;
    for (const [label, weight] of fields) {
      if (weight === 1) continue;
      const quality = shorthand(label, term);
      if (!quality) continue;
      const candidate = quality >= 26 ? 1 : 2;
      const value = weight * 6 + quality;
      if (candidate < bestTier) { bestTier = candidate; best = value; }
      else if (candidate === bestTier) best = Math.max(best, value);
    }
    if (!best) return null;
    tier = Math.max(tier, bestTier);
    score += best;
  }
  return { score, tier };
}
