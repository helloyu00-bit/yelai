import { pinyin } from './vendor/pinyin-pro.mjs';

const han = /\p{Script=Han}/u;
const tokenPattern = /[\p{Script=Han}]+|[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)|[A-Z]?[a-z]+|[0-9]+/gu;
const polyphones = Object.assign(Object.create(null), {
  行: ['xing', 'hang'], 重: ['zhong', 'chong'], 调: ['diao', 'tiao'],
  单: ['dan', 'shan', 'chan'], 会: ['hui', 'kuai'], 长: ['chang', 'zhang'],
  藏: ['cang', 'zang'], 传: ['chuan', 'zhuan'], 弹: ['tan', 'dan'],
  度: ['du', 'duo'], 率: ['lv', 'shuai'], 厦: ['sha', 'xia'],
  省: ['sheng', 'xing'], 朝: ['chao', 'zhao'], 校: ['xiao', 'jiao'],
  参: ['can', 'shen', 'cen'], 差: ['cha', 'chai', 'ci'], 便: ['bian', 'pian'],
  属: ['shu', 'zhu'], 秘: ['mi', 'bi'], 奇: ['qi', 'ji'],
  卡: ['ka', 'qia'], 壳: ['ke', 'qiao'], 薄: ['bao', 'bo'],
  折: ['zhe', 'she'], 提: ['ti', 'di'], 模: ['mo', 'mu'],
});
const labelKeys = new Map();
const readings = new Map();
let pinyinFn;

export async function ensurePinyin(terms) {
  if (pinyinFn || (Array.isArray(terms) && !terms.some(t => t.phonetic))) return;
  // Chrome 的扩展 Service Worker 不允许 dynamic import()。词库随模块静态加载，
  // 读音索引仍只在字母简拼查询时建立，汉字原文匹配不走拼音。
  pinyinFn = pinyin;
  labelKeys.clear();
  readings.clear();
}

function memo(cache, key, compute, limit) {
  if (cache.has(key)) return cache.get(key);
  const value = compute(key);
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function keysFor(text) {
  const parts = [], options = [];
  let chinese = false, hasPolyphone = false;
  for (const token of text.match(tokenPattern) || []) {
    if (han.test(token)) {
      if (!pinyinFn) {
        for (const ch of token) { parts.push(ch); options.push([ch]); }
        continue;
      }
      chinese = true;
      const syllables = memo(readings, token,
        word => pinyinFn(word, { type: 'array', toneType: 'none', v: true }), 2048);
      const chars = [...token];
      for (let i = 0; i < syllables.length; i++) {
        const py = syllables[i], alts = polyphones[chars[i]];
        parts.push(py);
        if (alts) {
          const merged = [py, ...alts.filter(alt => alt !== py)];
          if (merged.length > 1) hasPolyphone = true;
          options.push(merged);
        } else options.push([py]);
      }
    } else {
      const lower = token.toLowerCase();
      parts.push(lower);
      options.push([lower]);
    }
  }
  const initials = parts.map(part => part[0]).join('');
  if (!hasPolyphone) return { initials, parts, chinese, hasPolyphone: false };
  const initialOptions = options.map(list => {
    let chars = '';
    for (const item of list) if (!chars.includes(item[0])) chars += item[0];
    return chars;
  });
  return { initials, parts, options, initialOptions, chinese, hasPolyphone: true };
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

function matchesAt(initialOptions, word, start) {
  if (start + word.length > initialOptions.length) return false;
  for (let i = 0; i < word.length; i++)
    if (!initialOptions[start + i].includes(word[i])) return false;
  return true;
}

function skippedOptionCost(initialOptions, word, maxSkips) {
  let best = Infinity;
  for (let start = 0; start < initialOptions.length; start++) {
    if (!initialOptions[start].includes(word[0])) continue;
    let end = start;
    for (let i = 1; i < word.length; i++) {
      do { end++; } while (end < initialOptions.length && !initialOptions[end].includes(word[i]));
      if (end >= initialOptions.length || end - start - i > maxSkips) break;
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

function mixedOptionReading(options, initialOptions, word) {
  let first = -1;
  for (let i = 0; i < initialOptions.length; i++) {
    if (initialOptions[i].includes(word[0])) { first = i; break; }
  }
  if (first < 0) return 0;
  let states = new Map(), skippedMatch = false;
  for (let i = first; i < options.length; i++) {
    if (initialOptions[i].includes(word[0])) states.set(0, 0);
    if (!states.size) continue;
    const next = new Map();
    for (const [offset, skips] of states) {
      if (offset && !skips && word.length >= 4 && !next.has(offset)) next.set(offset, 1);
      for (const part of options[i]) {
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
    }
    states = next;
  }
  return skippedMatch ? 12 : 0;
}

function shorthand(label, term) {
  // Leave addresses, opaque IDs and single-letter queries to literal matching.
  if (label.length > 512 || /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i.test(label)) return 0;
  const word = term.text;
  if (term.ideographs) {
    if (!label.includes(word[0])) return 0;
    const cost = skippedCost(label, word, Math.min(3, word.length - 1));
    return Number.isFinite(cost) ? 12 - cost : 0;
  }
  const keys = pinyinFn ? memo(labelKeys, label, keysFor, 8192) : keysFor(label);
  const { initials, parts, chinese, hasPolyphone } = keys;
  if (!hasPolyphone) {
    if (initials === word) return 36;
    if (initials.includes(word)) return initials.startsWith(word) ? 32 : 28;
    const reading = chinese && word.length >= 3 ? mixedReading(parts, word, initials) : 0;
    if (reading === 26) return reading;
    // Two initials are useful when anchored at the start with just one skipped word.
    if (word.length === 2) return initials[0] === word[0] && initials[2] === word[1] ? 11 : 0;
    const cost = skippedCost(initials, word, Math.min(3, word.length - 1));
    return Math.max(reading, Number.isFinite(cost) ? 12 - cost : 0);
  }
  const { options, initialOptions } = keys;
  if (word.length === initialOptions.length && matchesAt(initialOptions, word, 0)) return 36;
  if (matchesAt(initialOptions, word, 0)) return 32;
  for (let start = 1; start <= initialOptions.length - word.length; start++)
    if (matchesAt(initialOptions, word, start)) return 28;
  const reading = chinese && word.length >= 3 ? mixedOptionReading(options, initialOptions, word) : 0;
  if (reading === 26) return reading;
  if (word.length === 2)
    return initialOptions.length > 2 && initialOptions[0].includes(word[0]) && initialOptions[2].includes(word[1]) ? 11 : 0;
  const cost = skippedOptionCost(initialOptions, word, Math.min(3, word.length - 1));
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
      const lower = label.toLowerCase();
      if (lower.includes(word))
        best = Math.max(best, weight * 10 + (lower === word ? 12 : lower.startsWith(word) ? 5 : 1));
    }
    if (best) { score += best; continue; }
    if (!term.phonetic && !term.ideographs) return null;
    let bestTier = Infinity;
    for (const [label, weight, raw] of fields) {
      if (weight === 1) continue;
      const quality = shorthand(raw || label, term);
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
