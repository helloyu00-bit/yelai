// Read only a disposable copy. LevelDB itself replays its manifest/log, including deletions.
const { createHash } = require('node:crypto'),
  fs = require('node:fs/promises'),
  os = require('node:os'),
  path = require('node:path'),
  readline = require('node:readline');
const { groupBindings } = require('./session-groups.cjs');
const colors = ['grey', 'grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const profileCache = new Map();
const catalogCache = new Map();
let ClassicLevel, identityPromise;

async function levelDbFingerprint(dir) {
  try {
    const manifest = (await fs.readFile(path.join(dir, 'CURRENT'), 'utf8')).trim();
    if (!/^MANIFEST-\d+$/.test(manifest)) return null;
    const names = (await fs.readdir(dir))
      .filter((n) => n === manifest || /^\d+\.(ldb|sst|log)$/.test(n))
      .sort();
    const stats = await Promise.all(
      names.map(async (n) => {
        const s = await fs.stat(path.join(dir, n));
        return `${n}:${s.size}:${s.mtimeMs}`;
      }),
    );
    return `${manifest}|${stats.join(',')}`;
  } catch {
    return null;
  }
}

async function sessionsFingerprint(prof) {
  const dir = path.join(prof, 'Sessions');
  try {
    const names = (await fs.readdir(dir))
      .filter((n) => /^(?:Session|Tabs)_\d+$/.test(n))
      .sort();
    const stats = await Promise.all(
      names.map(async (n) => {
        const s = await fs.stat(path.join(dir, n));
        return `${n}:${s.size}:${s.mtimeMs}`;
      }),
    );
    return stats.join(',');
  } catch {
    return null;
  }
}

async function copyStore(dir, fn) {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'yexu-db-'));
  let db;
  try {
    const manifest = (await fs.readFile(path.join(dir, 'CURRENT'), 'utf8')).trim();
    if (!/^MANIFEST-\d+$/.test(manifest)) throw Error('manifest');
    const files = (await fs.readdir(dir)).filter((n) => /^\d+\.(ldb|sst|log)$/.test(n));
    await Promise.all(
      [...files, manifest].map((n) => fs.copyFile(path.join(dir, n), path.join(dest, n))),
    );
    if ((await fs.readFile(path.join(dir, 'CURRENT'), 'utf8')).trim() !== manifest)
      throw Error('retry');
    await fs.writeFile(path.join(dest, 'CURRENT'), manifest + '\n');
    ({ ClassicLevel } = ClassicLevel ? { ClassicLevel } : require('classic-level'));
    db = new ClassicLevel(dest, { createIfMissing: false, valueEncoding: 'buffer' });
    await db.open();
    return await fn(db);
  } finally {
    try {
      await db?.close();
    } finally {
      await fs.rm(dest, { recursive: true, force: true });
    }
  }
}
// Only the small SavedTabGroup proto subset; skip unknown fields, reject truncated records.
function fields(b) {
  const m = new Map();
  let i = 0;
  function integer(precise = false) {
    let val = 0n;
    for (let j = 0; j < 10 && i < b.length; j++) {
      const c = b[i++];
      val |= BigInt(c & 127) << BigInt(j * 7);
      if (c < 128) return precise ? val : Number(val);
    }
    throw Error('varint');
  }
  while (i < b.length) {
    const tag = integer(),
      k = Math.floor(tag / 8),
      w = tag % 8;
    if (!k) throw Error('field');
    if (w === 0) {
      m.set(k, integer(true));
      continue;
    }
    const n = w === 2 ? integer() : w === 1 ? 8 : w === 5 ? 4 : -1;
    if (n < 0 || i + n > b.length) throw Error('length');
    if (w === 2) m.set(k, b.subarray(i, i + n));
    i += n;
  }
  return m;
}
function webURL(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

// Scan all saved groups with titles, positions, and updated timestamps in a single snapshot.
async function scanAllSavedGroups(dir) {
  return copyStore(dir, async (db) => {
    const groups = new Map(), members = [];
    const prefix = 'saved_tab_group-dt-';
    for await (const [k, v] of db.iterator({ gte: prefix, lt: prefix + '\uffff' })) {
      try {
        const record = fields(v), specifics = fields(record.get(2));
        const guid = specifics.get(1).toString();
        if (k !== prefix + guid) continue;
        if (specifics.has(4)) {
          const meta = record.has(3) ? fields(record.get(3)) : new Map();
          if (meta.get(7)) continue;
          const group = fields(specifics.get(4));
          groups.set(guid, {
            id: guid, name: group.get(2)?.toString().trim() || '未命名分组',
            color: colors[group.get(3)] || 'grey', total: 0,
          });
        } else if (specifics.has(5)) {
          const tab = fields(specifics.get(5)), id = tab.get(1).toString();
          const url = tab.get(3)?.toString();
          if (!webURL(url)) continue;
          members.push({
            id,
            url,
            title: tab.get(4)?.toString() || '',
            position: tab.get(2) ?? 0n,
            updated: specifics.get(3) ?? 0n,
          });
        }
      } catch {
        // Unknown record shapes are excluded from the supported member count.
      }
    }
    const savedMembers = members.filter((member) => groups.has(member.id));
    for (const member of savedMembers) groups.get(member.id).total++;
    return { groups, members: savedMembers };
  });
}

// Used by the independent Chrome regression to compare native saved UUIDs.
async function archive(dir, withTitles = false) {
  const { groups, members } = await scanAllSavedGroups(dir);
  return members.map(({ id, url, title }) => ({
    id,
    url,
    ...(withTitles ? { title } : {}),
    ...groups.get(id),
  }));
}

function sortedMembers(members) {
  // Match Chromium's ShouldPlaceNewTabBeforeExistingTab for equal tab-strip positions.
  return [...members].sort((a, b) => {
    if (a.position !== b.position) return a.position < b.position ? -1 : 1;
    if (a.updated !== b.updated) return a.updated > b.updated ? -1 : 1;
    return 0;
  }).map(({ url, title }) => ({ url, title }));
}
async function boundProfile(root, id, token) {
  if (!/^[a-p]{32}$/.test(id) || !/^[a-f0-9-]{36}$/.test(token)) return null;
  const profiles = (await fs.readdir(root)).filter((n) => n === 'Default' || /^Profile \d+$/.test(n));
  for (const name of profiles) {
    const dir = path.join(root, name);
    try {
      const match = await copyStore(path.join(dir, 'Local Extension Settings', id), async (db) => {
        const v = await db.get('archiveProfileKey');
        return v && JSON.parse(v.toString()) === token;
      });
      if (match) return dir;
    } catch {
      /* Profile is unused, not flushed yet, or has no such extension. */
    }
  }
  return null;
}

async function resolveProfile(root, id, token) {
  const cacheKey = `${root}\0${id}\0${token}`;
  const cached = profileCache.get(cacheKey);
  if (cached) {
    try {
      const [profStat, syncStat] = await Promise.all([
        fs.stat(cached),
        fs.stat(path.join(cached, 'Sync Data', 'LevelDB')),
      ]);
      if (profStat.isDirectory() && syncStat.isDirectory()) return cached;
    } catch {}
    profileCache.delete(cacheKey);
  }
  const prof = await boundProfile(root, id, token);
  if (prof) profileCache.set(cacheKey, prof);
  return prof;
}

async function attemptScan(dir) {
  const beforeFp = await levelDbFingerprint(dir);
  const scanned = await scanAllSavedGroups(dir);
  const afterFp = await levelDbFingerprint(dir);
  return { scanned, fingerprint: beforeFp && beforeFp === afterFp ? afterFp : null };
}

async function loadCatalog(dir) {
  const beforeFp = await levelDbFingerprint(dir);
  const cached = catalogCache.get(dir);
  if (beforeFp && cached && cached.fingerprint === beforeFp) return cached;
  let result;
  try {
    result = await attemptScan(dir);
  } catch {
    result = await attemptScan(dir);
  }
  const entry = {
    dir,
    fingerprint: result.fingerprint,
    groups: result.scanned.groups,
    members: result.scanned.members,
    archivePayload: null,
    bindingsFp: null,
    bindings: null,
  };
  if (entry.fingerprint) catalogCache.set(dir, entry);
  else catalogCache.delete(dir);
  return entry;
}

async function buildArchivePayload(catalog) {
  if (catalog.archivePayload) return catalog.archivePayload;
  const { archiveKey } = await (identityPromise ??= import('./identity.mjs').catch(() =>
    import('../identity.mjs'),
  ));
  const homes = Object.create(null),
    groups = Object.fromEntries(catalog.groups);
  for (const { url, id } of catalog.members) {
    const { name, color } = groups[id];
    const key = archiveKey(url);
    if (!key) continue;
    const digest = createHash('sha256').update(key).digest('hex');
    const entries = (homes[digest] ??= []);
    const existing = entries.find((entry) => entry.id === id);
    if (existing) existing.count++;
    else entries.push({ id, name, color, count: 1 });
  }
  catalog.archivePayload = { homes, groups };
  return catalog.archivePayload;
}

async function loadBindings(prof, catalog) {
  const beforeFp = await sessionsFingerprint(prof);
  if (beforeFp !== null && catalog.bindings && catalog.bindingsFp === beforeFp) {
    return catalog.bindings;
  }
  const bindings = await groupBindings(prof, new Set(catalog.groups.keys()));
  const afterFp = await sessionsFingerprint(prof);
  if (beforeFp !== null && beforeFp === afterFp) {
    catalog.bindingsFp = afterFp;
    catalog.bindings = bindings;
  }
  return bindings;
}

async function handleRequest(root, id, token, request) {
  const search = request === 'search-index',
    selectedId = search ? undefined : request,
    prof = await resolveProfile(root, id, token);
  if (!prof) return { status: 'waiting' };
  const dir = path.join(prof, 'Sync Data', 'LevelDB');
  let catalog;
  try {
    catalog = await loadCatalog(dir);
  } catch {
    return { status: 'unavailable' };
  }
  if (search) {
    return {
      status: 'ready',
      members: catalog.members.map(({ id: groupId, url, title }) => ({ id: groupId, url, title })),
    };
  }
  if (selectedId) {
    return catalog.groups.has(selectedId)
      ? { status: 'ready', members: sortedMembers(catalog.members.filter((m) => m.id === selectedId)) }
      : { status: 'missing' };
  }
  // The background index contains counts and opaque page keys. Member titles and URLs stay on demand.
  const { homes, groups } = await buildArchivePayload(catalog);
  const bindings = await loadBindings(prof, catalog);
  return { status: 'ready', homes, groups, bindings };
}

async function safeHandleRequest(root, id, token, request) {
  try {
    return await handleRequest(root, id, token, request);
  } catch {
    return { status: 'unavailable' };
  }
}

async function runDaemon(root, id) {
  process.stdout.on('error', () => process.exit(0));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = await safeHandleRequest(root, id, msg?.token, msg?.request || undefined);
    const out = JSON.stringify({ reqId: msg?.reqId ?? null, payload }) + '\n';
    if (!process.stdout.write(out)) {
      await new Promise((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

async function main() {
  if (process.argv[2] === '--daemon') {
    const [, , , root, id] = process.argv;
    await runDaemon(root, id);
    return;
  }
  const [root, id, token, request] = process.argv.slice(2);
  const payload = await safeHandleRequest(root, id, token, request);
  process.stdout.write(JSON.stringify(payload));
}
module.exports = { archive, boundProfile };
if (require.main === module)
  main().catch(() => {
    process.stdout.write('{"status":"unavailable"}');
  });
