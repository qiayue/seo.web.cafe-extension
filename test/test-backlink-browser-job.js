const assert = require("node:assert/strict");
const test = require("node:test");
const source = require("../lib/backlink-browser-job");

test("public jobs accept ordinary HTTP URLs and reject session, LAN and provider URLs", () => {
  assert.equal(source.pageUrl("https://example.com/comments/#reader").href, "https://example.com/comments/");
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
});
