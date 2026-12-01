// Read public backlink evidence in the dedicated collector, without using a site session.
(function (root) {
  "use strict";

  const KIND = "backlink_public_page";
  const PERMISSIONS = {
    permissions: ["webRequest", "declarativeNetRequestWithHostAccess"],
    origins: ["http://*/*", "https://*/*"],
  };
  const MAX_BYTES = 2_000_000;
  const MAX_RECEIPT_BYTES = 3_800_000;
  const GRANT_KEY = "backlinkPublicGrant";
  const AGENT = "publicarticleevidence";
  const NETWORK_TIMEOUT = 15000;
  const WINDOW_KEY = "backlinkCaptureWindow";
  const RULE_IDS = Array.from({ length: 20 }, (_, index) => 78101 + index);
  const TYPES = [
    "main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object",
    "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other",
  ];

  function pageUrl(raw, keepFragment = false) {
    if (typeof raw !== "string" || new TextEncoder().encode(raw).length > 2048) return null;
    try {
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
          !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])$/i.test(url.hostname) ||
          /(?:^|\.)(?:local|internal|lan|home|corp|localhost|test|invalid|ahrefs\.com|3ue\.com|web\.cafe)$/i.test(url.hostname)) return null;
      if (!keepFragment) url.hash = "";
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

  function covers(granted, requested) {
    if (granted === "<all_urls>" || granted === requested) return true;
    const pattern = granted.match(/^(\*|https?):\/\/([^/]+)\//);
    const origin = requested.match(/^(https?):\/\/([^/]+)\//);
    if (!pattern || !origin || (pattern[1] !== "*" && pattern[1] !== origin[1])) return false;
    const host = pattern[2];
    return host === "*" || host === origin[2] ||
      (host.startsWith("*.") && (origin[2] === host.slice(2) || origin[2].endsWith(host.slice(1))));
  }

  async function legacyAccess(browser, origins) {
    const [valid, state] = await Promise.all([
      browser.permissions.contains({ origins }), browser.storage.local.get(GRANT_KEY),
    ]);
    const grant = state[GRANT_KEY];
    return valid && (!grant || origins.every(origin => grant.legacyOrigins.some(allowed => covers(allowed, origin))));
  }

  async function requestLegacyAccess(browser, origins) {
    if (!await browser.permissions.request({ origins })) return false;
    const state = await browser.storage.local.get(GRANT_KEY);
    const grant = state[GRANT_KEY];
    if (grant) {
      grant.legacyOrigins = [...new Set([...grant.legacyOrigins, ...origins])];
      await browser.storage.local.set({ [GRANT_KEY]: grant });
    }
    return true;
  }

  async function requestPublicAccess(browser) {
    const state = await browser.storage.local.get(GRANT_KEY);
    if (!state[GRANT_KEY]) {
      const existing = await browser.permissions.getAll();
      await browser.storage.local.set({ [GRANT_KEY]: {
        legacyOrigins: existing.origins || [], previousPermissions: existing.permissions || [],
      } });
    }
    if (await browser.permissions.request(PERMISSIONS)) return true;
    await releasePublicAccess(browser);
    return false;
  }

  async function releasePublicAccess(browser) {
    const state = await browser.storage.local.get(GRANT_KEY);
    const grant = state[GRANT_KEY];
    if (!grant) return;
    const origins = PERMISSIONS.origins.filter(origin => !grant.legacyOrigins.some(allowed => covers(allowed, origin)));
    const permissions = PERMISSIONS.permissions.filter(permission => !grant.previousPermissions.includes(permission));
    if (origins.length || permissions.length) await browser.permissions.remove({ origins, permissions }).catch(() => false);
    const current = await browser.permissions.getAll();
    if (origins.every(origin => !current.origins?.some(allowed => covers(allowed, origin)))) await browser.storage.local.remove(GRANT_KEY);
  }

  async function bodyBytes(response, limit) {
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) return null;
        chunks.push(value);
      }
      const result = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  function base64(bytes) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 16384) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
    }
    return btoa(binary);
  }

  async function read(browser, url, limit = MAX_BYTES, asText = false) {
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
      const body = await bodyBytes(response, limit);
      if (body === null) return { state: "truncated_html" };
      return { state: "http", status, mime: response.headers.get("content-type") || "",
        ...(asText ? { body: new TextDecoder().decode(body) } : { body_b64: base64(body) }) };
    } catch {
      return redirect ? { state: "redirect", redirect } : { state: "browser_network_error" };
    } finally {
      browser.webRequest.onHeadersReceived.removeListener(receive);
    }
  }

  function robotsAllowed(contents, path) {
    const octets = value => value.replace(/[^\x00-\x7f]/gu, encodeURIComponent)
      .replace(/%([\da-f]{2})/gi, (_, code) => {
        const ascii = String.fromCharCode(Number.parseInt(code, 16));
        return /[a-z\d._~-]/i.test(ascii) ? ascii : "%" + code.toUpperCase();
      });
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
    const scores = groups.map(group => Math.max(-1,
      ...group.agents.map(agent => agent === "*" ? 0 : agent && AGENT.startsWith(agent) ? agent.length : -1)));
    const relevant = groups.filter((_, index) => scores[index] >= 0 && scores[index] === Math.max(...scores));
    let winner;
    for (const rule of relevant.flatMap(group => group.rules)) {
      const value = octets(rule.value);
      const anchor = value.endsWith("$");
      const pattern = (anchor ? value.slice(0, -1) : value).split("*")
        .map(chunk => chunk.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join(".*");
      if (!new RegExp("^" + pattern + (anchor ? "$" : "")).test(octets(path))) continue;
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

  function extractRendered({ directory, targets, snapshot }) {
    if (document.querySelector('input[type="password"]')) return { state: "login_required" };
    if (document.querySelector("#challenge-form, #cf-challenge-running, .cf-turnstile") ||
        /^(just a moment|attention required|access denied|request blocked)/i.test(document.title)) {
      return { state: "blocked" };
    }
    const status = performance.getEntriesByType("navigation")[0]?.responseStatus;
    if (!document.documentElement || !document.body || !document.body.innerText.trim()) return { state: "render_empty" };
    if (status && status !== 200) return { state: "http", status };
    function key(raw) {
      const parsed = new URL(raw);
      const query = [...parsed.searchParams].filter(([key]) => !key.toLowerCase().startsWith("utm_"));
      query.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
      return JSON.stringify([parsed.hostname.replace(/^www\./, ""), parsed.pathname.replace(/\/$/, ""), query, parsed.hash]);
    }
    function shown(link) {
      for (let node = link; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (node.hidden || node.getAttribute("aria-hidden") === "true" ||
            style.display === "none" || ["hidden", "collapse"].includes(style.visibility)) return false;
      }
      return true;
    }
    const wanted = new Set(targets.map(key));
    const links = [...document.querySelectorAll("a[href]")];
    for (const link of links) {
      if (/^https?:$/.test(link.protocol) && (!directory || shown(link))) wanted.delete(key(link.href));
    }
    const ready = targets.length ? wanted.size === 0
      : !!document.querySelector('[id^="comment-"], [data-comment-id], [data-post-id], .PostStream-item');
    if (!snapshot) {
      if (!ready) window.scrollBy(0, Math.max(250, innerHeight * 0.75));
      return { ready };
    }
    const clone = document.documentElement.cloneNode(true);
    if (directory) {
      const copies = clone.querySelectorAll("a[href]");
      links.forEach((link, index) => { if (!shown(link)) copies[index].removeAttribute("href"); });
      for (const script of clone.querySelectorAll('script:not([type="application/ld+json"])')) script.remove();
    }
    for (const field of clone.querySelectorAll("input[value]")) field.removeAttribute("value");
    for (const frame of clone.querySelectorAll("iframe")) frame.removeAttribute("srcdoc");
    const incomplete = /^(loading|please wait)[. …]*$/i.test(document.title.trim()) ||
      (!directory && !ready && (targets.length > 0 || !!document.querySelector(".PostStream")));
    return { state: "http", status: 200, mime: document.contentType, body: clone.outerHTML, incomplete };
  }

  async function render(browser, url, job) {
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
      const escape = value => value.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
      const origin = escape(url.origin);
      const assets = (Array.isArray(job.assets) ? job.assets : []).slice(0, 16).map(value => pageUrl(value))
        .filter(asset => asset && asset.origin !== url.origin);
      const targets = (Array.isArray(job.targets) ? job.targets : []).slice(0, 100).map(value => pageUrl(value, true))
        .filter(Boolean).map(target => target.href);
      await browser.declarativeNetRequest.updateSessionRules({ addRules: [
        { id: RULE_IDS[0], priority: 1, action: { type: "block" }, condition },
        { id: RULE_IDS[1], priority: 2, action: { type: "allow" },
          condition: { ...condition, resourceTypes: TYPES.filter(type => !["main_frame", "sub_frame"].includes(type)),
            regexFilter: "^" + origin + "/", isUrlFilterCaseSensitive: true, requestMethods: ["get", "head"] } },
        { id: RULE_IDS[2], priority: 3, action: { type: "modifyHeaders",
          requestHeaders: ["cookie", "authorization", "referer"].map(header => ({ header, operation: "remove" })),
          responseHeaders: ["set-cookie", "clear-site-data"].map(header => ({ header, operation: "remove" })) },
        condition },
        { id: RULE_IDS[3], priority: 2, action: { type: "allow" },
          condition: { tabIds: [id], resourceTypes: ["main_frame"], requestMethods: ["get", "head"],
            regexFilter: "^" + escape(url.href) + "$", isUrlFilterCaseSensitive: true } },
        ...assets.map((asset, index) => ({
          id: RULE_IDS[index + 4], priority: 2, action: { type: "allow" },
          condition: { tabIds: [id], resourceTypes: ["script", "stylesheet"], requestMethods: ["get", "head"],
            regexFilter: "^" + escape(asset.href) + "$", isUrlFilterCaseSensitive: true },
        })),
      ] });
      await browser.tabs.update(id, { url: url.href });
      const deadline = Date.now() + 14000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const tab = await browser.tabs.get(id);
        if (tab.status !== "complete" || tab.url === "about:blank") continue;
        if (pageUrl(tab.url)?.href !== url.href) return { state: "rendered_source_changed" };
        const args = { directory: job.mode === "render_directory", targets };
        const [probe] = await browser.scripting.executeScript({ target: { tabId: id }, func: extractRendered,
          args: [{ ...args, snapshot: false }] });
        if (probe?.result?.state) return probe.result;
        if (!probe?.result?.ready && Date.now() + 800 < deadline) continue;
        const [entry] = await browser.scripting.executeScript({ target: { tabId: id }, func: extractRendered,
          args: [{ ...args, snapshot: true }] });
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
    if (job.kind !== KIND || !url || !["read", "render", "render_directory", "redirect"].includes(job.mode)) return { state: "unsupported_public_url" };
    if (!await enabled(browser)) return { state: "site_permission_required" };
    // Robots redirects are not followed automatically. Keep the result distinct from access to the article itself.
    const robots = await read(browser, new URL("/robots.txt", url), 500000, true);
    if (robots.status === 200 && robots.body && !/<html[\s>]/i.test(robots.body.slice(0, 500))) {
      if (!robotsAllowed(robots.body, url.pathname + url.search)) return { state: "robots_denied" };
    } else if (![200, 404, 410].includes(robots.status)) {
      return { state: "robots_unavailable" };
    }
    const result = job.mode.startsWith("render") ? await render(browser, url, job) : await read(browser, url);
    if (job.mode === "redirect") delete result.body_b64;
    if (result.body) result.body = result.body.replaceAll("\0", "");
    if (new TextEncoder().encode(JSON.stringify(result)).length > MAX_RECEIPT_BYTES) return { state: "truncated_html" };
    return result;
  }

  const api = { KIND, PERMISSIONS, pageUrl, enabled, legacyAccess, requestLegacyAccess, requestPublicAccess,
    releasePublicAccess, robotsAllowed, run };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.BacklinkBrowserJob = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
