// AP-PULSE server: serves the app and stores all records in data/records.json
// No dependencies. Run: ADMIN_PASSWORD="your-password" node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "records.json");
const PUBLIC_DIR = path.join(__dirname, "public");

if (!process.env.ADMIN_PASSWORD) {
  console.warn("WARNING: using default admin password 'admin123'. Set ADMIN_PASSWORD before going live.");
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function load() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) { return []; }
}

// Atomic write so a crash mid-save can't corrupt the file
function save(list) {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

const norm = s => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const sameStudent = (r, name, cls) => norm(r.name) === norm(name) && norm(r.className) === norm(cls);
// Game helpers (XP / stars are bounded so a tampered request can't inflate the leaderboard)
const clampNum = (v, lo, hi) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : null;
};
const recordXp = r => (r.xp !== undefined && r.xp !== null && Number.isFinite(Number(r.xp)))
  ? Number(r.xp)
  : (r.score === null || r.score === undefined ? 90 : Math.round(40 + Number(r.score) * 0.6));
const recordStars = r => (Number(r.stars) > 0)
  ? Number(r.stars)
  : (r.score === null || r.score === undefined ? 2 : (r.score >= 100 ? 3 : r.score >= 60 ? 2 : 1));
const shortName = n => {
  const p = String(n || "").trim().split(/\s+/);
  return p.length > 1 ? `${p[0]} ${p[p.length - 1][0].toUpperCase()}.` : p[0] || "?";
};
const statusFromScore = s => (Number(s) >= 85 ? "Kumpleto" : "May Rebisyon");

function isAdmin(req) {
  const given = Buffer.from(String(req.headers["x-admin-password"] || ""));
  const real = Buffer.from(ADMIN_PASSWORD);
  return given.length === real.length && crypto.timingSafeEqual(given, real);
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", c => {
      data += c;
      if (data.length > 2e6) { reject(new Error("too large")); req.destroy(); }
    });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// Serialize writes: read-modify-write inside one queue
let queue = Promise.resolve();
const withDb = fn => (queue = queue.then(fn, fn));

async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method;

  if (route === "/api/admin/login" && method === "POST") {
    return isAdmin(req) ? send(res, 200, { ok: true }) : send(res, 401, { error: "Mali ang password." });
  }

  if (route === "/api/student/progress" && method === "GET") {
    const name = url.searchParams.get("name");
    const cls = url.searchParams.get("className");
    const progress = load().filter(r => sameStudent(r, name, cls)).map(r => ({ module: r.module, level: r.level, score: r.score, xp: r.xp ?? null, stars: r.stars ?? null, combo: r.combo ?? null, fast: r.fast ?? null, texts: r.texts ?? null, updatedAt: r.updatedAt }));
    return send(res, 200, { progress });
  }

  if (route === "/api/leaderboard" && method === "GET") {
    const cls = url.searchParams.get("className");
    const me = norm(url.searchParams.get("name"));
    const by = new Map();
    for (const r of load()) {
      if (norm(r.className) !== norm(cls)) continue;
      const k = norm(r.name);
      const e = by.get(k) || { name: r.name, xp: 0, stars: 0, levels: 0 };
      e.xp += recordXp(r); e.stars += recordStars(r); e.levels++;
      by.set(k, e);
    }
    const rows = [...by.entries()]
      .map(([k, e]) => ({ name: shortName(e.name), xp: e.xp, stars: e.stars, levels: e.levels, you: k === me }))
      .sort((a, b) => b.xp - a.xp || b.stars - a.stars);
    rows.forEach((r, i) => { r.rank = i + 1; });
    return send(res, 200, { rows: rows.slice(0, 10), you: rows.find(r => r.you) || null, total: rows.length });
  }

  if (route === "/api/student/submit" && method === "POST") {
    const body = await readBody(req);
    if (!body.name || !body.className || !body.module || !body.level) {
      return send(res, 400, { error: "Kulang ang impormasyon." });
    }
    const rec = await withDb(() => {
      const list = load();
      const now = new Date().toISOString();
      const idx = list.findIndex(r =>
        sameStudent(r, body.name, body.className) && r.module === body.module && Number(r.level) === Number(body.level));
      const r = {
        id: idx >= 0 ? list[idx].id : crypto.randomUUID(),
        name: String(body.name).slice(0, 120),
        className: String(body.className).slice(0, 120),
        module: body.module,
        level: Number(body.level),
        topic: body.topic || "",
        score: body.score ?? null,
        status: body.status,
        uAnswer: body.uAnswer || "",
        answers: Array.isArray(body.answers) ? body.answers : [],
        xp: clampNum(body.xp, 0, 250),
        stars: clampNum(body.stars, 1, 3),
        combo: clampNum(body.combo, 0, 5),
        fast: clampNum(body.fast, 0, 5),
        texts: clampNum(body.texts, 0, 5),
        notes: idx >= 0 ? (list[idx].notes || "") : "",
        createdAt: idx >= 0 ? list[idx].createdAt : now,
        updatedAt: now
      };
      if (idx >= 0) list[idx] = r; else list.push(r);
      save(list);
      return r;
    });
    return send(res, 200, { ok: true, record: rec });
  }

  // Everything below is admin only
  if (route.startsWith("/api/admin/")) {
    if (!isAdmin(req)) return send(res, 401, { error: "Mali ang password." });

    if (route === "/api/admin/records" && method === "GET") {
      return send(res, 200, { records: load() });
    }

    if (route === "/api/admin/records" && method === "POST") {
      const body = await readBody(req);
      const score = Number(body.score);
      if (!body.name || !body.className || !body.module || !Number.isFinite(score)) {
        return send(res, 400, { error: "Kulang ang impormasyon." });
      }
      const rec = await withDb(() => {
        const list = load();
        const now = new Date().toISOString();
        const r = {
          id: crypto.randomUUID(), name: body.name, className: body.className, module: body.module,
          level: Number(body.level), topic: body.topic || "", score, status: statusFromScore(score),
          uAnswer: "(Manu-manong idinagdag ng guro)", answers: [], notes: "", createdAt: now, updatedAt: now
        };
        list.push(r);
        save(list);
        return r;
      });
      return send(res, 200, { ok: true, record: rec });
    }

    if (route === "/api/admin/records/bulk-delete" && method === "POST") {
      const body = await readBody(req);
      const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(String));
      const deleted = await withDb(() => {
        const list = load();
        const keep = list.filter(r => !ids.has(String(r.id)));
        save(keep);
        return list.length - keep.length;
      });
      return send(res, 200, { ok: true, deleted });
    }

    const m = route.match(/^\/api\/admin\/records\/(.+)$/);
    if (m && (method === "DELETE" || method === "PATCH")) {
      const id = decodeURIComponent(m[1]);
      const body = method === "PATCH" ? await readBody(req) : {};
      const result = await withDb(() => {
        const list = load();
        const idx = list.findIndex(r => String(r.id) === id);
        if (idx < 0) return null;
        if (method === "DELETE") { list.splice(idx, 1); save(list); return { ok: true }; }
        const rec = list[idx];
        if (typeof body.notes === "string") rec.notes = body.notes;
        if (body.score !== undefined && body.score !== null) {
          rec.score = Number(body.score);
          rec.status = statusFromScore(rec.score);
        }
        rec.updatedAt = new Date().toISOString();
        save(list);
        return { ok: true, record: rec };
      });
      return result ? send(res, 200, result) : send(res, 404, { error: "Hindi nahanap ang rekord." });
    }
  }

  send(res, 404, { error: "Hindi kilalang request." });
}

// The app page can live in public/ or next to server.js, named index.html or app.html
const PAGE_CANDIDATES = [
  path.join(PUBLIC_DIR, "index.html"),
  path.join(PUBLIC_DIR, "app.html"),
  path.join(__dirname, "index.html"),
  path.join(__dirname, "app.html")
];
const findPage = () => PAGE_CANDIDATES.find(p => fs.existsSync(p));
const safeList = dir => { try { return fs.readdirSync(dir).join(", ") || "(empty)"; } catch (e) { return "(missing)"; } };

console.log("Page found at:", findPage() || "NOT FOUND");
console.log("Files next to server.js:", safeList(__dirname));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed" });
    // Only the app page is served; data/ and server.js are never exposed
    const page = findPage();
    if (!page) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("App page not found.\nLooked in: " + PAGE_CANDIDATES.join(", ") +
        "\nFiles next to server.js: " + safeList(__dirname) +
        "\nFiles in public/: " + safeList(PUBLIC_DIR));
    }
    fs.readFile(page, (err, html) => {
      if (err) return send(res, 500, { error: "Could not read " + page });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "Server error" });
  }
});

server.listen(PORT, () => console.log(`AP-PULSE running on http://localhost:${PORT}`));
