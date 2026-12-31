// BTR (Bilibili Thread Ripper) core logic ported to Loon/Egern-compat runtime.
// Original: https://github.com/MrTangLuyao/Bilibili-thread-ripper (MIT)
// Ported mechanisms: 32-connection budget (28 primary pieces + 4 hedge/rescue
// slots), adaptive min chunk (64KiB floor, ~0.6s of measured per-connection
// throughput, 1MiB cap), speed-weighted smooth round-robin piece assignment
// (nodes < top/12 excluded, unmeasured nodes get trial pieces from the tail),
// hedge copies after an adaptive delay racing the first copy, per-piece retry
// across up to 8 candidate nodes in speed order, strict 206 Content-Range
// validation, node speed EMA (0.65/0.35) with 90s measurement TTL, exponential
// failure backoff + ban after repeated empty failures, relay (mcdn) URLs left
// alone. http:// mirror URLs from the author CDN rewrite are accepted and
// chunk-fetched over https. Environment limits: no streaming (whole range returned via $done),
// no abort (hedge losers finish in background, results ignored), no partial
// resume ($httpClient delivers complete bodies only), no cross-request byte
// cache; node health is persisted via $persistentStore instead.
(function () {
  "use strict";
  var CONCURRENCY = 32;                 // BTR thread budget
  var RESCUE_RESERVE = 4;               // ceil(32/8): slots held for hedges
  var PIECE_LIMIT = CONCURRENCY - RESCUE_RESERVE; // 28 primary pieces
  var MIN_CHUNK = 64 * 1024;
  var MAX_CHUNK = 1024 * 1024;
  var SPEED_SAMPLE_MIN = 48 * 1024;
  var MEASUREMENT_TTL_MS = 90000;       // ou 2026-12-31: speed record refreshes every 90s (was 30s since 2026-12-18)
  var ATTEMPT_TIMEOUT_MS = 15000;
  var DEADLINE_MS = 24000;              // script timeout is 30s; leave room to pass through
  var MAX_TOTAL = 64 * 1024 * 1024;     // memory guard: parts + assembled copy
  var MAX_CANDIDATES = 8;
  // Domestic nodes: ou's measured set + BTR mainland list, deduplicated.
  var HOSTS = [
    "upos-tf-all-hw.bilivideo.com", "upos-tf-all-tx.bilivideo.com",
    "upos-sz-mirrorhwb.bilivideo.com", "upos-sz-mirror08ct.bilivideo.com",
    "upos-sz-mirrorcos.bilivideo.com", "upos-sz-mirrorali.bilivideo.com",
    "upos-sz-mirrorhwo1.bilivideo.com", "upos-sz-mirrorcoso1.bilivideo.com",
    "upos-sz-mirroralio1.bilivideo.com", "upos-sz-mirror14b.bilivideo.com",
    "upos-sz-mirrorhw.bilivideo.com", "upos-sz-mirrorbos.bilivideo.com",
    "upos-sz-mirror08c.bilivideo.com", "upos-sz-mirrorbd.bilivideo.com",
    "upos-sz-estgoss.bilivideo.com"
  ];

  var finished = false;
  function passThrough() { if (!finished) { finished = true; $done({}); } }
  try { main(); } catch (e) { passThrough(); }

  function main() {
    var url = $request.url;
    var headers = $request.headers || {};
    var range = headers.Range || headers.range;
    var m = range && /^bytes=(\d+)-(\d+)$/.exec(String(range).trim());
    if (!m) return passThrough();
    var start = +m[1], end = +m[2], total = end - start + 1;
    if (!(total >= MIN_CHUNK) || total > MAX_TOTAL) return passThrough();
    // Relay (mcdn/PCDN) signed URLs only work on relays; ordinary nodes refuse
    // them. Leave those requests to the app (BTR cdn-resolver isRelayUrl).
    // Exception: os=mcdn on an ordinary bilivideo host is the author CDN
    // rewrite's output (host swapped to a mirror, signed query kept verbatim
    // because os is inside uparams/upsig). That donor must be chunked, not
    // passed through -- passing it through lets the mirror 302 the player
    // back to a PCDN relay (ou device log 2026-12-18: IP:8000 DIRECT, no
    // bilibili.btr run record). Chunk fetches keep the query untouched and
    // only swap the host, same as the author rewrite itself.
    var hostMatch = /^https?:\/\/([^\/]+)(\/[^?]*)(?:\?(.*))?$/.exec(url);
    if (!hostMatch) return passThrough();
    var origHost = hostMatch[1].toLowerCase();
    var isRelayHost = /(^|\.)mcdn\./.test(origHost) ||
      /^\/v1\/resource\//.test(hostMatch[2]);
    var isOrdinaryHost = /^(?:upos|proxy)-[^\/]+\.bilivideo\.com$/.test(origHost) &&
      /^\/upgcxcode\//.test(hostMatch[2]);
    if (isRelayHost) return passThrough();
    if (/(^|&)os=mcdn(&|$)/i.test(hostMatch[3] || "") && !isOrdinaryHost)
      return passThrough();

    var stats = loadStats();
    var now = Date.now();
    var hosts = HOSTS.slice();
    if (hosts.indexOf(origHost) < 0 && /\.bilivideo\.com$/.test(origHost)) hosts.push(origHost);
    // Drop banned / backing-off nodes; if all are out, use the full list.
    var usable = hosts.filter(function (h) {
      var s = stats[h];
      return !s || ((s.bannedUntil || 0) <= now && (s.blockedUntil || 0) <= now);
    });
    if (usable.length) hosts = usable;

    var speedOf = function (h) {
      var s = stats[h];
      return s && s.bps > 0 && now - (s.at || 0) < MEASUREMENT_TTL_MS ? s.bps : 0;
    };

    // Adaptive min chunk from measured per-connection throughput (BTR meter).
    var meterBps = 0, meterPieceMs = 0;
    try {
      var meter = JSON.parse($persistentStore.read("biliBtrMeter") || "{}");
      if (meter.bps > 0 && now - (meter.at || 0) < MEASUREMENT_TTL_MS) {
        meterBps = meter.bps; meterPieceMs = meter.pieceMs || 0;
      }
    } catch (e) {}
    var minChunk = MIN_CHUNK;
    if (meterBps) {
      var target = Math.floor(meterBps * 0.6 / MIN_CHUNK) * MIN_CHUNK;
      var spread = Math.ceil(total / Math.max(1, Math.min(Math.max(4, hosts.length), PIECE_LIMIT)));
      minChunk = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, target, spread));
    }
    var hedgeDelay = meterPieceMs
      ? Math.max(250, Math.min(900, Math.round(meterPieceMs * 1.5))) : 900;

    // splitRange: even pieces, count capped by piece limit and min chunk.
    var count = Math.max(1, Math.min(PIECE_LIMIT, Math.ceil(total / minChunk)));
    var pieces = [], base = Math.floor(total / count), rem = total % count, cursor = start;
    for (var i = 0; i < count; i++) {
      var size = base + (i < rem ? 1 : 0);
      pieces.push({ index: i, start: cursor, end: cursor + size - 1, length: size });
      cursor += size;
    }

    var primaries = assignPrimaries(hosts, speedOf, count);
    var candidatesBySpeed = hosts.slice().sort(function (a, b) { return speedOf(b) - speedOf(a); });

    var startedAt = Date.now();
    var parts = new Array(count), remaining = count, fileTotal = null;
    var active = 0, hedgeQueue = [];

    var deadlineTimer = setTimeout(passThrough, DEADLINE_MS);

    pieces.forEach(function (piece, idx) {
      runPiece(piece, primaries[idx]);
    });

    function assignPrimaries(list, speed, n) {
      if (list.length === 1) return fill(list[0], n);
      var known = list.map(speed);
      var top = Math.max.apply(null, known.concat([0]));
      if (!(top > 0)) {
        return Array.from({ length: n }, function (_, i) { return list[i % list.length]; });
      }
      // Exclude nodes measured under top/12; unmeasured stay as trials.
      var eligible = list.filter(function (_, i) { return !known[i] || known[i] >= top / 12; });
      if (eligible.length && eligible.length < list.length) {
        list = eligible; known = list.map(speed);
      }
      var unknown = list.filter(function (_, i) { return !known[i]; });
      var trials = Math.min(unknown.length * 2, Math.floor(n / 4));
      var mainCount = n;
      if (unknown.length) {
        var measured = list.filter(function (_, i) { return known[i]; });
        known = measured.map(speed); list = measured; mainCount = n - trials;
      }
      var weights = known.map(function (v) { return Math.max(v, top * 0.05); });
      var weightTotal = weights.reduce(function (a, b) { return a + b; }, 0);
      var credit = weights.map(function () { return 0; });
      var out = [];
      for (var i = 0; i < mainCount; i++) {
        var best = 0;
        for (var j = 0; j < list.length; j++) {
          credit[j] += weights[j];
          if (credit[j] > credit[best]) best = j;
        }
        credit[best] -= weightTotal;
        out.push(list[best]);
      }
      for (var t = 0; t < trials; t++) out.push(unknown[t % unknown.length]);
      return out;
    }
    function fill(v, n) { var a = []; for (var i = 0; i < n; i++) a.push(v); return a; }

    function runPiece(piece, primary) {
      var tried = {}, attempts = 0, settled = false, inFlight = 0;
      var queue = [primary].concat(candidatesBySpeed.filter(function (h) { return h !== primary; }));

      function launch(isHedge) {
        if (finished || settled) return;
        var host = null;
        for (var i = 0; i < queue.length; i++) if (!tried[queue[i]]) { host = queue[i]; break; }
        if (!host || attempts >= MAX_CANDIDATES) {
          if (!isHedge && attempts >= MAX_CANDIDATES) failAll();
          return;
        }
        if (active >= CONCURRENCY) {
          // Hedges that cannot start at once are dropped, not queued: by the
          // time a slot frees the primary is usually nearly done, and there is
          // no progress signal here to judge otherwise (BTR hedgeDue needs it).
          if (!isHedge) hedgeQueue.push(function () { launch(isHedge); });
          return;
        }
        tried[host] = true; attempts++; active++; inFlight++;
        var t0 = Date.now();
        var remainMs = DEADLINE_MS - (Date.now() - startedAt);
        var reqHeaders = { Range: "bytes=" + piece.start + "-" + piece.end };
        var ua = headers["User-Agent"] || headers["user-agent"];
        if (ua) reqHeaders["User-Agent"] = ua;
        try {
          $httpClient.get({
            url: url.replace(/^https?:\/\/[^\/]+/, "https://" + host),
            headers: reqHeaders, "binary-mode": true,
            timeout: Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, remainMs)) / 1000
          }, function (err, resp, data) {
            active--; inFlight--;
            if (finished || settled) { drainHedges(); return; }
            var bytes = toBytes(data);
            var cr = resp && resp.headers && parseContentRange(
              resp.headers["Content-Range"] || resp.headers["content-range"]);
            var ok = !err && resp && resp.status === 206 && bytes &&
              bytes.length === piece.length &&
              (!cr || (cr.start === piece.start && cr.end === piece.end));
            if (!ok) {
              recordFailure(host, resp && resp.status);
              // Retry at once on the next candidate; a running hedge may win.
              if (attempts < MAX_CANDIDATES) launch(false);
              else if (inFlight === 0) failAll();
              drainHedges();
              return;
            }
            if (cr && cr.total) {
              if (fileTotal !== null && fileTotal !== cr.total) return failAll();
              fileTotal = cr.total;
            }
            settled = true;
            var elapsed = Math.max(1, Date.now() - t0);
            if (bytes.length >= SPEED_SAMPLE_MIN) {
              recordSuccess(host, bytes.length * 1000 / elapsed);
              recordMeter(bytes.length, elapsed);
            } else recordSuccess(host, 0);
            parts[piece.index] = bytes;
            drainHedges();
            if (--remaining === 0) deliver();
          });
        } catch (e) {
          active--; inFlight--; drainHedges();
          recordFailure(host, 0);
          if (attempts < MAX_CANDIDATES) launch(false); else failAll();
        }
      }
      var hedgeTimer = setTimeout(function () {
        // First piece hedges sooner (BTR startup), others at adaptive delay.
        launch(true);
      }, piece.index === 0 ? Math.min(250, hedgeDelay) : hedgeDelay);
      var origSettleCheck = setInterval(function () {
        if (settled || finished) { clearTimeout(hedgeTimer); clearInterval(origSettleCheck); }
      }, 100);
      launch(false);
    }

    function drainHedges() {
      while (active < CONCURRENCY && hedgeQueue.length && !finished) hedgeQueue.shift()();
    }
    function failAll() { clearTimeout(deadlineTimer); saveStats(); passThrough(); }
    function deliver() {
      clearTimeout(deadlineTimer);
      saveStats();
      if (finished) return;
      finished = true;
      var body = new Uint8Array(total), off = 0;
      for (var i = 0; i < parts.length; i++) { body.set(parts[i], off); off += parts[i].length; }
      $done({ response: {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(total),
          "Content-Range": "bytes " + start + "-" + end + "/" + (fileTotal || "*"),
          "Accept-Ranges": "bytes"
        },
        body: body
      }});
    }

    function toBytes(data) {
      if (!data) return null;
      if (data instanceof Uint8Array) return data;
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView && ArrayBuffer.isView(data))
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return null;
    }
    function parseContentRange(v) {
      var m2 = v && /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(v).trim());
      if (!m2) return null;
      return { start: +m2[1], end: +m2[2], total: m2[3] === "*" ? null : +m2[3] };
    }
    function loadStats() {
      try { return JSON.parse($persistentStore.read("biliBtrStats2") || "{}") || {}; }
      catch (e) { return {}; }
    }
    function saveStats() {
      try { $persistentStore.write(JSON.stringify(stats), "biliBtrStats2"); } catch (e) {}
    }
    function recordSuccess(host, bps) {
      var s = stats[host] || {};
      var t = Date.now();
      stats[host] = {
        bps: bps > 0 ? (s.bps ? s.bps * 0.65 + bps * 0.35 : bps) : (s.bps || 0),
        at: bps > 0 ? t : (s.at || 0),
        fail: 0, strikes: 0, blockedUntil: 0, bannedUntil: 0
      };
    }
    function recordFailure(host, status) {
      var s = stats[host] || {};
      var fail = (s.fail || 0) + 1;
      var strikes = (s.strikes || 0) + 1;
      stats[host] = {
        bps: s.bps || 0, at: s.at || 0, fail: fail, strikes: strikes,
        blockedUntil: Date.now() + Math.min(60000, 3000 * Math.pow(2, Math.min(fail, 4))),
        // Two empty failures: ban the node for a while (BTR ban list, time-boxed
        // here because health persists across videos).
        bannedUntil: strikes >= 2 ? Date.now() + 10 * 60 * 1000 : (s.bannedUntil || 0)
      };
    }
    function recordMeter(bytes, elapsedMs) {
      var bps = bytes * 1000 / elapsedMs;
      meterBps = meterBps ? meterBps * 0.7 + bps * 0.3 : bps;
      meterPieceMs = meterPieceMs ? meterPieceMs * 0.7 + elapsedMs * 0.3 : elapsedMs;
      try {
        $persistentStore.write(JSON.stringify(
          { bps: meterBps, pieceMs: meterPieceMs, at: Date.now() }), "biliBtrMeter");
      } catch (e) {}
    }
  }
})();
