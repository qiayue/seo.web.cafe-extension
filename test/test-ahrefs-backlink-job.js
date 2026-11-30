const assert = require("node:assert/strict");
const test = require("node:test");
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
