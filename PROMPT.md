# Build your own Secret drop

This repo was built from a prompt like the ones below. Use the short version if you're happy to let your agent make the decisions. Use the full version to get something close to this repo. Either way, paste it into Claude Code, Codex or another coding agent, in an empty folder. Or just clone this repo.

## The short version

> Sometimes I need to give my coding agent a secret to put somewhere: an API key, a pre-shared key, a password or a one-time PIN, going into a `.env` file, a config file or a command. I don't want to paste it into the chat, because then it's in the transcript and the model provider's logs.
>
> Build me a small local MCP server that lets the agent ask for a secret and say where it goes. A page or pop-up should open on my computer showing which agent is asking, why, and exactly where the secret will go. I paste the value there and it's written straight into place. The agent must never see the value: it's only told that it's done, and where, so it can carry on. If I take a while, it should be able to wait or check back later, and optionally get a webhook when it's done.

## The full version

> Build **Secret drop**: a local MCP server that lets an AI coding agent get a secret (API key, password, token, pre-shared key, one-time PIN) from me into a file or command on my computer **without the value ever passing through the agent or the chat**.
>
> **Shape**
> - Node 18+, plain JavaScript (CommonJS), **no dependencies**. Implement the MCP stdio transport yourself: newline-delimited JSON-RPC 2.0 with `initialize` (echo a supported protocol version, declare `tools`, return server `instructions`), `ping`, `tools/list` and `tools/call`. Ignore notifications.
> - An entry point at `bin/secret-drop.js`, so it can be added with `claude mcp add --scope user secret-drop -- node /path/bin/secret-drop.js` or `codex mcp add secret-drop -- node /path/bin/secret-drop.js`.
> - Keep the logic (validation, writers, redaction, request store) in a module with no I/O framework, so it's easy to test.
>
> **Tools**
> 1. `request_secret`: inputs `destination` (`env` | `file` | `command`), `reason` (required, shown to me), `label` (what to paste), and the destination's fields (below). Also `multiline`, `expires_in_minutes` (default 30, 1–240), `notify_url` (optional webhook) and `wait_seconds` (default 50, max 55, because Codex times tools out at 60 s). It shows me the request, then waits up to `wait_seconds` for an answer before returning the status.
> 2. `wait_for_secret(request_id, wait_seconds)`: wait again; return the status.
> 3. `check_secret(path, key?, placeholder?)`: say whether a key is set and non-empty in a dotenv file, how many of a placeholder remain, or whether a file exists, plus whether git would pick it up. **Never return the value.**
> 4. `list_secret_requests` and `cancel_secret_request(request_id)`.
>
> Statuses: `waiting`, `delivered`, `declined`, `cancelled`, `expired`, `failed`. Every result starts with one plain sentence telling the agent what to do next. For example, for `waiting`: "call wait_for_secret with request_id … or carry on and check back; don't ask for the secret in the chat". Then the request's metadata as JSON.
>
> **Destinations**
> - `env` (`path`, `key`): set `KEY=value` in a dotenv file. Keep every other line, comment and blank line, and the line-ending style. Replace every existing `KEY=` / `export KEY=` line, including an old quoted value that spans several lines. Append if absent. Quote values so dotenv loaders read them back unchanged: bare if they're simple characters; single quotes if there's no `'` or newline; otherwise double quotes with `\n` escapes.
> - `file` + `placeholder` (`path`, `placeholder` of 4+ characters): replace every occurrence of text the agent already wrote into the file. Fail if it isn't there.
> - `file` without a placeholder (`path`, `overwrite`): write the whole file (a PEM key, a JSON key file), multi-line by default. Refuse to replace an existing file unless `overwrite: true`.
> - `command` (`command`, `cwd`, `pass_as` = `stdin` | `env`, `env_name` default `SECRET_VALUE`): run the command in my shell, in `cwd`, with the secret on stdin (no trailing newline) or in that environment variable. Never put it on the command line. With `pass_as: "env"`, reject commands that don't reference the variable. Time out after 2 minutes. Return the exit code and the last ~4 KB of output, with the secret **redacted**: replace the literal value, its trimmed form, its base64 / base64url / hex / URL-encoded / JSON-escaped forms, and each line of a multi-line secret with `[secret]`. Strip ANSI codes.
> - For every destination: paths must be absolute (expand `~`) and inside my home folder. Write atomically (temp file in the same folder, then rename), follow symlinks, keep an existing file's mode, and create new files `0600`. Trim surrounding whitespace from single-line values; reject line breaks in single-line values.
> - Git awareness: report whether the file is `tracked`, `not-ignored`, `ignored`, `no-repo` or `no-git` (using `git ls-files --error-unmatch` and `git check-ignore`). Show a warning for `tracked` and `not-ignored`, both on the page beforehand and to the agent afterwards.
>
> **Where I paste: a local page**
> - On the first request, start an HTTP server on `127.0.0.1` with a random port, and a random 24-byte token in the path: `/s/<token>/`. Open it in my default browser (`open`, `xdg-open`, or `rundll32 url.dll,FileProtocolHandler`). If the page is already open (it polled within the last few seconds), show a desktop notification instead of opening another tab. If no browser can be opened, put the link in the tool result so the agent can give it to me. `SECRET_DROP_OPEN=0` turns opening off.
> - Lock it down: answer only when `Host` is our own `127.0.0.1:<port>` / `localhost:<port>` (stops DNS rebinding). Compare tokens in constant time. Only accept POSTs with `Content-Type: application/json` and, if there's an `Origin`, our own origin (stops other sites posting to it). Send a strict CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. No route ever returns a value.
> - The page polls `api/requests` every 1.5 s and shows one card per waiting request. Each card has: the agent (from MCP `clientInfo`, e.g. `claude-code` → "Claude Code") and project (the server's working folder), the reason, a prominent "Goes into `KEY` / `~/app/.env`" or "Runs `$ command` in `~/app`, on stdin", what will happen ("Adds STRIPE_KEY to .env. Nothing else in the file changes.", "Replaces the existing …"), warnings in amber, and blockers in red that disable the button (placeholder missing, file exists). Below that: a password input, or a masked textarea for multi-line values, with a Show/Hide toggle; "Clear the clipboard afterwards" (on by default); **Decline** and **Put it there**.
> - Cards are keyed by id and never rebuilt, so a new request arriving doesn't wipe what I'm typing. Don't let a poll remove a card while its submit is in flight. After answering, the card turns into a result line: "✓ Added STRIPE_KEY in ~/app/.env. Claude Code has been told it's there, not what it is." Show home folders as `~`. Put the waiting count in the tab title. If polling fails, say the agent's session has ended. Dark and light themes.
>
> **Telling the agent**
> - Requests live in memory in an event-emitting store: `create`, `wait(id, seconds)` (resolves when the status changes or the time runs out), `submit(id, value)`, `decline`, `cancel`, and expiry timers. A bad paste (empty, wrong shape) throws so I can fix it, leaving the request open. A delivery error marks it `failed`, with the reason.
> - `notify_url`: POST `{event: "secret.<status>", request}` there when a request finishes. Only `https://` or `http://` on localhost is allowed. Never include the value.
> - Append each finished request (metadata only) to `~/.secret-drop/log.jsonl` (`0600`); `SECRET_DROP_LOG=off` disables it. When stdin closes, cancel anything still waiting and exit.
>
> **The server instructions** (returned by `initialize`) must tell agents: never ask the user to paste a secret into the chat, and never put one in a tool argument, command or file themselves; use `request_secret` and say where it goes; paths are absolute; on `waiting`, call `wait_for_secret` or carry on and check back; once it's delivered, never read, print, log or commit the value, and use `check_secret` instead; add the file to `.gitignore` if warned; if declined, ask how to go on rather than asking for the secret in the chat.
>
> **Tests** (`node --test`, no dependencies): request validation (relative paths, paths outside home, bad key names, short placeholders, `env_name` not used, non-local `notify_url`); `.env` editing (add, replace, `export`, multi-line old values, CRLF, commented-out keys) and quoting round-trips; redaction; each destination end to end in a temp folder, including file modes and git status; waiting, declining, cancelling and expiry (with mock timers); the webhook never containing the value; the page refusing the wrong token, Host, content type and Origin; and a full stdio run: `initialize` → `request_secret` → POST a value to the page → `wait_for_secret` says `delivered` → the file has the value → no tool output ever contains it.
>
> **README**: what it is and why, the flow, install commands for Claude Code / Codex / JSON-config clients, what to say to the agent, destinations, tools, the security model, and honest limits: an agent with file access can still read the file afterwards (suggest a deny rule for `.env` reads), redaction can't catch every transformation, requests end with the agent's session, and web chat apps can't run local MCP servers.
