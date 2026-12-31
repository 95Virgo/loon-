// 入口+落地检测：点节点看入口 IP（${ip}）与策略组实际落地出口
// 需将 Egern「IP 信息 URL」设为 http://ip-api.com/json/${ip}?lang=zh-CN&nc=1
// 模块变量 GROUPS 填策略组名（逗号分隔），落地经该组查出口
// 功能：入口/落地/中转判定/纯净度/落地延迟/流媒体解锁/DNS泄漏/IPv6出口/送中判定/Meta登录判定/入口变化记录
// 2026-12-31 新增 Meta登录判定：经节点请求 Instagram 注册页，读 Meta 服务端写入的 country_code
// 2026-12-27 移植 Bf0rest IP_Node_Panel 上游新功能：多出口池抑抖/收敛与冲突识别/失败分类/本地库地理判定/纯净度分档/DEBUG 调试行（原作者 Bf0rest，MIT 思路）

const FIELDS = 'status,country,countryCode,regionName,city,zip,lat,lon,timezone,offset,isp,org,as,asname,reverse,mobile,proxy,hosting,query';
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  'Pragma': 'no-cache',
  'Expires': '0',
};
const ENTRY_KEY = 'ip_entry_last';
const GROUPS_KEY = 'ip_groups_state';
// ChatGPT 支持地区（主要市场，CN/HK 等不在列）
const CHATGPT_OK = new Set(['US','JP','SG','TW','KR','GB','DE','FR','NL','CA','AU','IN','BR','IT','ES','MX','ID','PH','TH','VN','MY','NZ','IE','SE','NO','DK','FI','BE','AT','CH','PL','TR','AE','ZA','AR','CL','CO','PE','IL','EG','NG','KE','PK','BD','LK','NP','KH','MM','LA','BN','MO']);

// ---------- Bf0rest 移植：文本/分档/调试/本地库 ----------
const TEXT = {
  purityIpv6: '仅支持IPV4评分', purityFailed: '未测得',
  unmatchedTip: '请先切换至目标节点，并确认所在策略组已填入模块变量',
  conflictTip: '检测到多个策略组同时变动，请确认均为手动选择组并单次切换后重试',
  probeFailReset: '请求失败（连接中断）', probeFailTimeout: '请求失败（连接超时）',
  probeFailRefused: '请求失败（拒绝连接）', probeFailDns: '请求失败（域名解析失败）',
  probeFailTls: '请求失败（握手失败）', probeFailUnreach: '请求失败（网络不可达）',
  probeFailHttp: '请求失败（服务无响应）', probeFailGeneric: '请求失败（节点不可用）',
};
const COUNTRY_ZH = { US:'美国',JP:'日本',HK:'香港',TW:'台湾',SG:'新加坡',KR:'韩国',GB:'英国',DE:'德国',FR:'法国',NL:'荷兰',CA:'加拿大',AU:'澳大利亚',CN:'中国',MO:'澳门',CH:'瑞士',SE:'瑞典',ES:'西班牙',IT:'意大利',IN:'印度',BR:'巴西',RU:'俄罗斯',TR:'土耳其',AE:'阿联酋',MY:'马来西亚',TH:'泰国',VN:'越南',PH:'菲律宾',ID:'印度尼西亚',NZ:'新西兰',PL:'波兰',FI:'芬兰',NO:'挪威',DK:'丹麦',IE:'爱尔兰',AT:'奥地利',BE:'比利时',NG:'尼日利亚' };
const TIERS = [[15,'优质'],[25,'良好'],[40,'普通'],[50,'低危'],[70,'中危'],[100,'高危']];
const tierOf = (n) => (TIERS.find(([max]) => n <= max) || [0,'高危'])[1];
function trunc(v, max) { const t = String(v); return t.length > max ? t.slice(0, max) + '…' : t; }
function isDebugOn(ctx) {
  const v = ctx && ctx.env && ctx.env.DEBUG;
  return v != null && /^(开启|on|true|1)$/i.test(String(v).trim());
}
function flagOf(code) {
  if (!code || code === 'TW' || !/^[A-Z]{2}$/.test(code)) return '';
  return String.fromCodePoint(0x1F1E6 + code.charCodeAt(0) - 65, 0x1F1E6 + code.charCodeAt(1) - 65) + ' ';
}
function countryName(code, fallback) {
  if (code && COUNTRY_ZH[code]) return COUNTRY_ZH[code];
  try {
    const n = new Intl.DisplayNames(['zh-Hans'], { type: 'region' }).of(code);
    if (n && n !== code) return n;
  } catch (_) {}
  return fallback || code || '未知';
}
function safeLookupIP(ctx, target) {
  if (!ctx || typeof ctx.lookupIP !== 'function' || !target) return null;
  try {
    const lv = ctx.lookupIP(target);
    if (lv && typeof lv.then === 'function') return null;
    return lv || null;
  } catch (_) { return null; }
}
function extractErrNode(text) {
  if (!text) return '';
  const m = String(text).match(/\(via\s+([^:()]+?):/);
  return m && m[1] ? m[1].trim() : '';
}
function matchFailText(t) {
  if (!t) return '';
  if (/timed?\s*out|timeout|deadline/i.test(t)) return TEXT.probeFailTimeout;
  if (/connection\s*reset|unexpected\s*eof|\beof\b|broken\s*pipe|closed|aborted/i.test(t)) return TEXT.probeFailReset;
  if (/connection\s*refused|refused/i.test(t)) return TEXT.probeFailRefused;
  if (/\bdns\b|resolve|lookup|no\s*such\s*host|nodename/i.test(t)) return TEXT.probeFailDns;
  if (/\btls\b|\bssl\b|handshake|certificate/i.test(t)) return TEXT.probeFailTls;
  if (/unreachable|no\s*route/i.test(t)) return TEXT.probeFailUnreach;
  if (/\bHTTP\s*[45]\d\d\b/i.test(t)) return TEXT.probeFailHttp;
  return '';
}
function classifyProbeFailure(r) {
  const fb = Array.isArray(r && r.fbErrs) ? r.fbErrs.join(' ') : '';
  return matchFailText(fb) || matchFailText((r && (r.ippureErr || r.err)) || '') || TEXT.probeFailGeneric;
}
function firstIpOk(probes) {
  return new Promise((resolve) => {
    let settled = false, pending = probes.length;
    const errs = new Array(probes.length);
    if (!pending) { resolve({ ip: '', via: '', errs: [] }); return; }
    probes.forEach((pr, i) => {
      Promise.resolve().then(() => pr.run()).then((res) => {
        if (settled) return;
        if (res && res.ip) { settled = true; resolve({ ip: String(res.ip).trim(), via: pr.via, errs: [] }); return; }
        errs[i] = pr.label + '：' + ((res && res.err) || '返回无 IP');
        if (--pending === 0) { settled = true; resolve({ ip: '', via: '', errs }); }
      }).catch((e) => {
        if (settled) return;
        errs[i] = pr.label + '：' + trunc((e && e.message) || e, 100);
        if (--pending === 0) { settled = true; resolve({ ip: '', via: '', errs }); }
      });
    });
  });
}
// ---------- Bf0rest 移植：组状态存储（池/近期/抖动） ----------
const KV_TTL = 24 * 3600 * 1000, KV_LAST_TTL = 30 * 1000;
const KV_POOL_MAX = 6, KV_RECENT_MAX = 4, KV_RECENT_TTL = 30 * 60 * 1000, KV_MAX = 16;
function kvLoad(ctx, now) {
  const empty = { v: 2, m: {}, last: null };
  if (!ctx || !ctx.storage || typeof ctx.storage.getJSON !== 'function') return empty;
  let raw = null;
  try { raw = ctx.storage.getJSON(GROUPS_KEY); } catch (_) { return empty; }
  if (!raw || typeof raw !== 'object') return empty;
  const m = {};
  if (raw.m && typeof raw.m === 'object') {
    for (const k of Object.keys(raw.m)) {
      const e = raw.m[k];
      if (e && typeof e === 'object' && typeof e.ts === 'number' && now - e.ts <= KV_TTL) {
        m[k] = {
          ip: e.ip ? String(e.ip) : '', err: e.err ? String(e.err) : '',
          errNode: e.errNode ? String(e.errNode) : '',
          pool: Array.isArray(e.pool) ? [...new Set(e.pool.map(String).filter(Boolean))].slice(-KV_POOL_MAX) : (e.ip ? [String(e.ip)] : []),
          bounces: typeof e.bounces === 'number' && e.bounces > 0 ? Math.min(e.bounces, 10) : 0,
          recent: Array.isArray(e.recent)
            ? e.recent.filter((x) => x && x.ip && typeof x.ts === 'number' && now - x.ts <= KV_RECENT_TTL)
                .map((x) => ({ ip: String(x.ip), ts: x.ts })).slice(-KV_RECENT_MAX)
            : (e.ip ? [{ ip: String(e.ip), ts: e.ts }] : []),
          ts: e.ts,
        };
      }
    }
  }
  let last = null;
  if (raw.last && typeof raw.last.ts === 'number' && now - raw.last.ts <= KV_LAST_TTL) {
    const groups = Array.isArray(raw.last.groups) ? raw.last.groups.map(String).filter(Boolean)
      : (raw.last.group ? [String(raw.last.group)] : []);
    if (groups.length) last = { groups, group: groups[0], entryIp: raw.last.entryIp ? String(raw.last.entryIp) : (raw.last.urlIp ? String(raw.last.urlIp) : ''), ts: raw.last.ts };
  }
  return { v: 2, m, last };
}
function kvSave(ctx, state, now) {
  if (!ctx || !ctx.storage || typeof ctx.storage.setJSON !== 'function') return;
  const entries = Object.entries((state && state.m) || {})
    .filter(([, e]) => e && typeof e.ts === 'number' && now - e.ts <= KV_TTL)
    .sort((a, b) => b[1].ts - a[1].ts).slice(0, KV_MAX);
  const m = {};
  for (const [k, e] of entries) m[k] = e;
  const last = state && state.last && state.last.groups && state.last.groups.length
    && typeof state.last.ts === 'number' && now - state.last.ts <= KV_LAST_TTL ? state.last : null;
  try {
    if (!Object.keys(m).length && !last) {
      if (typeof ctx.storage.delete === 'function') ctx.storage.delete(GROUPS_KEY);
    } else ctx.storage.setJSON(GROUPS_KEY, { v: 2, m, last });
  } catch (_) {}
}
function prevKnownIps(pe) {
  if (!pe) return [];
  const out = [];
  for (const ip of (pe.pool || [])) { const t = String(ip || '').trim(); if (t && !out.includes(t)) out.push(t); }
  const cur = pe.ip ? String(pe.ip).trim() : '';
  if (cur && !out.includes(cur)) out.push(cur);
  return out;
}
function isGroupChanged(r, pe) {
  if (!pe) return false;
  if (r.exit.ip) return !prevKnownIps(pe).includes(r.exit.ip);
  if (pe.ip) return true;
  return (pe.errNode || '') !== (r.exit.errNode || '');
}
function isBounce(r, pe) {
  if (!r.exit.ip || !pe || !pe.ip || pe.ip === r.exit.ip) return false;
  return Array.isArray(pe.recent) && pe.recent.some((x) => x && x.ip === r.exit.ip);
}
function appendRecent(pe, ip, now) {
  const list = [];
  const add = (addr, ts) => {
    if (!addr || now - ts > KV_RECENT_TTL) return;
    const i = list.findIndex((x) => x.ip === addr);
    if (i >= 0) list.splice(i, 1);
    list.push({ ip: addr, ts });
  };
  if (pe && Array.isArray(pe.recent)) for (const x of pe.recent) add(x.ip, x.ts);
  if (pe && pe.ip && !list.some((x) => x.ip === pe.ip)) add(pe.ip, typeof pe.ts === 'number' ? pe.ts : now);
  if (ip) add(ip, now);
  return list.slice(-KV_RECENT_MAX);
}
function pickTargetGroup(entryIp, exits, prevState, filteredChanged) {
  const prevM = prevState.m || {};
  const changed = Array.isArray(filteredChanged) ? filteredChanged
    : exits.filter((r) => isGroupChanged(r, prevM[r.g]));
  if (entryIp) {
    const matches = exits.filter((r) => r.exit.ip && r.exit.ip === entryIp);
    if (matches.length >= 1) return { targets: matches, reason: 'exact' };
  }
  if (changed.length >= 1) {
    const ips = [...new Set(changed.map((r) => r.exit.ip).filter(Boolean))];
    if (ips.length === 1 && changed.every((r) => r.exit.ip === ips[0])) {
      return { targets: exits.filter((r) => r.exit.ip === ips[0]), reason: 'diff' };
    }
    if (changed.every((r) => !r.exit.ip)) return { targets: changed, reason: 'diff' };
    return { targets: changed, reason: 'conflict' };
  }
  if (prevState.last && prevState.last.groups && prevState.last.groups.length) {
    const last = prevState.last;
    if ((entryIp && last.entryIp === entryIp) || !entryIp) {
      const matched = exits.filter((r) => last.groups.includes(r.g));
      if (matched.length >= 1) {
        const distinct = [...new Set(matched.map((r) => r.exit.ip).filter(Boolean))];
        return distinct.length <= 1 ? { targets: matched, reason: 'repeat' } : { targets: [matched[0]], reason: 'repeat' };
      }
    }
  }
  if (entryIp) {
    const exactFail = exits.filter((r) => {
      if (r.exit.ip) return false;
      const pe = prevM[r.g];
      if (!pe) return false;
      return prevKnownIps(pe).includes(entryIp)
        || (Array.isArray(pe.recent) && pe.recent.some((x) => x && x.ip === entryIp));
    });
    if (exactFail.length >= 1) return { targets: exactFail, reason: 'exact_fail' };
  }
  return { targets: [], reason: 'unmatched' };
}

function geoText(info) {
  if (!info || info.status !== 'success') return '';
  const parts = [];
  if (info.countryCode || info.country) parts.push(flagOf(info.countryCode) + countryName(info.countryCode, info.country));
  if (info.regionName && info.regionName !== info.country) parts.push(info.regionName);
  if (info.city && info.city !== info.regionName) parts.push(info.city);
  const org = info.org || info.isp;
  if (org) parts.push(org);
  if (info.as) parts.push(info.as);
  return parts.join(' · ');
}

function typeText(info) {
  if (!info || info.status !== 'success') return '';
  if (info.hosting) return '机房IP';
  if (info.proxy) return '代理IP';
  if (info.mobile) return '移动网络IP';
  return '普通IP';
}

async function fetchInfo(ctx, ip) {
  try {
    const r = await ctx.http.get(
      'http://ip-api.com/json/' + encodeURIComponent(ip) + '?lang=zh-CN&fields=' + FIELDS,
      { policy: 'DIRECT', timeout: 5000 }
    );
    if (r && r.status === 200) return await r.json();
  } catch (_) {}
  return null;
}

async function probeExit(ctx, group) {
  const t0 = Date.now();
  let ippureErr = '';
  try {
    const r = await ctx.http.get('https://my.ippure.com/v1/info', { policy: group, timeout: 3000 });
    if (r && r.status === 200) {
      const d = await r.json();
      if (d && d.ip) return { ip: String(d.ip), purity: d, ms: Date.now() - t0, fbVia: '', ippureErr: '', fbErrs: [], err: '', errNode: '' };
      ippureErr = '返回无 IP';
    } else ippureErr = 'HTTP ' + (r ? r.status : 'null');
  } catch (e) { ippureErr = trunc((e && e.message) || e, 100); }
  const fbTimeout = /timed?\s*out|timeout|deadline/i.test(ippureErr) ? 2000 : 3000;
  const fb = await firstIpOk([
    { via: 'cf', label: 'CF', async run() {
        const r = await ctx.http.get('https://cloudflare.com/cdn-cgi/trace', { policy: group, timeout: fbTimeout });
        if (!r || r.status !== 200) return { err: 'HTTP ' + (r ? r.status : 'null') };
        const m = (await r.text()).match(/^ip=(.+)$/m);
        return m && m[1].trim() ? { ip: m[1].trim() } : { err: '返回无 ip=' };
    } },
    { via: 'ipify', label: 'ipify', async run() {
        const r = await ctx.http.get('https://api64.ipify.org?format=json', { policy: group, timeout: fbTimeout });
        if (!r || r.status !== 200) return { err: 'HTTP ' + (r ? r.status : 'null') };
        const d = await r.json();
        return d && d.ip ? { ip: String(d.ip).trim() } : { err: '返回无 ip' };
    } },
  ]);
  if (fb.ip) return { ip: fb.ip, purity: null, ms: Date.now() - t0, fbVia: fb.via, ippureErr, fbErrs: [], err: '', errNode: '' };
  const err = 'IPPure：' + ippureErr + '；' + fb.errs.join('；');
  return { ip: '', purity: null, ms: Date.now() - t0, fbVia: '', ippureErr, fbErrs: fb.errs, err, errNode: extractErrNode([ippureErr, ...fb.errs].join(' ')) };
}

// ---------- 流媒体解锁（并行，单项 4s 超时，失败降级未测得） ----------
async function checkNetflix(ctx, group) {
  try {
    const r = await ctx.http.get('https://www.netflix.com/title/81280792', { policy: group, timeout: 4000 });
    if (!r) return '未测得';
    if (r.status === 404) {
      // 非自制剧 404：再看自制剧区分「仅自制」与「不支持」
      try {
        const r2 = await ctx.http.get('https://www.netflix.com/title/80018499', { policy: group, timeout: 4000 });
        if (r2 && r2.status === 200) return '仅自制';
      } catch (_) {}
      return '不支持';
    }
    if (r.status === 200) {
      const txt = await r.text();
      if (/not available in your country|isn.t available/i.test(txt)) return '不支持';
      return '解锁';
    }
    return '未测得';
  } catch (_) { return '未测得'; }
}

async function checkDisney(ctx, group) {
  try {
    const r = await ctx.http.get('https://www.disneyplus.com/', { policy: group, timeout: 4000 });
    if (!r || r.status !== 200) return '未测得';
    const txt = await r.text();
    if (/not available in your (region|country)|unavailable in your/i.test(txt)) return '不支持';
    return '解锁';
  } catch (_) { return '未测得'; }
}

async function checkYouTube(ctx, group) {
  try {
    const r = await ctx.http.get('https://www.youtube.com/premium', { policy: group, timeout: 4000 });
    if (!r || r.status !== 200) return '未测得';
    const txt = await r.text();
    const m = txt.match(/"gl":"([A-Z]{2})"/);
    if (/Premium is not available|not available in your country/i.test(txt)) return '不支持';
    return m ? '解锁·' + m[1] : '解锁';
  } catch (_) { return '未测得'; }
}

async function checkChatGPT(ctx, group) {
  try {
    const r = await ctx.http.get('https://chat.openai.com/cdn-cgi/trace', { policy: group, timeout: 4000 });
    if (!r || r.status !== 200) return '未测得';
    const txt = await r.text();
    const m = txt.match(/^loc=([A-Z]{2})$/m);
    if (!m) return '未测得';
    return CHATGPT_OK.has(m[1]) ? '解锁·' + m[1] : '不支持·' + m[1];
  } catch (_) { return '未测得'; }
}

async function checkStreaming(ctx, group) {
  const [nf, dp, yt, gpt] = await Promise.all([
    checkNetflix(ctx, group), checkDisney(ctx, group),
    checkYouTube(ctx, group), checkChatGPT(ctx, group),
  ]);
  return 'Netflix ' + nf + ' / Disney+ ' + dp + ' / YouTube ' + yt + ' / ChatGPT ' + gpt;
}

// ---------- AI 服务送中判定（多服务 loc 并行） ----------
// 各家 Cloudflare trace 返回 loc=国家码，是该服务实际看到的出口地区；
// Muse/Gemini 无 trace 接口，测不了，用 ChatGPT/Claude/Perplexity/Grok 代替
const AI_SERVICES = [
  ['ChatGPT', 'https://chat.openai.com/cdn-cgi/trace'],
  ['Claude', 'https://claude.ai/cdn-cgi/trace'],
  ['Perplexity', 'https://www.perplexity.ai/cdn-cgi/trace'],
  ['Grok', 'https://grok.com/cdn-cgi/trace'],
];

// ipinfo/IP2Location 两家大库的国家判定并入送中判定；
// 城市/州只作 Meta 登录城市的参考（Meta 网页只给国家码，不给城市）
async function checkGeoDBs(ctx, group) {
  const one = async (name, url, pick, pickCity) => {
    try {
      const r = await ctx.http.get(url, { policy: group, timeout: 4000 });
      if (!r || r.status !== 200) return [name, '', ''];
      const d = await r.json();
      return [name, String(pick(d) || '').toUpperCase(), pickCity(d) || ''];
    } catch (_) { return [name, '', '']; }
  };
  const cityText = (city, region) => [city, region].filter(Boolean).join(', ');
  return Promise.all([
    one('ipinfo', 'https://ipinfo.io/json',
      (d) => d && d.country,
      (d) => d && cityText(d.city, d.region)),
    one('IP2Location', 'https://api.ip2location.io/?format=json',
      (d) => d && d.country_code,
      (d) => d && cityText(d.city_name, d.region_name)),
  ]);
}

// ---------- Meta 登录判定（Instagram country_code 实测） ----------
// Meta 账户中心「登录活动」显示的城市/国家是 Meta 服务端对出口 IP 的判定；
// Instagram 未登录注册页的 HTML 里带 Meta 写入的 "country_code":"XX"，
// 经策略组出口请求即可读到 Meta 实际判定的国家（判 CN 即登录地送中）。
// 城市级 Meta 不外露，用上面两家大库的城市作参考，不冒充 Meta 判定。
async function checkMeta(ctx, group) {
  const urls = [
    'https://www.instagram.com/accounts/emailsignup/',
    'https://www.instagram.com/accounts/signup/phone/',
    'https://www.instagram.com/',
  ];
  for (const url of urls) {
    try {
      const r = await ctx.http.get(url, {
        policy: group, timeout: 5000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml',
        },
      });
      if (!r || (r.status !== 200 && (r.status < 300 || r.status >= 400))) continue;
      const m = (await r.text()).match(/"country_code"\s*:\s*"([A-Za-z]{2})"/);
      if (m) return m[1].toUpperCase();
    } catch (_) {}
  }
  return '';
}

async function checkAI(ctx, group) {
  const results = await Promise.all(AI_SERVICES.map(async ([name, url]) => {
    try {
      const r = await ctx.http.get(url, { policy: group, timeout: 4000 });
      if (!r || r.status !== 200) return [name, ''];
      const m = (await r.text()).match(/^loc=([A-Z]{2})$/m);
      return [name, m ? m[1] : ''];
    } catch (_) { return [name, '']; }
  }));
  return results;
}

// ---------- DNS 泄漏 ----------
async function checkDns(ctx, group) {
  try {
    const r = await ctx.http.get('https://edns.ip-api.com/json', { policy: group, timeout: 4000 });
    if (!r || r.status !== 200) return '未测得';
    const d = await r.json();
    if (!d || !d.dns || !d.dns.ip) return '未测得';
    const geo = d.dns.geo || '';
    const warn = /China/i.test(geo) ? ' ⚠️国内DNS泄漏' : '';
    return d.dns.ip + (geo ? ' · ' + geo : '') + warn;
  } catch (_) { return '未测得'; }
}

// ---------- 家宽判定（linux.do 三步法第一步的免费等价实现） ----------
// ipinfo Privacy/AS Type 与 IP2Location Usage Type 免费档拿不到，
// 用 proxycheck.io type/proxy + IP2Location is_proxy + ip-api hosting/proxy
// + ippure isResidential/fraudScore 四方交叉，判定真家宽/伪家宽嫌疑/机房。
async function checkResidential(ctx, group, ip, info, purity) {
  const marks = [];
  let residentialVotes = 0, hostingVotes = 0, proxyVotes = 0;
  if (info && info.status === 'success') {
    if (info.hosting) { hostingVotes++; marks.push('ip-api机房'); }
    if (info.proxy) { proxyVotes++; marks.push('ip-api代理'); }
    if (!info.hosting && !info.proxy) residentialVotes++;
  }
  if (purity) {
    if (purity.isResidential) residentialVotes++; else hostingVotes++;
    if (typeof purity.fraudScore === 'number') {
      marks.push('ippure纯净度' + purity.fraudScore);
      if (purity.fraudScore >= 70) proxyVotes++;
    }
  }
  const [pc, i2] = await Promise.all([
    (async () => {
      try {
        const r = await ctx.http.get(
          'https://proxycheck.io/v2/' + encodeURIComponent(ip) + '?vpn=1&asn=1',
          { policy: 'DIRECT', timeout: 5000 });
        if (r && r.status === 200) { const d = await r.json(); return d && d[ip]; }
      } catch (_) {}
      return null;
    })(),
    (async () => {
      try {
        const r = await ctx.http.get(
          'https://api.ip2location.io/?ip=' + encodeURIComponent(ip) + '&format=json',
          { policy: 'DIRECT', timeout: 5000 });
        if (r && r.status === 200) return await r.json();
      } catch (_) {}
      return null;
    })(),
  ]);
  if (pc) {
    if (pc.type) marks.push('proxycheck:' + pc.type);
    if (/residential/i.test(pc.type || '')) residentialVotes++;
    if (/hosting|business/i.test(pc.type || '')) hostingVotes++;
    if (pc.proxy === 'yes') { proxyVotes++; marks.push('proxycheck代理'); }
  }
  if (i2 && typeof i2.is_proxy === 'boolean') {
    if (i2.is_proxy) { proxyVotes++; marks.push('IP2Location代理'); }
    else residentialVotes++;
  }
  let verdict;
  if (hostingVotes >= 2) verdict = '机房IP';
  else if (proxyVotes >= 2) verdict = '⚠️疑似代理/万人骑';
  else if (residentialVotes >= 3 && !hostingVotes) verdict = '真家宽';
  else if (residentialVotes >= 2 && hostingVotes === 1) verdict = '伪家宽嫌疑（双ISP）';
  else verdict = '未测得';
  return verdict + (marks.length ? '（' + marks.join(' · ') + '）' : '');
}

// ---------- 平台无痕实测（linux.do 三步法第三步） ----------
// 脚本请求本身就是未登录游客状态，经策略组出口发出；
// 看状态码与拦截特征判定。Google 验证码/Reddit 拦截/IG·Threads 强跳登录 = 脏IP。
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
async function guestProbe(ctx, group, url, judge) {
  try {
    const r = await ctx.http.get(url, {
      policy: group, timeout: 6000,
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!r) return '未测得';
    const txt = r.status === 200 ? await r.text() : '';
    return judge(r.status, txt);
  } catch (_) { return '未测得'; }
}
async function checkPlatforms(ctx, group) {
  const [google, reddit, ig, threads] = await Promise.all([
    guestProbe(ctx, group, 'https://www.google.com/search?q=weather', (s, t) => {
      if (/\/sorry\/|unusual traffic|detected unusual/i.test(t)) return '⚠️验证码';
      return s === 200 ? '正常' : '未测得';
    }),
    guestProbe(ctx, group, 'https://www.reddit.com/', (s, t) => {
      if (s === 403 || /blocked by network security|whoa there, pardner/i.test(t)) return '⚠️被拦截';
      return s === 200 ? '正常' : '未测得';
    }),
    guestProbe(ctx, group, 'https://www.instagram.com/instagram/', (s, t) => {
      if (s === 200 && t.length > 50000) return '正常';
      if (s === 302 || s === 301) return '⚠️强跳登录';
      return s === 200 ? '正常' : '未测得';
    }),
    guestProbe(ctx, group, 'https://www.threads.net/@instagram', (s, t) => {
      if (s === 200 && t.length > 20000) return '正常';
      if (s === 302 || s === 301) return '⚠️强跳登录';
      return s === 200 ? '正常' : '未测得';
    }),
  ]);
  return 'Google ' + google + ' / Reddit ' + reddit + ' / IG ' + ig + ' / Threads ' + threads;
}

// ---------- IPv6 出口 ----------
async function checkV6(ctx, group) {
  try {
    const r = await ctx.http.get('https://api64.ipify.org?format=json', { policy: group, timeout: 4000 });
    if (!r || r.status !== 200) return '未测得';
    const d = await r.json();
    if (!d || !d.ip) return '未测得';
    return String(d.ip).includes(':') ? String(d.ip) : '无IPv6出口';
  } catch (_) { return '未测得'; }
}

export default async function (ctx) {
  const body = {};
  try {
    const reqUrl = String((ctx && ctx.request && ctx.request.url) || '');
    let entryIp = '';
    const m = reqUrl.match(/ip-api\.com\/json\/([^/?#]+)/);
    if (m) entryIp = decodeURIComponent(m[1]);
    if (entryIp.includes('${')) entryIp = '';

    let entryInfo = null;
    try { entryInfo = JSON.parse(await ctx.response.text()); } catch (_) {}
    if (!entryInfo || entryInfo.status !== 'success') {
      entryInfo = entryIp ? await fetchInfo(ctx, entryIp) : null;
    }

    if (entryIp) {
      body['入口IP'] = entryIp;
      const g = geoText(entryInfo);
      if (g) body['入口归属'] = g;
      else {
        const el = safeLookupIP(ctx, entryIp);
        if (el && el.country) body['入口归属'] = flagOf(el.country) + countryName(el.country)
          + (el.organization ? ' · ' + el.organization : '') + (el.asn ? ' · AS' + el.asn : '');
      }
      if (entryInfo && entryInfo.reverse) body['入口域名'] = entryInfo.reverse;
      const t = typeText(entryInfo);
      if (t) body['入口类型'] = t;
      // 入口变化记录
      try {
        if (ctx.storage && typeof ctx.storage.getJSON === 'function') {
          const last = ctx.storage.getJSON(ENTRY_KEY);
          if (last && last.ip && last.ip !== entryIp) {
            body['入口变化'] = last.ip + ' → ' + entryIp;
          }
          if (typeof ctx.storage.setJSON === 'function') {
            ctx.storage.setJSON(ENTRY_KEY, { ip: entryIp, ts: Date.now() });
          }
        }
      } catch (_) {}
    } else {
      body['入口'] = '未读到，请将 IP 信息 URL 设为 http://ip-api.com/json/${ip}?lang=zh-CN&nc=1';
    }

    const groups = String((ctx && ctx.env && ctx.env.GROUPS) || '')
      .split(/[,，、;；\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 8);
    const debugOn = isDebugOn(ctx);
    const t0 = Date.now();
    let debugLine = '';

    if (!groups.length) {
      body['落地'] = '请在模块变量 GROUPS 填至少一个手动选择策略组';
      if (debugOn) debugLine = 'no_groups';
    } else {
      const exits = await Promise.all(groups.map(async (g) => ({ g, exit: await probeExit(ctx, g) })));
      let targets = [], reason = 'single', flapGroups = [];
      if (groups.length === 1) {
        targets = exits;
      } else {
        const now = Date.now();
        const prevState = kvLoad(ctx, now);
        const rawChanged = exits.filter((r) => isGroupChanged(r, prevState.m[r.g]));
        const learnedPools = {};
        const markFlap = (r) => {
          if (r.g in learnedPools) return;
          flapGroups.push(r.g);
          learnedPools[r.g] = [...new Set(prevKnownIps(prevState.m[r.g]).concat(r.exit.ip).filter(Boolean))].slice(-KV_POOL_MAX);
        };
        const hasExact = Boolean(entryIp && exits.some((r) => r.exit.ip && r.exit.ip === entryIp));
        let changed;
        if (hasExact) {
          for (const r of rawChanged) {
            if (r.exit.ip !== entryIp && isBounce(r, prevState.m[r.g])) markFlap(r);
          }
          changed = rawChanged.filter((r) => !(r.g in learnedPools));
        } else {
          changed = rawChanged;
          if (rawChanged.length >= 2) {
            const bouncing = rawChanged.filter((r) => isBounce(r, prevState.m[r.g]));
            const fresh = rawChanged.filter((r) => !isBounce(r, prevState.m[r.g]));
            if (fresh.length >= 1 && bouncing.length >= 1) {
              bouncing.forEach(markFlap);
              changed = fresh;
            }
          }
          if (changed.length === 1) {
            const only = changed[0], pe = prevState.m[only.g];
            if (entryIp && prevState.last && prevState.last.entryIp === entryIp
              && prevState.last.groups.includes(only.g) && pe && pe.bounces >= 1 && isBounce(only, pe)) {
              markFlap(only);
              changed = [];
            }
          }
        }
        const picked = pickTargetGroup(entryIp, exits, prevState, changed);
        targets = picked.targets; reason = picked.reason;
        const changedSet = new Set(changed.map((r) => r.g));
        const nextM = Object.assign({}, prevState.m);
        for (const r of exits) {
          const pe = prevState.m[r.g], known = prevKnownIps(pe);
          let pool;
          if (r.g in learnedPools) pool = learnedPools[r.g];
          else if (!changedSet.has(r.g) && r.exit.ip && known.includes(r.exit.ip)) pool = known.slice(-KV_POOL_MAX);
          else pool = r.exit.ip ? [r.exit.ip] : [];
          let bounces = 0;
          if (r.g in learnedPools) bounces = 0;
          else if (isBounce(r, pe)) bounces = Math.min((pe.bounces || 0) + 1, 10);
          else if (r.exit.ip && pe && pe.ip === r.exit.ip) bounces = pe.bounces || 0;
          nextM[r.g] = {
            ip: r.exit.ip, err: r.exit.err || '', errNode: r.exit.errNode || '',
            pool, bounces, recent: appendRecent(pe, r.exit.ip, now), ts: now,
          };
        }
        const nextLast = targets.length && reason !== 'conflict'
          ? { groups: targets.map((r) => r.g), group: targets[0].g, entryIp, ts: now } : null;
        kvSave(ctx, { v: 2, m: nextM, last: nextLast }, now);
      }

      if (reason === 'conflict') {
        body['冲突策略组'] = targets.map((r) => r.g).join('、');
        body['提示'] = TEXT.conflictTip;
        if (debugOn) debugLine = 'conflict · ' + targets.map((r) => r.g).join(',');
      } else if (!targets.length) {
        body['提示'] = TEXT.unmatchedTip;
        if (debugOn) debugLine = 'unmatched';
      } else {
        const target = targets.find((r) => r.exit.purity && typeof r.exit.purity.fraudScore === 'number')
          || targets.find((r) => r.exit.ip) || targets[0];
        const g = target.g, exit = target.exit;
        body['策略组'] = targets.map((r) => r.g).join(' / ');
        if (!exit.ip) {
          body['节点状态'] = classifyProbeFailure(exit);
          body['落地IP'] = '检测失败';
        } else {
          const [info, streaming, dns, v6, ai, muse, platforms, metaLoc] = await Promise.all([
            fetchInfo(ctx, exit.ip), checkStreaming(ctx, g), checkDns(ctx, g), checkV6(ctx, g),
            checkAI(ctx, g), checkGeoDBs(ctx, g), checkPlatforms(ctx, g), checkMeta(ctx, g),
          ]);
          const residential = await checkResidential(ctx, g, exit.ip, info, exit.purity);
          body['落地IP'] = exit.ip;
          const geo = geoText(info);
          if (geo) body['落地归属'] = geo;
          const local = safeLookupIP(ctx, exit.ip);
          if (info && info.countryCode && local && local.country) {
            body['地理判定'] = '在线库：' + countryName(info.countryCode, info.country)
              + ' / 本地库：' + countryName(local.country);
          }
          if (info && info.reverse) body['服务器域名'] = info.reverse;
          const extra = [];
          const t = typeText(info);
          if (t) extra.push(t);
          if (exit.purity && typeof exit.purity.fraudScore === 'number') {
            extra.push('纯净度 ' + exit.purity.fraudScore + '（' + tierOf(exit.purity.fraudScore) + '）');
            extra.push((exit.purity.isResidential ? '住宅' : '机房') + '·' + (exit.purity.isBroadcast ? '广播' : '原生'));
          } else if (exit.ip.includes(':')) extra.push('纯净度 ' + TEXT.purityIpv6);
          else if (exit.ippureErr) extra.push('纯净度 ' + TEXT.purityFailed);
          if (extra.length) body['落地类型'] = extra.join(' · ');
          body['落地延迟'] = exit.ms + ' ms';
          const all = ai.concat(muse);
          body['AI地区判定'] = all.map(([n, loc]) => n + ' ' + (loc || '未测得')).join(' / ');
          const cityRef = muse.filter(([, , city]) => city)
            .map(([n, , city]) => n + ' ' + city).join(' / ');
          body['Meta登录判定'] = (metaLoc
            ? flagOf(metaLoc) + metaLoc + ' ' + countryName(metaLoc)
              + (metaLoc === 'CN' ? ' ⚠️Meta判大陆，登录地送中' : '（Meta实测）')
            : '未测得（IG未返回country_code）')
            + (cityRef ? ' · 参考城市 ' + cityRef : '');
          const aiCN = all.filter(([, loc]) => loc === 'CN').map(([n]) => n);
          const aiHK = all.filter(([, loc]) => loc === 'HK').map(([n]) => n);
          const apiCN = !!(info && info.countryCode === 'CN');
          const metaCN = metaLoc === 'CN';
          body['送中判定'] = (apiCN || aiCN.length || metaCN)
            ? '⚠️ 是（' + [apiCN ? 'ip-api判大陆' : '', aiCN.length ? aiCN.join('、') + '判CN' : '', metaCN ? 'Meta判CN' : ''].filter(Boolean).join('；') + '）'
            : '否（ip-api落地' + (info && info.country ? countryName(info.countryCode, info.country) : '未知')
              + '；AI服务均未判CN' + (metaLoc ? '，Meta判' + metaLoc : '')
              + (aiHK.length ? '，' + aiHK.join('、') + '判HK' : '') + '）';
          body['家宽判定'] = residential;
          body['平台实测'] = platforms;
          body['流媒体'] = streaming;
          body['DNS出口'] = dns;
          body['IPv6出口'] = v6;
          if (entryIp) body['中转判定'] = exit.ip === entryIp ? '直连落地（入口=落地）' : '中转（入口≠落地）';
        }
        if (debugOn) {
          debugLine = reason + ':' + body['策略组']
            + (!exit.ip && exit.err ? ' · err=' + trunc(exit.err, 80) : '')
            + (exit.ip && exit.fbVia ? ' · fb=' + exit.fbVia : '')
            + (exit.ip && exit.ippureErr ? ' · ippure=' + trunc(exit.ippureErr, 40) : '');
        }
      }
      if (debugOn && flapGroups.length) debugLine += ' · flap=' + flapGroups.join(',');
    }
    if (debugOn && debugLine) body['调试'] = (Date.now() - t0) + 'ms · ' + debugLine + (entryIp ? ' · entryIp=' + entryIp : '');
  } catch (e) {
    body['脚本异常'] = String((e && e.message) || e);
    try { body['请求URL'] = String((ctx && ctx.request && ctx.request.url) || '(无)'); } catch (_) {}
  }
  return { headers: HEADERS, body };
}
