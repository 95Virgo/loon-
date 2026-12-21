#!/usr/bin/env python3
"""Sync xianyu.sgmodule from fmz200/wool_scripts upstream.
Body Rewrite jq lines become http-response script lines (scripts/xianyu-jq.js,
jq expression passed base64 in argument). Name/date bumped only on real change."""
import base64, re, sys, urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

SRC = 'https://raw.githubusercontent.com/fmz200/wool_scripts/main/Surge/module/split/partX/XianYu.sgmodule'
SCRIPT = 'https://raw.githubusercontent.com/95Virgo/loon-/main/scripts/xianyu-jq.js'

up = urllib.request.urlopen(SRC, timeout=60).read().decode('utf-8')

# Extract and remove [Body Rewrite] section
m = re.search(r'\[Body Rewrite\]\n(.*?)(?=\n\[|\Z)', up, re.S)
jq_lines = []
if m:
    for line in m.group(1).splitlines():
        line = line.strip()
        mm = re.match(r"http-response-jq\s+(\S+)\s+'(.*)'$", line)
        if mm:
            jq_lines.append((mm.group(1), mm.group(2)))
    up = up[:m.start()] + up[m.end():].lstrip('\n')

script_lines = ['# 以下由 Body Rewrite jq 规则自动改写为脚本']
for i, (pattern, expr) in enumerate(jq_lines, 1):
    arg = base64.b64encode(expr.encode()).decode()
    script_lines.append(
        f'闲鱼jq{i} = type=http-response, pattern={pattern}, script-path={SCRIPT}, requires-body=true, argument={arg}')
block = '\n'.join(script_lines) + '\n\n'

if '[Script]' in up:
    up = up.replace('[Script]\n', '[Script]\n' + block, 1)
else:
    up = up.rstrip() + '\n\n[Script]\n' + block

def strip_meta(s):
    s = re.sub(r'^#!name=.*$', '', s, flags=re.M)
    s = re.sub(r'^#!date=.*$', '', s, flags=re.M)
    return s.strip()

try:
    old = open('xianyu.sgmodule', encoding='utf-8').read()
except FileNotFoundError:
    old = ''
if strip_meta(up) == strip_meta(old):
    print('xianyu: no change')
    sys.exit(0)

now = datetime.now(ZoneInfo('Asia/Shanghai'))
up = re.sub(r'^#!name=.*$', f"#!name=闲鱼 {now.strftime('%Y-%m-%d %H:%M')}", up, count=1, flags=re.M)
if re.search(r'^#!date=', up, re.M):
    up = re.sub(r'^#!date=.*$', f"#!date={now.strftime('%Y-%m-%d %H:%M:%S')}", up, count=1, flags=re.M)
open('xianyu.sgmodule', 'w', encoding='utf-8').write(up)
print(f'xianyu: updated ({len(jq_lines)} jq rules), name date {now:%Y-%m-%d %H:%M}')
