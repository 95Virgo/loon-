// 闲鱼 Body Rewrite jq 规则的脚本等价实现
let obj = {};
try { obj = JSON.parse($response.body); } catch (e) { $done({}); }
const url = $request.url;
if (obj && obj.data !== undefined) {
  if (/idlemtopsearch\.search\.shade\//.test(url) || /idle\.user\.strategy\.list\//.test(url)) {
    delete obj.data;
  } else if (/idle\.group\.myself\.banner\//.test(url) || /idle\.circle\.myself\.banner\/1\.0/.test(url)) {
    obj.data.bannerList = [];
  } else if (/idle\.playboy\.recommend\/2\.0/.test(url)) {
    obj.data.recommends = []; obj.data.items = []; obj.data.next = false;
  } else if (/idle\.item\.recommend\.list\//.test(url)) {
    obj.data.cardList = [];
  } else if (/idle\.fun\.follow\.often\.visit/.test(url)) {
    obj.data.sections = [];
  } else if (/idle\.circle\.visited\/1\.0/.test(url)) {
    obj.data.visitedCircleList = [];
  }
}
$done({ body: JSON.stringify(obj) });
