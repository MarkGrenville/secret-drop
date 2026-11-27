"use strict";
// The MCP server (stdio, JSON-RPC, no dependencies). An agent calls
// request_secret to say where a secret goes; a page opens in the user's
// browser, they paste it, and it's written there. The agent only ever gets
// the status back, never the value.

const { execFile } = require("child_process");
const os = require("os");
const path = require("path");
const { SecretDrop, check, MAX_WAIT_SECONDS } = require("./core");
const { startPage } = require("./page");
const { version: VERSION } = require("../package.json");

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_WAIT = 50; // under Codex's 60 s default tool timeout

const INSTRUCTIONS = `Secret drop moves secrets (API keys, passwords, tokens, pre-shared keys, one-time PINs) from the user into files and commands on this computer without them passing through the chat.
- Never ask the user to paste or type a secret into the conversation, and never put a secret value in a tool argument, command or file yourself. Call request_secret and say where it goes:
  - destination "env": a KEY in a dotenv file (.env, .env.local …). Other lines are kept.
  - destination "file": replace a placeholder you have already written into a file (e.g. __STRIPE_KEY__ in config.yaml), or write a whole file (a private key, a service-account JSON).
  - destination "command": a command that reads the secret from stdin (default) or from an environment variable, e.g. "gh secret set STRIPE_KEY", "firebase functions:secrets:set NAME --data-file=-", "npx wrangler secret put NAME". The secret is never put into the command line itself.
- A page opens in the user's browser showing your reason and exactly where the secret will go. They paste it there and it's written. You get the status, never the value.
- Paths are absolute and inside the user's home folder. If the status is "waiting", call wait_for_secret with the request_id (each call waits up to ${MAX_WAIT_SECONDS} s), or carry on with other work and check back.
- Once it's delivered: don't read, cat, grep, print, log, echo or commit the value. Use check_secret to confirm it's set. If the result warns that the file isn't git-ignored, add it to .gitignore.
- If the user declines, ask them how they'd like to go on. Don't fall back to asking for the secret in the chat.`;

const REQUEST_PROPS = {
  destination: { type: "string", enum: ["env", "file", "command"], description: '"env": set a KEY in a dotenv file. "file": replace a placeholder in a file, or write a whole file. "command": run a command that reads the secret from stdin or an env var.' },
  reason: { type: "string", description: 'Why you need it and what it\'s for, shown to the user, e.g. "Stripe test secret key for the checkout tests". Required.' },
  label: { type: "string", description: 'What to paste, shown above the box, e.g. "Stripe secret key (sk_test_…)" or "6-digit code from the SMS".' },
  path: { type: "string", description: "env / file: absolute path of the file, e.g. /home/me/app/.env. Created (owner-only) if it doesn't exist." },
  key: { type: "string", description: "env: the variable name, e.g. STRIPE_SECRET_KEY. Replaced if it's already there, otherwise added." },
  placeholder: { type: "string", description: "file: text already in the file to replace with the secret (every occurrence), at least 4 characters, e.g. __API_TOKEN__. Omit to write the whole file." },
  overwrite: { type: "boolean", description: "file without placeholder: allow replacing a file that already exists. Default false." },
  command: { type: "string", description: "command: the shell command to run. Don't put the secret in it: it's passed on stdin, or as $env_name." },
  cwd: { type: "string", description: "command: absolute folder to run it in. Required for commands." },
  pass_as: { type: "string", enum: ["stdin", "env"], description: 'command: "stdin" (default) pipes the secret in with no trailing newline; "env" sets it as an environment variable named env_name.' },
  env_name: { type: "string", description: 'command with pass_as "env": the variable name, default SECRET_VALUE. The command must reference it, e.g. tool login --token "$SECRET_VALUE".' },
  multiline: { type: "boolean", description: "Whether the value spans several lines (a PEM key, a JSON file). Default: true for whole files, otherwise false." },
  expires_in_minutes: { type: "number", description: "How long the request stays open, 1–240. Default 30." },
  notify_url: { type: "string", description: "Optional webhook: when it's done, POST {event, request} (never the value) here. https://, or http:// on localhost." },
  wait_seconds: { type: "number", description: `How long this call waits for the user before returning "waiting", 0–${MAX_WAIT_SECONDS}. Default ${DEFAULT_WAIT}.` },
};

const TOOLS = [
  {
    name: "request_secret",
    title: "Ask the user for a secret",
    description:
      "Have the user paste a secret (API key, password, token, pre-shared key, one-time PIN) into a local page, which writes it straight to where it's needed: a KEY in a .env file, a placeholder or a whole file, or a command's stdin. You never see the value; you get back whether it was delivered and where. Use this instead of asking for any secret in the chat.",
    inputSchema: { type: "object", properties: REQUEST_PROPS, required: ["destination", "reason"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "wait_for_secret",
    title: "Wait for a secret request",
    description: `Wait for the user to answer a request_secret (up to ${MAX_WAIT_SECONDS} s per call) and return its status: waiting, delivered, declined, cancelled, expired or failed. Never returns the value.`,
    inputSchema: {
      type: "object",
      properties: { request_id: { type: "string", description: "The request_id from request_secret." }, wait_seconds: { type: "number", description: `0–${MAX_WAIT_SECONDS}, default ${DEFAULT_WAIT}. 0 just checks.` } },
      required: ["request_id"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "check_secret",
    title: "Check a secret is set",
    description:
      "Check, without reading it out, whether a secret is in place: whether a KEY is in a dotenv file and has a value, how many of a placeholder are left in a file, or whether a file exists. Also says whether git would pick the file up. Use this rather than reading the file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute path of the file." }, key: { type: "string", description: "Env var name to look for in a dotenv file." }, placeholder: { type: "string", description: "Placeholder text to count." } },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_secret_requests",
    title: "List secret requests",
    description: "Requests from this session that are waiting for the user, and recent ones with what happened. Metadata only.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Recent requests to include, default 10." } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "cancel_secret_request",
    title: "Cancel a secret request",
    description: "Withdraw a request that's still waiting (it disappears from the page), e.g. when you no longer need it.",
    inputSchema: { type: "object", properties: { request_id: { type: "string" }, reason: { type: "string" } }, required: ["request_id"] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

// --- opening the page ----------------------------------------------------------------

/** Open a URL in the default browser. Resolves true if that worked. */
function openBrowser(url) {
  if (process.env.SECRET_DROP_OPEN === "0") return Promise.resolve(false);
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  return new Promise((resolve) => execFile(cmd, args, { timeout: 10000, windowsHide: true }, (err) => resolve(!err)));
}

/** A desktop notification, best effort, for when the page is already open in a tab. */
function notify(title, body) {
  if (process.env.SECRET_DROP_OPEN === "0") return;
  const done = () => {};
  if (process.platform === "darwin") execFile("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`], { timeout: 5000 }, done);
  else if (process.platform === "linux") execFile("notify-send", [title, body], { timeout: 5000 }, done);
}

// --- what the agent reads back -----------------------------------------------------

function message(r) {
  const o = r.outcome || {};
  const warn = o.warning ? ` Warning: ${o.warning}` : "";
  switch (r.status) {
    case "waiting":
      return `Waiting for the user to paste it into the Secret drop page (${r.summary}). Call wait_for_secret with request_id "${r.id}" to keep waiting, or carry on with other work and check back. Don't ask for the secret in the chat.`;
    case "delivered":
      return `Done: the user pasted it and Secret drop ${o.action || `put it in ${r.summary}`}.${o.output ? " The command's output is below, with the secret blanked out." : ""} You never see the value. Don't read, print or log it; use check_secret to confirm it's set.${warn}`;
    case "declined":
      return `The user declined this request${o.note ? `: “${o.note}”` : ""}. Ask them how they'd like to go on; don't ask for the secret in the chat.`;
    case "cancelled":
      return `This request was cancelled${o.note ? ` (${o.note})` : ""}.`;
    case "expired":
      return "Nobody pasted it before the request expired. Ask again with request_secret if you still need it.";
    case "failed":
      return `The user pasted it but it couldn't be put in place: ${o.error || "unknown error"}${o.output ? " The command's output is below, with the secret blanked out." : ""} Fix the cause and ask again with request_secret.${warn}`;
    default:
      return `Status: ${r.status}`;
  }
}

function brief(r) {
  return {
    request_id: r.id,
    status: r.status,
    destination: r.destination,
    where: r.summary,
    created_at: r.createdAt,
    expires_at: r.status === "waiting" ? r.expiresAt : undefined,
    finished_at: r.finishedAt,
    outcome: r.outcome,
    notified: r.notified,
  };
}

const textReply = (t, isError = false) => ({ content: [{ type: "text", text: t }], isError });
const reply = (r, extra = "") => textReply(`${message(r)}${extra}\n\n${JSON.stringify(brief(r), null, 2)}`, r.status === "failed");

// --- the server ------------------------------------------------------------------------

function createServer({ home = os.homedir(), logFile } = {}) {
  const drop = new SecretDrop({ home, logFile });
  let page = null;
  let client = {};

  async function ensurePage() {
    if (!page) page = await startPage(drop, { port: Number(process.env.SECRET_DROP_PORT) || 0 });
    return page;
  }

  const waitFor = (args) => {
    const n = args.wait_seconds === undefined ? DEFAULT_WAIT : Number(args.wait_seconds);
    return Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(n) ? n : DEFAULT_WAIT));
  };

  async function runTool(name, args = {}) {
    try {
      if (name === "request_secret") {
        const { wait_seconds, ...request } = args;
        const p = await ensurePage();
        let r = drop.create(request, { client: client.title || client.name, version: client.version, cwd: process.cwd() });
        let extra = "";
        if (p.isOpen()) notify("An agent needs a secret", `${r.label || r.key || "A secret"} for ${r.summary}`);
        else if (!(await openBrowser(p.url))) extra = ` Couldn't open a browser here, so give the user this link to open on this computer: ${p.url}`;
        const s = waitFor(args);
        if (s) r = await drop.wait(r.id, s);
        return reply(r, r.status === "waiting" ? extra : "");
      }
      if (name === "wait_for_secret") {
        if (!args.request_id) return textReply("request_id is required", true);
        const r = await drop.wait(String(args.request_id), waitFor(args));
        return r ? reply(r) : textReply(`No request ${args.request_id} in this session.`, true);
      }
      if (name === "check_secret") {
        const r = await check(args, { home });
        let line;
        if (r.key) line = !r.exists ? `${r.path} doesn't exist.` : r.hasValue ? `${r.key} is set in ${r.path}.` : r.keyPresent ? `${r.key} is in ${r.path} but empty.` : `${r.key} isn't in ${r.path}.`;
        else if (r.placeholder) line = !r.exists ? `${r.path} doesn't exist.` : r.placeholderCount ? `${r.placeholderCount} × ${r.placeholder} still in ${r.path}: not filled in yet.` : `No ${r.placeholder} left in ${r.path}.`;
        else line = r.exists ? `${r.path} exists${r.empty ? " but is empty" : ""}.` : `${r.path} doesn't exist.`;
        return textReply(`${line}${r.warning ? ` Warning: ${r.warning}` : ""}\n\n${JSON.stringify(r, null, 2)}`);
      }
      if (name === "list_secret_requests") {
        const n = Math.max(1, Math.min(50, Number(args.limit) || 10));
        return textReply(JSON.stringify({ waiting: drop.pending().map(brief), recent: drop.recent(n).map(brief) }, null, 2));
      }
      if (name === "cancel_secret_request") {
        if (!args.request_id) return textReply("request_id is required", true);
        const r = drop.cancel(String(args.request_id), args.reason);
        return r ? reply(r) : textReply(`No request ${args.request_id} in this session.`, true);
      }
      return textReply(`Unknown tool ${name}`, true);
    } catch (err) {
      return textReply(err.message, true);
    }
  }

  async function dispatch(method, params) {
    if (method === "initialize") {
      client = (params && params.clientInfo) || {};
      const asked = params && params.protocolVersion;
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "secret-drop", title: "Secret drop", version: VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: TOOLS };
    if (method === "tools/call") return runTool(params && params.name, (params && params.arguments) || {});
    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }

  /** Handle one JSON-RPC message; resolves with the response, or null for notifications. */
  async function handle(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    if (msg.id === undefined || msg.id === null || !msg.method) return null;
    try {
      return { jsonrpc: "2.0", id: msg.id, result: await dispatch(msg.method, msg.params) };
    } catch (err) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: err.code || -32603, message: err.message } };
    }
  }

  async function close(note = "The agent's session ended.") {
    drop.shutdown(note);
    if (page) await page.close();
  }

  return { handle, close, drop, ensurePage };
}

/** Run over stdin/stdout, one JSON message per line. */
function runStdio() {
  const logFile = process.env.SECRET_DROP_LOG === "off" ? undefined : process.env.SECRET_DROP_LOG || path.join(os.homedir(), ".secret-drop", "log.jsonl");
  const server = createServer({ logFile });
  const send = (m) => m && process.stdout.write(`${JSON.stringify(m)}\n`);
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      for (const m of Array.isArray(msg) ? msg : [msg]) server.handle(m).then(send);
    }
  });
  process.stdin.on("end", async () => {
    await server.close();
    setTimeout(() => process.exit(0), 200); // let the log line land
  });
}

module.exports = { createServer, runStdio, TOOLS, INSTRUCTIONS };
