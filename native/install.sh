#!/bin/bash
set -euo pipefail
umask 077
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
src="$(cd "$(dirname "$0")/.." && pwd -P)"
base="${YEXU_INSTALL_DIR:-$HOME/Library/Application Support/页序}"
chrome_root="${YEXU_CHROME_ROOT:-$HOME/Library/Application Support/Google/Chrome}"
# Retain the existing bundle path and registration when upgrading the native host.
app_name="页序左栏.app"
target="$base/$app_name"
receipt="$base/.rows-build"
node_path="$(command -v node)" || { echo '需要 Node.js 18 或更高版本。'; exit 1; }
files=(native/Panel.swift native/panel-bridge.js popup.html popup.css popup.js result-labels.mjs icons/ui.svg native/Rows.swift native/Info.plist native/archive.cjs native/session-groups.cjs native/SuperFastHash-LICENSE.txt native/package.json native/package-lock.json identity.mjs)
# Ad-hoc signing identifies a particular build. Keep that exact bundle whenever its inputs match.
inputs="$("$node_path" - "$src" "$chrome_root" "${files[@]}" <<'JS'
const [src, profileRoot, ...files] = process.argv.slice(2);
const fs = require('node:fs'), path = require('node:path'), hash = require('node:crypto').createHash('sha256');
for (const value of ['rows-build-v1', process.execPath, process.arch, process.versions.modules, profileRoot]) hash.update(value).update('\0');
for (const file of files) hash.update(file).update('\0').update(fs.readFileSync(path.join(src, file))).update('\0');
console.log(hash.digest('hex'));
JS
)"
signature_of() {
  /usr/bin/codesign -d --verbose=4 "$1" 2>&1 | /usr/bin/sed -n 's/^CDHash=//p'
}
mkdir -p "$base" "$chrome_root/NativeMessagingHosts"
stage="$(mktemp -d "$base/.install.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
signature="$(signature_of "$target" || true)"
if [[ -n "$signature" && -r "$receipt" && "$(cat "$receipt")" == "$inputs $signature" ]] &&
  /usr/bin/codesign --verify --strict "$target" 2>/dev/null; then
  echo '分组归属组件已是当前版本。'
else
  app="$stage/$app_name/Contents"
  mkdir -p "$app/MacOS" "$app/Resources"
  cp "$src/native/archive.cjs" "$src/native/session-groups.cjs" "$src/native/SuperFastHash-LICENSE.txt" "$src/native/package.json" "$src/native/package-lock.json" "$src/identity.mjs" "$app/Resources/"
  cp "$src/native/Info.plist" "$app/Info.plist"
  echo '准备本机分组归属组件…'
  swiftc -O -module-cache-path "${YEXU_SWIFT_CACHE:-$stage/swift-cache}" "$src/native/Rows.swift" -o "$app/MacOS/Rows"
  mkdir -p "$app/Helpers" "$app/Resources/Panel/icons"
  swiftc -O -module-cache-path "${YEXU_SWIFT_CACHE:-$stage/swift-cache}" "$src/native/Panel.swift" -o "$app/Helpers/Panel"
  codesign --force --sign - --identifier com.yexu.panel "$app/Helpers/Panel"
  cp "$src"/{popup.html,popup.css,popup.js,result-labels.mjs} "$src/native/panel-bridge.js" "$app/Resources/Panel/"
  cp "$src/icons/ui.svg" "$app/Resources/Panel/icons/"
  npm ci --prefix "$app/Resources" --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null
  "$node_path" - "$app/Resources" "$node_path" "$chrome_root" <<'JS'
const [res,node,root]=process.argv.slice(2);
require(res+'/node_modules/classic-level');
require('node:fs').writeFileSync(res+'/config.json',JSON.stringify({node,root}));
JS
  codesign --force --sign - --identifier com.yexu.rows "$stage/$app_name" >/dev/null
  codesign --verify --strict "$stage/$app_name"
  signature="$(signature_of "$stage/$app_name")"
  [[ -n "$signature" ]] || { echo '签名校验失败。' >&2; exit 1; }
  # Swap signed bundles on the same volume. A running copy keeps its mapped executable.
  if [[ -e "$target" ]]; then
    /usr/bin/swift -module-cache-path "${YEXU_SWIFT_CACHE:-$stage/swift-cache}" - "$stage/$app_name" "$target" <<'SWIFT'
import Darwin
guard renamex_np(CommandLine.arguments[1], CommandLine.arguments[2], UInt32(RENAME_SWAP)) == 0 else {
  perror("更新分组归属组件")
  exit(1)
}
SWIFT
  else
    /bin/mv "$stage/$app_name" "$target"
  fi
  printf '%s %s\n' "$inputs" "$signature" > "$stage/receipt"
  /bin/mv -f "$stage/receipt" "$receipt"
fi
"$node_path" - "$src" "$target/Contents/MacOS/Rows" "$chrome_root/NativeMessagingHosts" <<'JS'
const [src,bin,out]=process.argv.slice(2),fs=require('node:fs');
const path = require('node:path');
function originFor(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const bytes = manifest.key ? Buffer.from(manifest.key, 'base64') : directory;
  const prefix = require('node:crypto').createHash('sha256').update(bytes).digest('hex').slice(0,32);
  const id = prefix.replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c,16)));
  return 'chrome-extension://' + id + '/';
}
// Installing from one of our two development locations must not silently revoke
// the other. Retain the sibling only if this same host already authorized it.
const packaged = path.join('dist', 'yexu-chrome');
const checkout = src.endsWith(path.sep + packaged) ? path.resolve(src, '../..') : src;
const sibling = src === checkout ? path.join(src, packaged) : checkout;
const siblingOrigin = fs.existsSync(path.join(checkout, '.git')) && fs.existsSync(path.join(sibling, 'manifest.json'))
  ? originFor(sibling) : null;
const panel = path.resolve(path.dirname(bin),'../Helpers/Panel');
for (const [name, executable] of [['com.yexu.rows',bin],['com.yexu.panel',panel]]) {
  const file=out+'/'+name+'.json', tmp=file+'.'+process.pid+'.new';
  let previous;
  if (fs.existsSync(file)) {
    try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Replace invalid registration. */ }
  }
  const origins = [originFor(src)];
  if (siblingOrigin && previous?.name === name && previous.path === executable &&
      Array.isArray(previous.allowed_origins) && previous.allowed_origins.includes(siblingOrigin)) {
    origins.push(siblingOrigin);
  }
  const registration=JSON.stringify({name,description:'页序 · 本机组件',path:executable,type:'stdio',allowed_origins:origins.sort()},null,2);
  if (!fs.existsSync(file) || fs.readFileSync(file,'utf8')!==registration) {
    fs.writeFileSync(tmp,registration);
    fs.renameSync(tmp,file);
  }
}
JS
echo '已就绪。回到 Chrome，在 chrome://extensions 重新加载「页序」。'
