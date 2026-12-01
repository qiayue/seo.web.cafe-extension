const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const test = require("node:test");
const source = require("../lib/backlink-browser-job");

test("public jobs accept ordinary HTTP URLs and reject session, LAN and provider URLs", () => {
  assert.equal(source.pageUrl("https://example.com/comments/#reader").href, "https://example.com/comments/");
  assert.equal(source.pageUrl("https://example.com/comments/#reader", true).hash, "#reader");
  for (const url of [
    "http://localhost/", "http://127.0.0.1/", "http://[::1]/", "http://box.lan/", "https://example.com:8123/",
    "https://u:p@example.com/", "https://new.web.cafe/", "https://example.3ue.com/", "file:///tmp/local",
  ]) assert.equal(source.pageUrl(url), null);
});

test("public page permission is checked after explicit opt-in", async () => {
  const checks = [];
  const browser = {
    storage: { local: { get: async () => ({ agentBacklinkPagesOn: false }) } },
    permissions: { contains: async options => { checks.push(options); return false; } },
  };
  assert.equal(await source.enabled(browser), false);
  assert.equal(checks.length, 0);
  browser.storage.local.get = async () => ({ agentBacklinkPagesOn: true });
  assert.equal(await source.enabled(browser), false);
  assert.deepEqual(checks, [source.PERMISSIONS]);
});

test("robots prevents the collector from opening disallowed public pages", () => {
  assert.equal(source.robotsAllowed("User-agent: *\nDisallow: /private\nAllow: /private/public", "/private/x"), false);
  assert.equal(source.robotsAllowed("User-agent: *\nDisallow: /private\nAllow: /private/public", "/private/public"), true);
  assert.equal(source.robotsAllowed("User-agent: *\nAllow: /\nUser-agent: PublicArticleEvidence\nDisallow: /", "/"), false);
  assert.equal(source.robotsAllowed("User-agent: *\nDisallow: /文章/", new URL("https://example.com/文章/").pathname), false);
});

test("public-page grants cannot authorize a different capability and release preserves legacy permissions", async () => {
  const permission = { origins: ["https://pro.similarweb.com/*"], permissions: ["storage"] };
  const storage = {};
  const browser = {
    storage: { local: {
      get: async key => ({ [key]: storage[key] }),
      set: async values => Object.assign(storage, values),
      remove: async key => delete storage[key],
    } },
    permissions: {
      getAll: async () => ({ origins: [...permission.origins], permissions: [...permission.permissions] }),
      request: async options => {
        permission.origins.push(...(options.origins || []));
        permission.permissions.push(...(options.permissions || []));
        return true;
      },
      contains: async () => true,
      remove: async options => {
        permission.origins = permission.origins.filter(origin => !options.origins.includes(origin));
        permission.permissions = permission.permissions.filter(name => !options.permissions.includes(name));
        return true;
      },
    },
  };
  assert.equal(await source.requestPublicAccess(browser), true);
  assert.equal(await source.legacyAccess(browser, ["https://pro.similarweb.com/*"]), true);
  assert.equal(await source.legacyAccess(browser, ["https://ahrefs.3ue.com/*"]), false);
  await source.requestLegacyAccess(browser, ["https://app.ahrefs.com/*"]);
  assert.equal(await source.legacyAccess(browser, ["https://app.ahrefs.com/*"]), true);
  await source.releasePublicAccess(browser);
  assert.deepEqual(permission, { origins: ["https://pro.similarweb.com/*", "https://app.ahrefs.com/*"], permissions: ["storage"] });
});

test("a missing directory target does not hide other visible entries", () => {
  const script = readFileSync(require.resolve("../lib/backlink-browser-job"), "utf8");
  const body = script.slice(script.indexOf("function extractRendered"), script.indexOf("async function render"));
  const link = { protocol: "https:", href: "https://example.com/#entry", getAttribute: () => null };
  const clone = { querySelectorAll: () => [], outerHTML: "<html>Directory</html>" };
  const document = {
    title: "Directory", body: { innerText: "Directory entries" }, contentType: "text/html",
    documentElement: { cloneNode: () => clone }, querySelector: () => null, querySelectorAll: () => [link],
  };
  const render = runInNewContext("(" + body.trim() + ")", { document, URL,
    performance: { getEntriesByType: () => [{ responseStatus: 200 }] },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }) });
  assert.equal(render({ directory: true, snapshot: true,
    targets: ["https://example.com/#entry", "https://example.net/#missing"] }).incomplete, false);
});
