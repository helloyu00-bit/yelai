// Chromium records the saved UUID alongside the live group token in SessionCommand 27.
// Read group metadata only. An unavailable or unknown format yields no identity binding.
const fs = require('node:fs/promises');
const path = require('node:path');

// ExtensionTabUtil::GetGroupId is abs(int32(PersistentHash(TabGroupId::ToString()))).
// For a 32-byte ASCII token SuperFastHash has eight complete blocks and no tail.
// Adapted from Paul Hsieh's hash, distributed under SuperFastHash-LICENSE.txt.
function extensionGroupId(high, low) {
  const token = Buffer.from(
    [high, low]
      .map((word) => word.toString(16).padStart(16, '0'))
      .join('')
      .toUpperCase(),
    'ascii',
  );
  let hash = token.length;
  for (let i = 0; i < token.length; i += 4) {
    hash = (hash + token.readUInt16LE(i)) >>> 0;
    const mixed = (token.readUInt16LE(i + 2) << 11) ^ hash;
    hash = ((hash << 16) ^ mixed) >>> 0;
    hash = (hash + (hash >>> 11)) >>> 0;
  }
  hash ^= hash << 3;
  hash = (hash + (hash >>> 5)) >>> 0;
  hash ^= hash << 4;
  hash = (hash + (hash >>> 17)) >>> 0;
  hash ^= hash << 25;
  return Math.abs((hash + (hash >>> 6)) | 0);
}

function readGroupRecord(payload, result, savedIds) {
  if (payload.length < 36 || payload.readUInt32LE(0) !== payload.length - 4) return;
  const titleUnits = payload.readUInt32LE(20);
  const afterTitle = 24 + Math.ceil((titleUnits * 2) / 4) * 4;
  if (afterTitle + 12 > payload.length) return;
  const groupId = extensionGroupId(payload.readBigUInt64LE(4), payload.readBigUInt64LE(12));
  delete result[groupId];
  if (!payload.readUInt32LE(afterTitle + 8)) return;
  const at = afterTitle + 12;
  if (at + 40 > payload.length || payload.readUInt32LE(at) !== 36) return;
  const uuid = payload.toString('ascii', at + 4, at + 40);
  if (savedIds.has(uuid)) result[groupId] = uuid;
}

async function groupBindings(profile, savedIds) {
  const result = Object.create(null),
    dir = path.join(profile, 'Sessions');
  let handle;
  try {
    const files = (await fs.readdir(dir))
      .filter((f) => /^Session_\d+$/.test(f))
      .sort((a, b) => b.length - a.length || b.localeCompare(a));
    if (!files.length) return result;
    handle = await fs.open(path.join(dir, files[0]), 'r');
    const header = Buffer.alloc(8);
    if (
      (await handle.read(header, 0, 8, 0)).bytesRead !== 8 ||
      header.toString('ascii', 0, 4) !== 'SNSS' ||
      header.readUInt32LE(4) !== 3
    )
      return result;
    let remaining = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({ start: 8, autoClose: false })) {
      const bytes = remaining.length ? Buffer.concat([remaining, chunk]) : chunk;
      let position = 0;
      while (position + 3 <= bytes.length) {
        const length = bytes.readUInt16LE(position);
        if (!length) return {};
        const end = position + length + 2;
        if (end > bytes.length) break;
        if (bytes[position + 2] === 27)
          readGroupRecord(bytes.subarray(position + 3, end), result, savedIds);
        position = end;
      }
      remaining = Buffer.from(bytes.subarray(position));
    }
  } catch {
    return {};
  } finally {
    await handle?.close();
  }
  return result;
}
module.exports = { groupBindings };
