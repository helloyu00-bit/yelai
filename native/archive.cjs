// Read only a disposable copy. LevelDB itself replays its manifest/log, including deletions.
const fs = require('node:fs/promises'),
  os = require('node:os'),
  path = require('node:path');
const { ClassicLevel } = require('classic-level');
const { groupBindings } = require('./session-groups.cjs');
const colors = ['grey', 'grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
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

// Search needs titles, while browsing one group also needs the saved tab order.
async function scanSavedGroups(dir, selectedId, withTitles = false) {
  return copyStore(dir, async (db) => {
    const groups = new Map(), members = [];
    const prefix = 'saved_tab_group-dt-';
    for await (const [k, v] of db.iterator({ gte: prefix, lt: prefix + '\uffff' })) {
      try {
        const record = fields(v), specifics = fields(record.get(2));
        const guid = specifics.get(1).toString();
        if (k !== prefix + guid) continue;
        if (specifics.has(4)) {
          if (selectedId && selectedId !== guid) continue;
          const meta = record.has(3) ? fields(record.get(3)) : new Map();
          if (meta.get(7)) continue;
          const group = fields(specifics.get(4));
          groups.set(guid, {
            id: guid, name: group.get(2)?.toString().trim() || '未命名分组',
            color: colors[group.get(3)] || 'grey', total: 0,
          });
        } else if (specifics.has(5)) {
          const tab = fields(specifics.get(5)), id = tab.get(1).toString();
          if (selectedId && selectedId !== id) continue;
          const url = tab.get(3)?.toString();
          if (!webURL(url)) continue;
          const member = { id, url };
          if (withTitles || selectedId) member.title = tab.get(4)?.toString() || '';
          if (selectedId) {
            member.position = tab.get(2) ?? 0n;
            member.updated = specifics.get(3) ?? 0n;
          }
          members.push(member);
        }
      } catch {
        // Unknown record shapes are excluded from the supported member count.
      }
    }
    const savedMembers = members.filter(member => groups.has(member.id));
    for (const member of savedMembers) groups.get(member.id).total++;
    return { groups, members: savedMembers };
  });
}

// Used by the independent Chrome regression to compare native saved UUIDs.
async function archive(dir, withTitles = false) {
  const { groups, members } = await scanSavedGroups(dir, undefined, withTitles);
  return members.map(member => ({ ...member, ...groups.get(member.id) }));
}

function sortedMembers(members) {
  // Match Chromium's ShouldPlaceNewTabBeforeExistingTab for equal tab-strip positions.
  return members.sort((a, b) => {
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
async function main() {
  const [root, id, token, request] = process.argv.slice(2),
    search = request === 'search-index', selectedId = search ? undefined : request,
    prof = await boundProfile(root, id, token);
  if (!prof) {
    process.stdout.write(JSON.stringify({ status: 'waiting' }));
    return;
  }
  let catalog;
  const dir = path.join(prof, 'Sync Data', 'LevelDB');
  try {
    catalog = await scanSavedGroups(dir, selectedId, search);
  } catch {
    try {
      catalog = await scanSavedGroups(dir, selectedId, search);
    } catch {
      process.stdout.write('{"status":"unavailable"}');
      return;
    }
  }
  if (search) {
    process.stdout.write(JSON.stringify({ status: 'ready', members: catalog.members }));
    return;
  }
  if (selectedId) {
    const result = catalog.groups.has(selectedId)
      ? { status: 'ready', members: sortedMembers(catalog.members) }
      : { status: 'missing' };
    process.stdout.write(JSON.stringify(result));
    return;
  }
  // The background index contains counts and opaque page keys. Member titles and URLs stay on demand.
  const { archiveKey } = await import('./identity.mjs'),
    { createHash } = require('node:crypto');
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
  const bindings = await groupBindings(prof, new Set(Object.keys(groups)));
  process.stdout.write(JSON.stringify({ status: 'ready', homes, groups, bindings }));
}
module.exports = { archive, boundProfile };
if (require.main === module)
  main().catch(() => {
    process.stdout.write('{"status":"unavailable"}');
  });
