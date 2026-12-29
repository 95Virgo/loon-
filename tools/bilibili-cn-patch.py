import re,sys,datetime
try:
    from zoneinfo import ZoneInfo
    NOW=datetime.datetime.now(ZoneInfo('Asia/Shanghai'))
except Exception:
    NOW=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
src=open(sys.argv[1],encoding='utf-8').read()

# Author CDN rewrite (kokoryh optimizeCdn) restored, domestic only, on by
# default: it rewrites playurl base_url/backup_url away from PCDN/mcdn relays
# to a domestic mirror before the app downloads, so requests land on
# *.bilivideo.com/upgcxcode/ where the BTR script can chunk them.
# cdnHost is fixed to a single domestic node (ali, fastest of the author's
# cos/ali pair in ou's measurements) -- no manual CDN selection; BTR does
# the actual fastest-node scheduling across its 15 domestic hosts.
assert 'optimizeCdn=switch,false,tag=优化CDN' in src
src=src.replace('optimizeCdn=switch,false,tag=优化CDN','optimizeCdn=switch,true,tag=优化CDN（国内）')
assert re.search(r'cdnHost=select,.*\n',src)
src=re.sub(r'cdnHost=select,.*\n',
    'cdnHost=select,"upos-sz-mirrorali.bilivideo.com",tag=国内CDN节点（自动）,desc=固定阿里云国内节点，配合BTR多线程自动选最快，无需手动选择\n'
    'btr=switch,true,tag=BTR多线程下载\n',src,count=1)
# Author script lines keep ${optimizeCdn}/${cdnHost} (incl. bilibili.cdn).
# Script URLs go through jsDelivr CDN mirror (ou 2026-12-18: plugin on ->
# app.bilibili.com feed/tab/fingerprint connection timeout, plugin off ->
# fine; Egern fetching raw.githubusercontent.com scripts stalls the MITM
# response). jsDelivr serves the same upstream files.
src=src.replace('https://raw.githubusercontent.com/kokoryh/Sparkle/refs/heads/master/dist/',
                'https://cdn.jsdelivr.net/gh/kokoryh/Sparkle@master/dist/')

rules="""DOMAIN-SUFFIX,mcdn.bilivideo.cn,REJECT
DOMAIN-SUFFIX,mcdn.bilivideo.com,REJECT
DOMAIN-SUFFIX,szbdyd.com,REJECT
DOMAIN-SUFFIX,mountaintoys.cn,REJECT
DOMAIN-KEYWORD,pcdn,REJECT
DEST-PORT,8000,REJECT-NO-DROP
DEST-PORT,8082,REJECT-NO-DROP
"""
# PCDN relays are reached by raw IP:8000 (ou device log 2026-12-18: two
# IP:8000 DIRECT connections carried the video while every author script
# ran and bilibili.btr never fired), so domain REJECTs cannot stop them.
# The author already REJECT-NO-DROPs the P2P ports 4480/4483/9102; extend
# that to the mcdn relay ports 8000/8082 so the player falls back to the
# rewritten mirror/backup URLs instead of the relay. Trade-off: any other
# app using TCP 8000/8082 is also refused while this plugin is on.
if 'mcdn.bilivideo.cn,REJECT' not in src:
    assert 'DEST-PORT,9102,REJECT-NO-DROP\n' in src
    src=src.replace('DEST-PORT,9102,REJECT-NO-DROP\n','DEST-PORT,9102,REJECT-NO-DROP\n'+rules)

# The author rewrite emits http:// mirror URLs (replaceHost forces http and
# keeps the query, incl. os=mcdn). Plain-http requests may not trigger the
# BTR request script in Egern (no bilibili.btr run record on device), and
# the mirror can 302 an os=mcdn http request back to a PCDN relay. Redirect
# http upgcxcode on bilivideo hosts to https up front so the request lands
# in MITM + BTR script territory; the signed query is preserved verbatim
# (os is inside uparams/upsig, so it must not be edited).
https_redirect='request if ${url} ~= /^http:\\/\\/((?:upos|proxy)-[^\\/]+\\.bilivideo\\.com\\/upgcxcode\\/.*)$/ as biliHttps then redirect(302, "https://${biliHttps.1}")\n'
assert '[Rewrite]\n' in src and 'biliHttps' not in src
src=src.replace('[Rewrite]\n','[Rewrite]\n'+https_redirect,1)
src=re.sub(r'#!date=.*','#!date='+NOW.strftime('%Y-%m-%d %H:%M'),src)
# BTR request script: must sit inside [Script], before [MitM]. https? because
# the author rewrite emits http:// mirror URLs; BTR fetches chunks over https.
btr_line='request if ${url} ~= /^https?:\\/\\/[^/]+\\.bilivideo\\.com\\/upgcxcode\\// then script("https://cdn.jsdelivr.net/gh/95Virgo/loon-@main/scripts/bili-btr-loon.js") with timeout=30, enable=${btr}, tag="bilibili.btr"\n'
assert '[MitM]' in src and 'bilibili.btr' not in src
src=src.replace('[MitM]', btr_line+'\n[MitM]',1)
assert 'hostname = ' in src
src=src.replace('hostname = ', 'hostname = *.bilivideo.com, ',1)
src=re.sub(r'#!name=.*','#!name=哔哩哔哩增强（国内CDN版）（更新 '+NOW.strftime('%Y-%m-%d %H:%M')+'）',src,count=1)

# Homepage ad filtering kept (ou 2026-12-20: do not remove). feed/index and
# Popular/Index stay intercepted; add timeout=8 to the json/protobuf response
# script lines so a stalled script fetch/process on device passes the original
# response through instead of holding homepage refresh forever.
src=src.replace('tag="bilibili.json"','timeout=8, tag="bilibili.json"')
src=src.replace('tag="bilibili.protobuf"','timeout=8, tag="bilibili.protobuf"')

# HTTPDNS clear: author jq rewrite fails in Egern ("jq filter failed",
# ou device log 2026-12-29) whenever the resolve response is not plain
# JSON; the skipped action leaves HTTPDNS IPs in place and videos
# occasionally stick on loading. Replace it with a tolerant script
# version (non-JSON passes through) in [Script], before [MitM].
_m = re.search(r'^response if .*resolve.*response\.json\.jq\(`\.dns.*\n', src, re.M)
assert _m, 'httpdns jq line not found upstream'
_pattern = _m.group(0).split(' then ')[0]
src = src.replace(_m.group(0), '', 1)
httpdns_line = _pattern + ' then script("https://cdn.jsdelivr.net/gh/95Virgo/loon-@main/scripts/bili-httpdns-clear.js") with requires_body=true, timeout=8, tag="bilibili.httpdns"\n'
# ou 2026-12-29: HTTPDNS clear first, before other bilibili scripts
assert '[Script]\n' in src and 'bilibili.httpdns' not in src
src = src.replace('[Script]\n', '[Script]\n' + httpdns_line, 1)

open(sys.argv[2],'w',encoding='utf-8').write(src)
print('patched',len(src))
