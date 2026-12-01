// Read public backlink evidence in the dedicated collector, without using a site session.
(function (root) {
  "use strict";

  const KIND = "backlink_public_page";
  const PERMISSIONS = {
    permissions: ["webRequest", "declarativeNetRequestWithHostAccess"],
    origins: ["http://*/*", "https://*/*"],
  };
  const MAX_BYTES = 2_000_000;
  const AGENT = "publicarticleevidence";
  const NETWORK_TIMEOUT = 15000;
  const WINDOW_KEY = "backlinkCaptureWindow";
  const RULE_IDS = [78101, 78102, 78103];
  const TYPES = [
    "main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
    "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other",
  ];

  function pageUrl(raw) {
    if (typeof raw !== "string" || new TextEncoder().encode(raw).length > 2048) return null;
    try {
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
          !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])$/i.test(url.hostname) ||
          /(?:^|\.)(?:local|internal|lan|home|corp|localhost|test|invalid|ahrefs\.com|3ue\.com|web\.cafe)$/i.test(url.hostname)) return null;
      url.hash = "";
      return url;
    } catch {
      return null;
    }
  }

  async function enabled(browser) {
    const settings = await browser.storage.local.get(["agentBacklinkPagesOn"]);
    return settings.agentBacklinkPagesOn === true &&
      await browser.permissions.contains(PERMISSIONS).catch(() => false);
  }

  async function bodyText(response, limit = MAX_BYTES) {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        bytes += value.byteLength;
        if (bytes > limit) return null;
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async function read(browser, url, limit) {
    let redirect = null;
    const ownOrigin = browser.runtime.getURL("").replace(/\/$/, "");
    const receive = (details) => {
      if (details.tabId !== -1 || details.url !== url.href || details.initiator !== ownOrigin ||
          ![301, 302, 303, 307, 308].includes(details.statusCode)) return;
      const location = details.responseHeaders?.find(header => header.name.toLowerCase() === "location")?.value;
      if (location) {
        const next = pageUrl(new URL(location, url).href);
        if (next) redirect = [details.statusCode, next.href];
      }
    };
    browser.webRequest.onHeadersReceived.addListener(receive, { urls: [url.origin + "/*"] }, ["responseHeaders"]);
    try {
      const response = await fetch(url.href, {
        credentials: "omit", redirect: "manual", cache: "no-store", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(NETWORK_TIMEOUT),
      });
      if (redirect) return { state: "redirect", redirect };
      if (response.type === "opaqueredirect") return { state: "redirect_unavailable" };
      const status = response.status;
      if (status !== 200) return { state: "http", status };
      const body = await bodyText(response, limit);
      if (body === null) return { state: "truncated_html" };
      return { state: "http", status, mime: response.headers.get("content-type") || "", body };
    } catch {
      return redirect ? { state: "redirect", redirect } : { state: "browser_network_error" };
    } finally {
      browser.webRequest.onHeadersReceived.removeListener(receive);
    }
  }

  function robotsAllowed(contents, path) {
    const groups = [];
    let agents = [];
    let rules = [];
    for (const raw of contents.split(/\r?\n/)) {
      const line = raw.split("#", 1)[0].trim();
      const match = line.match(/^([a-z-]+)\s*:\s*(.*?)\s*$/i);
      if (!match) continue;
      const name = match[1].toLowerCase();
      const value = match[2];
      if (name === "user-agent") {
        if (rules.length) {
          groups.push({ agents, rules });
          agents = [];
          rules = [];
        }
        agents.push(value.toLowerCase());
      } else if ((name === "allow" || name === "disallow") && agents.length && value) {
        rules.push({ name, value });
      }
    }
    if (agents.length) groups.push({ agents, rules });
    const specific = groups.filter(group => group.agents.some(agent => agent !== "*" && agent && AGENT.startsWith(agent)));
    const relevant = specific.length ? specific : groups.filter(group => group.agents.includes("*"));
    let winner;
    for (const rule of relevant.flatMap(group => group.rules)) {
      const anchor = rule.value.endsWith("$");
      const pattern = (anchor ? rule.value.slice(0, -1) : rule.value).split("*")
        .map(chunk => chunk.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join(".*");
      if (!new RegExp("^" + pattern + (anchor ? "$" : "")).test(path)) continue;
      if (!winner || rule.value.length > winner.value.length ||
          rule.value.length === winner.value.length && rule.name === "allow") winner = rule;
    }
    return winner?.name !== "disallow";
  }

  async function cleanup(browser) {
    const previous = await browser.storage.session.get(WINDOW_KEY);
    if (Number.isInteger(previous[WINDOW_KEY])) await browser.windows.remove(previous[WINDOW_KEY]).catch(() => {});
    await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: RULE_IDS });
    await browser.storage.session.remove(WINDOW_KEY);
  }

  function extractRendered() {
    if (document.querySelector('input[type="password"]')) return { state: "login_required" };
    if (document.querySelector("#challenge-form, #cf-challenge-running, .cf-turnstile") ||
        /^(just a moment|attention required|access denied|request blocked)/i.test(document.title)) {
      return { state: "blocked" };
    }
    const status = performance.getEntriesByType("navigation")[0]?.responseStatus;
    if (!document.documentElement || !document.body || !document.body.innerText.trim()) return { state: "render_empty" };
    if (status && status !== 200) return { state: "http", status };
    const snapshot = document.documentElement.cloneNode(true);
    for (const field of snapshot.querySelectorAll("input[value]")) field.removeAttribute("value");
    for (const frame of snapshot.querySelectorAll("iframe")) frame.removeAttribute("srcdoc");
    return { state: "http", status: 200, mime: document.contentType, body: snapshot.outerHTML };
  }

  async function render(browser, url) {
    await cleanup(browser);
    if (!await browser.extension.isAllowedIncognitoAccess() ||
        (await browser.windows.getAll()).some(window => window.incognito)) {
      return { state: "isolated_browser_unavailable" };
    }
    const window = await browser.windows.create({ url: "about:blank", incognito: true, focused: false });
    const id = window?.tabs?.[0]?.id;
    if (!window?.incognito || !Number.isInteger(id)) {
      if (Number.isInteger(window?.id)) await browser.windows.remove(window.id).catch(() => {});
      return { state: "browser_tab_unavailable" };
    }
    await browser.storage.session.set({ [WINDOW_KEY]: window.id });
    try {
      const condition = { tabIds: [id], resourceTypes: TYPES };
      const origin = url.origin.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
      await browser.declarativeNetRequest.updateSessionRules({ addRules: [
        { id: RULE_IDS[0], priority: 1, action: { type: "block" }, condition },
        { id: RULE_IDS[1], priority: 2, action: { type: "allow" },
          condition: { ...condition, regexFilter: "^" + origin + "/", requestMethods: ["get", "head"] } },
        { id: RULE_IDS[2], priority: 3, action: { type: "modifyHeaders",
          requestHeaders: ["cookie", "authorization", "referer"].map(header => ({ header, operation: "remove" })),
          responseHeaders: ["set-cookie", "clear-site-data"].map(header => ({ header, operation: "remove" })) },
        condition },
      ] });
      await browser.tabs.update(id, { url: url.href });
      const deadline = Date.now() + 14000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const tab = await browser.tabs.get(id);
        if (tab.status !== "complete" || tab.url === "about:blank") continue;
        if (pageUrl(tab.url)?.href !== url.href) return { state: "rendered_source_changed" };
        await new Promise(resolve => setTimeout(resolve, 1500));
        const [entry] = await browser.scripting.executeScript({ target: { tabId: id }, func: extractRendered });
        if (pageUrl((await browser.tabs.get(id)).url)?.href !== url.href) return { state: "rendered_source_changed" };
        const result = entry?.result || { state: "render_empty" };
        if (result.body && new TextEncoder().encode(result.body).length > MAX_BYTES) return { state: "truncated_html" };
        return result;
      }
      return { state: "browser_timeout" };
    } catch {
      return { state: "browser_read_error" };
    } finally {
      await cleanup(browser);
    }
  }

  async function run(browser, job) {
    const url = pageUrl(job.url);
    if (job.kind !== KIND || !url || !["read", "render", "redirect"].includes(job.mode)) return { state: "unsupported_public_url" };
    if (!await enabled(browser)) return { state: "site_permission_required" };
    // Robots redirects are not followed automatically. Keep the result distinct from access to the article itself.
    const robots = await read(browser, new URL("/robots.txt", url), 500000);
    if (robots.status === 200 && robots.body && !/<html[\s>]/i.test(robots.body.slice(0, 500))) {
      if (!robotsAllowed(robots.body, url.pathname + url.search)) return { state: "robots_denied" };
    } else if (![200, 404, 410].includes(robots.status)) {
      return { state: "robots_unavailable" };
    }
    const result = job.mode === "render" ? await render(browser, url) : await read(browser, url);
    if (job.mode === "redirect") delete result.body;
    return result;
  }

  const api = { KIND, PERMISSIONS, pageUrl, enabled, robotsAllowed, run };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.BacklinkBrowserJob = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
