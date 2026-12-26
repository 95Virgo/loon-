// 入口+落地检测：点节点看入口 IP（${ip}）与策略组实际落地出口
// 需将 Egern「IP 信息 URL」设为 http://ip-api.com/json/${ip}?lang=zh-CN&nc=1
// 模块变量 GROUPS 填策略组名（逗号分隔），落地经该组查出口
// 功能：入口/落地/中转判定/纯净度/落地延迟/流媒体解锁/DNS泄漏/IPv6出口/送中判定/入口变化记录

const FIELDS = 'status,country,countryCode,regionName,city,isp,org,as,proxy,hosting,mobile,query';
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
};
const ENTRY_KEY = 'ip_entry_last';
const GROUPS_KEY = 'ip_groups_state';
// ChatGPT 支持地区（主要市场，CN/HK 等不在列）
const CHATGPT_OK = new Set(['US','JP','SG','TW','KR','GB','DE','FR','NL','CA','AU','IN','BR','IT','ES','MX','ID','PH','TH','VN','MY','NZ','IE','SE','NO','DK','FI','BE','AT','CH','PL','TR','AE','ZA','AR','CL','CO','PE','IL','EG','NG','KE','PK','BD','LK','NP','KH','MM','LA','BN','MO']);

function geoText(info) {
  if (!info || info.status !== 'success') return '';
  const parts = [];
  if (info.country) parts.push(info.country);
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
  try {
    const r = await ctx.http.get('https://my.ippure.com/v1/info', { policy: group, timeout: 4000 });
    if (r && r.status === 200) {
      const d = await r.json();
      if (d && d.ip) return { ip: String(d.ip), purity: d, ms: Date.now() - t0 };
    }
  } catch (_) {}
  const tries = [
    async () => {
      const r = await ctx.http.get('https://api64.ipify.org?format=json', { policy: group, timeout: 4000 });
      if (r && r.status === 200) { const d = await r.json(); if (d && d.ip) return String(d.ip); }
      return '';
    },
    async () => {
      const r = await ctx.http.get('https://cloudflare.com/cdn-cgi/trace', { policy: group, timeout: 4000 });
      if (r && r.status === 200) { const m = (await r.text()).match(/^ip=(.+)$/m); if (m) return m[1].trim(); }
      return '';
    },
  ];
  for (const t of tries) {
    try { const ip = await t(); if (ip) return { ip, purity: null, ms: Date.now() - t0 }; } catch (_) {}
  }
  return { ip: '', purity: null, ms: 0 };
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

// Muse/Meta 无公开地区接口，登录地区是 Meta 服务端判定，脚本查不到；
// 用 ipinfo/IP2Location 两家大库的判定代替（与 Meta 判定接近程度高于 ip-api）
async function checkGeoDBs(ctx, group) {
  const one = async (name, url, pick) => {
    try {
      const r = await ctx.http.get(url, { policy: group, timeout: 4000 });
      if (!r || r.status !== 200) return [name, ''];
      const d = await r.json();
      return [name, String(pick(d) || '').toUpperCase()];
    } catch (_) { return [name, '']; }
  };
  return Promise.all([
    one('ipinfo', 'https://ipinfo.io/json', (d) => d && d.country),
    one('IP2Location', 'https://api.ip2location.io/?format=json', (d) => d && d.country_code),
  ]);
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

    if (!groups.length) {
      body['落地'] = '请在模块变量 GROUPS 填策略组名';
    } else {
      // 各组出口并行探测（轻量），识别所选节点所属组
      const exits = await Promise.all(groups.map(async (g) => ({ g, exit: await probeExit(ctx, g) })));
      let target = null;
      if (groups.length === 1) {
        target = exits[0];
      } else {
        const now = Date.now();
        let state = { m: {}, last: null };
        try {
          if (ctx.storage && typeof ctx.storage.getJSON === 'function') {
            const raw = ctx.storage.getJSON(GROUPS_KEY);
            if (raw && typeof raw === 'object') state = { m: raw.m || {}, last: raw.last || null };
          }
        } catch (_) {}
        // ① 精确匹配：组出口 == 入口 IP
        if (entryIp) target = exits.find((r) => r.exit.ip && r.exit.ip === entryIp) || null;
        // ② 变化识别：只有一个组出口与上次不同
        if (!target) {
          const changed = exits.filter((r) => {
            const prev = state.m[r.g];
            return prev && prev.ip && r.exit.ip && prev.ip !== r.exit.ip;
          });
          if (changed.length === 1) target = changed[0];
        }
        // ③ 30s 内同入口重复打开沿用上次
        if (!target && state.last && entryIp && state.last.entryIp === entryIp
          && now - state.last.ts <= 30000) {
          target = exits.find((r) => r.g === state.last.group) || null;
        }
        // 保存状态
        try {
          if (ctx.storage && typeof ctx.storage.setJSON === 'function') {
            const m = {};
            for (const r of exits) if (r.exit.ip) m[r.g] = { ip: r.exit.ip, ts: now };
            const last = target ? { group: target.g, entryIp, ts: now } : state.last;
            ctx.storage.setJSON(GROUPS_KEY, { m, last });
          }
        } catch (_) {}
      }

      if (!target) {
        body['提示'] = '请先切换到目标节点再长按查看，或 GROUPS 只填一个组';
      } else {
        const g = target.g;
        const exit = target.exit;
        body['策略组'] = g;
        if (!exit.ip) {
          body['落地IP'] = '检测失败（节点不可用或超时）';
        } else {
          const [info, streaming, dns, v6, ai, muse, platforms] = await Promise.all([
            fetchInfo(ctx, exit.ip), checkStreaming(ctx, g), checkDns(ctx, g), checkV6(ctx, g),
            checkAI(ctx, g), checkGeoDBs(ctx, g), checkPlatforms(ctx, g),
          ]);
          const residential = await checkResidential(ctx, g, exit.ip, info, exit.purity);
          body['落地IP'] = exit.ip;
          const geo = geoText(info);
          if (geo) body['落地归属'] = geo;
          const extra = [];
          const t = typeText(info);
          if (t) extra.push(t);
          if (exit.purity && typeof exit.purity.fraudScore === 'number') {
            extra.push('纯净度 ' + exit.purity.fraudScore);
            extra.push((exit.purity.isResidential ? '住宅' : '机房') + '·' + (exit.purity.isBroadcast ? '广播' : '原生'));
          }
          if (extra.length) body['落地类型'] = extra.join(' · ');
          body['落地延迟'] = exit.ms + ' ms';
          const all = ai.concat(muse);
          const aiText = all.map(([n, loc]) => n + ' ' + (loc || '未测得')).join(' / ');
          const aiCN = all.filter(([, loc]) => loc === 'CN').map(([n]) => n);
          const aiHK = all.filter(([, loc]) => loc === 'HK').map(([n]) => n);
          const apiCN = !!(info && info.countryCode === 'CN');
          body['AI地区判定'] = aiText;
          body['送中判定'] = (apiCN || aiCN.length)
            ? '⚠️ 是（' + [apiCN ? 'ip-api判大陆' : '', aiCN.length ? aiCN.join('、') + '判CN' : ''].filter(Boolean).join('；') + '）'
            : '否（ip-api落地' + (info && info.country ? info.country : '未知')
              + '；AI服务均未判CN' + (aiHK.length ? '，' + aiHK.join('、') + '判HK' : '') + '）';
          body['家宽判定'] = residential;
          body['平台实测'] = platforms;
          body['流媒体'] = streaming;
          body['DNS出口'] = dns;
          body['IPv6出口'] = v6;
          if (entryIp) {
            body['中转判定'] = exit.ip === entryIp ? '直连落地（入口=落地）' : '中转（入口≠落地）';
          }
        }
      }
    }
  } catch (e) {
    body['脚本异常'] = String((e && e.message) || e);
  }
  return { headers: HEADERS, body };
}
