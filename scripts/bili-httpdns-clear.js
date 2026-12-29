// Clear Bilibili HTTPDNS answers so the app falls back to normal DNS.
// Replaces the author jq rewrite (.dns[]? |= (.ips = [] | .ttl = 86400)):
// in Egern that rewrite fails with "jq filter failed" whenever the resolve
// response is not plain JSON, and the whole action is skipped, leaving
// HTTPDNS IPs in place (ou device log 2026-12-29: rewrites[10] jq filter
// failed x4, videos occasionally stuck loading until reopened).
// Script version is tolerant: non-JSON bodies pass through untouched.
(function () {
  "use strict";
  try {
    var body = $response.body;
    if (!body) return $done({});
    var obj = JSON.parse(body);
    if (!obj || !Array.isArray(obj.dns)) return $done({});
    var changed = false;
    obj.dns.forEach(function (entry) {
      if (entry && typeof entry === "object") {
        entry.ips = [];
        entry.ttl = 86400;
        changed = true;
      }
    });
    if (!changed) return $done({});
    return $done({ body: JSON.stringify(obj) });
  } catch (e) {
    return $done({});
  }
})();
