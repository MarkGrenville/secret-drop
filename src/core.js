"use strict";
// Secret drop core: an agent asks for a secret (API key, password, pre-shared
// key, one-time PIN) and says where it goes. The user pastes it into a local
// page and this puts it there: a KEY in a .env file, a placeholder in a file,
// a whole file, or a command's stdin / environment. The agent only ever hears
// what happened, never the value.

const { execFile, spawn } = require("child_process");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs/promises");
const fsSync = require("fs");
const os = require("os");
const path = require("path");

const DESTINATIONS = ["env", "file", "command"];
const STATUSES = ["waiting", "delivered", "declined", "cancelled", "expired", "failed"];
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_WAIT_SECONDS = 55; // Codex gives a tool call 60 s by default
const MAX_VALUE = 256 * 1024;
const HISTORY_LIMIT = 100;

class RequestError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// --- validating a request -----------------------------------------------------

function text(v, what, max, { required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new RequestError(`${what} is required`);
    return "";
  }
  if (typeof v !== "string") throw new RequestError(`${what} must be text`);
  const s = v.trim();
  if (required && !s) throw new RequestError(`${what} is required`);
  if (s.length > max) throw new RequestError(`${what} is too long (max ${max} characters)`);
  return s;
}

/** An absolute path inside the home folder (~ is expanded). */
function absPath(p, what, home) {
  let s = text(p, what, 1024, { required: true });
  if (s === "~" || s.startsWith("~/")) s = path.join(home, s.slice(1));
  if (!path.isAbsolute(s)) throw new RequestError(`${what} must be an absolute path, e.g. /Users/you/Projects/app/.env (got "${p}")`);
  s = path.resolve(s);
  const root = path.resolve(home);
  if (s !== root && !s.startsWith(root + path.sep)) throw new RequestError(`${what} must be inside your home folder (${root})`);
  return s;
}

function bool(v) {
  return v === true || v === "true";
}

/** Where a webhook may go: any https URL, or http on this Mac. */
function notifyUrl(v) {
  const s = text(v, "notify_url", 2048);
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new RequestError("notify_url isn't a valid URL");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local))) throw new RequestError("notify_url must be https://, or http:// on 127.0.0.1 / localhost");
  return u.href;
}

/**
 * Check what an agent sent and turn it into a request. Throws RequestError
 * with a message the agent can act on.
 */
function normalizeRequest(input, { home = os.homedir(), now = Date.now(), id = newId() } = {}) {
  if (!input || typeof input !== "object") throw new RequestError("Send the request as an object");
  const destination = text(input.destination, "destination", 20, { required: true });
  if (!DESTINATIONS.includes(destination)) throw new RequestError(`destination must be one of: ${DESTINATIONS.join(", ")}`);
  const minutes = input.expires_in_minutes === undefined ? 30 : Number(input.expires_in_minutes);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) throw new RequestError("expires_in_minutes must be between 1 and 240");

  const req = {
    id,
    status: "waiting",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + minutes * 60000).toISOString(),
    reason: text(input.reason, "reason", 600, { required: true }),
    label: text(input.label, "label", 120),
    destination,
    notifyUrl: notifyUrl(input.notify_url),
  };

  if (destination === "env") {
    req.path = absPath(input.path, "path", home);
    req.key = text(input.key, "key", 128, { required: true });
    if (!ENV_KEY.test(req.key)) throw new RequestError("key must be an env var name: letters, digits and _ (not starting with a digit)");
    req.multiline = bool(input.multiline);
  } else if (destination === "file") {
    req.path = absPath(input.path, "path", home);
    req.placeholder = text(input.placeholder, "placeholder", 200);
    if (req.placeholder && req.placeholder.length < 4) throw new RequestError("placeholder must be at least 4 characters so nothing else matches it");
    req.overwrite = bool(input.overwrite);
    // A whole file (a key, a service-account JSON) is usually several lines.
    req.multiline = req.placeholder ? bool(input.multiline) : input.multiline === undefined ? true : bool(input.multiline);
  } else {
    req.command = text(input.command, "command", 2000, { required: true });
    req.cwd = absPath(input.cwd, "cwd", home);
    req.passAs = text(input.pass_as, "pass_as", 10) || "stdin";
    if (!["stdin", "env"].includes(req.passAs)) throw new RequestError('pass_as must be "stdin" or "env"');
    if (req.passAs === "env") {
      req.envName = text(input.env_name, "env_name", 128) || "SECRET_VALUE";
      if (!ENV_KEY.test(req.envName)) throw new RequestError("env_name must be an env var name");
      if (!req.command.includes(req.envName)) throw new RequestError(`The command never uses $${req.envName}; reference it, e.g. "tool login --token \\"$${req.envName}\\""`);
    }
    req.multiline = bool(input.multiline);
  }
  return req;
}

function newId() {
  return `sd_${crypto.randomBytes(6).toString("hex")}`;
}

// --- where it goes --------------------------------------------------------------

/** One line describing where the value will go. */
function summary(req) {
  if (req.destination === "env") return `${req.key} in ${req.path}`;
  if (req.destination === "file") return req.placeholder ? `${req.placeholder} in ${req.path}` : `the whole of ${req.path}`;
  return `${req.command} (in ${req.cwd}, on ${req.passAs === "env" ? `$${req.envName}` : "stdin"})`;
}

function run(cmd, args, { cwd, timeout = 10000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, env: { ...process.env, PATH: `${process.env.PATH || ""}:/usr/bin:/bin` } }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout || ""), stderr: String(stderr || (err && err.code === "ENOENT" ? "ENOENT" : "")) })
    );
  });
}

function nearestDir(p) {
  let d = p;
  while (!fsSync.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  return d;
}

/** Whether git would pick the file up: "tracked", "not-ignored", "ignored", "no-repo" or "no-git". */
async function gitStatus(file) {
  const dir = nearestDir(path.dirname(file));
  const top = await run("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  if (top.code === -1 && /ENOENT/.test(top.stderr)) return "no-git";
  if (top.code !== 0) return "no-repo";
  const tracked = await run("git", ["-C", dir, "ls-files", "--error-unmatch", "--", file]);
  if (tracked.code === 0) return "tracked";
  const ignored = await run("git", ["-C", dir, "check-ignore", "-q", "--", file]);
  if (ignored.code === 0) return "ignored";
  return ignored.code === 1 ? "not-ignored" : "unknown";
}

const GIT_WARNINGS = {
  tracked: "This file is committed to git, so the secret goes into the next commit. Take it out of git first (git rm --cached) and add it to .gitignore.",
  "not-ignored": "This file isn't in .gitignore, so git could pick it up. Add it to .gitignore.",
};

async function readMaybe(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// Matches KEY=..., export KEY=..., with any spacing.
const envLine = (key) => new RegExp(`^(\\s*)(export\\s+)?${key}\\s*=\\s*(.*)$`);

/** Value of the first KEY= line, unquoted, or undefined. Only used to say whether it's set. */
function envValue(textBody, key) {
  const re = envLine(key);
  for (const line of textBody.split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    let v = m[3].trim();
    const q = v[0];
    if ((q === '"' || q === "'" || q === "`") && v.length > 1) return v.slice(1, v.lastIndexOf(q) > 0 ? v.lastIndexOf(q) : undefined);
    return v.replace(/\s+#.*$/, "");
  }
  return undefined;
}

/**
 * What will happen if the user pastes now. blockers stop the page's button;
 * warnings are shown in amber and passed back to the agent.
 */
async function inspect(req) {
  const facts = [];
  const warnings = [];
  const blockers = [];
  let git;
  if (req.destination === "env" || req.destination === "file") {
    const body = await readMaybe(req.path);
    if (req.destination === "env") {
      if (body === null) facts.push(`Creates ${path.basename(req.path)} with ${req.key} in it (only you can read it).`);
      else if (envValue(body, req.key) !== undefined) facts.push(`Replaces the ${req.key} that's already in ${path.basename(req.path)}.`);
      else facts.push(`Adds ${req.key} to ${path.basename(req.path)}. Nothing else in the file changes.`);
    } else if (req.placeholder) {
      if (body === null) blockers.push(`${req.path} doesn't exist, so there's no ${req.placeholder} to replace.`);
      else {
        const n = body.split(req.placeholder).length - 1;
        if (!n) blockers.push(`${req.placeholder} isn't in ${path.basename(req.path)} (any more), so there's nothing to replace.`);
        else facts.push(`Replaces ${n === 1 ? "the" : `all ${n}`} ${req.placeholder} in ${path.basename(req.path)}.`);
      }
    } else if (body !== null && !req.overwrite) blockers.push(`${req.path} already exists. The agent has to ask with overwrite: true to replace it.`);
    else facts.push(body === null ? `Creates ${path.basename(req.path)} (only you can read it).` : `Replaces everything in ${path.basename(req.path)}.`);
    git = await gitStatus(req.path);
    if (GIT_WARNINGS[git]) warnings.push(GIT_WARNINGS[git]);
  } else {
    if (!fsSync.existsSync(req.cwd)) blockers.push(`The folder ${req.cwd} doesn't exist.`);
    facts.push(`Runs this command in ${req.cwd} and hands it the secret on ${req.passAs === "env" ? `$${req.envName}` : "stdin"}.`);
    warnings.push("The agent sees the command's output and exit code, with the secret blanked out. Only go ahead if you recognise the command.");
  }
  return { facts, warnings, blockers, git };
}

// --- putting it there -----------------------------------------------------------

/** How a value is written after KEY= so common dotenv loaders read it back unchanged. */
function formatEnvValue(v) {
  if (v === "") return "";
  if (/^[A-Za-z0-9_\-.:/+=@,%^~]+$/.test(v)) return v;
  if (!/['\r\n]/.test(v)) return `'${v}'`;
  if (!/["\\]/.test(v)) return `"${v.replace(/\r?\n/g, "\\n")}"`;
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
}

function closesQuote(s, q) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && q === '"') i++;
    else if (s[i] === q) return true;
  }
  return false;
}

/** Set KEY in a dotenv file's text, keeping every other line. */
function upsertEnv(body, key, value) {
  if (!ENV_KEY.test(key)) throw new RequestError("Bad env var name");
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.length ? body.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const re = envLine(key);
  const out = [];
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) {
      out.push(lines[i]);
      continue;
    }
    count++;
    out.push(`${m[1]}${m[2] || ""}${key}=${formatEnvValue(value)}`);
    // An old quoted value that runs over several lines: drop its other lines too.
    const q = m[3][0];
    if ((q === '"' || q === "'" || q === "`") && !closesQuote(m[3].slice(1), q)) {
      let j = i + 1;
      while (j < lines.length && !closesQuote(lines[j], q)) j++;
      if (j < lines.length) i = j;
    }
  }
  if (!count) out.push(`${key}=${formatEnvValue(value)}`);
  return { text: out.join(eol) + eol, action: count ? "replaced" : "added" };
}

/** Write via a temp file and rename, keeping the file's mode (new files are 0600). Follows symlinks. */
async function writeAtomic(file, data) {
  let target = file;
  let mode = 0o600;
  try {
    target = await fs.realpath(file);
    mode = (await fs.stat(target)).mode & 0o777;
  } catch {}
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.drop-${crypto.randomBytes(4).toString("hex")}`);
  try {
    const fh = await fs.open(tmp, "wx", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.chmod(tmp, mode);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  return target;
}

/** Blank out the secret, and the usual ways a command might print it, from some output. */
function redact(output, secret) {
  let out = String(output || "");
  if (!secret) return out;
  const buf = Buffer.from(secret);
  const forms = new Set([secret, secret.trim(), buf.toString("base64"), buf.toString("base64").replace(/=+$/, ""), buf.toString("base64url"), buf.toString("hex"), encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]);
  for (const line of secret.split(/\r?\n/)) if (line.trim().length >= 6) forms.add(line.trim());
  for (const f of [...forms].filter(Boolean).sort((a, b) => b.length - a.length)) out = out.split(f).join("[secret]");
  return out;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const tail = (s, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

const defaultShell = () => (process.platform === "win32" ? true : process.env.SHELL || "/bin/sh");

function runCommand(req, value, { pathEnv, timeoutMs = 120000, shell = defaultShell() } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: (typeof pathEnv === "function" ? pathEnv() : pathEnv) || process.env.PATH };
    if (req.passAs === "env") env[req.envName] = value;
    let output = "";
    let timedOut = false;
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, timedOut, output: tail(redact(output.replace(ANSI, ""), value)).trim() });
    };
    let child;
    try {
      child = spawn(req.command, { shell, cwd: req.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      return resolve({ exitCode: -1, timedOut: false, output: err.message });
    }
    const add = (d) => {
      output += d;
      if (output.length > 200000) output = output.slice(-100000);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.stdin.on("error", () => {}); // the command may exit without reading stdin
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    child.on("error", (err) => {
      output += err.message;
      finish({ exitCode: -1 });
    });
    child.on("close", (code, signal) => finish({ exitCode: code === null ? -1 : code, signal: signal || undefined }));
    child.stdin.end(req.passAs === "stdin" ? value : "");
  });
}

/** Spaces and line breaks around a pasted value are almost always accidental. */
function cleanValue(req, raw) {
  if (typeof raw !== "string") throw new RequestError("Paste the value first");
  if (raw.length > MAX_VALUE) throw new RequestError("That's over 256 KiB");
  let v = req.multiline ? raw.replace(/\r\n/g, "\n").replace(/^\s*\n/, "").replace(/\s+$/, "") : raw.trim();
  if (!v) throw new RequestError("Paste the value first");
  if (!req.multiline && /[\r\n]/.test(v)) throw new RequestError("That has line breaks in it, but this needs a single line");
  return v;
}

/** Put the value where the request says. Returns what to tell the agent (never the value). */
async function deliver(req, raw, opts = {}) {
  const value = cleanValue(req, raw);
  if (req.destination === "env") {
    const body = (await readMaybe(req.path)) ?? "";
    const { text: next, action } = upsertEnv(body, req.key, value);
    const written = await writeAtomic(req.path, next);
    const git = await gitStatus(req.path);
    return { ok: true, action: `${action} ${req.key} in ${req.path}`, file: written, git, warning: GIT_WARNINGS[git] };
  }
  if (req.destination === "file") {
    let next;
    let action;
    if (req.placeholder) {
      const body = await readMaybe(req.path);
      if (body === null) throw new RequestError(`${req.path} doesn't exist`);
      const parts = body.split(req.placeholder);
      if (parts.length < 2) throw new RequestError(`${req.placeholder} isn't in ${req.path}`);
      next = parts.join(value);
      action = `replaced ${parts.length - 1} × ${req.placeholder} in ${req.path}`;
    } else {
      const exists = (await readMaybe(req.path)) !== null;
      if (exists && !req.overwrite) throw new RequestError(`${req.path} already exists (ask with overwrite: true)`);
      next = value.endsWith("\n") ? value : `${value}\n`;
      action = `${exists ? "replaced" : "wrote"} ${req.path}`;
    }
    const written = await writeAtomic(req.path, next);
    const git = await gitStatus(req.path);
    return { ok: true, action, file: written, git, warning: GIT_WARNINGS[git] };
  }
  if (!fsSync.existsSync(req.cwd)) throw new RequestError(`The folder ${req.cwd} doesn't exist`);
  const r = await runCommand(req, value, opts);
  const ok = r.exitCode === 0 && !r.timedOut;
  return {
    ok,
    action: `ran ${req.command} in ${req.cwd}`,
    exitCode: r.exitCode,
    timedOut: r.timedOut || undefined,
    output: r.output,
    error: ok ? undefined : r.timedOut ? "The command timed out and was stopped." : `The command exited with ${r.exitCode}.`,
  };
}

/** Is it there? Answers yes/no without reading the value out. */
async function check(input, { home = os.homedir() } = {}) {
  const file = absPath(input && input.path, "path", home);
  const body = await readMaybe(file);
  const out = { path: file, exists: body !== null };
  if (input.key) {
    const key = text(input.key, "key", 128);
    if (!ENV_KEY.test(key)) throw new RequestError("key must be an env var name");
    const v = body === null ? undefined : envValue(body, key);
    Object.assign(out, { key, keyPresent: v !== undefined, hasValue: !!(v && v.trim()) });
  }
  if (input.placeholder) {
    const placeholder = text(input.placeholder, "placeholder", 200);
    out.placeholder = placeholder;
    out.placeholderCount = body === null ? 0 : body.split(placeholder).length - 1;
  }
  if (!input.key && !input.placeholder) out.empty = body === null ? undefined : !body.trim();
  out.git = await gitStatus(file);
  if (GIT_WARNINGS[out.git]) out.warning = GIT_WARNINGS[out.git];
  return out;
}

// --- requests ---------------------------------------------------------------------

/** What the agent and the UI see of a request. There's no value in it to leave out. */
function publicView(req) {
  const { _timer, ...rest } = req;
  return { ...rest, summary: summary(req) };
}

/**
 * Holds requests while the user answers them. Emits "request" (a new one: show
 * the page) and "change" (anything moved). Finished requests can be appended
 * to a log file, one JSON line each, metadata only.
 */
class SecretDrop extends EventEmitter {
  constructor({ logFile, home = os.homedir(), pathEnv, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    super();
    this.logFile = logFile;
    this.home = home;
    this.pathEnv = pathEnv;
    this.fetch = fetchImpl;
    this.now = now;
    this.requests = new Map();
    this.waiters = new Map();
    this.busy = new Set();
  }

  /** Append a finished request to the log (one JSON line, metadata only). */
  async log(r) {
    if (!this.logFile) return;
    await fs.mkdir(path.dirname(this.logFile), { recursive: true, mode: 0o700 });
    await fs.appendFile(this.logFile, `${JSON.stringify(publicView(r))}\n`, { mode: 0o600 });
  }

  create(input, from = {}) {
    const req = normalizeRequest(input, { home: this.home, now: this.now() });
    const str = (v, n) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
    from = from && typeof from === "object" ? from : {};
    req.from = {
      client: str(from.client, 80) || "an agent",
      version: str(from.version, 40),
      cwd: typeof from.cwd === "string" && path.isAbsolute(from.cwd) ? from.cwd.slice(0, 1024) : undefined,
    };
    this.requests.set(req.id, req);
    req._timer = setTimeout(() => this.finish(req.id, "expired", { error: "Nobody pasted it in time." }), Date.parse(req.expiresAt) - this.now());
    req._timer.unref?.();
    this.emit("request", publicView(req));
    this.emit("change");
    return publicView(req);
  }

  get(id) {
    const r = this.requests.get(String(id));
    return r ? publicView(r) : null;
  }

  pending() {
    return [...this.requests.values()].filter((r) => r.status === "waiting").map(publicView);
  }

  recent(n = 30) {
    return [...this.requests.values()].filter((r) => r.status !== "waiting").slice(-n).reverse().map(publicView);
  }

  /** Resolves with the request once it's no longer waiting, or after `seconds`. */
  wait(id, seconds) {
    const r = this.requests.get(String(id));
    if (!r) return Promise.resolve(null);
    const s = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number(seconds) || 0));
    if (r.status !== "waiting" || !s) return Promise.resolve(publicView(r));
    return new Promise((resolve) => {
      const set = this.waiters.get(r.id) || new Set();
      this.waiters.set(r.id, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        resolve(publicView(this.requests.get(r.id)));
      };
      const t = setTimeout(done, s * 1000);
      set.add(done);
    });
  }

  finish(id, status, outcome = {}) {
    const r = this.requests.get(id);
    if (!r || r.status !== "waiting") return r ? publicView(r) : null;
    clearTimeout(r._timer);
    delete r._timer;
    r.status = status;
    r.finishedAt = new Date(this.now()).toISOString();
    r.outcome = Object.fromEntries(Object.entries(outcome).filter(([, v]) => v !== undefined));
    for (const w of [...(this.waiters.get(id) || [])]) w();
    this.waiters.delete(id);
    this.log(r).catch(() => {});
    this.notify(r);
    this.emit("change");
    return publicView(r);
  }

  /** The user pasted it. The value lives only for the length of this call. */
  async submit(id, value) {
    const r = this.requests.get(String(id));
    if (!r) throw new RequestError("That request is gone");
    if (r.status !== "waiting") throw new RequestError(`That request is already ${r.status}`);
    if (this.busy.has(r.id)) throw new RequestError("Already putting it there…");
    this.busy.add(r.id);
    try {
      const res = await deliver(r, value, { pathEnv: this.pathEnv });
      const { ok, ...outcome } = res;
      return this.finish(r.id, ok ? "delivered" : "failed", outcome);
    } catch (err) {
      if (err instanceof RequestError && /Paste the value|line breaks|256 KiB/.test(err.message)) throw err; // let the user fix it and try again
      return this.finish(r.id, "failed", { error: err.message });
    } finally {
      this.busy.delete(r.id);
    }
  }

  decline(id, note) {
    return this.finish(String(id), "declined", { note: text(note, "note", 300) || undefined });
  }

  cancel(id, reason) {
    return this.finish(String(id), "cancelled", { note: text(reason, "reason", 300) || "Cancelled by the agent." });
  }

  /** Optional webhook: POST what happened (never the value) to the agent's notify_url. */
  notify(r) {
    if (!r.notifyUrl || !this.fetch) return;
    const body = JSON.stringify({ event: `secret.${r.status}`, request: publicView(r) });
    this.fetch(r.notifyUrl, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(10000) })
      .then((res) => (r.notified = res.ok ? "sent" : `HTTP ${res.status}`))
      .catch((err) => (r.notified = `failed: ${err.message}`));
  }

  close() {
    for (const r of this.requests.values()) clearTimeout(r._timer);
  }

  /** Shutting down: tell anyone still waiting that it's off. */
  shutdown(note) {
    for (const r of [...this.requests.values()]) if (r.status === "waiting") this.finish(r.id, "cancelled", { note });
    this.close();
  }
}

module.exports = {
  SecretDrop,
  RequestError,
  normalizeRequest,
  inspect,
  deliver,
  check,
  upsertEnv,
  formatEnvValue,
  envValue,
  redact,
  gitStatus,
  summary,
  DESTINATIONS,
  STATUSES,
  MAX_WAIT_SECONDS,
};
