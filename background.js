// background.js — 插件后台（MV3 service worker）
//
// 两件事：
//   ① 谷歌趋势取数：对话页（经 content/site-bridge.js）说「去取 jev 过去 12 个月」→ 在对话页旁边开一个**后台**标签页
//      打开谷歌趋势 → 那个页面里的 content/trends-hook.js 截下它自己拿到的数据、trends-bridge.js 交回来 →
//      送回对话页、关掉标签页。取不到（要人机验证 / 被限流 / 超时）就把原因送回去，并把标签页切到前台让用户看见。
//      谷歌趋势的网页在后台标签页里会一直不取数（线上实测：切过去看才加载）：网址带上记号让 trends-hook.js 把它
//      「叫醒」；8 秒还没数据就把标签页短暂切到前台，取到后切回原来那个标签页。
//   ② 点插件图标：记下当前网页、打开侧边栏（侧边栏里一键问 Agent「这个站流量怎么起来的」）。
//   ③ 侧边栏自己也能发起取数（单独调试用，不经过 Agent）：走同一条取数路，结果送回侧边栏显示，不进网站缓存。
//   ④ 读 Ahrefs（0.8.0 起）：Agent 要看一个站的外链 / 流量增长趋势时，在你设置的 Ahrefs 地址（官方或镜像站）开这个站的
//      Site Explorer，用你自己登录的账号；content/ahrefs-hook.js 截下页面自己加载的 JSON、ahrefs-bridge.js 认出曲线和指标，
//      连同页面文字交回对话页。要你先在侧边栏「设置」里点一下「允许读 Ahrefs 数据」（Chrome 的站点权限），之后才注册这两个脚本。
//   ⑤ 用浏览器打开网页读回来（0.9.0 起）：网站那边抓不到的网页（跳转太多、403、要登录、要执行 JS、人机验证），
//      在后台开一个标签页，等页面渲染完读标题 / 正文 / 链接 / 表格 / 渲染后的 HTML，读完关掉。每个网站第一次要你点「允许」。
//   ⑥ 远程任务（0.11.0 起）：云端（NewTrend）把取数任务派到 new.web.cafe，这里每分钟去领一张（agentPoll），在你的浏览器里
//      用你登录着的账号做完、把结果交回 new.web.cafe。任务里只写「哪个网站 + 路径」（lib/agent-jobs.js），域名用你在侧边栏
//      「设置」里填的地址（Similarweb 官方或共享账号的镜像站）。三类：page 读网页；capture 截下页面自己请求回来的数据
//      （content/capture-hook.js，可以点「下一页」翻页，最多 20 页）；fetch 在网页里带着登录态请求它自己的接口。一次只做一张。
//      像人一样干活：每页先往下滚着看一会儿再点下一页，看几页歇一会儿，两张任务之间随机隔一两分钟（时长都随机，见 lib/agent-jobs.js HUMAN）。
//      要先在 new.web.cafe 后台「插件任务」点「连接插件」（content/agent-bridge.js 把令牌交过来）。
//      ⚠️ 只给管理员（插件普通用户也在用）：配对时先拿令牌问 new.web.cafe「是不是管理员的」，是才存；之后哪一次回 403
//      （配对的账号不再是管理员）就清掉令牌、不再领任务。没配对的插件不定闹钟、不去 new.web.cafe，侧边栏也不显示这一块。
//
// 看得见在干活：每个取数任务一接单就回「收到」（对话页转给服务器——服务器 20 秒没等到「收到」就不再干等），
// 之后每一步（打开谷歌趋势 / 页面加载完 / 切到前台 / 曲线到了）都报一句进度；同时记进任务日志
// （storage.session.activity，侧边栏「插件正在做的事」照着显示），工具栏图标上的数字是正在跑的任务数。
// 用户在对话页点了停止：对话页发 trends:cancel，这里关掉那个标签页、结束任务。
//
// MV3 的 service worker 随时可能被浏览器回收：进行中的取数任务存在 chrome.storage.session 里，不放内存。
// 超时用 setTimeout，worker 被回收就丢了——对话页那边自己也有 60 秒的超时兜底，不会干等。
importScripts("lib/trends-parse.js", "lib/ahrefs-parse.js", "lib/page-read.js", "lib/agent-jobs.js", "lib/similarweb-nodes.js", "lib/ahrefs-backlink-job.js", "lib/backlink-browser-job.js");
var P = self.GefeiTrendsParse;
var A = self.GefeiAhrefsParse;
var R = self.GefeiPageRead;
var G = self.GefeiAgentJobs;
var AB = self.GefeiAhrefsBacklinkJob;
var BB = self.BacklinkBrowserJob;
function legacyOriginAccess(origins) {
  return BB.legacyAccess(chrome, origins);
}

var SITE_ORIGIN = "https://seo.web.cafe";
var JOB_TIMEOUT_MS = 45000;     // 页面那边 60 秒放弃，这里先放弃、把原因说清楚
var RELATED_GRACE_MS = 2500;    // 曲线到了之后再等一会儿相关查询；等不到就只交曲线
var FOREGROUND_AFTER_MS = 8000; // 后台这么久还没等到曲线，就把标签页切到前台让它加载
var INITIAL_CAPTURE_RELOAD_MS = 30000; // 给报表接口留出加载时间；仅零数据时允许一次恢复
var AWAKE_MARK = "#gefei-seo-agent"; // 只有带这个记号的标签页，awake.js 才会让它在后台也照常加载
var AHREFS_QUIET_MS = 4000;     // Ahrefs 页面拿到曲线和文字之后，再这么久没有新数据就算加载完了
var PAGE_POLL_MS = 1500;        // 打开的网页加载完之后，每隔这么久读一次，正文长度两次一样就算渲染完了
var PAGE_MAX_MS = 25000;        // 加载完之后最多再等这么久（人机验证页一般几秒内自己跳过去）
var ACTION_POLL_MS = 3000;      // 点了「请求编入索引」之后，每隔这么久看一次结果
var ACTION_WAIT_MS = 150000;    // 点完最多等这么久（GSC 先测一遍实际网址，常要一两分钟）
var ACTION_TIMEOUT_MS = 210000; // 带动作的任务整体上限：加载 + 读 + 点 + 等结果
var SHOW_MAX_MS = 60000;        // 演示模式：加载完最多等这么久（站点出词要等查询结果出来）
var SHOW_TIMEOUT_MS = 120000;   // 演示模式整体上限：加载 + 等结果 + 演一会儿
// 网址检查先在 GSC 首页搜索框里输入网址（0.15.0 起，见 lib/page-read.js gscInspectSearch）：
// 填完 1 秒回车；5 秒还没跳就点下拉第一项；9 秒点旁边的搜索按钮；13 秒再回车一次；25 秒还没跳到检查页就算失败，把页面结构带回去
var INSPECT_BOX_WAIT_MS = 20000; // 首页加载完之后最多等这么久找搜索框
var INSPECT_STEPS = [[1000, "enter"], [5000, "option"], [9000, "button"], [13000, "enter"]];
var INSPECT_GIVEUP_MS = 25000;
var INSPECT_TIMEOUT_MS = 100000; // 只读不点的网址检查整体上限：首页 + 搜索 + 结果页

// ---------- 任务表（storage.session），所有改动串行，免得曲线和相关查询同时到时互相覆盖 ----------
var queue = Promise.resolve();
function serial(fn) {
  var p = queue.then(fn, fn);
  queue = p.catch(function () {});
  return p;
}
function loadJobs() { return chrome.storage.session.get("jobs").then(function (r) { return r.jobs || {}; }); }
function saveJobs(jobs) { return chrome.storage.session.set({ jobs: jobs }); }

// ---------- 任务日志 + 图标数字：侧边栏「插件正在做的事」照着它显示 ----------
var ACTIVITY_MAX = 20;
var RANGE_LABEL = { "now 7-d": "过去 7 天", "today 1-m": "过去 30 天", "today 3-m": "过去 90 天", "today 12-m": "过去 12 个月", "today 5-y": "过去 5 年" };
function logActivity(requestId, patch) {
  return serial(function () {
    return chrome.storage.session.get("activity").then(function (r) {
      var list = r.activity || [];
      var i = list.findIndex(function (a) { return a.id === requestId; });
      if (i < 0) { list.unshift(Object.assign({ id: requestId, startedAt: Date.now() }, patch)); }
      else list[i] = Object.assign({}, list[i], patch, { updatedAt: Date.now() });
      list = list.slice(0, ACTIVITY_MAX);
      var running = list.filter(function (a) { return !a.endedAt; }).length;
      chrome.action.setBadgeText({ text: running ? String(running) : "" }).catch(function () {});
      return chrome.storage.session.set({ activity: list });
    });
  });
}
chrome.action.setBadgeBackgroundColor({ color: "#c9831f" }).catch(function () {});
// 后台被浏览器回收过：还挂着「进行中」的老任务其实已经没人管了（计时器随 worker 一起没了），如实收尾
serial(function () {
  return chrome.storage.session.get(["activity", "jobs"]).then(function (r) {
    var jobs = r.jobs || {}, live = {};
    Object.keys(jobs).forEach(function (k) { live[jobs[k].requestId] = true; });
    var list = (r.activity || []).map(function (a) {
      return a.endedAt || live[a.id] ? a : Object.assign({}, a, { endedAt: Date.now(), ok: false, error: "插件后台重启过，这个任务没做完" });
    });
    var running = list.filter(function (a) { return !a.endedAt; }).length;
    chrome.action.setBadgeText({ text: running ? String(running) : "" }).catch(function () {});
    return chrome.storage.session.set({ activity: list });
  });
});

/** 报一步进度：发给发起方（对话页标签页 / 侧边栏），并记进任务日志 */
function notify(job, stage, text) {
  var m = { type: "trends:progress", requestId: job.requestId, stage: stage, text: text };
  if (job.toAgent) agentReport(job.requestId, { stage: "progress", note: text });
  else if (job.toPanel) chrome.runtime.sendMessage(m).catch(function () {});
  else if (job.originTabId != null) chrome.tabs.sendMessage(job.originTabId, m).catch(function () {});
  logActivity(job.requestId, { stage: stage, text: text });
}

/** from：{ tab }（seo.web.cafe 对话页，结果送回那个标签页）或 { panel, tab?, windowId? }（插件侧边栏，结果广播给插件页面） */
function startJob(msg, from) {
  if (msg.kind === "ahrefs") return startAhrefsJob(msg, from);
  if (msg.kind === "page") return startPageJob(msg, from);
  if (msg.kind === "capture" || msg.kind === "fetch") return startRemoteJob(msg, from);
  if (from.agent) return Promise.reject(new Error("远程任务不取谷歌趋势"));
  return serial(function () {
    if (!/^[a-f0-9]{32}$/.test(String(msg.requestId || ""))) throw new Error("取数单号不对");
    var url = P.buildTrendsUrl({ keyword: msg.keyword, geo: msg.geo, date: msg.date });
    return loadJobs().then(function (jobs) {
      // 同一张单已经在取了（对话页刷新后，服务器把还没确认接单的单子又交给了新页面）：不再开第二个标签页
      var dup = Object.keys(jobs).some(function (k) { return jobs[k].requestId === msg.requestId; });
      return dup ? null : openJob(msg, from, url, {
        fields: { keyword: P.normKeywords(msg.keyword), points: null, top: null, rising: null, timelineAt: null, relatedAt: null }, // 对比几个词时是「词1,词2」，和曲线接口里读出来的写法一致
        label: { keyword: String(msg.keyword || "").trim(), range: RANGE_LABEL[msg.date] || "", geo: msg.geo || "" },
        opened: "已打开谷歌趋势，等页面加载…",
      });
    });
  });
}

/** 读 Ahrefs：在你设置的 Ahrefs 地址开这个站的 Site Explorer。
 *  还没允许读这个地址：不马上说失败，而是在旁边打开「允许读 Ahrefs 数据」页面等你点（见 waitForAllow），点了接着读 */
function startAhrefsJob(msg, from) {
  if (!/^[a-f0-9]{32}$/.test(String(msg.requestId || ""))) return Promise.reject(new Error("取数单号不对"));
  var target = A.normTarget(msg.target);
  if (!target) return Promise.reject(new Error("要看的网站不像域名：" + String(msg.target || "").slice(0, 60)));
  return ahrefsBase().then(function (base) {
    return legacyOriginAccess([base + "/*"]).then(function (ok) {
      if (!ok) return waitForAllow(msg, from, base, target);
      return ensureAhrefsScripts().then(function () { return openAhrefsJob(msg, from, base, target); });
    });
  });
}
function openAhrefsJob(msg, from, base, target) {
  var host = base.replace(/^https:\/\//, "");
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var dup = Object.keys(jobs).some(function (k) { return jobs[k].requestId === msg.requestId; });
      return dup ? null : openJob(msg, from, A.siteExplorerUrl(base, target), {
        fields: { kind: "ahrefs", target: target, home: base + "/", series: [], metrics: {}, text: "", title: "", lastAt: null, firstDataAt: null },
        label: { keyword: target, range: "Ahrefs · " + host, geo: "" },
        opened: "已在 " + host + " 打开 " + target + " 的 Site Explorer，等页面加载…",
        onTimeout: function (tabId) { finishAhrefs(tabId, true); },
      });
    });
  });
}

// ---------- 还没允许读 Ahrefs：在对话页旁边打开「允许」页面，等你点（最多 2 分钟） ----------
// Chrome 的权限弹窗只能由用户在插件自己的页面里点出来（后台、内容脚本都弹不了）。以前这里直接说「没允许」，
// 对话里的 Agent 就转头拿别的数据凑了一篇；现在停下来等你：点了「允许」接着读，点「不允许」/ 关掉页面 / 2 分钟没点才算没读成。
// 等待中的单子记在 storage.session.allows（按「允许」页面的标签页号），后台被回收了也接得上
var ALLOW_WAIT_MS = 120000;
var ALLOW_URL = chrome.runtime.getURL("allow/allow.html");
function loadAllows() { return chrome.storage.session.get("allows").then(function (r) { return r.allows || {}; }); }
function saveAllows(a) { return chrome.storage.session.set({ allows: a }); }
/** 给发起方（对话页标签页 / 侧边栏）发一条消息 */
function tellFrom(from, m) {
  if (from.agent) {
    if (m.type === "trends:result") agentDone(m.requestId, { ok: !!m.ok, data: m.data || null, error: m.error || "" });
    else agentReport(m.requestId, { stage: "progress", note: m.text || "" });
    return;
  }
  if (from.panel) chrome.runtime.sendMessage(m).catch(function () {});
  else if (from.tabId != null) chrome.tabs.sendMessage(from.tabId, m).catch(function () {});
}
function waitForAllow(msg, from, base, target, kind) {
  var host = base.replace(/^https:\/\//, "");
  var who = { panel: !!from.panel, agent: !!from.agent, tabId: from.tab ? from.tab.id : null, windowId: from.tab ? from.tab.windowId : (Number.isInteger(msg.windowId) ? msg.windowId : null) };
  return serial(function () {
    return loadAllows().then(function (allows) {
      // 同一张单已经在等（对话页刷新后又转来一次）：不再开第二个页面
      if (Object.keys(allows).some(function (k) { return allows[k].msg.requestId === msg.requestId; })) return null;
      var opts = { url: ALLOW_URL + "?kind=" + (kind === "page" ? "page" : "ahrefs") + "&origin=" + encodeURIComponent(base) + "&target=" + encodeURIComponent(target), active: true };
      if (who.windowId != null) opts.windowId = who.windowId;
      if (from.tab) opts.index = from.tab.index + 1;
      return chrome.tabs.create(opts).then(function (tab) {
        allows[tab.id] = { msg: msg, from: who, base: base, target: target, at: Date.now() };
        return saveAllows(allows).then(function () { return tab; });
      });
    });
  }).then(function (tab) {
    if (!tab) return;
    var text = "还没允许插件读 " + host + "：已在旁边打开「允许」页面，点了就接着读（等你 2 分钟）";
    tellFrom(who, { type: "trends:progress", requestId: msg.requestId, stage: "allow", text: text });
    logActivity(msg.requestId, { keyword: kind === "page" ? host : target, range: kind === "page" ? "打开网页" : "Ahrefs · " + host, geo: "", from: fromLabel(who), stage: "allow", text: "等你允许读 " + host + "…" });
    setTimeout(function () { endAllow(tab.id, false, "2 分钟内没点「允许」"); }, ALLOW_WAIT_MS);
  });
}
/** 等待结束：允许了就回到对话页、接着去 Ahrefs 读；没允许就把原因交回去（对话里的 Agent 会停下来说明） */
function endAllow(allowTabId, granted, why) {
  return serial(function () {
    return loadAllows().then(function (allows) {
      var a = allows[allowTabId];
      if (!a) return null;
      delete allows[allowTabId];
      return saveAllows(allows).then(function () { return a; });
    });
  }).then(function (a) {
    if (!a) return;
    chrome.tabs.remove(allowTabId).catch(function () {});
    var host = a.base.replace(/^https:\/\//, "");
    var originTab = a.from.tabId != null ? chrome.tabs.get(a.from.tabId).catch(function () { return null; }) : Promise.resolve(null);
    return originTab.then(function (tab) {
      if (!a.from.panel && !a.from.agent && !tab) return; // 对话页已经关了：没人收
      var from = a.from.agent ? { agent: true } : a.from.panel ? { panel: true, tab: null } : { tab: tab };
      var fail = function (error) {
        tellFrom(a.from, { type: "trends:result", requestId: a.msg.requestId, ok: false, data: null, error: error });
        logActivity(a.msg.requestId, { endedAt: Date.now(), ok: false, error: error, stage: "failed", text: "" });
      };
      if (!granted) return fail("没允许插件读 " + host + " 的页面（" + why + "），这次没读" + (a.msg.kind === "page" ? "这个网页" : " Ahrefs"));
      if (tab) chrome.tabs.update(tab.id, { active: true }).catch(function () {}); // 回到对话页，看着它接着读
      return startJob(a.msg, from).catch(function (e) { fail(String((e && e.message) || e)); });
    });
  });
}
/** 权限加上了（在「允许」页面点的，或者在侧边栏「设置」里点的）：所有在等这个地址的单子接着读 */
function onAllowGranted() {
  return loadAllows().then(function (allows) {
    Object.keys(allows).forEach(function (k) {
      legacyOriginAccess([allows[k].base + "/*"]).then(function (ok) { if (ok) endAllow(Number(k), true); }, function () {});
    });
  });
}

/** 开取数标签页、记进任务表（在 startJob 的串行队列里调用）。spec：fields（这类任务自己的字段）、label（任务日志里怎么写）、
 *  opened（开好之后报的第一句）、onTimeout（到点还没交：默认当失败） */
function openJob(msg, from, url, spec) {
    if (spec.checkCancelled) spec.checkCancelled();
    var winId = from.tab ? from.tab.windowId : (Number.isInteger(msg.windowId) ? msg.windowId : undefined);
    // 记号只给谷歌趋势 / Ahrefs：随便一个网页加上 #记号，靠 # 分页面的单页应用会被带错页
    var opts = { url: url + (spec.noMark ? "" : AWAKE_MARK), active: !!(spec.active || (from.panel && msg.foreground)) }; // 侧边栏可选「前台打开」，排查慢的时候对照用；演示模式一律前台
    if (winId !== undefined) opts.windowId = winId;
    if (from.tab) opts.index = from.tab.index + 1;
    // 取完要切回哪个标签页：对话页发起的切回对话页；侧边栏发起的切回发起时正看着的那个
    var back = spec.preparedReturnTabId != null ? Promise.resolve(spec.preparedReturnTabId)
      : from.tab && !from.panel ? Promise.resolve(from.tab.id)
      : chrome.tabs.query(winId !== undefined ? { active: true, windowId: winId } : { active: true, lastFocusedWindow: true })
        .then(function (t) { return t && t[0] ? t[0].id : null; }, function () { return null; });
    return back.then(function (returnTabId) {
      if (spec.checkCancelled) spec.checkCancelled();
      return (spec.preparedTabId ? chrome.tabs.get(spec.preparedTabId) : chrome.tabs.create(opts)).then(function (tab) {
        var registered = false;
        return loadJobs().then(function (jobs) {
          if (spec.checkCancelled) spec.checkCancelled();
          jobs[tab.id] = Object.assign({
            requestId: msg.requestId, url: url, returnTabId: returnTabId,
            sourceNode: spec.preparedNode || null,
            preparationReloads: spec.preparationReloads || 0,
            originTabId: from.panel || from.agent ? null : from.tab.id, toPanel: !!from.panel, toAgent: !!from.agent,
            keepTab: !!(from.panel && msg.keepTab), // 调试用：取完不关，方便对照网页核对
            startedAt: Date.now(), loadedAt: null, foregroundAt: spec.preparedForegroundAt || opts.active ? Date.now() : null,
          }, spec.fields);
          return saveJobs(jobs).then(function () {
            registered = true;
            // The stuck-task grace covers the report timeout, starting after
            // node preparation. Keep a long busy-node fallback from consuming it.
            if (!from.agent || !spec.preparedTabId) return;
            return chrome.storage.session.get("agentRunning").then(function (r) {
              if (r.agentRunning && r.agentRunning.id === msg.requestId) {
                return chrome.storage.session.set({ agentRunning: Object.assign({}, r.agentRunning, { at: jobs[tab.id].startedAt }) });
              }
            });
          });
        }).then(function () {
          if (spec.checkCancelled) spec.checkCancelled();
          if (spec.preparedTabId) (spec.fields.kind === "capture"
            ? chrome.tabs.sendMessage(tab.id, { type: "capture:arm" }).then(function (r) {
              if (!r || !r.ok) throw new Error("capture not armed");
            }) : Promise.resolve()).then(function () {
            if (spec.checkCancelled) spec.checkCancelled();
            return chrome.tabs.update(tab.id, spec.active ? { url: opts.url, active: true } : { url: opts.url });
          }).catch(function () { finish(tab.id, { ok: false, error: "无法打开已选节点的报告。" }); });
          logActivity(msg.requestId, Object.assign({ from: fromLabel(from), stage: "opened", text: spec.opened }, spec.label));
          if (!spec.noForeground) setTimeout(function () { toForeground(tab.id); }, FOREGROUND_AFTER_MS);
          if (spec.fields.kind === "capture" && spec.fields.origin === self.GefeiSimilarwebNodes.BASE) scheduleCaptureCheck(tab.id, INITIAL_CAPTURE_RELOAD_MS);
          setTimeout(function () {
            if (spec.onTimeout) return spec.onTimeout(tab.id);
            finish(tab.id, { ok: false, error: (JOB_TIMEOUT_MS / 1000) + " 秒内没取到数据（谷歌趋势页面可能没加载完，或要求人机验证）——已把那个标签页切到前台，看一眼就知道" }, true);
          }, spec.timeoutMs || JOB_TIMEOUT_MS);
        }).catch(function (error) {
          // Once persisted, only registry finalization reports the result.
          // Throwing here would also report via agentPoll's startup catch.
          if (registered && spec.checkCancelled) {
            finish(tab.id, { ok: false, error: String(error && error.message || error) }, false, true);
            return;
          }
          if (spec.checkCancelled) chrome.tabs.remove(tab.id).catch(function () {});
          throw error;
        });
      });
    });
}

function fromLabel(from) { return from.agent ? "云端任务" : from.panel ? "侧边栏" : "对话页"; }
function hasData(job) {
  if (job.kind === "ahrefs") return !!(job.series && job.series.length);
  if (job.kind === "capture") return !!(job.items && job.items.length);
  if (job.kind === "fetch") return true;
  if (job.kind === "page") return !!(job.page && job.page.textChars > 200);
  return !!job.points;
}
/** 后台叫不醒的兜底：还没等到曲线，就把标签页切到前台（看得见的页面谷歌才加载），取到后在 finish 里切回去 */
function toForeground(tabId) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || hasData(job) || job.foregroundAt) return null;
      job.foregroundAt = Date.now();
      return saveJobs(jobs).then(function () { return job; });
    });
  }).then(function (job) {
    if (!job) return;
    chrome.tabs.update(tabId, { active: true }).catch(function () {});
    notify(job, "foreground", "后台 " + (FOREGROUND_AFTER_MS / 1000) + " 秒没动静，已切到前台让它加载，取到后自动切回");
  });
}

/** 结束一个任务：远程接单任务无论成败都关页；交互任务失败时可留在前台供用户检查。 */
function finish(tabId, result, reveal, cancelled) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job) return;
      // 收尾期间可能又收到超限的一页；在串行删除任务之前以最新存储状态判失败。
      if (job.kind === "capture" && job.captureError) result = { ok: false, error: job.captureError };
      if (job.kind === "capture" && !result.ok) {
        var seconds = Math.max(0, Math.round((Date.now() - job.startedAt) / 1000));
        var summary = " [采集摘要：有效响应 " + (job.items || []).length + " 份";
        if (Number.isFinite(seconds)) summary += "，耗时 " + seconds + " 秒";
        if (/^[1-9][0-9]?$/.test(String(job.sourceNode || ""))) summary += "，节点 " + job.sourceNode;
        summary += "，初始重载 " + (job.initialLoadReloads === 1 ? 1 : 0) + " 次]";
        result = Object.assign({}, result, { error: String(result.error || "采集失败，未提供原因").slice(0, 500 - summary.length) + summary });
      }
      delete jobs[tabId];
      return saveJobs(jobs).then(function () {
        var at = function (x) { return x ? x - job.startedAt : null; };
        var msg = { type: "trends:result", requestId: job.requestId, ok: !!result.ok, data: result.data || null, error: result.error || "",
          // 给侧边栏调试看的：打开的网址、总耗时和分段（页面加载完 / 曲线到 / 相关查询到 / 切到前台），相关查询到没到
          // （对话页那边用不上，传过去也不碍事）
          debug: job.kind === "capture" || job.kind === "fetch" ? { url: job.url, ms: Date.now() - job.startedAt, loadMs: at(job.loadedAt), foregroundMs: at(job.foregroundAt) }
            : job.kind === "page" ? { url: job.url, ms: Date.now() - job.startedAt, loadMs: at(job.loadedAt), foregroundMs: at(job.foregroundAt), polls: job.polls || 0 }
            : job.kind === "ahrefs" ? { url: job.url, ms: Date.now() - job.startedAt, loadMs: at(job.loadedAt), dataMs: at(job.firstDataAt), foregroundMs: at(job.foregroundAt) }
            : { url: job.url, ms: Date.now() - job.startedAt, related: job.rising !== null,
              loadMs: at(job.loadedAt), timelineMs: at(job.timelineAt), relatedMs: at(job.relatedAt), foregroundMs: at(job.foregroundAt) } };
        if (job.toAgent) agentDone(job.requestId, { ok: msg.ok, data: msg.data, error: msg.error });
        else if (job.toPanel) chrome.runtime.sendMessage(msg).catch(function () {}); // 侧边栏关了就没人收，无所谓
        else chrome.tabs.sendMessage(job.originTabId, msg).catch(function () {});
        logActivity(job.requestId, { endedAt: Date.now(), ok: !!result.ok, error: result.error || "", stage: result.ok ? "done" : "failed",
          text: !result.ok ? "" : job.kind === "capture" ? (result.data && result.data.rows ? "整理出 " + result.data.rows.length + " 行" : "截到了 " + ((result.data && result.data.items) || []).length + " 段数据") + (job.pagesDone ? "（翻了 " + job.pagesDone + " 页）" : "")
            : job.kind === "fetch" ? "请求完了（" + ((result.data && result.data.results) || []).length + " 个接口）" : job.kind === "page" ? "读到了（正文 " + ((result.data && result.data.textChars) || 0) + " 字）" : job.kind === "ahrefs" ? "读到了（" + ((result.data && result.data.series) || []).length + " 条曲线、" + Object.keys((result.data && result.data.metrics) || {}).length + " 个指标）"
            : "取到了（" + ((result.data && result.data.points) || []).length + " 个点）" });
        if (result.ok && job.keepTab) chrome.tabs.update(tabId, { active: true }).catch(function () {});
        else if (result.ok || cancelled || job.toAgent) {
          // 被切到过前台的：先切回原来那个标签页，再关（直接关的话浏览器会跳到旁边随便一个标签页）
          var back = job.foregroundAt && job.returnTabId ? chrome.tabs.update(job.returnTabId, { active: true }).catch(function () {}) : Promise.resolve();
          return back.then(function () { return chrome.tabs.remove(tabId).catch(function () {}); });
        }
        else if (reveal) chrome.tabs.update(tabId, { active: true }).catch(function () {});
      });
    });
  });
}

function okResult(job) {
  var data = { keyword: job.keyword, points: job.points, top: job.top || [], rising: job.rising || [] };
  if (isCompare(job)) data.keywords = job.keyword.split(",");
  return { ok: true, data: data };
}
// 对比几个词：谷歌给每个词单独出一份相关查询，这里不取（要看相关查询就单独查那个词），曲线一到就交
function isCompare(job) { return String(job.keyword || "").indexOf(",") >= 0; }

function onCaptured(tabId, msg) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job) return null; // 不是插件开的标签页（用户自己在逛谷歌趋势）：什么都不做
      if (msg.kind === "error") return { done: { ok: false, error: msg.error }, reveal: true };
      if (msg.keyword && job.keyword && msg.keyword !== job.keyword) return null; // 页面上换了别的词，不收
      if (msg.kind === "timeline" && !job.points && Array.isArray(msg.points) && msg.points.length) {
        job.points = msg.points;
        job.timelineAt = Date.now();
        return saveJobs(jobs).then(function () { return job.rising || isCompare(job) ? { done: okResult(job) } : { grace: true, job: job }; });
      }
      if (msg.kind === "related" && !job.rising) {
        job.top = msg.top || [];
        job.rising = msg.rising || [];
        job.relatedAt = Date.now();
        return saveJobs(jobs).then(function () { return job.points ? { done: okResult(job) } : null; });
      }
      return null;
    });
  }).then(function (next) {
    if (!next) return;
    if (next.done) return finish(tabId, next.done, next.reveal);
    if (next.grace) {
      notify(next.job, "timeline", "曲线到了，再等一下相关查询…");
      setTimeout(function () {
        loadJobs().then(function (jobs) { var j = jobs[tabId]; if (j && j.points) finish(tabId, okResult(j)); });
      }, RELATED_GRACE_MS);
    }
  });
}

// ---------- 用浏览器打开网页读回来 ----------
/** 网页：网址不对 / 是本机或局域网就不开；这个网站还没允许读，就在旁边打开「允许」页面等你点 */
function startPageJob(msg, from) {
  if (!/^[a-f0-9]{32}$/.test(String(msg.requestId || ""))) return Promise.reject(new Error("取数单号不对"));
  var url = R.normPageUrl(msg.url);
  if (!url) return Promise.reject(new Error("这个网址插件不开（只开 http / https 的公网网址，本机和局域网的不开）：" + String(msg.url || "").slice(0, 80)));
  var origin = new URL(url).origin;
  // 动作（0.13.0 起，只有「GSC 请求编入索引」一种）：只接对话页发来的，动作和网址都要在白名单里
  var action = msg.action ? String(msg.action) : "";
  // 网址检查（0.15.0 起）：打开的是资源首页，inspect = 要检查的网址，插件在顶部搜索框里输入它、等跳到检查页再读（只接对话页发来的）
  var inspect = msg.inspect ? R.inspectSearchAllowed(url, msg.inspect) : "";
  if (msg.inspect && (from.agent || from.panel || !inspect)) return Promise.reject(new Error("插件不做这个网址检查：" + String(msg.inspect).slice(0, 80)));
  if (action && (from.agent || from.panel || !R.actionAllowed(action, url, !!inspect))) return Promise.reject(new Error("插件不做这个动作：" + action.slice(0, 40)));
  // 演示模式（0.14.0 起）：只接对话页发来的、只演谷歌搜索和站点出词；同一个演示标签页一直用、放在前台、读完不关
  var show = msg.show ? R.normShow(msg.show) : null;
  if (show && (from.agent || from.panel || !R.showAllowed(url))) return Promise.reject(new Error("插件只演示谷歌搜索和 seo.web.cafe/sitekw 两种页面"));
  return legacyOriginAccess([origin + "/*"]).then(function (ok) {
    if (!ok) return waitForAllow(msg, from, origin, url, "page");
    var host = new URL(url).host;
    return serial(function () {
      return loadJobs().then(function (jobs) {
        var dup = Object.keys(jobs).some(function (k) { return jobs[k].requestId === msg.requestId; });
        if (dup) return null;
        return (show ? demoTab(jobs) : Promise.resolve(null)).then(function (reuseTabId) {
          return openJob(msg, from, url, {
            noMark: true,
            // minMs：加载完之后至少再等这么久才算读完（GSC 这类一块一块填数据的报告页用，最多 15 秒）
            fields: { kind: "page", origin: origin, page: null, polls: 0, lastLen: -1, minMs: Math.max(0, Math.min(15000, Number(msg.minMs) || 0)), around: from.agent ? String(msg.around || "").slice(0, 100) : "",
              action: action, actionResult: null, actionAt: 0,
              inspect: inspect, inspected: false, typedAt: 0, steps: [], searchFail: "", searchDiag: null,
              show: show, shown: false, waitFor: show ? R.showWaitFor(url) : "", keepTab: !!show, maxMs: show ? SHOW_MAX_MS : 0 },
            active: !!show, noForeground: !!show, preparedTabId: reuseTabId || undefined,
            label: { keyword: inspect ? new URL(inspect).host : host, range: action ? "请求编入索引" : inspect ? "网址检查" : show ? "演示" : "打开网页", geo: "" },
            opened: show ? "演示：已在前台打开 " + host + "…" : "已在后台打开 " + host + "，等页面加载…",
            timeoutMs: action ? ACTION_TIMEOUT_MS + (inspect ? 20000 : 0) : inspect ? INSPECT_TIMEOUT_MS : show ? SHOW_TIMEOUT_MS : undefined,
            onTimeout: function (tabId) { finishPage(tabId, true); },
          }).then(function (r) { if (show) rememberDemoTab(url); return r; });
        });
      });
    });
  });
}
/** 读一次页面（在网页里执行 extractPage）；正文长度连着两次一样、而且不是人机验证页，就算渲染完了 */
function schedulePagePoll(tabId) {
  setTimeout(function () {
    loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || job.kind !== "page") return;
      if (job.inspect && !job.inspected) return inspectSearchPoll(tabId, job);
      chrome.scripting.executeScript({ target: { tabId: tabId }, func: R.extractPage, args: [R.MAX_TEXT, R.MAX_HTML, job.around || "", job.waitFor || ""] }).then(function (res) {
        var page = res && res[0] && res[0].result;
        return serial(function () {
          return loadJobs().then(function (jobs2) {
            var j = jobs2[tabId];
            if (!j) return null;
            j.polls = (j.polls || 0) + 1;
            var settled = Date.now() >= (j.loadedAt || j.startedAt) + (j.minMs || 0);
            var stable = page && page.textChars > 0 && page.textChars === j.lastLen && !page.challenge && !page.busy && settled;
            j.lastLen = page ? page.textChars : -1;
            j.page = page || j.page;
            return saveJobs(jobs2).then(function () { return { job: j, stable: stable, page: page }; });
          });
        });
      }, function (e) {
        // 读不了：多半是页面跳到了别的网站（登录页、换了域名），插件没有那个网站的权限
        finish(tabId, { ok: false, error: "页面跳到了插件没被允许读的网址（多半要登录，或换了域名）：" + String((e && e.message) || e).slice(0, 120) }, true);
        return null;
      }).then(function (st) {
        if (!st) return;
        var waited = Date.now() - (st.job.loadedAt || st.job.startedAt);
        // 演示模式：读完了先演一会儿（字幕 + 高亮 + 慢慢滚），再交回去
        if (st.job.show && !st.job.shown && (st.stable || waited >= (st.job.maxMs || PAGE_MAX_MS))) return runShow(tabId);
        // 要做动作的：页面读完了再动手（没登录就不动手，直接交回去让对话页说「要先登录」）
        if (st.job.action && (st.stable || waited >= PAGE_MAX_MS) && !(st.page && st.page.login)) return runPageAction(tabId);
        if (st.stable || (st.page && (st.page.login || st.page.canvas) && st.job.polls >= 2) || waited >= (st.job.maxMs || PAGE_MAX_MS)) return finishPage(tabId, false);
        if (st.job.polls === 1) notify(st.job, "reading", "读到页面了，等它渲染完…");
        schedulePagePoll(tabId);
      });
    });
  }, PAGE_POLL_MS);
}
// ---------- 网址检查：在 GSC 首页搜索框里输入网址，等跳到检查页（0.15.0 起） ----------
/** 每 1.5 秒走一步：先找搜索框填网址，再按时间表回车 / 点下拉 / 点搜索按钮，一边看跳没跳到检查页。
 *  跳到了就当这是新打开的页面（重新计时、重新等报告加载完），之后照常读、照常点「请求编入索引」 */
function inspectSearchPoll(tabId, job) {
  var exec = function (step) {
    return chrome.scripting.executeScript({ target: { tabId: tabId }, func: R.gscInspectSearch, args: [job.inspect, step] })
      .then(function (res) { return (res && res[0] && res[0].result) || { state: "waiting" }; }, function () { return { state: "noscript" }; });
  };
  var patch = function (p) {
    return serial(function () {
      return loadJobs().then(function (jobs) {
        var j = jobs[tabId]; if (!j) return null;
        Object.assign(j, p);
        return saveJobs(jobs).then(function () { return j; });
      });
    });
  };
  // 失败：把页面结构带回去（去掉了网址和域名），交给对话页说清楚、服务器记下来
  // 页面本身也读一遍交回去：没权限 / 没登录的首页也没有搜索框，服务器要靠页面上的字分清是哪种
  var fail = function (why) {
    return exec("diag").then(function (r) {
      return chrome.scripting.executeScript({ target: { tabId: tabId }, func: R.extractPage, args: [R.MAX_TEXT, 0, "", ""] })
        .then(function (res) { return res && res[0] && res[0].result; }, function () { return null; })
        .then(function (page) {
          return patch({ searchFail: why, searchDiag: r.diag || null, page: page || { finalUrl: String(r.href || job.url).slice(0, 2000), title: "", text: "", textChars: 0, headings: [], links: [], tables: [], html: "", htmlChars: 0, login: false, challenge: false, canvas: false, busy: false } });
        });
    }).then(function () { return finishPage(tabId, false); });
  };
  var since = Date.now() - (job.loadedAt || job.startedAt);
  if (!job.typedAt) {
    return exec("type").then(function (r) {
      if (r.state === "inspect") return patch({ inspected: true, loadedAt: Date.now(), polls: 0, lastLen: -1, page: null }).then(function () { schedulePagePoll(tabId); });
      if (r.state === "typed") {
        notify(job, "reading", "在 GSC 顶部搜索框里输入要检查的网址…");
        return patch({ typedAt: Date.now(), steps: ["type"] }).then(function () { schedulePagePoll(tabId); });
      }
      if (since >= INSPECT_BOX_WAIT_MS) return fail("nobox"); // 页面上找不到「检查…中的任何网址」那个搜索框
      schedulePagePoll(tabId);
    });
  }
  return exec("check").then(function (r) {
    if (r.state === "inspect") {
      notify(job, "reading", "GSC 打开了这个网址的检查页，等结果出来…");
      return patch({ inspected: true, loadedAt: Date.now(), polls: 0, lastLen: -1, page: null }).then(function () { schedulePagePoll(tabId); });
    }
    var waited = Date.now() - job.typedAt;
    if (waited >= INSPECT_GIVEUP_MS) return fail("stuck"); // 填了、回车了、点了，还是没跳到检查页
    var done = job.steps || [];
    // 每一步只做一次（记成「enter@0:entered」这样，带上结果，失败时一起带回去）
    var tried = function (key) { return done.some(function (x) { return x.indexOf(key + ":") === 0; }); };
    var i = -1;
    INSPECT_STEPS.some(function (st, k) { if (waited >= st[0] && !tried(st[1] + "@" + k)) { i = k; return true; } return false; });
    if (i < 0) { schedulePagePoll(tabId); return; }
    var step = INSPECT_STEPS[i][1];
    return exec(step).then(function (r2) {
      return patch({ steps: done.concat([step + "@" + i + ":" + String(r2.state || "")]) });
    }).then(function () { schedulePagePoll(tabId); });
  });
}

// ---------- 演示模式（0.14.0 起） ----------
/** 演示用的那个标签页：上一步开的还在、而且没有任务在用，就接着用它（一部电影一个窗口）；否则新开 */
function demoTab(jobs) {
  return chrome.storage.session.get("demoTabId").then(function (r) {
    var id = r && r.demoTabId;
    if (!Number.isInteger(id) || jobs[id]) return null;
    return chrome.tabs.get(id).then(function (t) { return t && !t.discarded ? t.id : null; }, function () { return null; });
  }, function () { return null; });
}
/** 记下演示标签页（按网址找刚开的那个任务） */
function rememberDemoTab(url) {
  return loadJobs().then(function (jobs) {
    var k = Object.keys(jobs).find(function (x) { return jobs[x].show && jobs[x].url === url; });
    if (k) return chrome.storage.session.set({ demoTabId: Number(k) });
  }).catch(function () {});
}
/** 读完了：在页面上放字幕、高亮结果、慢慢往下滚，停留 holdMs 再交回（页面留在前台，下一幕接着用这个标签页） */
function runShow(tabId) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var j = jobs[tabId]; if (!j || j.shown) return null;
      j.shown = true;
      return saveJobs(jobs).then(function () { return j; });
    });
  }).then(function (job) {
    if (!job) return;
    var sh = job.show || {};
    chrome.tabs.update(tabId, { active: true }).catch(function () {});
    notify(job, "reading", "正在演示：" + String(sh.caption || "").slice(0, 40));
    return chrome.scripting.executeScript({ target: { tabId: tabId }, func: R.showStage, args: [sh.caption || "", sh.title || "", sh.step || 1, sh.total || 0, sh.holdMs || 8000] })
      .catch(function () {})
      .then(function () { setTimeout(function () { finishPage(tabId, false); }, sh.holdMs || 8000); });
  });
}

/** 页面读完后做那一个动作：先点按钮，再每隔几秒看结果（GSC 要先测一遍实际网址，常常要一两分钟） */
function runPageAction(tabId) {
  var exec = function (step) {
    return chrome.scripting.executeScript({ target: { tabId: tabId }, func: R.gscIndexAction, args: [step] }).then(function (res) { return (res && res[0] && res[0].result) || { state: "waiting" }; });
  };
  var save = function (patch) {
    return serial(function () {
      return loadJobs().then(function (jobs) {
        var j = jobs[tabId]; if (!j) return null;
        Object.assign(j, patch);
        return saveJobs(jobs).then(function () { return j; });
      });
    });
  };
  return save({ actionAt: Date.now() }).then(function (job) {
    if (!job) return;
    notify(job, "reading", "找到网址检查结果了，正在点「请求编入索引」…");
    return exec("click").then(function (r) {
      if (r.state !== "clicked") return save({ actionResult: r }).then(function () { return finishPage(tabId, false); });
      notify(job, "reading", "已点「请求编入索引」，GSC 正在测试实际网址（常要一两分钟）…");
      var check = function () {
        setTimeout(function () {
          loadJobs().then(function (jobs) {
            var j = jobs[tabId]; if (!j) return;
            exec("check").then(function (c) {
              var over = Date.now() - j.actionAt >= ACTION_WAIT_MS;
              if (c.state === "requested" || c.state === "quota" || c.state === "failed" || over) {
                return save({ actionResult: over && c.state !== "requested" && c.state !== "quota" && c.state !== "failed" ? { state: "timeout", text: "" } : c })
                  .then(function () { return finishPage(tabId, false); });
              }
              check();
            }, function (e) { save({ actionResult: { state: "failed", text: String((e && e.message) || e).slice(0, 200) } }).then(function () { finishPage(tabId, false); }); });
          });
        }, ACTION_POLL_MS);
      };
      check();
    });
  }, function (e) { return save({ actionResult: { state: "failed", text: String((e && e.message) || e).slice(0, 200) } }).then(function () { return finishPage(tabId, false); }); });
}
function finishPage(tabId, timedOut) {
  return loadJobs().then(function (jobs) {
    var job = jobs[tabId];
    if (!job) return;
    // 网址检查（0.15.0）：告诉对话页搜索那一步成没成；没成的带回页面结构（服务器记下来，GSC 再改版时一眼看出改了什么）
    var search = job.inspect ? { inspectSearch: job.inspected ? { state: "ok" } : { state: job.searchFail || (timedOut ? "timeout" : "stuck"), steps: job.steps || [], diag: job.searchDiag || null } } : {};
    if (job.page) return finish(tabId, { ok: true, data: Object.assign({ kind: "page", url: job.url }, job.page, search, job.action ? { action: job.action, actionResult: job.actionResult || { state: timedOut ? "timeout" : "notrun", text: "" } } : {}) }, !!(job.page.login || job.page.challenge || (job.inspect && !job.inspected)));
    return finish(tabId, { ok: false, error: (timedOut ? (JOB_TIMEOUT_MS / 1000) + " 秒内" : "") + "页面没加载出来——已把那个标签页切到前台，看一眼就知道" }, true);
  });
}

// ---------- Ahrefs：页面交上来的曲线 / 指标 / 文字攒在任务里，攒够了再安静 4 秒就交 ----------
function ahrefsResult(job) {
  return { ok: true, data: { kind: "ahrefs", target: job.target, url: job.url, title: job.title || "", series: job.series || [], metrics: job.metrics || {}, text: job.text || "" } };
}
/** 到点（或安静下来）：有曲线或文字就交（能读到多少交多少），什么都没有才算失败 */
function finishAhrefs(tabId, timedOut) {
  return loadJobs().then(function (jobs) {
    var job = jobs[tabId];
    if (!job) return;
    if ((job.series && job.series.length) || job.text) return finish(tabId, ahrefsResult(job));
    return finish(tabId, { ok: false, error: (timedOut ? (JOB_TIMEOUT_MS / 1000) + " 秒内" : "") + "没从 Ahrefs 页面读到数据（页面可能没加载完、没登录，或者 Ahrefs 改了版）——已把那个标签页切到前台，看一眼就知道" }, true);
  });
}
function onAhrefsCaptured(tabId, msg) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || job.kind !== "ahrefs") return null; // 不是插件开的标签页：什么都不做
      if (msg.kind === "login") return { login: true };
      var first = !job.firstDataAt;
      if (msg.kind === "json") {
        (msg.series || []).forEach(function (sr) {
          if (!sr || typeof sr.name !== "string" || !Array.isArray(sr.points)) return;
          var i = job.series.findIndex(function (x) { return x.name === sr.name; });
          if (i >= 0) { if (sr.points.length > job.series[i].points.length) job.series[i] = sr; }
          else if (job.series.length < A.MAX_SERIES) job.series.push(sr);
        });
        Object.keys(msg.metrics || {}).forEach(function (k) {
          if (job.metrics[k] === undefined && Object.keys(job.metrics).length < 80) job.metrics[k] = msg.metrics[k];
        });
      } else if (msg.kind === "page") {
        job.text = String(msg.text || "").slice(0, A.MAX_TEXT);
        job.title = String(msg.title || "").slice(0, 200);
      } else return null;
      job.lastAt = Date.now();
      if (first) job.firstDataAt = job.lastAt;
      return saveJobs(jobs).then(function () { return { job: job, first: first }; });
    });
  }).then(function (next) {
    if (!next) return;
    if (next.login) return finish(tabId, { ok: false, error: "Ahrefs 要你先登录（这个浏览器里没登录或登录过期了）——已把那个标签页切到前台，登录后回对话页再问一次" }, true);
    if (next.first) notify(next.job, "data", "读到数据了，等页面加载完…");
    // 曲线和文字都有了，再安静一会儿（没有新数据进来）就交；还有数据陆续进来就接着等
    setTimeout(function () {
      loadJobs().then(function (jobs) {
        var j = jobs[tabId];
        if (j && j.series.length && j.text && Date.now() - j.lastAt >= AHREFS_QUIET_MS - 50) finishAhrefs(tabId, false);
      });
    }, AHREFS_QUIET_MS);
  });
}

// ---------- 远程任务：capture（截下页面自己请求回来的数据，可以点「下一页」翻页）/ fetch（在网页里带登录态请求它自己的接口） ----------
// 只给远程任务用（侧边栏、对话页不发这两类）。网站还没允许读：同「打开网页」，在旁边打开「允许」页面等你点
var remoteStarts = Object.create(null);
/** Cancellation must also cover a node session not yet handed to openJob. */
function cancelRemoteJob(requestId, error) {
  var pending = remoteStarts[requestId];
  if (pending) pending.cancelled = true;
  // Wait for any registration already in flight, then use normal finalization.
  return serial(function () {
    return loadJobs().then(function (jobs) {
      return Object.keys(jobs).filter(function (k) { return jobs[k].requestId === requestId; });
    });
  }).then(function (keys) {
    return Promise.all(keys.map(function (k) { return finish(Number(k), { ok: false, error: error }, false, true); }));
  });
}
function startRemoteJob(msg, from) {
  if (!from.agent) return Promise.reject(new Error("这类任务只接 new.web.cafe 派来的"));
  var origin = new URL(msg.url).origin, host = new URL(msg.url).host;
  if (remoteStarts[msg.requestId]) return remoteStarts[msg.requestId].promise;
  var pending = { cancelled: false };
  remoteStarts[msg.requestId] = pending;
  function checkCancelled() { if (pending.cancelled) throw new Error("任务已撤销，停止本次采集。"); }
  pending.promise = loadJobs().then(function (jobs) {
    checkCancelled();
    if (Object.keys(jobs).some(function (k) { return jobs[k].requestId === msg.requestId; })) return;
  return legacyOriginAccess([origin + "/*"]).then(function (ok) {
      checkCancelled();
      if (!ok) return waitForAllow(msg, from, origin, msg.url, "page");
      var ready = msg.kind === "capture" ? ensureCaptureScripts() : Promise.resolve(true);
      return ready.then(function () {
        return chrome.storage.local.get(["similarwebNodeMode", "similarwebNodes"]).then(function (config) {
          checkCancelled();
          if (msg.site !== "similarweb" || msg.base !== self.GefeiSimilarwebNodes.BASE || config.similarwebNodeMode !== true) return null;
          return self.GefeiSimilarwebNodes.prepare(chrome, config, { foregroundAfterMs: FOREGROUND_AFTER_MS,
            checkCancelled: checkCancelled,
            onProgress: function (note) { agentReport(msg.requestId, { stage: "progress", note: note }); } });
        });
      }).then(function (nodeSession) {
        return serial(function () {
          return loadJobs().then(function (jobs) {
            checkCancelled();
            var dup = Object.keys(jobs).some(function (k) { return jobs[k].requestId === msg.requestId; });
            if (dup) { if (nodeSession) chrome.tabs.remove(nodeSession.tabId).catch(function () {}); return null; }
            var capture = msg.kind === "capture";
            return openJob(msg, from, msg.url, {
              noMark: true, preparedTabId: nodeSession && nodeSession.tabId, preparedNode: nodeSession && nodeSession.node,
              preparedReturnTabId: nodeSession && nodeSession.returnTabId, preparedForegroundAt: nodeSession && nodeSession.foregroundAt,
              preparationReloads: nodeSession && nodeSession.preparationReloads,
              checkCancelled: checkCancelled,
              noForeground: !capture, // fetch 不用页面画出来，后台标签页就够；capture 要页面自己去请求，后台叫不醒时切到前台
              timeoutMs: msg.timeoutMs,
              fields: capture
                ? { kind: "capture", origin: origin, match: msg.match || "", extract: msg.extract || "", pace: msg.pace === "fast" ? "fast" : "normal", throttled: "", minMs: msg.minMs, quietMs: msg.quietMs, maxItems: msg.maxItems, pager: msg.pager || null,
                  items: [], seen: [], bytes: 0, lastAt: null, pagesDone: 0, pagerEnd: "", loginSeen: false }
                : { kind: "fetch", origin: origin, requests: msg.requests, delayMs: msg.delayMs, transport: msg.transport === "xhr" ? "xhr" : "fetch", fetching: false },
              label: { keyword: host, range: capture ? "截数据" + (msg.pager ? "（翻页）" : "") : "请求接口 ×" + msg.requests.length, geo: "" },
              opened: "已在后台打开 " + host + "，等页面加载…",
              onTimeout: function (tabId) { if (capture) finishCapture(tabId, true); else finish(tabId, { ok: false, error: Math.round((msg.timeoutMs || JOB_TIMEOUT_MS) / 1000) + " 秒内没请求完；本次采集已结束" }, true); },
            });
          });
        }).catch(function (e) {
          if (nodeSession) chrome.tabs.remove(nodeSession.tabId).catch(function () {});
          throw e;
        });
      });
    });
  }).finally(function () {
    if (remoteStarts[msg.requestId] === pending) delete remoteStarts[msg.requestId];
  });
  return pending.promise;
}

/** 页面交上来一段数据：记进「请求过哪些接口」；是 JSON、对得上 match、没超量的收下 */
function onCaptureItem(tabId, msg, documentId) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || job.kind !== "capture") return null;
      // A reload may leave an old document's response queued in the worker.
      // Chrome supplies documentId; webpage payloads cannot choose this value.
      if (job.ignoredDocumentId && (!documentId || documentId === job.ignoredDocumentId)) {
        // A late rate-limit response must still stop the job, even when data
        // from that retired document is no longer eligible for collection.
        var lateStatus = Number(msg.status) || 0;
        if (!((lateStatus === 403 || lateStatus === 429) && (!job.match || new RegExp(job.match).test(String(msg.url || ""))))) return null;
      }
      var url = String(msg.url || "").slice(0, 2000);
      var target = !job.match || new RegExp(job.match).test(url);
      if (msg.event === "started") {
        if (!target) return null;
        job.targetStarted = (job.targetStarted || 0) + 1;
        return saveJobs(jobs).then(function () { return null; });
      }
      // A known HTTP failure takes precedence over failure to read its body.
      var bodyHttpFailure = msg.event === "body_read_failed" && Number(msg.status) > 0 && (Number(msg.status) < 200 || Number(msg.status) >= 300);
      if (target && !bodyHttpFailure && ["network_error", "timeout", "abort", "body_read_failed"].indexOf(msg.event) >= 0) {
        job.captureError = msg.event === "body_read_failed" ? "[body_read_failed] 已收到目标接口响应，但响应正文读取失败。"
          : msg.event === "timeout" ? "[request_timeout] 目标接口请求超时，未取得完整响应。"
          : msg.event === "abort" ? "[request_aborted] 目标接口请求被取消，未取得完整响应。"
          : "[network_error] 目标接口发生网络错误，未取得 HTTP 响应；具体网络原因未记录。";
        job.pagerEnd = job.captureError;
        return saveJobs(jobs).then(function () { return { job: job, stop: job.captureError }; });
      }
      if (msg.event && !bodyHttpFailure) return null;
      if (job.seen.length < G.MAX_SEEN) job.seen.push({ url: url, status: Number(msg.status) || 0, ct: String(msg.ct || "").slice(0, 100), size: Number(msg.size) || 0, page: job.pagesDone,
        via: msg.via === "xhr" ? "xhr" : "fetch", method: String(msg.method || "GET").slice(0, 10), reqHeaders: msg.reqHeaders && typeof msg.reqHeaders === "object" ? msg.reqHeaders : {} });
      var body = typeof msg.body === "string" ? msg.body : "";
      var matches = !job.match || new RegExp(job.match).test(url);
      var want = !!body && matches;
      var first = false, stop = "";
      // A matching response discarded by the hook must not look like the end of pagination.
      if (msg.captureError && (!job.match || new RegExp(job.match).test(url))) {
        stop = "数据量到上限（原始响应正文过大），停止采集";
        job.captureError = stop;
        job.pagerEnd = stop;
      }
      // 要的那个接口回了 403 / 429：多半是被限流、被拦了。马上停下这张（不硬撞），交回失败，之后歇 30 分钟再领（agentDone）
      var st = Number(msg.status) || 0;
      if ((st === 403 || st === 429) && (!job.match || new RegExp(job.match).test(url)) && !job.throttled) {
        job.throttled = "[http_error] 目标接口返回 HTTP " + st + (st === 429 ? "（请求过于频繁，疑似被限流）" : "（访问被拒绝，不能据此确定登录过期或限流原因）") + "，已停止采集并暂停接单 30 分钟";
        stop = job.throttled;
        job.pagerEnd = stop;
      }
      if (matches && st && (st < 200 || st >= 300) && !job.throttled) {
        stop = "[http_error] 目标接口请求失败（HTTP " + st + "）。";
        job.captureError = stop; job.pagerEnd = stop;
      }
      var ex = job.extract && G.EXTRACTORS[job.extract];
      // A matching response with no readable body is not a legitimate Records:[] tail page.
      if (matches && job.extract === "sw_referrals" && !body && !job.captureError && !job.throttled) {
        stop = "[body_unavailable] 已收到目标接口响应（HTTP " + st + "），正文为空或不可读取，保留已有数据。";
        job.captureError = stop;
        job.pagerEnd = stop;
      }
      if (want && !stop && ex && ex.page) {
        // 带解析器：先看这一页完不完整（要升级才看得到的列 → 停止翻页、这一页丢掉），完整的当场整理成行，原始数据不留
        var chk = ex.check ? ex.check(body) : { complete: true };
        if (chk && !chk.complete && !job.pagerEnd) {
          stop = chk.error || "第 " + (job.pagesDone + 1) + " 页起数据不完整（" + chk.locked + "/" + chk.rows + " 行要升级才看得到），已停止翻页，这一页丢掉";
          // A malformed referral response must not turn earlier pages into a successful report.
          if (chk.error) job.captureError = stop;
          job.pagerEnd = stop;
        } else if (chk && chk.complete && !job.pagerEnd) {
          var parsed = null;
          try { parsed = ex.page(body, url); } catch (e) {
            if (job.extract === "sw_referrals") {
              stop = "[parse_failed] 引荐报告页面解析失败，保留已有数据。";
              job.captureError = stop;
              job.pagerEnd = stop;
            }
          }
          var size = parsed ? JSON.stringify(parsed.rows).length : 0;
          if (parsed && job.bytes + size > G.MAX_TOTAL) { stop = "数据量到上限（已整理 " + job.items.length + " 页），停止翻页"; job.pagerEnd = stop; job.captureError = stop; }
          else if (parsed) {
            first = !job.items.length;
            job.noData = 0;
            job.items.push({ url: url, status: Number(msg.status) || 0, page: job.pagesDone, parsed: parsed });
            job.bytes += size;
          }
        }
      } else if (want && !stop && job.items.length < job.maxItems && body.length <= G.MAX_ITEM_BODY && job.bytes + body.length <= G.MAX_TOTAL) {
        first = !job.items.length;
        job.noData = 0;
        job.items.push({ url: url, status: Number(msg.status) || 0, page: job.pagesDone, body: body });
        job.bytes += body.length;
      }
      job.lastAt = Date.now();
      return saveJobs(jobs).then(function () { return { job: job, first: first, stop: stop }; });
    });
  }).then(function (r) {
    if (!r) return;
    if (r.stop) { notify(r.job, "stop", r.stop); return r.job.throttled ? finish(tabId, { ok: false, error: r.job.throttled }, false, true) : finishCapture(tabId, false); }
    if (r.first) notify(r.job, "data", "截到数据了，等页面加载完…");
    scheduleCaptureCheck(tabId, r.job.quietMs);
  });
}
/** 过一会儿看一眼：安静了（这么久没有新数据）而且过了最短等待，就翻下一页或交卷 */
function scheduleCaptureCheck(tabId, ms) {
  setTimeout(function () { captureCheck(tabId); }, ms + 50);
}
/** Only a 3ue capture with zero collected pages may reload its own initial document. */
async function recoverInitialCapture(tabId) {
  var job = await serial(function () {
    return loadJobs().then(function (jobs) {
      var j = jobs[tabId];
      if (!j || j.kind !== "capture" || j.origin !== self.GefeiSimilarwebNodes.BASE || j.items.length || j.initialLoadRetried || j.initialLoadChecking || j.captureError || j.throttled) return null;
      j.initialLoadChecking = true;
      return saveJobs(jobs).then(function () { return j; });
    });
  });
  if (!job) return;
  try {
    var tab = await chrome.tabs.get(tabId);
    if (tab.status === "loading" && new URL(tab.pendingUrl || "about:blank").origin === job.origin && new URL(tab.url || "about:blank").origin !== job.origin) {
      await serial(function () { return loadJobs().then(function (jobs) { if (jobs[tabId]) { jobs[tabId].initialLoadChecking = false; return saveJobs(jobs); } }); });
      scheduleCaptureCheck(tabId, job.quietMs); return;
    }
    if (new URL(tab.url || "about:blank").origin !== job.origin) throw new Error("unexpected capture origin");
    var checked = await chrome.scripting.executeScript({ target: { tabId: tabId }, func: self.GefeiSimilarwebNodes.sourceState, injectImmediately: true });
    var check = checked && checked[0] || {};
    var outcome = await serial(function () {
      return loadJobs().then(async function (jobs) {
        var j = jobs[tabId];
        if (!j) return null;
        j.initialLoadChecking = false;
        // Re-check after the async probe: data or cancellation may have arrived.
        if (j.items.length || j.captureError || j.throttled) { await saveJobs(jobs); return null; }
        var error = check.result === "blocked" ? "Similarweb疑似被限流或配额不足，停止自动重载。"
          : check.result === "login" ? "Similarweb需要登录，停止自动重载。"
          : check.result === "challenge" ? "Similarweb需要人工验证，停止自动重载。" : "";
        j.initialLoadRetried = true;
        if (error) { await saveJobs(jobs); return { error: error }; }
        // Do not reload if the old document cannot be identified safely.
        if (typeof check.documentId !== "string" || !check.documentId) { await saveJobs(jobs); return null; }
        j.ignoredDocumentId = check.documentId;
        j.initialLoadReloads = 1; j.loadedAt = null; j.lastAt = null;
        await saveJobs(jobs);
        notify(j, "retry", "Similarweb报告尚未收到数据，正在原页面自动重载一次。");
        await chrome.tabs.reload(tabId);
        return { reloaded: true };
      });
    });
    if (outcome && outcome.error) return finish(tabId, { ok: false, error: outcome.error }, true);
    scheduleCaptureCheck(tabId, job.quietMs);
  } catch (e) {
    // Stop recovery without discarding data that arrived while checking the page.
    var failed = await serial(function () {
      return loadJobs().then(function (jobs) {
        var j = jobs[tabId]; if (!j) return false;
        j.initialLoadChecking = false; j.initialLoadRetried = true;
        return saveJobs(jobs).then(function () { return !j.items.length; });
      });
    });
    if (failed) return finish(tabId, { ok: false, error: "Similarweb初始页面恢复失败，已停止本次采集；请检查来源页面。" }, true);
  }
}
function captureCheck(tabId) {
  return loadJobs().then(function (jobs) {
    var job = jobs[tabId];
    if (!job || job.kind !== "capture" || job.paging) return;
    var now = Date.now();
    if (now < (job.loadedAt || job.startedAt) + job.minMs) { scheduleCaptureCheck(tabId, (job.loadedAt || job.startedAt) + job.minMs - now); return; }
    // 一段要的数据都还没来（页面还在加载，或接口都还没打）：接着等，到点由超时收尾（那时把请求过的接口清单交回去，摸接口用）
    if (!job.items.length) {
      if (job.origin === self.GefeiSimilarwebNodes.BASE && !job.initialLoadRetried && now - job.startedAt >= INITIAL_CAPTURE_RELOAD_MS) return recoverInitialCapture(tabId);
      scheduleCaptureCheck(tabId, job.quietMs); return;
    }
    if (job.lastAt && now - job.lastAt < job.quietMs) return; // 已有报告数据时，仍等网络安静后再翻页
    // 点了「下一页」却没有新数据进来：先多等一会儿（接口慢）；还没有就再点一次（那一下可能没点上）；
    // 两次都不行才算翻到底了（或者到了账号能看的上限，比如官方账号只给前 100 条），别一直点下去。
    // 实测只等一次的话，pages.dev 4 月翻到第 2 页就停了（199 行）、vercel.app 4 月重抓两次都停在 897 行
    if (job.pager && job.pagesDone > 0 && !job.pagerEnd && !job.items.some(function (it) { return it.page === job.pagesDone; })) {
      var tries = (job.noData || 0) + 1;
      return serial(function () {
        return loadJobs().then(function (jobs2) {
          var j = jobs2[tabId];
          if (!j) return;
          j.noData = tries;
          if (tries > 2) j.pagerEnd = "点了下一页没有新数据（到底了，或账号只能看到这么多）";
          return saveJobs(jobs2);
        });
      }).then(function () {
        if (tries === 1) { notify(job, "wait", "第 " + (job.pagesDone + 1) + " 页还没出来，再等等…"); return scheduleCaptureCheck(tabId, Math.round(job.pager.waitMs * 1.5)); }
        if (tries === 2) { notify(job, "retry", "第 " + (job.pagesDone + 1) + " 页还是没出来，再点一次下一页…"); return turnPage(tabId); }
        return finishCapture(tabId, false);
      });
    }
    if (job.pager && !job.pagerEnd && job.pagesDone < job.pager.times && (job.extract || job.items.length < job.maxItems)) return turnPage(tabId);
    return finishCapture(tabId, false);
  });
}
/** 点一下「下一页」：点不动（找不到 / 最后一页）就交卷；点了等新数据进来再看 */
function turnPage(tabId) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || job.paging) return null;
      job.paging = true;
      return saveJobs(jobs).then(function () { return job; });
    });
  }).then(function (job) {
    if (!job) return;
    // 像人一样：先把这一页往下滚着看一会儿；每看几页歇一会儿（歇的页数、时长都随机），再点下一页
    var H = G.paceOf(job.pace);
    var restNow = job.pagesDone > 0 && job.pagesDone >= (job.nextRestAt || G.rand(H.restEvery[0], H.restEvery[1]));
    var rest = restNow ? G.rand(H.restMs[0], H.restMs[1]) : 0;
    if (restNow) notify(job, "rest", "看了 " + (job.pagesDone + 1) + " 页，歇 " + Math.round(rest / 1000) + " 秒…");
    var before = rest
      ? chrome.scripting.executeScript({ target: { tabId: tabId }, func: G.browseLikeHuman, args: [rest, true] })
      : Promise.resolve();
    return before.then(function () {
      return chrome.scripting.executeScript({ target: { tabId: tabId }, func: G.browseLikeHuman, args: [G.rand(H.readMs[0], H.readMs[1]), false] });
    }).catch(function () {}).then(function () {
      if (!restNow) return;
      return serial(function () {
        return loadJobs().then(function (jobs) { var j = jobs[tabId]; if (j) { j.nextRestAt = j.pagesDone + G.rand(H.restEvery[0], H.restEvery[1]); return saveJobs(jobs); } });
      });
    }).then(function () {
      return loadJobs().then(function (jobs) { return jobs[tabId] ? true : null; }); // 看的时候任务被撤了 / 标签页被关了
    }).then(function (still) {
      if (!still) return { ok: false, why: "任务已结束" };
      return chrome.scripting.executeScript({ target: { tabId: tabId }, func: G.clickNext, args: [job.pager.selector || "", job.pager.near || ""] }).then(function (res) {
      return (res && res[0] && res[0].result) || { ok: false, why: "没点成" };
    }, function (e) { return { ok: false, why: String((e && e.message) || e).slice(0, 100) }; });
    }).then(function (r) {
      return serial(function () {
        return loadJobs().then(function (jobs) {
          var j = jobs[tabId];
          if (!j) return null;
          j.paging = false;
          if (r.ok) { j.pagesDone += 1; j.lastAt = Date.now(); } else j.pagerEnd = r.why || "翻不动了";
          return saveJobs(jobs).then(function () { return { job: j, ok: r.ok }; });
        });
      });
    }).then(function (st) {
      if (!st) return;
      if (!st.ok) return finishCapture(tabId, false);
      notify(st.job, "page", "翻到第 " + (st.job.pagesDone + 1) + " 页…");
      scheduleCaptureCheck(tabId, Math.round(Math.max(st.job.pager.waitMs, st.job.quietMs) * (0.8 + Math.random() * 0.6)));
    });
  });
}
function finishCapture(tabId, timedOut) {
  return loadJobs().then(function (jobs) {
    var job = jobs[tabId];
    if (!job) return;
    // 体积或响应校验提前结束不能把前几页当作成功报告回传，持久化后再次收尾也一样。
    if (job.captureError) return finish(tabId, { ok: false, error: job.captureError });
    if (job.loginSeen && !job.items.length) return finish(tabId, { ok: false, error: "要先登录（这个浏览器里没登录 " + new URL(job.url).host + "，或登录过期了）；本次采集已结束" }, true);
    return chrome.tabs.get(tabId).then(function (t) { return t; }, function () { return null; }).then(function (t) {
      if (!job.items.length) {
        var detail = job.targetStarted ? "[target_response_missing] 已观察到目标接口请求，但采集结束前未取得可解析的报告响应。"
          : "[target_unobserved] 采集结束前未观察到目标报告请求或可解析响应；不能据此判断来源没有数据。";
        return finish(tabId, { ok: false, error: detail + " 已记录接口响应 " + job.seen.length + " 次。已有数据保留。" }, true);
      }
      var head = { kind: "capture", captured_at: new Date().toISOString(), url: job.url, finalUrl: (t && t.url) || "", title: (t && t.title) || "", pages: job.pagesDone + 1,
        pagerEnd: job.pagerEnd || (job.pager && job.pagesDone >= job.pager.times ? "翻够了" : ""), timedOut: !!timedOut };
      if (job.sourceNode) { head.sourceNode = job.sourceNode; head.preparationReloads = job.preparationReloads || 0; }
      if (job.origin === self.GefeiSimilarwebNodes.BASE) head.initialLoadReloads = job.initialLoadReloads || 0;
      if (job.extract) {
        // 带解析器：只交整理好的行（不带原始数据、不带接口清单）；一行都没整理出来才算失败
        var x = G.runExtract(job.extract, job.items) || { rows: [] };
        if (!x.rows.length && job.extract === "sw_referrals" && job.items.length) {
          var known = job.items.every(function (it) { return it.parsed && typeof it.parsed.sourceRows === "number"; });
          var sourceRows = known ? job.items.reduce(function (n, it) { return n + it.parsed.sourceRows; }, 0) : null;
          var statuses = Array.from(new Set(job.items.map(function (it) { return Number(it.status) || 0; }))).join("/");
          var detail = sourceRows === 0 ? "接口返回空数据：网站列表为空（Records 数组为空）" : sourceRows > 0 ? "来源 Records 共 " + sourceRows + " 行，但未解析出有效网站" : "未解析出有效网站，旧采集记录未保存来源行数";
          var period = x.period || {}, range = "";
          if (/^\d{4}[|-]\d{2}[|-]\d{2}$/.test(period.from || "") && /^\d{4}[|-]\d{2}[|-]\d{2}$/.test(period.to || "")) range = "接口日期 " + period.from + " 至 " + period.to + "；";
          if (period.latest === "28d") range += "接口窗口 28d；";
          return finish(tabId, { ok: false, error: (sourceRows === 0 ? "[source_empty] " : "[rows_unusable] ") + detail + "（HTTP " + statuses + "，已截取 " + job.items.length + " 份响应）。" + range + "本次未入库，已有数据保留。" }, true);
        }
        if (!x.rows.length) return finish(tabId, { ok: false, error: "[rows_unusable] 已采集 " + job.items.length + " 份目标响应，但未解析出有效记录。本次未入库；请核对来源内容及解析格式。" }, true);
        return finish(tabId, { ok: true, data: Object.assign(head, { extract: job.extract }, x) });
      }
      return finish(tabId, { ok: true, data: Object.assign(head, { items: job.items, seen: job.seen }) });
    });
  });
}

/** fetch：页面加载完，在页面里依次请求接口（带着浏览器自己的登录态），原样交回 */
function runFetch(tabId) {
  return serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job || job.kind !== "fetch" || job.fetching) return null;
      job.fetching = true;
      return saveJobs(jobs).then(function () { return job; });
    });
  }).then(function (job) {
    if (!job) return;
    return chrome.tabs.get(tabId).then(function (t) {
      // 跳到了别的网站（多半是登录页）：不在那边请求
      if (!t || !t.url || new URL(t.url).origin !== job.origin) throw new Error("页面跳到了 " + (t && t.url ? new URL(t.url).host : "别处") + "（多半要登录）");
      return chrome.scripting.executeScript({ target: { tabId: tabId }, world: "MAIN", func: G.fetchInPage, args: [job.requests, job.delayMs, G.MAX_ITEM_BODY, G.MAX_TOTAL, job.transport || "fetch"] });
    }).then(function (res) {
      var results = (res && res[0] && res[0].result) || [];
      var okN = results.filter(function (r) { return r.status >= 200 && r.status < 300; }).length;
      if (!okN) return finish(tabId, { ok: false, error: "接口全都没请求成功（" + results.map(function (r) { return r.status || r.error; }).slice(0, 5).join("、") + "）——多半要登录；本次采集已结束" }, true);
      return finish(tabId, { ok: true, data: { kind: "fetch", url: job.url, results: results } });
    }, function (e) {
      return finish(tabId, { ok: false, error: "没请求成：" + String((e && e.message) || e).slice(0, 160) }, true);
    });
  });
}

// capture 的两个脚本：只注册在你设置了地址、并且点过「允许」的网站上
var CAPTURE_IDS = ["gefei-capture-main", "gefei-capture-bridge"];
function siteBases() {
  var keys = Object.keys(G.SITES).map(function (k) { return G.SITES[k].storeKey; });
  return chrome.storage.local.get(keys).then(function (r) { return G.basesFrom(r); }, function () { return G.basesFrom({}); });
}
function ensureCaptureScripts() {
  return siteBases().then(function (bases) {
    var all = Object.keys(bases).map(function (k) { return bases[k] + "/*"; });
    return Promise.all(all.map(function (o) { return legacyOriginAccess([o]).catch(function () { return false; }); })).then(function (oks) {
      var origins = all.filter(function (o, i) { return oks[i]; });
      return chrome.scripting.getRegisteredContentScripts({ ids: CAPTURE_IDS }).then(function (regs) {
        var same = regs.length === CAPTURE_IDS.length && regs.every(function (r) { return (r.matches || []).join() === origins.join(); });
        if (same) return true;
        var drop = regs.length ? chrome.scripting.unregisterContentScripts({ ids: regs.map(function (r) { return r.id; }) }) : Promise.resolve();
        return drop.then(function () {
          if (!origins.length) return false;
          return chrome.scripting.registerContentScripts([
            { id: CAPTURE_IDS[0], matches: origins, js: ["content/capture-hook.js"], runAt: "document_start", world: "MAIN" },
            { id: CAPTURE_IDS[1], matches: origins, js: ["content/capture-bridge.js"], runAt: "document_start" },
          ]).then(function () { return true; });
        });
      });
    });
  }).catch(function () { return false; });
}
ensureCaptureScripts();

// ---------- 远程任务：去 new.web.cafe 领任务、交结果 ----------
// 配对令牌、开关存在 storage.local（agentToken / agentOn / agentServer）；每分钟一次闹钟（chrome.alarms，worker 被回收也照样叫醒）。
// 一次只做一张：正在做的记在 storage.session.agentRunning，做完马上领下一张；卡住超过 6 分钟的不再等
var AGENT_ALARM = "gefei-agent-poll";
var AGENT_STUCK_MS = 35 * 60000; // 一直往后翻的任务最长 30 分钟
var THROTTLE_COOLDOWN_MS = 30 * 60000; // 疑似被限流：歇这么久再领下一张
function agentConf() {
  return chrome.storage.local.get(["agentToken", "agentOn", "agentServer"]).then(function (r) {
    var server = G.AGENT_SERVERS.indexOf(r.agentServer) >= 0 ? r.agentServer : G.AGENT_SERVERS[0];
    return { token: /^wcx_[a-f0-9]{48}$/.test(String(r.agentToken || "")) ? r.agentToken : "", on: r.agentOn !== false, server: server };
  });
}
function agentSetup() {
  return agentConf().then(function (c) {
    if (c.token && c.on) { chrome.alarms.create(AGENT_ALARM, { periodInMinutes: 1 }); return true; }
    chrome.alarms.clear(AGENT_ALARM).catch(function () {});
    return false;
  });
}
function agentStatus(patch) {
  return chrome.storage.local.get("agentStatus").then(function (r) { return chrome.storage.local.set({ agentStatus: Object.assign({}, r.agentStatus || {}, patch) }); });
}
function agentApi(method, body, supportsAhrefsBacklinks, supportsBacklinkPages) {
  return agentConf().then(function (c) {
    if (!c.token) throw new Error("还没连接 new.web.cafe");
    return fetch(c.server + "/api/ext-agent/jobs", {
      method: method, cache: "no-store",
      ...(body?.stage === "backlink_page" ? { redirect: "error" } : {}),
      headers: Object.assign({ Authorization: "Bearer " + c.token, "X-Ext-Version": chrome.runtime.getManifest().version }, body ? { "Content-Type": "application/json" } : {},
        supportsAhrefsBacklinks ? { "X-Ext-Ahrefs-Backlinks": "1", "X-Ext-Ahrefs-Gate": "1" } : {},
        supportsBacklinkPages ? { "X-Ext-Backlink-Public-Pages": "1" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (res.status === 401) { agentStatus({ error: "令牌失效了（在 new.web.cafe 被断开，或者重新配对过）：到 new.web.cafe 后台「插件任务」重新连接", at: Date.now() }); throw new Error("unpaired"); }
        if (res.status === 403) {
          // 配对的账号不再是管理员：清掉令牌，闹钟随之撤掉（storage.onChanged → agentSetup），侧边栏这一块也收起来
          chrome.storage.local.remove(["agentToken", "agentAccount", "agentAhrefsOn", "agentBacklinkPagesOn"]).catch(function () {});
          agentStatus({ error: "配对这个插件的账号不是管理员，已断开远程任务", at: Date.now() });
          throw new Error("unpaired");
        }
        if (method === "POST" && typeof body?.stage === "string" && body.stage.startsWith("ahrefs_")) {
          const expected = {
            ahrefs_authorize: ["authorized", "received", "deferred"],
            ahrefs_report: ["received", "resuming", "done"],
            ahrefs_pause: ["deferred"],
            ahrefs_finish: ["done"],
          }[body.stage];
          const valid = j?.ok === false || (j?.ok === true && expected?.includes(j.status));
          if (res.status === 408 || res.status >= 500 || (res.ok && !valid)) {
            throw new Error("NEW 暂时无法确认 Ahrefs 回执（HTTP " + res.status + "）");
          }
          if (!res.ok && j?.ok === true) {
            return { ok: false, error: "NEW 未接受 Ahrefs 回执（HTTP " + res.status + "）" };
          }
        }
        if (body?.stage === "backlink_page" && (res.status === 408 || res.status >= 500 || (res.ok && j?.ok !== true))) {
          throw new Error("NEW 暂时无法确认网页回执");
        }
        return j;
      });
    });
  });
}
/** 报进度（失败无所谓） */
function agentReport(requestId, body) {
  return agentApi("POST", Object.assign({ requestId: requestId }, body)).then(function (j) {
    // 在 new.web.cafe 被撤销了（或者已经结束）：这边也停下、关掉标签页，别接着翻
    if (j && j.cancelled) {
      return cancelRemoteJob(requestId, "任务在 new.web.cafe 被撤销了");
    }
  }).catch(function () {});
}
/** 交结果：网络抖了重试两次；交完（不管成没成）放开「正在做」，马上领下一张 */
function agentDone(requestId, result, stage) {
  var body = { requestId: requestId, ok: !!result.ok, data: result.ok ? result.data : null, error: result.ok ? "" : String(result.error || "").slice(0, 500) };
  if (stage) body.stage = stage;
  var tries = 0;
  function send() {
    return agentApi("POST", body).catch(function (e) {
      if (String(e && e.message) === "unpaired" || ++tries > 2) throw e;
      return new Promise(function (r) { setTimeout(r, 3000 * tries); }).then(send);
    });
  }
  return send().then(function (j) {
    agentStatus({ lastDone: { id: requestId, ok: body.ok && (!stage || j?.ok === true), error: body.error || (j && !j.ok ? j.error : ""), at: Date.now() } });
  }, function (e) {
    agentStatus({ lastDone: { id: requestId, ok: false, error: "结果没交上去：" + String((e && e.message) || e).slice(0, 100), at: Date.now() } });
  }).then(function () {
    return chrome.storage.session.get("agentRunning").then(function (r) {
      var pace = r.agentRunning && r.agentRunning.id === requestId ? r.agentRunning.pace : "";
      return (r.agentRunning && r.agentRunning.id === requestId ? chrome.storage.session.remove("agentRunning") : Promise.resolve()).then(function () { return pace; });
    });
  }).then(function (pace) {
    // 两张任务之间随机隔一会儿（不规律，像人）；疑似被限流就歇 30 分钟。到点由每分钟的闹钟领下一张
    var H = G.paceOf(pace);
    var throttled = !body.ok && (/疑似被限流/.test(body.error) || /\[http_error\].*HTTP 403/.test(body.error));
    var gap = stage === "backlink_page" ? 2000 : throttled ? THROTTLE_COOLDOWN_MS : G.rand(H.betweenJobsMs[0], H.betweenJobsMs[1]);
    if (throttled) agentStatus({ error: "Similarweb 返回访问拒绝或限流响应，插件暂停接单 30 分钟", at: Date.now() });
    return chrome.storage.session.set({ agentNextAt: Date.now() + gap }).then(function () {
      setTimeout(function () { agentPoll(false); }, gap + 500); // 后台被浏览器收了也没关系，每分钟的闹钟会接着领
    });
  });
}
async function agentAhrefsOrigin() {
  const settings = await chrome.storage.local.get(["agentToken", "agentOn", "agentAhrefsOn"]);
  if (!settings.agentToken || settings.agentOn === false || settings.agentAhrefsOn !== true) return "";
  const base = await ahrefsBase();
  const origin = new URL(base).origin;
  return origin.startsWith("https://") &&
    await legacyOriginAccess([origin + "/*"]).catch(() => false) ? origin : "";
}

async function sendAhrefsReceipt(job, receipt) {
  const payload = Object.assign({ requestId: job.requestId, batch_id: job.batch_id }, receipt);
  for (let attempt = 0; attempt < 3; attempt++) {
    let reply;
    try { reply = await agentApi("POST", payload); }
    catch (error) {
      if (error?.message === "unpaired" || attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      continue;
    }
    if (reply?.ok === true) return reply;
    throw new Error(reply?.error || "NEW 未确认收到 Ahrefs 回执");
  }
}

async function startAhrefsRemoteJob(raw, origin) {
  try {
    let job;
    try { job = AB.normalize(raw, origin); }
    catch (error) {
      await sendAhrefsReceipt(raw, { stage: "ahrefs_pause", reason: "report", detail: String(error?.message || error) });
      throw error;
    }
    const reply = await AB.run(chrome, job, receipt => sendAhrefsReceipt(job, receipt),
      async () => await agentAhrefsOrigin() === job.origin);
    await agentStatus({ lastDone: { id: job.requestId, ok: reply.status === "done" || reply.status === "resuming",
      error: reply.status === "deferred" ? "Ahrefs 暂缓待续" : "", at: Date.now() } });
  } catch (error) {
    await agentStatus({ lastDone: { id: raw.requestId, ok: false,
      error: String(error?.message || error).slice(0, 160), at: Date.now() } });
  } finally {
    const { agentRunning } = await chrome.storage.session.get("agentRunning");
    if (agentRunning?.id === raw.requestId) await chrome.storage.session.remove("agentRunning");
  }
}

var polling = false;
function agentPoll(force) {
  if (polling) return Promise.resolve();
  polling = true;
  return agentConf().then(function (c) {
    if (!c.token || !c.on) return;
    return chrome.storage.session.get(["agentRunning", "agentNextAt"]).then(async function (r) {
      if (r.agentRunning && Date.now() - r.agentRunning.at < AGENT_STUCK_MS) return; // 手上还有一张没做完
      if (!force && r.agentNextAt && Date.now() < r.agentNextAt) return; // 上一张刚做完，歇一会儿再领
      const ahrefsOrigin = await agentAhrefsOrigin();
      const publicPages = await BB.enabled(chrome).catch(() => false);
      return agentApi("GET", undefined, Boolean(ahrefsOrigin), publicPages).then(async function (j) {
        agentStatus({ at: Date.now(), error: j && j.ok === false ? String(j.error || "领任务失败") : "" });
        var job = j && j.ok && Array.isArray(j.jobs) ? j.jobs[0] : null;
        if (!job) return;
        if (job.kind === AB.KIND) {
          await chrome.storage.session.set({ agentRunning: { id: job.requestId, at: Date.now() } });
          await agentStatus({ current: { id: job.requestId, kind: job.kind, at: Date.now() } });
          return startAhrefsRemoteJob(job, ahrefsOrigin);
        }
        if (job.kind === BB.KIND) {
          await chrome.storage.session.set({ agentRunning: { id: job.requestId, at: Date.now() } });
          await agentStatus({ current: { id: job.requestId, kind: job.kind, url: job.url, at: Date.now() } });
          const data = await BB.run(chrome, job).catch(() => ({ state: "browser_read_error" }));
          return agentDone(job.requestId, { ok: true, data }, "backlink_page");
        }
        return siteBases().then(function (bases) {
          var msg;
          try { msg = G.normAgentJob(job, bases); }
          catch (e) { return agentDone(job.requestId, { ok: false, error: "插件不接这张任务：" + e.message }); }
          return chrome.storage.session.set({ agentRunning: { id: msg.requestId, at: Date.now(), pace: msg.pace || "normal" } }).then(function () {
            agentStatus({ current: { id: msg.requestId, kind: msg.kind, url: msg.url, at: Date.now() } });
            return startJob(msg, { agent: true }).catch(function (e) { return agentDone(msg.requestId, { ok: false, error: String((e && e.message) || e) }); });
          });
        });
      }, function (e) {
        if (String(e && e.message) !== "unpaired") agentStatus({ at: Date.now(), error: "连不上 new.web.cafe：" + String((e && e.message) || e).slice(0, 100) });
      });
    });
  }).catch(function () {}).then(function () { polling = false; });
}
chrome.alarms.onAlarm.addListener(function (a) { if (a.name === AGENT_ALARM) agentPoll(false); });
agentSetup().then(function (on) { if (on) agentPoll(); });
chrome.storage.onChanged.addListener(function (changes, area) {
  if (area !== "local") return;
  if ((changes.agentBacklinkPagesOn && changes.agentBacklinkPagesOn.newValue !== true) ||
      (changes.agentToken && !changes.agentToken.newValue)) BB.releasePublicAccess(chrome).catch(() => {});
  if (changes.backlinkPublicGrant) {
    ensureCaptureScripts();
    ensureAhrefsScripts().then(onAllowGranted);
  }
  if (changes.agentToken || changes.agentOn) agentSetup().then(function (on) { if (on) agentPoll(); });
  else if (changes.agentAhrefsOn?.newValue === true || changes.agentBacklinkPagesOn?.newValue === true) agentPoll();
  var siteKeys = Object.keys(G.SITES).map(function (k) { return G.SITES[k].storeKey; });
  if (siteKeys.some(function (k) { return changes[k]; })) ensureCaptureScripts();
});

// ---------- Ahrefs 的两个脚本：你允许了读哪个 Ahrefs 地址，就只给那个地址注册 ----------
function ahrefsBase() {
  return chrome.storage.local.get("ahrefsBase").then(function (r) { return A.normBase(r.ahrefsBase) || A.DEFAULT_BASE; }, function () { return A.DEFAULT_BASE; });
}
var AHREFS_IDS = ["gefei-ahrefs-main", "gefei-ahrefs-bridge"];
function ensureAhrefsScripts() {
  return ahrefsBase().then(function (base) {
    var origins = [base + "/*"];
    return legacyOriginAccess(origins).then(function (ok) {
      return chrome.scripting.getRegisteredContentScripts({ ids: AHREFS_IDS }).then(function (regs) {
        var same = regs.length === AHREFS_IDS.length && regs.every(function (r) { return r.matches && r.matches.join() === origins.join(); });
        if (ok && same) return true;
        var drop = regs.length ? chrome.scripting.unregisterContentScripts({ ids: regs.map(function (r) { return r.id; }) }) : Promise.resolve();
        return drop.then(function () {
          if (!ok) return false;
          return chrome.scripting.registerContentScripts([
            { id: AHREFS_IDS[0], matches: origins, js: ["content/awake.js", "content/ahrefs-hook.js"], runAt: "document_start", world: "MAIN" },
            { id: AHREFS_IDS[1], matches: origins, js: ["lib/ahrefs-parse.js", "content/ahrefs-bridge.js"], runAt: "document_start" },
          ]).then(function () { return true; });
        });
      });
    });
  }).catch(function () { return false; });
}
ensureAhrefsScripts();
if (chrome.permissions.onAdded) chrome.permissions.onAdded.addListener(function () { ensureCaptureScripts(); ensureAhrefsScripts().then(onAllowGranted); });
if (chrome.permissions.onRemoved) chrome.permissions.onRemoved.addListener(function () { ensureAhrefsScripts(); ensureCaptureScripts(); });
chrome.storage.onChanged.addListener(function (changes, area) { if (area === "local" && changes.ahrefsBase) ensureAhrefsScripts(); });

var PANEL_URL = chrome.runtime.getURL("sidepanel/");

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !sender) return false;
  if (msg.type === "trends:fetch") {
    // 只接两处发来的取数请求：插件自己的侧边栏；seo.web.cafe 页面（经 content/site-bridge.js）。
    // 内容脚本的 sender.id 也是本插件，所以侧边栏按页面网址认，不按 id 认
    var fromPanel = sender.id === chrome.runtime.id && String(sender.url || "").indexOf(PANEL_URL) === 0;
    var fromSite = !fromPanel && !!sender.tab && sender.origin === SITE_ORIGIN;
    if (!fromPanel && !fromSite) { sendResponse({ ok: false, error: "只接受 seo.web.cafe 或插件侧边栏发起的取数" }); return false; }
    startJob(msg, fromPanel ? { panel: true, tab: sender.tab || null } : { tab: sender.tab })
      .then(function () { sendResponse({ ok: true }); }, function (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); });
    return true; // 异步回话
  }
  if (msg.type === "trends:captured" && sender.tab) { onCaptured(sender.tab.id, msg); return false; }
  if (msg.type === "capture:item" && sender.tab) { onCaptureItem(sender.tab.id, msg, sender.documentId); return false; }
  if (msg.type === "capture:login" && sender.tab) {
    serial(function () { return loadJobs().then(function (jobs) { var j = jobs[sender.tab.id]; if (j && j.kind === "capture") { j.loginSeen = true; return saveJobs(jobs); } }); });
    return false;
  }
  if (msg.type === "capture:hello" && sender.tab) {
    // 截数据的脚本问「我是不是你为远程任务开的标签页」：不是就什么都别抄
    loadJobs().then(function (jobs) { var j = jobs[sender.tab.id]; sendResponse({ job: !!(j && j.kind === "capture") }); }, function () { sendResponse({ job: false }); });
    return true;
  }
  if (msg.type === "agent:pair") {
    // new.web.cafe 后台「连接插件」发来的令牌（经 content/agent-bridge.js）：只认那个网站的页面
    if (!sender.tab || G.AGENT_SERVERS.indexOf(sender.origin) < 0) { sendResponse({ ok: false, error: "只认 new.web.cafe 发来的配对" }); return false; }
    var tok = String(msg.token || "");
    if (!/^wcx_[a-f0-9]{48}$/.test(tok)) { sendResponse({ ok: false, error: "令牌格式不对" }); return false; }
    // 先问 new.web.cafe：这个令牌是不是管理员的。是才存（普通用户的插件不该接远程任务）
    fetch(sender.origin + "/api/ext-agent/jobs?whoami=1", { cache: "no-store", headers: { Authorization: "Bearer " + tok, "X-Ext-Version": chrome.runtime.getManifest().version } })
      .then(function (res) { return res.json().catch(function () { return {}; }).then(function (j) { return { status: res.status, j: j }; }); })
      .then(function (r) {
        if (!(r.status === 200 && r.j && r.j.ok && r.j.admin)) throw new Error(r.status === 403 ? "这个账号不是管理员，远程任务只给管理员用" : (r.j && r.j.error) || "new.web.cafe 没认这个令牌（" + r.status + "）");
        return chrome.storage.local.set({ agentToken: tok, agentOn: true, agentAhrefsOn: false, agentBacklinkPagesOn: false, agentServer: sender.origin, agentAccount: String(r.j.name || "").slice(0, 40), agentStatus: { pairedAt: Date.now() } });
      })
      .then(function () { sendResponse({ ok: true }); }, function (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); });
    return true;
  }
  if (msg.type === "agent:poll" && sender.id === chrome.runtime.id && String(sender.url || "").indexOf(PANEL_URL) === 0) { agentPoll(true); return false; }
  if (msg.type === "agent:keepalive") return false; // 看页面时页面里每隔一会儿打个招呼，后台别被浏览器收了
  if (msg.type === "ahrefs:captured" && sender.tab) { onAhrefsCaptured(sender.tab.id, msg); return false; }
  if ((msg.type === "ahrefs:allowed" || msg.type === "ahrefs:denied") && sender.tab && sender.id === chrome.runtime.id && String(sender.url || "").indexOf(ALLOW_URL) === 0) {
    // 「允许」页面的两个按钮：允许了（权限已经加上）→ 接着读；不允许 → 这次不读
    if (msg.type === "ahrefs:allowed") ensureAhrefsScripts().then(function () { endAllow(sender.tab.id, true); });
    else endAllow(sender.tab.id, false, "你点了「不允许」");
    return false;
  }
  if (msg.type === "ahrefs:hello" && sender.tab) {
    // Ahrefs 页面里的脚本问「我是不是你开的取数标签页」：不是就什么都别发
    loadJobs().then(function (jobs) { var j = jobs[sender.tab.id]; sendResponse({ job: !!(j && j.kind === "ahrefs") }); }, function () { sendResponse({ job: false }); });
    return true;
  }
  if (msg.type === "trends:cancel" && /^[a-f0-9]{32}$/.test(String(msg.requestId || ""))) {
    // 对话页点了停止（或侧边栏取消）：结束这张单、关掉它开的标签页。只认同样两处发来的
    var okSender = (sender.id === chrome.runtime.id && String(sender.url || "").indexOf(PANEL_URL) === 0) || (!!sender.tab && sender.origin === SITE_ORIGIN);
    if (okSender) cancelRemoteJob(msg.requestId, "已取消（点了停止）");
    // 还在等「允许」的：关掉那个页面，单子作废
    if (okSender) loadAllows().then(function (allows) {
      Object.keys(allows).forEach(function (k) { if (allows[k].msg.requestId === msg.requestId) endAllow(Number(k), false, "点了停止"); });
    });
    return false;
  }
  return false;
});

// 取数的标签页被关掉了 / 被跳到了别处（manifest 只给了 trends.google.com 的站点权限：
// 谷歌的人机验证页 www.google.com/sorry 不在其中，tab.url 会是空的）
chrome.tabs.onRemoved.addListener(function (tabId) {
  loadJobs().then(function (jobs) {
    var j = jobs[tabId];
    if (j) finish(tabId, { ok: false, error: j.kind === "ahrefs" ? "读 Ahrefs 的标签页被关掉了" : j.kind === "trends" || !j.kind ? "取数的谷歌趋势标签页被关掉了" : "取数的标签页被关掉了" });
  });
  endAllow(tabId, false, "「允许」页面被关掉了"); // 不是「允许」页面就什么都不做
});
chrome.tabs.onUpdated.addListener(function (tabId, info, tab) {
  if (info.status !== "complete") return;
  serial(function () {
    return loadJobs().then(function (jobs) {
      var job = jobs[tabId];
      if (!job) return false;
      if (job.kind === "page" || job.kind === "capture" || job.kind === "fetch") {
        // 网页可能跳到别处（登录页、换了域名）：不算失败，读的时候看读不读得到
        if (!job.loadedAt) { job.loadedAt = Date.now(); return saveJobs(jobs).then(function () { return job; }); }
        return false;
      }
      if (!tab.url || tab.url.indexOf(job.home || "https://trends.google.com/") !== 0) return job.kind === "ahrefs" ? "ahrefs" : true;
      if (!job.loadedAt) { job.loadedAt = Date.now(); return saveJobs(jobs).then(function () { return hasData(job) ? false : job; }); }
      return false;
    });
  }).then(function (redirected) {
    if (redirected && typeof redirected === "object") {
      if (redirected.kind === "page") { notify(redirected, "loaded", "页面加载完了，等它渲染…"); schedulePagePoll(tabId); return; }
      if (redirected.kind === "capture") { notify(redirected, "loaded", "页面加载完了，等它请求数据…"); scheduleCaptureCheck(tabId, Math.max(redirected.quietMs, redirected.minMs)); return; }
      if (redirected.kind === "fetch") { notify(redirected, "loaded", "页面加载完了，开始请求接口…"); runFetch(tabId); return; }
      notify(redirected, "loaded", "页面加载完了，等它出数据…"); return;
    }
    if (redirected) finish(tabId, { ok: false, error: redirected === "ahrefs" ? "Ahrefs 把页面跳到了别的网址（多半是没登录或登录过期）——已把那个标签页切到前台，登录后回对话页再问一次"
      : "谷歌把页面跳走了（多半是要人机验证）——已把那个标签页切到前台，验证完回对话页再问一次" }, true);
  });
});

// ---------- 插件装好 / 更新 / 重新加载：把传话脚本补进已经打开的 seo.web.cafe 页面 ----------
// Chrome 不会把内容脚本塞进已经打开的页面：插件一更新，对话页里那份旧脚本就失效了，新的又进不来，
// 这一轮就当「没装插件」。所以后台每次起来（装好、更新、重新加载，以及被回收后重启）都挨个问一声对话页里的传话脚本：
// 回不上话的（失效的旧脚本回不了，也可能压根没有）就补一份进去。页面马上收到 hello、报给服务器，
// 服务器那边等插件的工具就接着干活，不用用户刷新。活着的不重复补
function ensureBridges() {
  chrome.tabs.query({ url: "https://seo.web.cafe/*" }).then(function (tabs) {
    tabs.forEach(function (t) {
      chrome.tabs.sendMessage(t.id, { type: "bridge:ping" }).then(function (r) {
        if (!r || !r.ok) throw new Error("no bridge");
      }).catch(function () {
        chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["content/site-bridge.js"] }).catch(function () {});
      });
    });
  }, function () {});
}
ensureBridges(); // 后台脚本每次起来都跑一遍（装好 / 更新 / 重新加载都会让它起来）；不另挂 onInstalled，免得同一刻补两份

// ---------- 点插件图标：记下当前网页，打开侧边栏 ----------
// 不用 openPanelOnActionClick：自己处理点击，点击这一下会授予 activeTab，才读得到当前网页的网址；
// 这样不用申请「读取所有网页的浏览记录」那种大权限
chrome.action.onClicked.addListener(function (tab) {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(function () {});
  var url = /^https?:\/\//.test(tab.url || "") ? tab.url : "";
  chrome.storage.session.set({ lastPage: { url: url, title: tab.title || "", at: Date.now() } });
});
