export const openTabOrders = {
  native:       { label: '标签栏顺序', next: 'visit-desc' },
  'visit-desc': { label: '最近访问在前', by: 'lastAccessed', direction: -1, next: 'visit-asc' },
  'visit-asc':  { label: '最早访问在前', by: 'lastAccessed', direction: 1, next: 'native' },
  'open-desc':  { label: '最近打开在前', by: 'openedAt', direction: -1, next: 'open-asc' },
  'open-asc':   { label: '最早打开在前', by: 'openedAt', direction: 1, next: 'native' },
};

// Input is in Chrome tab-strip order, which also breaks ties and orders unknown times.
export function orderedOpenTabs(nativeRows, mode) {
  if (!Object.hasOwn(openTabOrders, mode) || mode === 'native') return nativeRows;
  const { by, direction } = openTabOrders[mode];
  return [...nativeRows].sort((a, b) => {
    const left = a[by], right = b[by];
    const hasLeft = Number.isFinite(left) && left > 0;
    const hasRight = Number.isFinite(right) && right > 0;
    if (!hasLeft || !hasRight) return Number(hasRight) - Number(hasLeft);
    return direction * (left - right);
  });
}

function displayAddress(raw) {
  try {
    const url = new URL(raw);
    return url.host || url.protocol.replace(':', '');
  } catch {
    return '';
  }
}

export function visitLabel(value, now = new Date()) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getFullYear(), month = date.getMonth() + 1, day = date.getDate();
  const clock = [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  const full = year + '年' + month + '月' + day + '日 ' + clock;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  let prefix = month + '月' + day + '日';
  if (date.toDateString() === now.toDateString()) prefix = '今天';
  else if (date.toDateString() === yesterday.toDateString()) prefix = '昨天';
  else if (year !== now.getFullYear()) prefix = year + '/' + month + '/' + day;
  return { short: prefix + ' ' + clock, full, iso: date.toISOString() };
}

// Reports with the same title, group and host need a visible distinguishing detail.
export function resultAddresses(items, sample = items) {
  const wanted = sample === items ? null : new Set(sample.map(row => row.title));
  const addresses = new Map();
  const buckets = new Map();
  for (const row of items) {
    if (wanted && !wanted.has(row.title)) continue;
    const host = displayAddress(row.url);
    addresses.set(row.key, host);
    const id = JSON.stringify([row.title, row.group || '', host]);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(row);
  }
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const paths = bucket.map((row) => {
      try {
        const url = new URL(row.url);
        return url.pathname + url.search + url.hash;
      } catch {
        return row.url;
      }
    });
    if (paths.every(path => path === paths[0])) continue;
    let common = paths[0];
    for (const path of paths.slice(1)) {
      let i = 0;
      while (i < common.length && common[i] === path[i]) i++;
      common = common.slice(0, i);
    }
    const boundary = Math.max(...['/', '?', '#', '&'].map((c) => common.lastIndexOf(c)));
    bucket.forEach((row, index) => {
      const path = paths[index];
      const from = boundary > 1 && boundary < path.length - 1 ? boundary : 0;
      const snippet = from ? '…' + path.slice(from) : path;
      addresses.set(row.key, addresses.get(row.key) + ' ' + snippet);
    });
  }
  return addresses;
}
