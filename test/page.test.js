"use strict";
// The paste page: only this computer, only with the token, only from its own origin.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { SecretDrop } = require("../src/core");
const { startPage } = require("../src/page");

function request(url, { method = "GET", headers = {}, body } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

test("the page only answers its own token, host and origin", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "drop-page-"));
  const drop = new SecretDrop({ home });
  const page = await startPage(drop);
  try {
    assert.match(page.url, /^http:\/\/127\.0\.0\.1:\d+\/s\/[\w-]{32}\/$/);
    const html = await request(page.url);
    assert.equal(html.status, 200);
    assert.match(html.headers["content-security-policy"], /script-src 'self'/);
    assert.equal(html.headers["x-frame-options"], "DENY");
    assert.match(html.text, /Secret drop/);
    assert.equal((await request(page.url.replace(/\/s\/[^/]+\//, "/s/wrong-token/"))).status, 404);
    assert.equal((await request(page.url, { headers: { host: "evil.example:80" } })).status, 421);

    const r = drop.create({ destination: "env", path: path.join(home, ".env"), key: "API_KEY", reason: "tests" }, { client: "claude-code", cwd: home });
    const list = JSON.parse((await request(`${page.url}api/requests`)).text);
    assert.equal(list.pending[0].id, r.id);
    assert.match(list.pending[0].check.facts[0], /Creates \.env/);
    assert.equal(page.isOpen(), true);

    const submit = `${page.url}api/requests/${r.id}/submit`;
    const body = JSON.stringify({ value: "sk-live-123456" });
    assert.equal((await request(submit, { method: "POST", body, headers: { "content-type": "text/plain" } })).status, 415);
    assert.equal((await request(submit, { method: "POST", body, headers: { "content-type": "application/json", origin: "https://evil.example" } })).status, 403);
    const ok = await request(submit, { method: "POST", body, headers: { "content-type": "application/json", origin: new URL(page.url).origin } });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.text).status, "delivered");
    assert.ok(!ok.text.includes("sk-live-123456"), "the value never comes back out");
    assert.equal(fs.readFileSync(path.join(home, ".env"), "utf8"), "API_KEY=sk-live-123456\n");
    assert.equal((await request(submit, { method: "POST", body, headers: { "content-type": "application/json" } })).status, 400);
  } finally {
    await page.close();
  }
});
