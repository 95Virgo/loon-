#!/usr/bin/env python3
"""Fetch your98k's Stash Bank override and convert it to an Egern module (bank-ads.yaml)."""
import re, sys, urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo
import yaml

SRC = 'https://raw.githubusercontent.com/your98k/Rule-Hub/main/Stash/Bank.stoverride'
OUT = 'bank-ads.yaml'

raw = urllib.request.urlopen(SRC, timeout=60).read().decode('utf-8')
src = yaml.safe_load(raw)
http = src.get('http', {})

rules = []
for r in src.get('rules', []):
    p = r.split(',')
    if p[0] == 'DOMAIN':
        rules.append({'domain': {'match': p[1], 'policy': p[2]}})

map_locals = []
for m in http.get('mock', []):
    e = {'match': m['match'], 'status_code': m['status-code']}
    if m.get('headers'):
        e['headers'] = m['headers']
    e['body'] = m['text'] if m.get('text') is not None else ''
    map_locals.append(e)

body_rewrites = []
for s in http.get('body-rewrite', []):
    match, jq = s.split(' response-jq ', 1)
    jq = jq.replace('${args.clean_bank_body}', '{{{clean_bank_body}}}')
    body_rewrites.append({'response_jq': {'match': match, 'filter': jq}})

hosts = []
for h in http.get('mitm', []):
    hh = re.sub(r':\d+$', '', h)
    if hh not in hosts:
        hosts.append(hh)

out = {
    'name': src['name'],
    'description': src['desc'],
    'author': src['author'],
    'homepage': SRC,
    'manual': src['homepage'],
    'icon': src['icon'],
    'compat_arguments': {'clean_bank_body': True},
    'rules': rules,
    'map_locals': map_locals,
    'body_rewrites': body_rewrites,
    'mitm': {'hostnames': hosts},
}
def dump(o):
    return yaml.safe_dump(o, allow_unicode=True, sort_keys=False, width=100000)

try:
    prev = yaml.safe_load(open(OUT, encoding='utf-8'))
except Exception:
    prev = None
core = {k: v for k, v in out.items() if k not in ('name', 'date', 'description')}
prev_core = {k: v for k, v in (prev or {}).items() if k not in ('name', 'date', 'description')}
if prev is not None and core == prev_core:
    print('bank-ads: no change')
    sys.exit(0)
now = datetime.now(ZoneInfo('Asia/Shanghai')).strftime('%Y-%m-%d %H:%M')
out = {'name': f"{src['name']}（更新 {now}）", 'date': now,
       'description': f"{src['desc']}（更新 {now}）",
       **{k: v for k, v in out.items() if k not in ('name', 'description')}}
with open(OUT, 'w', encoding='utf-8') as f:
    f.write(dump(out))
print(f'wrote {OUT}: {len(rules)} rules, {len(map_locals)} map_locals, {len(body_rewrites)} body_rewrites, {len(hosts)} mitm hosts, date {now}')
