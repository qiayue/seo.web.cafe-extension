// Remote Ahrefs first-page collection. Uses the configured Ahrefs origin
// and reads the rendered report. The table reader comes from the verified
// Ahrefs first-page collector and keeps its JSON format for the verifier.
(function (root) {
  "use strict";

  const KIND = "ahrefs_backlinks";
  const PATH = "/site-explorer/backlinks";
  const PAGE_SIZE = 100;
  const EMPTY_DEFAULTS = [
    "anchorRules", "domainNameRules", "hiddenColumns", "ipRules", "refPageAuthorRules",
    "refPageTitleRules", "refPageUrlRules", "surroundingRules", "targetUrlRules"
  ];

  function settings(url) {
    const params = new URLSearchParams([...url.searchParams].filter(([key, value]) =>
      value !== "" || !EMPTY_DEFAULTS.includes(key)));
    const titles = params.getAll("refPageTitleRules");
    if (titles.length === 1 && params.get("refPageTitleMatch") === '"any"') {
      params.set("refPageTitleRules", titles[0].split("||").sort().join("||"));
    }
    params.sort();
    return url.pathname + "?" + params.toString();
  }

  function normalize(job, base) {
    if (job.kind !== KIND || job.site !== "ahrefs" ||
        !/^[a-f0-9]{32}$/.test(job.batch_id) || !/^[a-f0-9]{32}$/.test(job.requestId) ||
        typeof job.target !== "string" || !/^[a-z0-9.-]+$/.test(job.target) ||
        !Array.isArray(job.reports) || job.reports.length > 6) throw new Error("Ahrefs 任务参数无效");
    const origin = new URL(base).origin;
    if (!origin.startsWith("https://")) throw new Error("Ahrefs 需要 HTTPS 地址");
    const ids = new Set();
    const reports = job.reports.map(function (report) {
      if (!report || typeof report.id !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(report.id) ||
          ids.has(report.id) || typeof report.path !== "string" || !report.path.startsWith(PATH + "?")) {
        throw new Error("Ahrefs 报告清单无效");
      }
      ids.add(report.id);
      const url = new URL(report.path, origin);
      const required = {
        target: job.target, mode: "subdomains", offset: "0", limit: "100",
        grouping: "group-similar", bestFilter: "nonSpammy", sort: "Traffic", sortDirection: "desc"
      };
      if (url.origin !== origin || url.pathname !== PATH || url.hash || Object.entries(required).some(function ([key, value]) {
        const entries = url.searchParams.getAll(key);
        return entries.length !== 1 || entries[0] !== value;
      })) throw new Error("Ahrefs 目标或首屏参数无效");
      return { id: report.id, url: url.href };
    });
    return { requestId: job.requestId, batch_id: job.batch_id, target: job.target, origin, reports, gate: job.ahrefs_gate === true };
  }

  // Serialized into the isolated world. Check the origin before reading any
  // content, including when a tab redirects between navigation and injection.
  function inspectReport(expectedOrigin) {
    if (location.origin !== expectedOrigin) return { state: "entry", detail: "Ahrefs 已离开配置的入口" };
    const text = String(document.body?.innerText ?? "").slice(0, 5000);
    const table = [...document.querySelectorAll("table")].find(node =>
      [...node.querySelectorAll("thead th")].some(cell => cell.textContent.trim() === "锚点和目标网站"));
    const notices = Array.from(document.querySelectorAll('[role="alert"],[role="dialog"],nb-toast'))
      .filter(node => node.getClientRects().length && !node.closest("table")).map(node => node.innerText).join("\n");
    const visible = notices || (table ? "" : text);
    const quotaNotice = /已达(?:到)?每月行数上限|配额[^\n]*(?:耗尽|不足|用完)|(?:daily )?quota[^\n]*(?:exhausted|exceeded|used up)|monthly row limit (?:has been )?(?:reached|exceeded)/i;
    const quota = quotaNotice.exec(notices) || (!table && quotaNotice.exec(text));
    if (quota) return { state: "quota", detail: quota[0] };
    const loginForm = !table && [...document.querySelectorAll('input[type="password"]')]
      .some(field => field.getClientRects().length > 0);
    if (/\/(?:login|signin|sign-in|sign_in)(?:\/|$)/i.test(location.pathname) ||
        loginForm || /需要登录才能|请先登录/.test(visible)) {
      return { state: "login", detail: "Ahrefs 需要恢复登录" };
    }
    if (/访问受限|访问被拒绝|请求过于频繁|access denied|too many requests|verify you are human|人机验证/i.test(visible) ||
        /^(?:403|429|Forbidden|Too Many Requests)\b/i.test(text.trim())) {
      return { state: "restricted", detail: "Ahrefs 页面提示访问限制或验证" };
    }
    if (/^(?:50[234]\b|Bad Gateway\b|Service Unavailable\b)/i.test(document.title || text.trim())) {
      return { state: "entry", detail: "Ahrefs 入口暂时不可用" };
    }
    const groups = text.match(/(?:^|\n)\s*([0-9][0-9,]*)\s*组链接(?:\n|$)/)?.[1];
    const buttons = [...document.querySelectorAll("button")].map(button => (button.innerText || button.textContent).replace(/\s+/g, " ").trim());
    if (!table || !groups || !buttons.includes("相似组") || !buttons.includes("最佳链接: 无垃圾邮件")) {
      return { state: "loading" };
    }
    const count = Number(groups.replaceAll(",", ""));
    if (!Number.isSafeInteger(count) || (count > 0 && !buttons.includes("每页 100 个结果"))) return { state: "loading" };

    function readTable(table, reportUrl) {
      const normalize = (text) => text.replace(/\s+/g, " ").trim();
      const hasClass = (node, suffix) =>
        [...node.classList].some((name) => name.endsWith("-" + suffix));
      const fragments = (cell) => {
        const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        const texts = [];
        for (let node = walk.nextNode(); node; node = walk.nextNode()) {
          if (node.parentElement.closest("svg,script,style,[hidden],[aria-hidden=true]")) continue;
          const text = normalize(node.nodeValue);
          if (text) texts.push(text);
        }
        return texts;
      };
      const base = new URL(reportUrl);
      const resolve = (href) => {
        let url;
        try { url = new URL(href, base); } catch { return ""; }
        if (url.origin === base.origin && url.pathname === "/__null__" && url.searchParams.has("__")) {
          let original;
          try { original = new URL(url.searchParams.get("__")); } catch { return ""; }
          if (["http:", "https:"].includes(original.protocol)) return original.href;
        }
        return ["http:", "https:"].includes(url.protocol) ? url.href : "";
      };
      const links = (cell) => [...cell.querySelectorAll("a[href]")].map((node) => ({
        url: resolve(node.getAttribute("href")),
        text: normalize(node.textContent),
      })).filter((link) => link.url);
      const columns = [...table.querySelectorAll("thead th")].map((cell) => fragments(cell).join(" / "));
      const rows = [];
      let emptyResults = false;
      let previous;
      for (const row of table.querySelectorAll("tbody > tr")) {
        const cells = [...row.cells].filter((cell) => !hasClass(cell, "sideGapCell"));
        const text = cells.map(fragments);
        if (text.map((values) => values.join(" / ")).join("|") === columns.join("|")) continue;
        if (cells.length === 1 && text[0].join(" ") === "未找到结果") {
          emptyResults = true;
          continue;
        }
        if (cells.length !== columns.length) throw new Error("Report data row has a different column count");
        const from = cells[0];
        const destination = cells[10];
        const sourceLinks = links(from);
        if (sourceLinks.length) {
          previous = { source: sourceLinks.at(-1).url, title: sourceLinks[0].text };
        } else if (text[0].length || !previous) {
          throw new Error("Missing source on row " + (rows.length + 1));
        }
        const mainTarget = [...destination.querySelectorAll("[class]")].find((node) => hasClass(node, "target"));
        const targetNode = mainTarget?.querySelector("a[href]");
        const target = targetNode && resolve(targetNode.getAttribute("href"));
        if (!target) throw new Error("Missing target on row " + (rows.length + 1));
        const anchor = [...destination.querySelectorAll("a[href]")].find((node) =>
          Boolean(node.compareDocumentPosition(mainTarget) & Node.DOCUMENT_POSITION_FOLLOWING)
          && !mainTarget.contains(node),
        );
        const flags = text[10].filter((value) =>
          /^(CONTENT|NOFOLLOW|UGC|SPONSORED|CANONICAL|REDIRECT)$/.test(value),
        );
        rows.push({
          rank: rows.length + 1,
          ...previous,
          sourceCarried: sourceLinks.length === 0,
          target,
          target_domain: base.searchParams.get("target"),
          anchor: anchor ? normalize(anchor.textContent) : "",
          flags,
          type: text[1].join(" / "),
          cells: cells.map((cell, index) => ({ text_fragments: text[index], links: links(cell) })),
        });
      }
      return { columns, rows, emptyResults, markup: table.outerHTML };
    }
    let parsed;
    try { parsed = readTable(table, location.href); } catch { return { state: "loading" }; }
    if (parsed.columns.length !== 14 || parsed.rows.length !== Math.min(100, count) ||
        parsed.emptyResults !== (count === 0)) return { state: "loading" };
    return {
      state: "ready", url: location.href, groups, ...parsed,
      controls: { pageOne: new URL(location.href).searchParams.get("offset") === "0",
        emptyResults: parsed.emptyResults, grouping: "相似组", spam: "最佳链接: 无垃圾邮件",
        pageSize: count > 0 ? "每页 100 个结果" : null,
        filters: buttons.filter(text => /^(反向链接类型|页面类型|参考页平台|参考页标题|锚点|锚文本)/.test(text)).slice(0, 20) }
    };
  }

  async function readReport(browser, job, plan) {
    const tab = await browser.tabs.create({ url: plan.url, active: false });
    const deadline = Date.now() + 42000;
    let reached = false;
    let previous = "";
    try {
      while (Date.now() < deadline) {
        const current = await browser.tabs.get(tab.id);
        if (current.url && current.url !== "about:blank" && new URL(current.url).origin !== job.origin) {
          const login = /\/(?:login|signin|sign-in|sign_in)(?:\/|$)/i.test(new URL(current.url).pathname);
          return { state: login ? "login" : "entry", detail: login ? "取数入口需要登录" : "Ahrefs 未进入配置的取数入口" };
        }
        let snapshot;
        try {
          [{ result: snapshot } = {}] = await browser.scripting.executeScript({
            target: { tabId: tab.id }, func: inspectReport, args: [job.origin]
          });
        } catch { /* Browser is still navigating. */ }
        if (snapshot && snapshot.state !== "entry") reached = true;
        if (snapshot && snapshot.state !== "loading" && snapshot.state !== "ready") return snapshot;
        if (snapshot?.state === "ready" && snapshot.controls.pageOne &&
            settings(new URL(snapshot.url)) === settings(new URL(plan.url))) {
          const fingerprint = JSON.stringify([snapshot.groups, snapshot.columns, snapshot.rows]);
          if (fingerprint === previous) {
            const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot.markup));
            const sha256 = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
            return { state: "ready", data: {
              capture_mode: "live_chrome_dom", report_id: plan.id, target: job.target,
              group: plan.id.startsWith("directory-") ? "directory" : plan.id,
              report_url: snapshot.url, observedAt: new Date().toISOString(),
              group_count_display: snapshot.groups, page_size: PAGE_SIZE, row_count: snapshot.rows.length,
              raw_table_sha256: sha256, raw_table_html: snapshot.markup,
              observed_controls: snapshot.controls, columns: snapshot.columns, rows: snapshot.rows
            }};
          }
          previous = fingerprint;
        } else previous = "";
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return { state: reached ? "report" : "entry",
        detail: reached ? "Ahrefs 首屏或筛选在限时内未就绪" : "Ahrefs 入口读取超时" };
    } finally {
      await browser.tabs.remove(tab.id).catch(() => {});
    }
  }

  async function run(browser, job, post, canRead = () => true) {
    for (const report of job.reports) {
      if (job.gate) {
        const permission = await post({ stage: "ahrefs_authorize", report_id: report.id });
        if (permission.status === "received") continue;
        if (permission.status !== "authorized") return permission;
      }
      if (!(await canRead())) {
        return post({ stage: "ahrefs_pause", report_id: report.id, reason: "report",
          detail: "此设备已关闭 Ahrefs 远程任务、切换站点或撤回读取权限" });
      }
      let captured;
      try { captured = await readReport(browser, job, report); }
      catch { captured = { state: "report", detail: "浏览器读取 Ahrefs 报告失败" }; }
      if (captured.state !== "ready") {
        return post({ stage: "ahrefs_pause", report_id: report.id, reason: captured.state, detail: captured.detail });
      }
      const reply = await post({ stage: "ahrefs_report", report_id: report.id, data: captured.data });
      if (reply.status === "resuming" || reply.status === "done") return reply;
    }
    return post({ stage: "ahrefs_finish" });
  }

  const api = { KIND, normalize, run };
  root.GefeiAhrefsBacklinkJob = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
