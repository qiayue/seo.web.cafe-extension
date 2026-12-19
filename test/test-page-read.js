// test/test-page-read.js — 用浏览器打开网页：哪些网址能开（node test/test-page-read.js）
//
// Agent 会请插件在你的浏览器里打开网页、读回页面内容——网页里的文字可能诱导 Agent 去开别的网址，
// 所以插件自己把关：只开 http / https 的公网网址，本机、局域网、带账号密码的一律不开。
"use strict";
const assert = require("node:assert/strict");
const R = require("../lib/page-read.js");
let failed = 0;
function check(name, fn) {
  try { fn(); console.log("  ✓ " + name); } catch (e) { failed++; console.log("  ✕ " + name + "  " + e.message); }
}
check("公网 http / https 照开，# 后面的留着（单页应用靠它分页面）", () => {
  assert.equal(R.normPageUrl("https://swmedbueei.feishu.cn/sheets/UZp?x=1#/tab"), "https://swmedbueei.feishu.cn/sheets/UZp?x=1#/tab");
  assert.equal(R.normPageUrl("http://example.com/a"), "http://example.com/a");
  assert.equal(R.normPageUrl("https://8.8.8.8/"), "https://8.8.8.8/");
});
check("本机、局域网、内网主机名一律不开", () => {
  for (const u of ["https://localhost/x", "http://127.0.0.1:8080/", "http://192.168.1.1/admin", "https://10.0.0.5/", "http://172.16.3.4/", "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/", "https://intranet/", "https://printer.local/", "https://nas.lan/", "https://[::1]/", "http://0.0.0.0/"]) assert.equal(R.normPageUrl(u), "", u);
});
check("带账号密码的、不是 http(s) 的、太长的不开", () => {
  for (const u of ["https://user:pw@example.com/", "javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "ftp://example.com/", "https://example.com/" + "a".repeat(2000), ""]) assert.equal(R.normPageUrl(u), "", u.slice(0, 40));
});
check("读页面的函数能单独序列化进网页执行（不引用外面的变量）", () => {
  const src = R.extractPage.toString();
  assert.ok(!/\bR\.|\bMAX_TEXT\b|\bMAX_HTML\b|\bGSC_PAGE_RE\b|\bNOACCESS_RE\b|\bVERIFY_RE\b|\bSIGNEDIN_RE\b|\bgscNoAccess\b/.test(src));
});
check("页面动作只有一种：GSC 网址检查页上「请求编入索引」，别的网址、别的动作一律不做", () => {
  const ok = "https://search.google.com/search-console/inspect?resource_id=sc-domain%3Apiceditor.ai&id=https%3A%2F%2Fpiceditor.ai%2F";
  assert.equal(R.actionAllowed("gsc_request_indexing", ok), true);
  for (const [a, u] of [["gsc_request_indexing", "https://search.google.com/search-console/index?resource_id=x"], ["gsc_request_indexing", "https://evil.com/search-console/inspect?x"],
    ["gsc_request_indexing", "http://search.google.com/search-console/inspect?x"], ["click", ok], ["", ok], ["toString", ok]]) assert.equal(R.actionAllowed(a, u), false, a + " " + u);
});
check("点按钮的函数能单独序列化进网页执行，只点文字正好是「请求编入索引」的那个", () => {
  const src = R.gscIndexAction.toString();
  assert.ok(!/\bR\.|\bACTIONS\b|\bGSC_INSPECT_RE\b/.test(src));
  // 拿一个假页面跑：只有一个按钮的文字对得上
  const clicked = [];
  const mk = (t, w = 10) => ({ innerText: t, getBoundingClientRect: () => ({ width: w, height: 10 }), getAttribute: () => null, click: () => clicked.push(t) });
  const buttons = [mk("TEST LIVE URL"), mk("REQUEST INDEXING", 0), mk("Request indexing"), mk("Request indexing for all pages on this site and more")];
  global.location = { href: "https://search.google.com/search-console/inspect?resource_id=sc-domain%3Aa.com&id=MHAW2DoyMyxKowWd72skNA" };
  global.document = { body: { innerText: "URL is on Google" }, querySelectorAll: () => buttons };
  assert.deepEqual(R.gscIndexAction("click"), { state: "clicked" });
  assert.deepEqual(clicked, ["Request indexing"], "看不见的、文字不完全一样的都不点");
  global.document = { body: { innerText: "Indexing requested URL was added to a priority crawl queue" }, querySelectorAll: () => [] };
  assert.equal(R.gscIndexAction("check").state, "requested");
  global.document = { body: { innerText: "Quota exceeded Sorry, we couldn't process this request" }, querySelectorAll: () => [] };
  assert.equal(R.gscIndexAction("check").state, "quota");
  global.document = { body: { innerText: "Testing if live URL can be indexed" }, querySelectorAll: () => [] };
  assert.equal(R.gscIndexAction("check").state, "testing");
  global.document = { body: { innerText: "URL is not on Google" }, querySelectorAll: () => [] };
  assert.equal(R.gscIndexAction("click").state, "nobutton");
  // 先搜索再检查（0.15.0）：标签页还停在首页（没跳到检查页）时绝不动手
  global.location = { href: "https://search.google.com/search-console?resource_id=sc-domain%3Aa.com" };
  global.document = { body: { innerText: "URL is on Google" }, querySelectorAll: () => buttons };
  clicked.length = 0;
  assert.equal(R.gscIndexAction("click").state, "wrongpage");
  assert.deepEqual(clicked, []);
  delete global.document; delete global.location;
});
check("网址检查（0.15.0）：只认 GSC 资源首页 + http(s) 网址；请求编入索引走这条路时也只认首页", () => {
  const home = "https://search.google.com/search-console?resource_id=sc-domain%3Aaisong.org";
  assert.equal(R.inspectSearchAllowed(home, " https://aisong.org/pricing/ "), "https://aisong.org/pricing/");
  assert.equal(R.inspectSearchAllowed(home + "&authuser=a%40b.com", "http://aisong.org/"), "http://aisong.org/");
  assert.equal(R.inspectSearchAllowed("https://search.google.com/search-console/?resource_id=x", "https://a.com/"), "https://a.com/");
  for (const [u, t] of [[home, "javascript:alert(1)"], [home, "aisong.org"], [home, "https://user:pw@a.com/"], [home, ""],
    ["https://search.google.com/search-console/index?resource_id=x", "https://a.com/"], ["https://evil.com/search-console?resource_id=x", "https://a.com/"], ["https://search.google.com/search-console", "https://a.com/"]])
    assert.equal(R.inspectSearchAllowed(u, t), "", u + " " + t);
  assert.equal(R.actionAllowed("gsc_request_indexing", home, true), true);
  assert.equal(R.actionAllowed("gsc_request_indexing", "https://search.google.com/search-console/index?resource_id=x", true), false);
  assert.equal(R.actionAllowed("click", home, true), false);
  assert.equal(R.actionAllowed("gsc_request_indexing", home), false, "不走搜索时首页不能点");
});
check("多账号（0.15.1）：浏览器里登了几个 Google 账号时 GSC 地址带 /u/N/（第 2 个账号是 /u/1/）——首页、检查页、点按钮都认", () => {
  const home1 = "https://search.google.com/u/1/search-console?resource_id=sc-domain%3Aaisong.org";
  assert.equal(R.inspectSearchAllowed(home1, "https://aisong.org/a"), "https://aisong.org/a");
  assert.equal(R.inspectSearchAllowed("https://search.google.com/u/0/search-console/?resource_id=x", "https://a.com/"), "https://a.com/");
  assert.equal(R.actionAllowed("gsc_request_indexing", home1, true), true);
  assert.equal(R.actionAllowed("gsc_request_indexing", "https://search.google.com/u/1/search-console/inspect?resource_id=x&id=Ab12"), true);
  for (const u of ["https://search.google.com/u/x/search-console?resource_id=x", "https://search.google.com/u/123/search-console?resource_id=x", "https://search.google.com/u/1/search-console/index?resource_id=x", "https://evil.com/u/1/search-console?resource_id=x"])
    assert.equal(R.inspectSearchAllowed(u, "https://a.com/"), "", u);
  const buttons = [{ innerText: "Request indexing", getBoundingClientRect: () => ({ width: 10, height: 10 }), getAttribute: () => null, click() {} }];
  global.location = { href: "https://search.google.com/u/1/search-console/inspect?resource_id=sc-domain%3Aa.com&id=MHAW2DoyMyxKowWd72skNA" };
  global.document = { body: { innerText: "URL is on Google" }, querySelectorAll: () => buttons };
  assert.deepEqual(R.gscIndexAction("click"), { state: "clicked" }, "/u/1/ 的检查页上照样点");
  global.location = { href: "https://search.google.com/u/1/search-console?resource_id=sc-domain%3Aa.com" };
  assert.equal(R.gscIndexAction("click").state, "wrongpage", "还停在 /u/1/ 首页时不动手");
  delete global.document; delete global.location;
});
check("搜索框那几步的函数能单独序列化进网页执行", () => {
  const src = R.gscInspectSearch.toString();
  assert.ok(!/\bR\.|\bGSC_HOME_RE\b|\bGSC_INSPECT_RE\b|\bnormPageUrl\b/.test(src));
  assert.equal(R.gscInspectSearch.length, 2);
});
check("演示模式只演谷歌搜索和站点出词两种页面", () => {
  for (const u of ["https://www.google.com/search?q=oc+maker&hl=en", "https://www.google.co.uk/search?q=x", "https://seo.web.cafe/sitekw/?d=carrd.co", "https://seo.web.cafe/sitekw/"]) assert.equal(R.showAllowed(u), true, u);
  for (const u of ["https://www.google.com/maps", "https://evil.com/search?q=x", "https://seo.web.cafe/chat/", "http://www.google.com/search?q=x", "https://seo.web.cafe/sitekwx/", ""]) assert.equal(R.showAllowed(u), false, u);
  assert.equal(R.showWaitFor("https://seo.web.cafe/sitekw/?d=a.com"), "#result, #err");
  assert.equal(R.showWaitFor("https://www.google.com/search?q=x"), "");
});
check("演示参数收干净：字幕截断、去控制字符，第几幕 / 停留时长有上下限", () => {
  assert.deepEqual(R.normShow({ caption: "词找站：\n搜 oc maker", title: "词找站", step: 2, total: 6, holdMs: 9000 }), { caption: "词找站： 搜 oc maker", title: "词找站", step: 2, total: 6, holdMs: 9000 });
  const n = R.normShow({ caption: "x".repeat(500), step: 99, holdMs: 999999 });
  assert.equal(n.caption.length, 160); assert.equal(n.step, 1); assert.equal(n.holdMs, 8000);
  assert.equal(R.normShow(null), null);
});
check("字幕 / 高亮 / 滚动的函数能单独序列化进网页执行", () => {
  const src = R.showStage.toString();
  assert.ok(!/\bR\.|\bSHOW_RES\b/.test(src));
  assert.equal(R.showStage.length, 5);
  assert.equal(R.extractPage.length, 4);
});
// GSC「无权访问此资源」页（0.15.2，哥飞 2026-12-04 实拍：插件停在这一页一分多钟，服务器也没认出是「没权限」）
const NOACCESS_ZH = "Google Search Console\n糟糕！您无权访问此资源\n当前登录身份\nsomeone@gmail.com\n资源\nhttps://adventwithfriends.com/\n验证您的所有权";
const NOACCESS_EN = "Google Search Console\nOops! You don’t have access to this resource\nCurrently signed in as\nsomeone@gmail.com\nResource\nhttps://example.com/\nVerify ownership";
const NOACCESS_TW = "Google Search Console\n糟糕！您無權存取這項資源\n目前登入身分\nsomeone@gmail.com\n資源\nhttps://example.com/\n驗證擁有權";
const REPORT = "效果\n总点击次数\n1,234\n总展示次数\n56,789\n平均点击率\n2.2%\n平均排名\n12.3\n热门查询\n" + "keyword example 12 340\n".repeat(150);
const GSC = "https://search.google.com/u/1/search-console/performance/search-analytics?resource_id=sc-domain%3Aadventwithfriends.com";
check("GSC 无权访问页：简体 / 繁体 / 英文都认得，带 /u/N/ 的地址也认", () => {
  for (const t of [NOACCESS_ZH, NOACCESS_EN, NOACCESS_TW]) assert.equal(R.gscNoAccess(GSC, t), true, t.slice(22, 50));
  assert.equal(R.gscNoAccess("https://search.google.com/search-console?resource_id=x", NOACCESS_ZH), true);
  assert.equal(R.gscNoAccess("https://search.google.com/search-console", NOACCESS_EN), true);
});
check("GSC 无权访问页：不是 GSC 的网址、正常的报告页、长页面里偶然一句「没有权限」都不算", () => {
  assert.equal(R.gscNoAccess("https://example.com/search-console/x", NOACCESS_ZH), false);
  assert.equal(R.gscNoAccess("https://search.google.com/search?q=x", NOACCESS_ZH), false);
  assert.equal(R.gscNoAccess(GSC, REPORT), false);
  assert.equal(R.gscNoAccess(GSC, REPORT + "\nYou don't have permission to change this setting"), false);
  assert.equal(R.gscNoAccess(GSC, ""), false);
});
function fakePage(href, bodyText, mainText) {
  const main = mainText == null ? null : { innerText: mainText };
  global.window = { innerWidth: 1200, innerHeight: 800 };
  global.location = { href };
  global.document = {
    title: "Search Console", body: { innerText: bodyText }, documentElement: { outerHTML: "<html></html>", lang: "zh-CN" },
    querySelector: (sel) => (sel === "main, article, [role=main]" ? main : null),
    querySelectorAll: () => [],
  };
}
check("extractPage 认无权访问页和 gscNoAccess 同一个口径（里面抄了一份正则，两边对不上就红）", () => {
  const samples = [[GSC, NOACCESS_ZH], [GSC, NOACCESS_EN], [GSC, NOACCESS_TW], [GSC, REPORT], [GSC, REPORT + "\nYou don't have permission to change this setting"],
    ["https://example.com/a", NOACCESS_ZH], ["https://search.google.com/search-console?resource_id=x", NOACCESS_EN]];
  try {
    for (const [href, body] of samples) {
      fakePage(href, body, body);
      assert.equal(R.extractPage(20000, 0, "", "").noAccess, R.gscNoAccess(href, body), href + " " + body.slice(22, 50));
    }
  } finally { delete global.document; delete global.location; delete global.window; }
});
check("extractPage：那句话不在 <main> 里时交整页的字（服务器和 Agent 要看得到「无权访问」和登录的是谁）", () => {
  try {
    fakePage(GSC, NOACCESS_ZH, "概述\n效果\n网址检查\n" + "导航 ".repeat(80));
    const p = R.extractPage(20000, 0, "", "");
    assert.equal(p.noAccess, true);
    assert.match(p.text, /无权访问此资源/);
    assert.match(p.text, /当前登录身份/);
    // 正常页面照旧只读 <main>
    fakePage(GSC, "导航\n" + REPORT, REPORT);
    const q = R.extractPage(20000, 0, "", "");
    assert.equal(q.noAccess, false);
    assert.ok(!/^导航/.test(q.text));
  } finally { delete global.document; delete global.location; delete global.window; }
});
check("后台：无权访问页连着两次就交回、不点按钮；网址检查找不到搜索框时先看是不是无权访问页", () => {
  const bg = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "background.js"), "utf8");
  assert.match(bg, /j\.noAccessPolls = page && page\.noAccess \?/);
  assert.match(bg, /st\.page\.noAccess && st\.job\.noAccessPolls >= 2/);
  assert.match(bg, /!\(st\.page && \(st\.page\.login \|\| st\.page\.noAccess\)\)\) return runPageAction/);
  assert.match(bg, /searchFail: "noaccess"/);
});
console.log(failed ? "\n" + failed + " 项未通过" : "\n全部通过 ✓");
process.exit(failed ? 1 : 0);
