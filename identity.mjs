// Keep business IDs, fragments, duplicate parameters and query order. Only known noise is ignored.
export function pageKey(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:', 'file:', 'chrome:', 'chrome-extension:'].includes(url.protocol)) return '';
    const params = url.search.slice(1).split('&');
    const kept = params.filter((p) => !/^(utm_[^=]*|gclid|fbclid)(=|$)/i.test(p));
    if (kept.length !== params.length) url.search = kept.join('&');
    return url.href;
  } catch {
    return '';
  }
}
export function archiveKey(raw) {
  const key = pageKey(raw);
  if (!/^https?:\/\//i.test(key)) return '';
  const u = new URL(key);
  if (
    /(^|\.)(feishu\.cn|larksuite\.com)$/i.test(u.hostname) &&
    /^\/(wiki|docx?|sheets|base)\/[^/]+\/?$/.test(u.pathname)
  ) {
    const parts = u.search.slice(1).split('&');
    const kept = parts.filter((p) => !/^chunked=(true|false)$/i.test(p));
    if (kept.length !== parts.length) u.search = kept.join('&');
  }
  return u.href;
}
