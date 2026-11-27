"use strict";
// The page where you paste. It listens on 127.0.0.1 only, on a random port,
// behind a random token in the URL, and only answers to its own Host and
// Origin. Values come in here and go straight to SecretDrop.submit; nothing
// here ever sends a value back out.

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { inspect } = require("./core");

const PUBLIC = path.join(__dirname, "..", "public");
const ASSETS = {
  "": ["index.html", "text/html; charset=utf-8"],
  "page.js": ["page.js", "text/javascript; charset=utf-8"],
  "page.css": ["page.css", "text/css; charset=utf-8"],
  "icon.svg": ["icon.svg", "image/svg+xml"],
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readJson(req, limit = 300 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("Too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(Object.assign(new Error("Body isn't JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Start the page for a SecretDrop. Resolves with { url, port, isOpen(), close() }.
 * isOpen() is true while a browser tab is polling it.
 */
function startPage(drop, { port = 0, host = "127.0.0.1" } = {}) {
  const token = crypto.randomBytes(24).toString("base64url");
  let seenAt = 0;
  let actual = 0;

  const server = http.createServer(async (req, res) => {
    const base = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin" };
    const send = (status, body, type = "application/json; charset=utf-8", extra = {}) => {
      res.writeHead(status, { ...base, "content-type": type, ...extra });
      res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      // Only answer to our own address, so another website can't reach us by DNS rebinding.
      const origins = [`127.0.0.1:${actual}`, `localhost:${actual}`];
      if (!origins.includes(req.headers.host)) return send(421, { error: "Wrong host" });
      const url = new URL(req.url, `http://127.0.0.1:${actual}`);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] !== "s" || !safeEqual(parts[1], token)) return send(404, { error: "Not found" });
      const rest = parts.slice(2);

      if (req.method === "GET" && rest.length <= 1 && ASSETS[rest[0] || ""]) {
        if (!rest.length && !url.pathname.endsWith("/")) return send(308, "", "text/plain", { location: `${url.pathname}/` });
        const [file, type] = ASSETS[rest[0] || ""];
        return send(200, fs.readFileSync(path.join(PUBLIC, file)), type, rest.length ? {} : { "content-security-policy": CSP });
      }
      if (rest[0] !== "api" || rest[1] !== "requests") return send(404, { error: "Not found" });

      if (req.method === "GET" && rest.length === 2) {
        seenAt = Date.now();
        const pending = await Promise.all(
          drop.pending().map(async (r) => ({ ...r, check: await inspect(r).catch((err) => ({ facts: [], warnings: [], blockers: [err.message] })) }))
        );
        return send(200, { pending });
      }
      if (req.method === "POST" && rest.length === 4 && (rest[3] === "submit" || rest[3] === "decline")) {
        // A JSON body from our own page: a form on another site can't send one.
        if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return send(415, { error: "Send JSON" });
        const origin = req.headers.origin;
        if (origin && !origins.map((o) => `http://${o}`).includes(origin)) return send(403, { error: "Wrong origin" });
        const body = await readJson(req);
        if (rest[3] === "submit") return send(200, await drop.submit(rest[2], body.value));
        const r = drop.decline(rest[2], body.note);
        return r ? send(200, r) : send(404, { error: "That request is gone" });
      }
      send(404, { error: "Not found" });
    } catch (err) {
      send(err.status || 500, { error: err.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      actual = server.address().port;
      resolve({
        url: `http://127.0.0.1:${actual}/s/${token}/`,
        port: actual,
        isOpen: () => Date.now() - seenAt < 5000,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

module.exports = { startPage };
