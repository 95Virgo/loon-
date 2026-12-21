// 闲鱼 Body Rewrite jq 规则的脚本等价实现（通用版，jq 表达式经 argument 传入）
// 支持 del(.a.b) 与 .a.b = [] / {} / false / true / 数字 / "字符串"，多条用 | 分隔
let obj = {};
try { obj = JSON.parse($response.body); } catch (e) { $done({}); }
let expr = typeof $argument !== "undefined" ? String($argument) : "";
if (/^[A-Za-z0-9+/=]+$/.test(expr) && expr.length % 4 === 0) { try { expr = atob(expr); } catch (e) {} }
function setPath(root, path, value) {
  const keys = path.split(".").filter(Boolean);
  let cur = root;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] === null || typeof cur[keys[i]] !== "object") cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}
function delPath(root, path) {
  const keys = path.split(".").filter(Boolean);
  let cur = root;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur === null || typeof cur !== "object") return;
    cur = cur[keys[i]];
  }
  if (cur && typeof cur === "object") delete cur[keys[keys.length - 1]];
}
for (const part of expr.split("|").map(s => s.trim()).filter(Boolean)) {
  let m = part.match(/^del\((\.[A-Za-z0-9_.]+)\)$/);
  if (m) { delPath(obj, m[1]); continue; }
  m = part.match(/^(\.[A-Za-z0-9_.]+)\s*=\s*(.+)$/);
  if (m) {
    let v;
    try { v = JSON.parse(m[2]); } catch (e) { continue; }
    setPath(obj, m[1], v);
  }
}
$done({ body: JSON.stringify(obj) });
