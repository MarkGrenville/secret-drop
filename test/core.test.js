"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sd = require("../src/core");

// A throwaway "home" (requests must point inside home) that's also a git repo.
function sandbox({ git = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "drop-"));
  if (git) {
    execFileSync("git", ["init", "-q", home]);
    fs.writeFileSync(path.join(home, ".gitignore"), ".env\n");
  }
  return home;
}

const SECRET = "sk_test_51Hx$AbC 'q' #z";

test("requests are checked before anything pops up", () => {
  const home = sandbox({ git: false });
  const ok = sd.normalizeRequest({ destination: "env", path: "~/app/.env", key: "STRIPE_KEY", reason: "tests" }, { home });
  assert.equal(ok.path, path.join(home, "app", ".env"));
  assert.equal(ok.status, "waiting");
  assert.equal(ok.multiline, false);
  const bad = (input, re) => assert.throws(() => sd.normalizeRequest({ reason: "r", ...input }, { home }), re);
  bad({ destination: "env", path: ".env", key: "K" }, /absolute path/);
  bad({ destination: "env", path: "/etc/passwd", key: "K" }, /inside your home/);
  bad({ destination: "env", path: `${home}/../x/.env`, key: "K" }, /inside your home/);
  bad({ destination: "env", path: `${home}/.env`, key: "1BAD" }, /env var name/);
  bad({ destination: "env", path: `${home}/.env`, key: "K", reason: "" }, /reason is required/);
  bad({ destination: "nope" }, /destination must be/);
  bad({ destination: "file", path: `${home}/f`, placeholder: "XX" }, /at least 4/);
  bad({ destination: "command", command: "gh secret set X", cwd: home, pass_as: "env", env_name: "TOKEN" }, /never uses \$TOKEN/);
  bad({ destination: "env", path: `${home}/.env`, key: "K", notify_url: "http://example.com/hook" }, /notify_url/);
  assert.equal(sd.normalizeRequest({ destination: "env", path: `${home}/.env`, key: "K", reason: "r", notify_url: "http://127.0.0.1:9/x" }, { home }).notifyUrl, "http://127.0.0.1:9/x");
  assert.equal(sd.normalizeRequest({ destination: "file", path: `${home}/key.pem`, reason: "r" }, { home }).multiline, true);
});

test("upsertEnv adds or replaces one key and keeps everything else", () => {
  assert.deepEqual(sd.upsertEnv("", "A", "1"), { text: "A=1\n", action: "added" });
  const before = "# keys\nexport API_KEY=old # comment\nOTHER=keep\n\nPEM=\"-----BEGIN\nline\n-----END\"\nLAST=1";
  const r = sd.upsertEnv(before, "API_KEY", "new");
  assert.equal(r.action, "replaced");
  assert.equal(r.text, "# keys\nexport API_KEY=new\nOTHER=keep\n\nPEM=\"-----BEGIN\nline\n-----END\"\nLAST=1\n");
  // An old multi-line value is replaced whole, not left half there.
  assert.equal(sd.upsertEnv(before, "PEM", "x").text, "# keys\nexport API_KEY=old # comment\nOTHER=keep\n\nPEM=x\nLAST=1\n");
  assert.equal(sd.upsertEnv("A=1\r\nB=2\r\n", "B", "3").text, "A=1\r\nB=3\r\n");
  assert.equal(sd.upsertEnv("# API_KEY=commented\n", "API_KEY", "v").text, "# API_KEY=commented\nAPI_KEY=v\n");
});

test("values are quoted so dotenv reads them back unchanged", () => {
  assert.equal(sd.formatEnvValue("abc123-_.:/+=@"), "abc123-_.:/+=@");
  assert.equal(sd.formatEnvValue("has space #and $dollar"), "'has space #and $dollar'");
  assert.equal(sd.formatEnvValue("it's"), `"it's"`);
  assert.equal(sd.formatEnvValue("a\nb"), `"a\\nb"`);
  for (const v of ["plain", "with space", "a#b", "x$y", "it's", SECRET]) {
    const { text } = sd.upsertEnv("", "K", v);
    assert.equal(sd.envValue(text, "K"), v, `round trip of ${v}`);
  }
});

test("redact blanks the secret and its common encodings", () => {
  const out = `token=${SECRET}\nb64=${Buffer.from(SECRET).toString("base64")}\nurl=${encodeURIComponent(SECRET)}\nok`;
  const r = sd.redact(out, SECRET);
  assert.ok(!r.includes(SECRET));
  assert.ok(!r.includes(Buffer.from(SECRET).toString("base64")));
  assert.equal(r, "token=[secret]\nb64=[secret]\nurl=[secret]\nok");
});

test("env delivery writes a 0600 file and reports git status", async () => {
  const home = sandbox();
  const req = sd.normalizeRequest({ destination: "env", path: `${home}/.env`, key: "STRIPE_KEY", reason: "r" }, { home });
  const pre = await sd.inspect(req);
  assert.match(pre.facts[0], /Creates \.env/);
  assert.equal(pre.git, "ignored");
  assert.deepEqual(pre.warnings, []);

  const r = await sd.deliver(req, `  ${SECRET}\n`);
  assert.equal(r.ok, true);
  assert.equal(r.git, "ignored");
  assert.equal(fs.statSync(path.join(home, ".env")).mode & 0o777, 0o600);
  assert.equal(sd.envValue(fs.readFileSync(path.join(home, ".env"), "utf8"), "STRIPE_KEY"), SECRET); // trimmed
  assert.ok(!JSON.stringify(r).includes(SECRET));

  // A file git would pick up gets a warning, before and after.
  const loose = sd.normalizeRequest({ destination: "env", path: `${home}/config.env`, key: "K", reason: "r" }, { home });
  assert.equal((await sd.inspect(loose)).git, "not-ignored");
  assert.match((await sd.deliver(loose, "v")).warning, /isn't in \.gitignore/);

  const c = await sd.check({ path: `${home}/.env`, key: "STRIPE_KEY" }, { home });
  assert.equal(c.hasValue, true);
  assert.ok(!JSON.stringify(c).includes(SECRET));
  assert.equal((await sd.check({ path: `${home}/.env`, key: "MISSING" }, { home })).keyPresent, false);
});

test("file delivery: placeholders, whole files, no surprise overwrites", async () => {
  const home = sandbox({ git: false });
  const cfg = path.join(home, "config.yaml");
  fs.writeFileSync(cfg, "token: __TOKEN__\nagain: __TOKEN__\n", { mode: 0o644 });
  const ph = sd.normalizeRequest({ destination: "file", path: cfg, placeholder: "__TOKEN__", reason: "r" }, { home });
  assert.match((await sd.inspect(ph)).facts[0], /all 2 __TOKEN__/);
  await sd.deliver(ph, "abc");
  assert.equal(fs.readFileSync(cfg, "utf8"), "token: abc\nagain: abc\n");
  assert.equal(fs.statSync(cfg).mode & 0o777, 0o644); // mode kept
  assert.match((await sd.inspect(ph)).blockers[0], /isn't in config\.yaml/);
  await assert.rejects(sd.deliver(ph, "abc"), /isn't in/);

  const key = path.join(home, "keys", "sa.json");
  const whole = sd.normalizeRequest({ destination: "file", path: key, reason: "r" }, { home });
  await sd.deliver(whole, '{\n  "k": 1\n}\n\n');
  assert.equal(fs.readFileSync(key, "utf8"), '{\n  "k": 1\n}\n');
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  assert.match((await sd.inspect(whole)).blockers[0], /already exists/);
  await assert.rejects(sd.deliver(whole, "x"), /already exists/);
  await sd.deliver({ ...whole, overwrite: true }, "x");
  assert.equal(fs.readFileSync(key, "utf8"), "x\n");
});

test("command delivery passes the secret on stdin or env and blanks it from output", async () => {
  const home = sandbox({ git: false });
  const viaStdin = sd.normalizeRequest({ destination: "command", command: "cat > got.txt && echo saved", cwd: home, reason: "r" }, { home });
  const r = await sd.deliver(viaStdin, SECRET);
  assert.equal(r.ok, true);
  assert.equal(r.output, "saved");
  assert.equal(fs.readFileSync(path.join(home, "got.txt"), "utf8"), SECRET); // no trailing newline

  const leaky = sd.normalizeRequest({ destination: "command", command: 'echo "it is $TOKEN"; printf %s "$TOKEN" | base64; exit 3', cwd: home, reason: "r", pass_as: "env", env_name: "TOKEN" }, { home });
  const bad = await sd.deliver(leaky, SECRET);
  assert.equal(bad.ok, false);
  assert.equal(bad.exitCode, 3);
  assert.equal(bad.output, "it is [secret]\n[secret]");
  assert.match(bad.error, /exited with 3/);
});

test("a request waits, then resolves when the user pastes, declines or it expires", async (t) => {
  const home = sandbox();
  const logFile = path.join(home, ".secret-drop", "log.jsonl");
  const drop = new sd.SecretDrop({ home, logFile, fetchImpl: null });
  const popped = [];
  drop.on("request", (r) => popped.push(r.id));

  const a = drop.create({ destination: "env", path: `${home}/.env`, key: "A", reason: "r" }, { client: "claude-code", cwd: home });
  assert.deepEqual(popped, [a.id]);
  assert.equal(a.from.client, "claude-code");
  assert.equal((await drop.wait(a.id, 0)).status, "waiting");
  const waiting = drop.wait(a.id, 10);
  await assert.rejects(drop.submit(a.id, "   "), /Paste the value/); // stays open
  const done = await drop.submit(a.id, "value-1");
  assert.equal(done.status, "delivered");
  assert.equal((await waiting).status, "delivered");
  await assert.rejects(drop.submit(a.id, "again"), /already delivered/);

  const b = drop.create({ destination: "env", path: `${home}/.env`, key: "B", reason: "r" });
  assert.equal(drop.decline(b.id).status, "declined");
  const c = drop.create({ destination: "env", path: `${home}/.env`, key: "C", reason: "r" });
  assert.equal(drop.cancel(c.id).status, "cancelled");
  assert.equal(drop.pending().length, 0);

  // Expiry, without waiting 30 minutes.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const d = drop.create({ destination: "env", path: `${home}/.env`, key: "D", reason: "r", expires_in_minutes: 1 });
  t.mock.timers.tick(61000);
  t.mock.timers.reset();
  assert.equal(drop.get(d.id).status, "expired");

  // Finished requests go to the log, one line each, metadata only.
  await new Promise((res) => setTimeout(res, 50));
  const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.status).sort(), ["cancelled", "declined", "delivered", "expired"]);
  assert.ok(!fs.readFileSync(logFile, "utf8").includes("value-1"));
  assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
});

test("the webhook gets what happened, never the value", async () => {
  const home = sandbox();
  const calls = [];
  const drop = new sd.SecretDrop({ home, fetchImpl: async (url, init) => (calls.push({ url, body: JSON.parse(init.body) }), { ok: true }) });
  const r = drop.create({ destination: "env", path: `${home}/.env`, key: "HOOKED", reason: "r", notify_url: "http://127.0.0.1:1234/hook" });
  await drop.submit(r.id, "very-secret-value");
  await new Promise((res) => setImmediate(res));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:1234/hook");
  assert.equal(calls[0].body.event, "secret.delivered");
  assert.equal(calls[0].body.request.id, r.id);
  assert.ok(!JSON.stringify(calls).includes("very-secret-value"));
});
