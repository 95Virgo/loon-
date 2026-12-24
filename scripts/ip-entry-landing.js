// 入口+落地检测：点节点看入口 IP（${ip}）与策略组实际落地出口
// 需将 Egern「IP 信息 URL」设为 http://ip-api.com/json/${ip}?lang=zh-CN&nc=1
// 模块变量 GROUPS 填策略组名（逗号分隔），落地经该组查出口

const FIELDS = 'status,country,countryCode,regionName,city,isp,org,as,proxy,hosting,mobile,query';
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
};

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
  // 优先 IPPure（带纯净度），失败回退 ipify / CF trace
  try {
    const r = await ctx.http.get('https://my.ippure.com/v1/info', { policy: group, timeout: 4000 });
    if (r && r.status === 200) {
      const d = await r.json();
      if (d && d.ip) return { ip: String(d.ip), purity: d };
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
    try { const ip = await t(); if (ip) return { ip, purity: null }; } catch (_) {}
  }
  return { ip: '', purity: null };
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
    } else {
      body['入口'] = '未读到，请将 IP 信息 URL 设为 http://ip-api.com/json/${ip}?lang=zh-CN&nc=1';
    }

    const groups = String((ctx && ctx.env && ctx.env.GROUPS) || '')
      .split(/[,，、;；\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 8);

    if (!groups.length) {
      body['落地'] = '请在模块变量 GROUPS 填策略组名';
    } else {
      const results = await Promise.all(groups.map(async (g) => {
        const exit = await probeExit(ctx, g);
        const info = exit.ip ? await fetchInfo(ctx, exit.ip) : null;
        return { g, exit, info };
      }));
      for (const { g, exit, info } of results) {
        const label = groups.length > 1 ? '落地·' + g : '落地IP';
        if (!exit.ip) {
          body[label] = '检测失败（节点不可用或超时）';
          continue;
        }
        body[label] = exit.ip;
        const geo = geoText(info);
        if (geo) body[(groups.length > 1 ? '落地归属·' + g : '落地归属')] = geo;
        const extra = [];
        const t = typeText(info);
        if (t) extra.push(t);
        if (exit.purity && typeof exit.purity.fraudScore === 'number') {
          extra.push('纯净度 ' + exit.purity.fraudScore);
          extra.push((exit.purity.isResidential ? '住宅' : '机房') + '·' + (exit.purity.isBroadcast ? '广播' : '原生'));
        }
        if (extra.length) body[(groups.length > 1 ? '落地类型·' + g : '落地类型')] = extra.join(' · ');
        if (entryIp) {
          body[(groups.length > 1 ? '中转判定·' + g : '中转判定')] =
            exit.ip === entryIp ? '直连落地（入口=落地）' : '中转（入口≠落地）';
        }
      }
    }
  } catch (e) {
    body['脚本异常'] = String((e && e.message) || e);
  }
  return { headers: HEADERS, body };
}
