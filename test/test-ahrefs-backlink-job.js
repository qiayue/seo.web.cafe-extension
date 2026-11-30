const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const { KIND, normalize } = require("../lib/ahrefs-backlink-job");

const origin = "https://app.ahrefs.com";
const path = "/site-explorer/backlinks?target=demo.example&mode=subdomains&offset=0&limit=100&grouping=group-similar&bestFilter=nonSpammy&sort=Traffic&sortDirection=desc";
const request = { kind: KIND, site: "ahrefs", target: "demo.example", batch_id: "a".repeat(32),
  requestId: "b".repeat(32), reports: [{ id: "comment", path }] };

test("Ahrefs uses the configured origin and the exact planned backlink report", () => {
  const job = normalize(request, origin);
  assert.equal(job.reports[0].url, origin + path);
  assert.equal(job.batch_id, request.batch_id);
  assert.deepEqual(normalize({ ...request, reports: [] }, origin).reports, []);
});

test("Ahrefs rejects other targets, pages, paths and duplicate report identifiers", () => {
  for (const bad of [
    path.replace("demo.example", "different.example"),
    path.replace("offset=0", "offset=100"),
    path.replace("site-explorer/backlinks", "site-explorer/overview"),
    path + "&offset=100",
    "https://elsewhere.example" + path,
  ]) assert.throws(() => normalize({ ...request, reports: [{ id: "comment", path: bad }] }, origin));
  assert.throws(() => normalize({ ...request, reports: [...request.reports, ...request.reports] }, origin));
  assert.throws(() => normalize(request, "http://example.test"));
});

test("Ahrefs preserves populated filters on browsers with name-only URLSearchParams.delete", async () => {
  class LegacySearchParams extends URLSearchParams {
    delete(key) {
      super.delete(key);
    }
  }

  const sandbox = {
    module: { exports: {} },
    URL,
    URLSearchParams: LegacySearchParams,
    crypto: webcrypto,
    TextEncoder,
    setTimeout: callback => queueMicrotask(callback),
  };
  runInNewContext(readFileSync(require.resolve("../lib/ahrefs-backlink-job"), "utf8"), sandbox);
  const api = sandbox.module.exports;
  const planned = new URL(path, origin);
  planned.searchParams.set("anchorRules", "expected-filter");
  const wrong = new URL(planned);
  wrong.searchParams.set("anchorRules", "wrong-filter");
  const matching = new URL(planned);
  matching.searchParams.append("anchorRules", "");
  matching.searchParams.set("hiddenColumns", "");
  const job = api.normalize({ ...request, reports: [{ id: "comment", path: planned.pathname + planned.search }] }, origin);
  const snapshots = [wrong, wrong, matching, matching];
  const browser = {
    tabs: {
      create: async () => ({ id: 1 }),
      get: async () => ({ url: planned.href }),
      remove: async () => {},
    },
    scripting: {
      executeScript: async () => {
        const url = snapshots.shift();
        if (!url) return [{ result: { state: "quota", detail: "test snapshots exhausted" } }];
        return [{ result: {
          state: "ready",
          url: url.href,
          groups: "1",
          columns: [],
          rows: [{ source: "https://source.example/" }],
          markup: "<table></table>",
          controls: { pageOne: true },
        } }];
      },
    },
  };
  const receipts = [];
  await api.run(browser, job, async receipt => {
    receipts.push(receipt);
    return { status: receipt.stage === "ahrefs_report" ? "received" : "done" };
  });

  assert.deepEqual(receipts.map(receipt => receipt.stage), ["ahrefs_report", "ahrefs_finish"]);
  assert.equal(receipts[0].data.report_url, matching.href);
  assert.equal(snapshots.length, 0);
});
