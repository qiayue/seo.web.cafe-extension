const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const { KIND, normalize, run } = require("../lib/ahrefs-backlink-job");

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

test("Ahrefs rechecks device permission before opening each report", async () => {
  const job = normalize({ ...request, ahrefs_gate: true, reports: [
    { id: "comment", path }, { id: "directory", path },
  ] }, origin);
  const receipts = [];
  let navigations = 0;
  let canRead = true;
  const browser = {
    tabs: {
      create: async () => { navigations++; return { id: 1 }; },
      get: async () => ({ url: origin + path }),
      remove: async () => {},
    },
    scripting: { executeScript: async () => [{ result: {
      state: "ready", url: origin + path, groups: "1", columns: [],
      rows: [{ source: "https://source.example/" }], markup: "<table></table>", controls: { pageOne: true },
    } }] },
  };
  await run(browser, job, async receipt => {
    receipts.push(receipt);
    if (receipt.stage === "ahrefs_authorize") return { status: "authorized" };
    if (receipt.stage === "ahrefs_report") {
      canRead = false;
      return { status: "received" };
    }
    return { status: "deferred" };
  }, () => canRead);
  assert.equal(navigations, 1);
  assert.equal(receipts.at(-1).stage, "ahrefs_pause");
  assert.equal(receipts.at(-1).report_id, "directory");
  assert.equal(receipts.at(-1).reason, "report");
});

test("Ahrefs pauses for a same-origin sign_in path or visible sign-in form", async () => {
  for (const pathname of ["/sign_in", "/site-explorer/backlinks"]) {
    const receipts = [];
    const document = {
      body: { innerText: "Ahrefs" },
      querySelectorAll: selector => selector === 'input[type="password"]' && pathname !== "/sign_in"
        ? [{ getClientRects: () => [1] }] : [],
    };
    const browser = {
      tabs: { create: async () => ({ id: 1 }), get: async () => ({ url: origin + pathname }), remove: async () => {} },
      scripting: { executeScript: async ({ func }) => [{
        result: runInNewContext("(" + func.toString() + ")(origin)", { origin, document, location: { origin, pathname } }),
      }] },
    };
    await run(browser, normalize(request, origin), async receipt => {
      receipts.push(receipt);
      return { status: "deferred" };
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].stage, "ahrefs_pause");
    assert.equal(receipts[0].reason, "login");
  }
});

test("Ahrefs resends only temporary receipt failures with the same request body", async () => {
  const background = readFileSync(require.resolve("../background.js"), "utf8");
  const api = background.slice(background.indexOf("function agentApi("), background.indexOf("/** 报进度"));
  const receipt = background.slice(background.indexOf("async function sendAhrefsReceipt("), background.indexOf("async function startAhrefsRemoteJob("));
  const requestBodies = [];
  const responses = [
    new Response(JSON.stringify({ ok: false }), { status: 408 }),
    new Response("Unavailable", { status: 503 }),
    new Response(JSON.stringify({ ok: true, status: "received" })),
    new Response("Invalid response"),
    new Response(JSON.stringify({ ok: true, status: "received" })),
    new Response(JSON.stringify({ ok: true })),
    new Response(JSON.stringify({ ok: true, status: "authorized" })),
    new Response(JSON.stringify({ ok: true, status: "authorized" })),
    new Response(JSON.stringify({ ok: true, status: "received" })),
    new Response(JSON.stringify({ ok: false, error: "cancelled" }), { status: 409 }),
    new Response(JSON.stringify({ ok: "false", status: "received", error: "invalid receipt flag" }), { status: 409 }),
  ];
  const send = runInNewContext(api + receipt + "sendAhrefsReceipt", {
    agentConf: async () => ({ token: "local-fixture", server: "https://new.example" }),
    chrome: { runtime: { getManifest: () => ({ version: "0.15.1" }) } },
    fetch: async (url, options) => {
      requestBodies.push(options.body);
      return responses.shift();
    },
    setTimeout: callback => queueMicrotask(callback),
  });
  const body = { stage: "ahrefs_report", report_id: "comment", data: { row_count: 0 } };
  assert.equal((await send(request, body)).status, "received");
  assert.equal(requestBodies.length, 3);
  assert.equal((await send(request, body)).status, "received");
  assert.equal(requestBodies.length, 5);
  assert.equal(new Set(requestBodies).size, 1);
  assert.equal((await send(request, { stage: "ahrefs_authorize", report_id: "comment" })).status, "authorized");
  assert.equal(requestBodies.length, 7);
  assert.equal(requestBodies[5], requestBodies[6]);
  assert.equal((await send(request, body)).status, "received");
  assert.equal(requestBodies.length, 9);
  assert.equal(requestBodies[7], requestBodies[8]);
  await assert.rejects(send(request, body), /cancelled/);
  assert.equal(requestBodies.length, 10);
  await assert.rejects(send(request, body), /invalid receipt flag/);
  assert.equal(requestBodies.length, 11);
});
