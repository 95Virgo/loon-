#!/usr/bin/env python3
"""Sync pdddk from ZenmoFeiShi/Qx upstream: prepend Loon shim + CK switch, patch request gate."""
import re, sys, urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

SRC = 'https://raw.githubusercontent.com/ZenmoFeiShi/Qx/main/pdddk.js'
SHIM = '''// 拼多多打卡（自动获取 CK）Loon 版
// 原作 TG@ZenMoFiShi（Qx 版），自动同步上游并转换：$prefs/$notify/$task.fetch 垫片到 Loon API，逻辑原样保留
const $prefs = {
  valueForKey: (k) => $persistentStore.read(k),
  setValueForKey: (v, k) => $persistentStore.write(v, k)
};
const $notify = (title, subtitle, body) => $notification.post(title, subtitle || "", body || "");
const $task = {
  fetch: (opts) => new Promise((resolve, reject) => {
    const method = String(opts.method || "GET").toLowerCase();
    const req = { url: opts.url, headers: opts.headers || {}, body: opts.body };
    $httpClient[method](req, (error, response, data) => {
      if (error) return reject(new Error(String(error)));
      resolve({ statusCode: response && response.status, headers: response && response.headers, body: data || "" });
    });
  })
};

'''
CAPTURE = '''
// 获取 CK 开关（插件参数 enableCK，默认开；关掉后不再捕获更新 CK，cron 打卡照常）
const PDD_CAPTURE_ENABLED = (() => {
  try {
    const a = typeof $argument !== "undefined" ? $argument : null;
    if (a === null || a === undefined || a === "") return true;
    if (typeof a === "object") return a.enableCK !== false && a.enableCK !== "false" && a.enableCK !== 0;
    return !/(^|&)enableCK=(false|0)($|&)/.test(String(a));
  } catch (e) { return true; }
})();
'''

up = urllib.request.urlopen(SRC, timeout=60).read().decode('utf-8')
assert 'if (pddIsRequest) {' in up, 'upstream request gate changed'
up = up.replace('if (pddIsRequest) {', 'if (pddIsRequest && PDD_CAPTURE_ENABLED) {', 1)
idx = up.index('*/') + 2
out = SHIM + up[:idx] + '\n' + CAPTURE + up[idx:]

try:
    old = open('scripts/pdddk-loon.js', encoding='utf-8').read()
except FileNotFoundError:
    old = ''
if out == old:
    print('pdddk: no change')
    sys.exit(0)

open('scripts/pdddk-loon.js', 'w', encoding='utf-8').write(out)
now = datetime.now(ZoneInfo('Asia/Shanghai')).strftime('%Y-%m-%d %H:%M')
lpx = open('pdddk.lpx', encoding='utf-8').read()
lpx = re.sub(r'#!name = .*', f'#!name = 拼多多打卡（自动获取 CK）更新 {now}', lpx, count=1)
lpx = re.sub(r'#!desc = .*', '#!desc = 打开拼多多自动获取 CK，每天 08:18 自动打卡并点亮消费券。原作 TG@ZenMoFiShi Qx 版，自动同步转换 Loon 版', lpx, count=1)
lpx = re.sub(r'timeout=\d+', 'timeout=180', lpx)
open('pdddk.lpx', 'w', encoding='utf-8').write(lpx)
print(f'pdddk: updated, name date {now}')
