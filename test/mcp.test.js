"use strict";
// End to end: an agent talks to bin/secret-drop.js over stdio, the user pastes
// on the page, the agent hears it's done and never sees the value.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BIN = path.join(__dirname, "..", "bin", "secret-drop.js");

function agent(home) {
  const child = spawn(process.execPath, [BIN], { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, SECRET_DROP_OPEN: "0" }, stdio: ["pipe", "pipe", "inherit"] });
  let buf = "";
  let next = 1;
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const tool = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { text: r.result.content[0].text, isError: !!r.result.isError };
  };
  const exited = new Promise((r) => child.on("exit", r));
  return { rpc, tool, close: () => (child.stdin.end(), exited) };
}

test("an agent asks, the user pastes on the page, the agent hears it's done", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drop-mcp-")));
  execFileSync("git", ["init", "-q", home]);
  fs.writeFileSync(path.join(home, ".gitignore"), ".env\n");
  const a = agent(home);
  try {
    const init = await a.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } });
    assert.equal(init.result.serverInfo.name, "secret-drop");
    assert.match(init.result.instructions, /Never ask the user to paste/);
    const names = (await a.rpc("tools/list", {})).result.tools.map((t) => t.name);
    assert.deepEqual(names, ["request_secret", "wait_for_secret", "check_secret", "list_secret_requests", "cancel_secret_request"]);

    const env = path.join(home, ".env");
    const asked = await a.tool("request_secret", { destination: "env", path: env, key: "STRIPE_KEY", reason: "Stripe for checkout", wait_seconds: 0 });
    assert.match(asked.text, /^Waiting for the user/);
    // No browser in tests, so the agent is handed the link to give the user.
    const url = /give the user this link to open on this computer: (\S+)/.exec(asked.text)[1];
    const id = /"request_id": "([^"]+)"/.exec(asked.text)[1];

    // The user, on the page.
    const { pending } = await (await fetch(`${url}api/requests`)).json();
    assert.equal(pending[0].from.client, "claude-code");
    const pasted = await fetch(`${url}api/requests/${id}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "sk_test_abcdef123456\n" }) });
    assert.equal(pasted.status, 200);

    const done = await a.tool("wait_for_secret", { request_id: id, wait_seconds: 5 });
    assert.match(done.text, /^Done: the user pasted it/);
    assert.ok(!done.text.includes("sk_test_abcdef123456"));
    assert.equal(fs.readFileSync(env, "utf8"), "STRIPE_KEY=sk_test_abcdef123456\n");
    assert.match((await a.tool("check_secret", { path: env, key: "STRIPE_KEY" })).text, /^STRIPE_KEY is set/);

    const bad = await a.tool("request_secret", { destination: "env", path: ".env", key: "K", reason: "r" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /absolute path/);
    const outside = await a.tool("request_secret", { destination: "env", path: "/etc/x.env", key: "K", reason: "r" });
    assert.match(outside.text, /inside your home folder/);
  } finally {
    await a.close();
  }
  // The log has what went where, not what it was.
  const log = fs.readFileSync(path.join(home, ".secret-drop", "log.jsonl"), "utf8");
  assert.match(log, /"status":"delivered"/);
  assert.ok(!log.includes("sk_test_abcdef123456"));
});
