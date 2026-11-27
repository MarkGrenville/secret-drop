"use strict";
// The paste page. One card per waiting request. Cards are keyed by id and never
// rebuilt, so a new request arriving doesn't wipe what you're typing. A pasted
// value is sent once, on submit, to this computer's secret-drop server, and the
// field is cleared.

const $ = (s) => document.querySelector(s);
const list = $("#list");
const cards = new Map(); // id -> { el, input, done, busy }
let failures = 0;

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "checked" || k === "disabled") el[k] = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

async function api(p, body) {
  const res = await fetch(`api/${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

const AGENTS = [[/^claude-code/i, "Claude Code"], [/^codex/i, "Codex"], [/^claude-ai|claude desktop/i, "Claude Desktop"], [/^cursor/i, "Cursor"], [/^windsurf/i, "Windsurf"]];
const agentName = (from) => {
  const c = (from && from.client) || "An agent";
  const hit = AGENTS.find(([re]) => re.test(c));
  return hit ? hit[1] : c;
};
// Show home folders as ~, in paths and in sentences.
const tilde = (p) => String(p || "").replace(/\/(?:Users|home)\/[^/\s]+/g, "~").replace(/[A-Z]:\\Users\\[^\\\s]+/gi, "~");
const base = (p) => String(p || "").split(/[\\/]/).filter(Boolean).pop() || "";
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function where(r) {
  if (r.destination === "env") return [r.key, tilde(r.path)];
  if (r.destination === "file") return [r.placeholder || "The whole file", tilde(r.path)];
  return [`$ ${r.command}`, `in ${tilde(r.cwd)}, on ${r.passAs === "env" ? `$${r.envName}` : "stdin"}`];
}

function card(r) {
  const [what, at] = where(r);
  const check = r.check || { facts: [], warnings: [], blockers: [] };
  const blocked = check.blockers.length > 0;
  const project = r.from && r.from.cwd && r.from.cwd !== "/" ? base(r.from.cwd) : "";
  const attrs = { class: "secret", spellcheck: "false", autocomplete: "off", autocorrect: "off", autocapitalize: "off", placeholder: "Paste it here", "aria-label": "Secret value", disabled: blocked };
  const input = r.multiline ? h("textarea", { ...attrs, class: "secret masked", rows: 6 }) : h("input", { ...attrs, type: "password" });
  const show = h("button", {
    type: "button",
    class: "ghost small",
    disabled: blocked,
    onclick: () => {
      const hidden = r.multiline ? input.classList.toggle("masked") : (input.type = input.type === "password" ? "text" : "password") === "password";
      show.textContent = hidden ? "Show" : "Hide";
    },
  }, "Show");
  const clear = h("input", { type: "checkbox", checked: true });
  const error = h("p", { class: "error", hidden: true });
  const go = h("button", { type: "submit", class: "primary", disabled: blocked }, "Put it there");
  const no = h("button", { type: "button", class: "ghost", onclick: () => answer("decline") }, "Decline");

  const form = h(
    "form",
    { class: "card", onsubmit: (e) => (e.preventDefault(), answer("submit")) },
    h("div", { class: "from" }, h("b", {}, agentName(r.from)), project ? h("span", { title: r.from.cwd }, ` in ${project}`) : null, h("span", { class: "muted" }, ` · open until ${clock(r.expiresAt)}`)),
    h("p", { class: "reason" }, r.reason),
    h("div", { class: "where" }, h("span", { class: "k" }, r.destination === "command" ? "Runs" : "Goes into"), h("code", { class: "what" }, what), h("code", { class: "at", title: at }, at)),
    ...check.facts.map((f) => h("p", { class: "note" }, tilde(f))),
    ...check.warnings.map((w) => h("p", { class: "note warn" }, tilde(w))),
    ...check.blockers.map((b) => h("p", { class: "note bad" }, tilde(b))),
    h("label", { class: "field" }, h("span", { class: "label" }, r.label || (r.destination === "env" ? r.key : "The secret"), show), input),
    h("label", { class: "check" }, clear, "Clear the clipboard afterwards"),
    error,
    h("div", { class: "actions" }, no, go)
  );
  if (r.multiline) input.addEventListener("keydown", (e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.preventDefault(), answer("submit")));

  const entry = { el: form, input, done: false, busy: false };

  async function answer(kind) {
    if (kind === "submit" && blocked) return;
    entry.busy = true; // the next poll may no longer list it before this reply lands
    error.hidden = true;
    go.disabled = no.disabled = true;
    if (kind === "submit") go.textContent = "Putting it there…";
    try {
      const res = await api(`requests/${encodeURIComponent(r.id)}/${kind}`, kind === "submit" ? { value: input.value } : {});
      input.value = "";
      if (kind === "submit" && clear.checked && navigator.clipboard) navigator.clipboard.writeText("").catch(() => {});
      finished(res);
    } catch (err) {
      entry.busy = false;
      error.textContent = err.message;
      error.hidden = false;
      go.disabled = no.disabled = blocked;
      go.textContent = "Put it there";
      input.focus();
    }
  }

  function finished(res) {
    const o = res.outcome || {};
    const who = agentName(r.from);
    const [cls, line] =
      res.status === "delivered"
        ? ["ok", `✓ ${capital(tilde(o.action || "Done"))}. ${who} has been told it's there, not what it is.`]
        : res.status === "declined"
          ? ["", `Declined. ${who} has been told.`]
          : ["bad", `✗ ${tilde(o.error || `It ended up ${res.status}.`)} ${who} has been told.`];
    form.replaceChildren(
      ...[
        h("div", { class: "from" }, h("b", {}, who), project ? ` in ${project}` : ""),
        h("p", { class: `done ${cls}` }, line),
        o.warning ? h("p", { class: "note warn" }, o.warning) : null,
        o.output ? h("pre", { class: "output" }, o.output) : null,
      ].filter(Boolean)
    );
    Object.assign(entry, { done: true, busy: false });
    render();
  }

  return entry;
}

function render() {
  const open = [...cards.values()].filter((c) => !c.done).length;
  $("#count").textContent = open ? `${open} waiting` : "";
  $("#count").className = open ? "pill wait" : "pill";
  document.title = open ? `(${open}) Secret drop` : "Secret drop";
  if (!cards.size) list.replaceChildren(h("p", { class: "empty" }, "Nothing waiting. When an agent asks for a secret, it shows up here."));
  else list.querySelector(".empty")?.remove();
}

async function poll() {
  try {
    const { pending } = await api("requests");
    failures = 0;
    $("#gone").hidden = true;
    const ids = new Set(pending.map((r) => r.id));
    for (const [id, c] of cards) if (!c.done && !c.busy && !ids.has(id)) (c.el.remove(), cards.delete(id));
    let first = null;
    for (const r of pending) {
      if (cards.has(r.id)) continue;
      const c = card(r);
      cards.set(r.id, c);
      list.prepend(c.el);
      first = first || c;
    }
    if (first && !(document.activeElement && document.activeElement.classList.contains("secret"))) first.input.focus();
    render();
  } catch {
    if (++failures >= 2) $("#gone").hidden = false;
  }
}

poll();
setInterval(poll, 1500);
