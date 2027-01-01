// Top 20 — v1 server. Express + node:sqlite. Mobile-first, black gloss +
// chrome theme. Pages: Stage (/), Charts, Song, Upload, Dashboard, Outbox.
const express = require("express");
const multer = require("multer");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync, execFile } = require("node:child_process");
const { openDb, DB_PATH } = require("./db");
const { GENRES, OVERALL, CATEGORIES, regionForState, localKey } = require("./config");
const { judgeAudioFile } = require("./judge");
const { judgeMeasuredFile } = require("./judge2");
const { analyzeAudio, quickSpecs } = require("./analyze");
const storage = require("./storage");
const VIEWCAST_SETS = require("./viewcast-data");
const sharecard = require("./sharecard");
const { recalc, latestChartDate, previousChartDate, ensureCurrent, todayStr, supportBonus, supportBySong, setNotifyHook } = require("./charts");

const PORT = process.env.PORT || 8077;
// Build identity for the stale-page self-heal: Render sets
// RENDER_GIT_COMMIT per deploy; locally this stays "dev" (no checks).
const BUILD = process.env.RENDER_GIT_COMMIT || process.env.TOP20_BUILD || "dev";
const PUBLIC_DIR = path.join(__dirname, "public");
const AUDIO_UP = path.join(PUBLIC_DIR, "uploads", "audio");
const COVER_UP = path.join(PUBLIC_DIR, "uploads", "covers");
const VIDEO_UP = path.join(PUBLIC_DIR, "uploads", "videos");
const VIEWCAST_UP = path.join(PUBLIC_DIR, "uploads", "viewcast");
fs.mkdirSync(AUDIO_UP, { recursive: true });
fs.mkdirSync(COVER_UP, { recursive: true });
fs.mkdirSync(VIDEO_UP, { recursive: true });
fs.mkdirSync(VIEWCAST_UP, { recursive: true });

// Storage phase 2: on a fresh deploy the local record book is gone —
// pull the latest snapshot from the bucket BEFORE opening the database.
// Runs a small helper process and waits for it; a no-op when storage is
// not configured or a local copy already exists.
try {
  const { spawnSync } = require("node:child_process");
  const rr = spawnSync(process.execPath, [path.join(__dirname, "restore-db.js")], { stdio: "inherit", timeout: 30000 });
  if (rr && rr.error) console.error("[restore] skipped:", rr.error.message);
} catch (e) { console.error("[restore] skipped:", e.message); }

// First boot EVER (no local book, and nothing in storage to restore):
// build the demo catalogue. On every later boot the restored book is
// already on disk and the seed must never run — it resets all data.
// Until Nov 1, 2026 the seed ran in the container's start command,
// ahead of this restore, so every deploy wiped artists' profiles and
// songs back to the demo catalogue (owner's artists reported it; the
// stored book in the bucket held the real data the whole time).
try {
  if (!fs.existsSync(DB_PATH)) {
    const { spawnSync: seedSpawn } = require("node:child_process");
    const sr = seedSpawn(process.execPath, [path.join(__dirname, "seed.js")], { stdio: "inherit", timeout: 300000 });
    if (sr && sr.error) console.error("[seed] skipped:", sr.error.message);
  }
} catch (e) { console.error("[seed] skipped:", e.message); }

const db = openDb();

// Demo media (seed covers, artist photos, demo audio, one profile
// video) lives on the container disk, which starts empty on every
// deploy. It used to come back as a side effect of the boot-time seed;
// with that gone, fill in any missing files at boot — media only, the
// record book is never touched (Nov 1, 2026: without this the site
// showed no cover pictures and the demo songs would not play).
try { require("./seed").ensureSeedMedia(); } catch (e) { console.error("[seed-media] fill failed:", e.message); }

const app = express();
app.set("trust proxy", 1); // Render terminates HTTPS — believe its forwarded protocol so absolute links (share cards) come out https

// Hero welcome video: the binary ships base64-embedded (hero-data.js)
// Build probe for the stale-page self-heal (see layout): an open page
// asks here whether the site has been rebuilt since it loaded.
app.get("/version", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ build: BUILD });
});

// because the repo pipeline is text-only. Decoded once at boot, then
// streamed with HTTP range support so phones can play/seek it.
// (Seal commit Oct 31: forces a clean rebuild from the complete hero v5
// part set — an intermediate deploy had mixed v5 parts 1-4 with the old
// part 5 and served a scrambled, unplayable video file.)
// (Second seal, Oct 31 evening: the new-soundtrack swap stitched again —
// an intermediate deploy mixed new parts 1-2 with silent-cut parts 3-5.
// The owner called this failure mode himself: the pieces are the risk.)
const HERO = (() => {
  try {
    const parts = [];
    for (let i = 1; i <= 8; i++) { try { parts.push(require("./hero-data-" + i)); } catch (e) { break; } }
    if (!parts.length) throw new Error("no hero parts");
    return { mp4: Buffer.from(parts.join(""), "base64"), poster: Buffer.from(require("./hero-poster-data"), "base64") };
  } catch (e) { return null; }
})();
// HERO2 — the stripped-and-rebuilt welcome video (Oct 31, owner's cure
// for the doubled soundtrack): fresh re-encode, clean timestamps, and
// served at a NEW address with no-store. The old /hero.mp4 kept a
// 24-hour cache header while its file was swapped three times in a day;
// the owner's phone cached pieces of different versions at one address
// and stitched them into a promo that repeated over itself — same spot
// every time, surviving restarts, invisible to any fresh browser.
const HERO2 = (() => {
  try {
    const parts = [];
    for (let i = 1; i <= 8; i++) { try { parts.push(require("./hero2-data-" + i)); } catch (e) { break; } }
    if (!parts.length) throw new Error("no hero2 parts");
    return { mp4: Buffer.from(parts.join(""), "base64") };
  } catch (e) { return null; }
})();
// Stage DJ announcement clips: the owner's chosen recorded voice (Take B),
// shipped base64-embedded like the hero video. Keys: rank-1..20,
// title-<songId>, days-fresh, days-one, days-2..60, closer — plus the
// bucket set (owner, Nov 1, 2026): climb-21..100 openers and
// climb-closer ("Non-stop and climbing!") for ranks 21-100.
const ANN = (() => {
  const raw = {};
  for (const m of ["./announce-data-1", "./announce-data-2", "./announce-data-3"]) {
    try { Object.assign(raw, require(m)); } catch (e) {}
  }
  const bufs = {};
  for (const k of Object.keys(raw)) { try { bufs[k] = Buffer.from(raw[k], "base64"); } catch (e) {} }
  return bufs;
})();

// DJ DROP STUDIO pieces (owner, Nov 8, 2026): preset drop frames in the
// site DJ voice (Take B) + synthesized music beds, base64-embedded like
// the announcement clips (app/drop-data.js). Keys: frame-<style 1-5><a
// = intro, b = outro>, bed-hiphop|bed-rnb|bed-house.
const DROP = (() => {
  const raw = (() => { try { return require("./drop-data"); } catch (e) { return {}; } })();
  const bufs = {};
  for (const k of Object.keys(raw)) { try { bufs[k] = Buffer.from(raw[k], "base64"); } catch (e) {} }
  return bufs;
})();
// Finished drops wait here briefly for their artist to play/download.
const DROP_FILES = new Map(); // token -> { buf, ts }
function dropSig(userId) {
  return crypto.createHmac("sha256", adminToken()).update("drop:" + userId).digest("hex");
}
// Who may use the Drop Studio: the owner, or an artist whose loaded-up
// profile was unlocked by email on /drops (cookie t20_drop = id-sig).
function dropArtist(req) {
  if (isAdmin(req)) return { admin: true };
  let raw = "";
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "t20_drop") raw = v.join("=");
  }
  const parts = String(raw || "").split("-");
  if (parts.length !== 2) return null;
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(Number(parts[0]));
  if (!user || !hasProfile(user)) return null;
  const want = Buffer.from(dropSig(user.id));
  const got = Buffer.from(parts[1]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return user;
}
app.get("/ann/:file", (req, res) => {
  const key = String(req.params.file || "").replace(/\.mp3$/i, "").replace(/[^a-z0-9-]/gi, "");
  const b = ANN[key];
  if (!b) return res.status(404).end();
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "public, max-age=604800");
  res.send(b);
});
// NEW-SONG VOICE FLAG (owner, Nov 3, 2026): the site itself watches
// for uploads whose DJ clips don't exist yet — artist and title come
// straight off the song's own record, whichever door it came in
// (Upload page, Create Profile, Dashboard). A tiny automatic
// tripwire polls this list and wakes Vesper ONLY when a song is
// actually waiting, so no standing timer burns agent runs. Songs 20
// and 33 are excluded by the owner's standing order (their clips
// were deleted on purpose, Nov 2).
// The owner's re-record flags (his song-page button): each flag
// carries the build that was live when he tapped it, so the flag
// clears itself the moment any new build ships — the re-record
// push included. No write-back needed.
function announceRedoFlags() {
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = 'announce_redo'").get();
    return row && row.value ? JSON.parse(row.value) : [];
  } catch { return []; }
}
function announceState(id) {
  const hasTitle = !!ANN["title-" + id], hasLine = !!ANN["line-" + id];
  const redoPending = announceRedoFlags().some((f) => f.id === id && f.build === BUILD);
  return { hasTitle, hasLine, hasClips: hasTitle && hasLine, redoPending };
}
app.get("/api/announce-needed", (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT s.id, s.title, u.name AS artist FROM songs s
      JOIN users u ON u.id = s.artist_id
      WHERE s.status = 'live' AND s.id NOT IN (20, 33) ORDER BY s.id`).all();
    const need = rows.filter((r) => !ANN["title-" + r.id] || !ANN["line-" + r.id]);
    const listed = new Set(need.map((r) => r.id));
    for (const f of announceRedoFlags()) {
      if (f.build !== BUILD || listed.has(f.id)) continue;
      const s = rows.find((r) => r.id === f.id);
      if (s) { need.push({ ...s, redo: true }); listed.add(f.id); }
    }
    need.sort((a, b) => a.id - b.id);
    res.setHeader("Cache-Control", "no-store");
    return res.json(need);
  } catch (e) {
    return res.json([]);
  }
});
// If the owner has uploaded his own hero video to Cloudflare storage, the
// home page's hero is served from there (whole file, signed link, streamed
// by Cloudflare). Until he does — or if storage is ever unconfigured — the
// request falls through to the built-in copy below, untouched.
app.get("/hero.mp4", (req, res, next) => {
  try {
    if (storage.configured()) {
      const row = db.prepare("SELECT value FROM admin_config WHERE key = 'hero_r2'").get();
      if (row) {
        const url = storage.presignGet(JSON.parse(row.value).key, 3600);
        if (url) {
          res.setHeader("Cache-Control", "no-store");
          return res.redirect(url);
        }
      }
    }
  } catch { /* fall through to the built-in hero */ }
  return next();
});
if (HERO) {
  app.get("/hero.mp4", (req, res) => {
    const total = HERO.mp4.length;
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
      res.setHeader("Content-Length", end - start + 1);
      res.end(HERO.mp4.subarray(start, end + 1));
    } else {
      res.setHeader("Content-Length", total);
      res.end(HERO.mp4);
    }
  });
  app.get("/hero-poster.jpg", (req, res) => {
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(HERO.poster);
  });
}
// Stamped Top 5 award designs (owner, Dec 19, 2026): No. 1 platinum+gold,
// No. 3 gold sample — number left of the cover, weeks printed, glossy look.
for (const [route, file] of [["/awards/award-no1-platinum-gold.webp", "./award-no1-data"], ["/awards/award-no3-gold.webp", "./award-no3-data"]]) {
  let buf = null;
  app.get(route, (req, res) => {
    if (!buf) buf = Buffer.from(require(file), "base64");
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(buf);
  });
}
if (HERO2) {
  app.get("/hero2.mp4", (req, res) => {
    const total = HERO2.mp4.length;
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
      res.setHeader("Content-Length", end - start + 1);
      res.end(HERO2.mp4.subarray(start, end + 1));
    } else {
      res.setHeader("Content-Length", total);
      res.end(HERO2.mp4);
    }
  });
}
// Header artist crowd (owner request): two generated artist lineups that
// stand at the top of every page, behind the TOP 20 wordmark. Same
// base64-embed shipping as the hero (repo pipeline is text-only).
const CROWD = (() => {
  try {
    return {
      left: Buffer.from(require("./crowd-left-data"), "base64"),
      right: Buffer.from(require("./crowd-right-data"), "base64"),
      center: Buffer.from(require("./crowd-center-data"), "base64"),
      guy: Buffer.from(require("./crowd-guy-data"), "base64"),
      lady: Buffer.from(require("./crowd-lady-data"), "base64"),
    };
  } catch (e) { return null; }
})();
if (CROWD) {
  app.get("/crowd-left.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(CROWD.left);
  });
  app.get("/crowd-right.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(CROWD.right);
  });
  app.get("/crowd-center.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(CROWD.center);
  });
  app.get("/crowd-guy.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(CROWD.guy);
  });
  app.get("/crowd-lady.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(CROWD.lady);
  });
}
// App icons — the owner's platinum HOT TOP 20 logo (Nov 1, 2026): served
// from baked data like the hero, because the repo push path cannot carry
// binary PNG files. These routes sit ahead of the static folder, so the
// new mark wins everywhere the icon shows: favicon/Google, the install
// bar, the download pill, and installed home-screen icons.
const ICONS = (() => {
  try {
    const raw = require("./icon-data");
    const out = {};
    for (const k of Object.keys(raw)) out[k] = Buffer.from(raw[k], "base64");
    return out;
  } catch (e) { return null; }
})();
if (ICONS) {
  const iconRoute = (pathName, key) => app.get(pathName, (req, res) => {
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(ICONS[key]);
  });
  iconRoute("/icons/icon-512x512.png", "icon-512x512.png");
  iconRoute("/icons/icon-192x192.png", "icon-192x192.png");
  iconRoute("/icons/icon-48x48.png", "icon-48x48.png");
  iconRoute("/icons/icon-maskable-512x512.png", "icon-maskable-512x512.png");
  iconRoute("/icons/apple-touch-icon.png", "apple-touch-icon.png");
  iconRoute("/apple-touch-icon.png", "apple-touch-icon.png");
  // The classic root path: Google and browsers ask for /favicon.ico
  // directly, and it 404'd — the new mark now answers there too.
  iconRoute("/favicon.ico", "icon-192x192.png");
}
// Header logo — the owner's gloss HOT TOP 20 mark (flyer letters,
// yellow-to-green gloss wave, light flames under the name; approved
// and ordered onto the site Nov 4, 2026). Served from baked data like
// the icons; the header on every page carries it.
const HEADER_LOGO = (() => {
  try { return Buffer.from(require("./logo-data"), "base64"); }
  catch (e) { return null; }
})();
if (HEADER_LOGO) {
  app.get("/logo.png", (req, res) => {
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(HEADER_LOGO);
  });
}
const DECK_IMG = (() => {
  try { return Buffer.from(require("./deck-data"), "base64"); }
  catch (e) { return null; }
})();
if (DECK_IMG) {
  app.get("/deck.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(DECK_IMG);
  });
}
const DISC_IMG = (() => {
  try { return Buffer.from(require("./disc-data"), "base64"); }
  catch (e) { return null; }
})();
if (DISC_IMG) {
  app.get("/disc.webp", (req, res) => {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(DISC_IMG);
  });
}
// Search engines (owner, Nov 2, 2026): a real robots.txt and a
// sitemap, so Google's crawlers come back clean and pick up the
// platinum favicon and the public pages. The site 404'd robots.txt
// before, which left Google holding its generic placeholder icon.
app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send("User-agent: *\nAllow: /\n\nSitemap: https://hottop20.com/sitemap.xml\n");
});
app.get("/sitemap.xml", (req, res) => {
  const pages = ["", "charts", "upload", "profile", "djs", "viewcast", "how-it-works", "advertise", "ar", "terms"];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map((p) => `  <url><loc>https://hottop20.com/${p}</loc></url>`).join("\n")}\n</urlset>\n`;
  res.type("application/xml").send(xml);
});
// Pages always re-fetch fresh HTML (owner hit a stale cached page more
// than once — new features like the DJ voice never reached his phone).
// Media and data files keep their normal caching.
app.use((req, res, next) => {
  const p = req.path || "";
  const isAsset = /^\/(ann|covers|audio|uploads|api)\//.test(p) || /\.(js|css|png|jpe?g|webp|mp3|mp4|ico|svg)$/i.test(p);
  if (req.method === "GET" && !isAsset) res.set("Cache-Control", "no-store, must-revalidate");
  next();
});
app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: "1mb" })); // Viewcast signaling posts JSON
/* VIEW COUNTER (Dale, Dec 28, 2026): counts home page visits.
   Private by default — public sees it at top only when Dale
   flips display on in admin. */
function viewCountGet() {
  try { const r = db.prepare("SELECT value FROM admin_config WHERE key='view_count'").get();
    const v = r ? (JSON.parse(r.value) || {}) : {};
    if (!v.base) { v.base = 24000; v.total = (v.total || 0) + 24000; v.show = true;
      db.prepare("INSERT INTO admin_config (key,value) VALUES ('view_count',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(v)); }
    return v; } catch (e) { return {}; }
}
function viewCountBump() {
  try { const v = viewCountGet(); v.total = (v.total || 0) + 1;
    const day = new Date().toISOString().slice(0, 10);
    if (v.day !== day) { v.day = day; v.today = 0; }
    v.today = (v.today || 0) + 1;
    db.prepare("INSERT INTO admin_config (key,value) VALUES ('view_count',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(v));
  } catch (e) {}
}
app.use((req, res, next) => {
  if (req.method === "GET" && req.path === "/") viewCountBump();
  next();
});
// Uploaded media is mirrored to the cloud bucket (storage phase 2): when
// a file is missing from this instance's disk — every deploy starts with
// an empty disk — send the visitor to the bucket copy instead of a 404.
app.use("/uploads", (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const rel = decodeURIComponent(req.path || "").replace(/^\/+/, "");
  if (!rel || rel.includes("..")) return next();
  if (fs.existsSync(path.join(PUBLIC_DIR, "uploads", rel))) return next();
  if (!storage.configured()) return next();
  const url = storage.presignGet(`uploads/${rel}`, 3600);
  if (!url) return next();
  res.set("Cache-Control", "no-store");
  return res.redirect(302, url);
});
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (filePath.endsWith(".webmanifest")) {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    }
    if (filePath.endsWith("sw.js")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  },
}));

/* ---------------------------------- utils --------------------------------- */

const fmtNum = (n) => Number(n || 0).toLocaleString("en-US");
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const CSS = `
:root{
  --accent:#2b5cff; /* royal blue: TOP wordmark + primary accents (owner-swappable) */
  --ink:#f4f4f6; --dim:#a7abb5; --line:#33363d;
  --chrome:linear-gradient(180deg,#fdfdff 0%,#d7dae1 28%,#969ca8 50%,#e9ebf0 54%,#b7bcc7 78%,#f5f6f8 100%);
  --up:#2ee06f; --down:#ff5252; --flat:#8a8f98; --newgreen:#00d95f;
  --fire1:#ff5a00; --fire2:#ffb300; --fire3:#ff2d00;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;overflow-x:clip}
body{margin:0;color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  background:#04060c;background-image:radial-gradient(1100px 560px at 50% -6%,rgba(38,92,255,.15) 0%,rgba(16,42,120,.04) 42%,rgba(20,36,86,0) 62%),linear-gradient(180deg,#0e1830 0%,#0a1224 26%,#060b18 58%,#030509 100%);
  background-attachment:fixed;-webkit-font-smoothing:antialiased;overflow-x:clip}
body::after{content:"";position:fixed;inset:0;z-index:80;pointer-events:none;
  background:linear-gradient(180deg,rgba(255,255,255,.02),transparent 18%)}
.app{max-width:430px;margin:6px auto 0;min-height:100vh;padding:0 14px 34px;
  background:radial-gradient(720px 360px at 50% -40px,rgba(64,110,255,.05),transparent 62%);
  border-left:1px solid;border-right:1px solid;border-top:3px solid;
  border-image:linear-gradient(180deg,#f8fafc 0%,#7e8ea6 28%,#eef3fa 50%,#5f6b7d 76%,#dfe7f2 100%) 1;
  box-shadow:0 0 70px rgba(120,160,255,.03)}
a{color:var(--ink)}
header.site{padding:20px 2px 2px;text-align:center;position:relative}
.crowd{position:absolute;bottom:44px;height:198px;width:auto;z-index:0;pointer-events:none;mix-blend-mode:screen;opacity:1;filter:saturate(1.08) contrast(1.04) brightness(1.03);-webkit-mask-image:linear-gradient(180deg,#000 85%,transparent 99%);mask-image:linear-gradient(180deg,#000 85%,transparent 99%)}
.crowd.cl{left:-6px}
.crowd.cr{right:-14px}
.crowd.cc{left:50%;transform:translateX(-50%);height:232px;bottom:22px}
header.site .wm,header.site .tagline,header.site nav.main{position:relative;z-index:2}
header.site .hotline{position:relative;z-index:5}
@media (min-width:901px){header.site{padding-top:58px}}
@media (max-width:900px){.crowd{height:150px;bottom:40px}.crowd.cc{height:190px;bottom:24px}}
@media (max-width:560px){.crowd{height:74px;opacity:.95;bottom:110px}.crowd.cl{left:-10px}.crowd.cr{right:-10px}.wordmark .top{font-size:30px}.wordmark .twenty{font-size:34px}}
@media (max-width:400px){.crowd{bottom:130px}}
.wm{display:inline-block;text-align:center;position:relative;isolation:isolate}
.logoband{position:relative;z-index:3;max-width:940px;margin:-16px auto 24px;padding:0 6px}
.site-logo{display:block;width:100%;height:auto;transform:scaleY(.90)}
header.site{padding-top:0}
@media (min-width:901px){header.site{padding-top:0}.crowd.cc{height:182px;top:calc(min(940px,92vw)*.3047 - 103px);bottom:auto}.crowd.cl,.crowd.cr{top:calc(min(940px,92vw)*.3047 - 141px);bottom:auto}}
@media (max-width:900px) and (min-width:561px){.crowd.cc{top:calc((100vw - 98px)*.3047 - 79px);bottom:auto}.crowd.cl,.crowd.cr{top:calc((100vw - 98px)*.3047 - 55px);bottom:auto}}
@media (max-width:560px){.logoband{padding:0}.crowd{bottom:110px}.crowd.cc{height:106px;bottom:0;top:calc((100vw - 34px)*.3047 - 20px)}.crowd.cl,.crowd.cr{top:calc((100vw - 34px)*.3047 - 4px);bottom:auto}}
@keyframes shine{from{background-position:50% 0%}to{background-position:50% 100%}}
/* Futuristic wordmark (owner round 3): the ENTIRE mark leans right in
   italic + skew, stamped into the black surface — dark shadow pressed at
   the top/inner edge, thin bright highlight along the bottom edge. The
   blaze runs the full width of the mark, under TOP and the 20 both. */
.wordmark{font-size:46px;font-weight:900;letter-spacing:.5px;line-height:1;text-align:center;
  font-style:italic;transform:skewX(-12deg)}
/* The logo blinks (owner, Nov 1): a gold double-blink rolls across the
   wordmark every few seconds — an eye-catcher, not a strobe. */
@keyframes wmblink{0%,100%{filter:brightness(1)}8%{filter:brightness(1.55) drop-shadow(0 0 14px rgba(255,196,77,.85))}16%{filter:brightness(1)}24%{filter:brightness(1.55) drop-shadow(0 0 14px rgba(255,196,77,.85))}34%{filter:brightness(1)}}
.wordmark{animation:wmblink 3.2s ease-in-out infinite}
/* Download-the-app button at the VERY TOP of the site (owner, Nov 1 —
   third pass at his word: a small pill, no band, no lines under it, the
   WORDS blink on and off, and it must fit a phone screen — the small
   home-screen words give way first on narrow screens). */
.appchip{display:flex;align-items:center;justify-content:center;gap:7px;width:fit-content;max-width:calc(100% - 16px);margin:5px auto 0;padding:6px 13px;border:none;border-radius:999px;background:linear-gradient(180deg,rgba(255,190,60,.22),rgba(255,190,60,.08));color:#fff;font:inherit;cursor:pointer;animation:chipglow 1.6s ease-in-out infinite}
.appchip img{width:18px;height:18px;border-radius:5px;flex:0 0 auto}
.appchip .blinkwrap{display:flex;align-items:baseline;gap:6px;animation:wordblink 1.5s ease-in-out infinite}
.appchip-t{font-weight:900;letter-spacing:.4px;font-size:12px;color:#ffd98a;white-space:nowrap;flex:0 0 auto}
.appchip-free{font-weight:900;letter-spacing:.4px;font-size:12px;color:#7dff9a;white-space:nowrap;flex:0 0 auto}
.appchip-s{font-size:10px;color:#cfd8ee;letter-spacing:0;white-space:nowrap;flex:0 0 auto}
@media (max-width:340px){.appchip-s{display:none}}
@keyframes chipglow{0%,100%{box-shadow:0 0 0 rgba(255,196,77,0)}50%{box-shadow:0 0 14px rgba(255,196,77,.45)}}
@keyframes wordblink{0%,62%{opacity:1}72%,88%{opacity:.15}100%{opacity:1}}
@font-face{font-family:'Bowlby One';font-style:normal;font-weight:400;font-display:swap;src:url(data:font/woff2;base64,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) format('woff2')}
@font-face{font-family:'Anton';font-style:normal;font-weight:400;font-display:swap;src:url(data:font/woff2;base64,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) format('woff2')}
.wordmark .top{display:inline-block;color:var(--accent);font-size:96px;font-family:'Bowlby One','Anton',sans-serif;letter-spacing:.5px;padding-right:.12em;
  background:linear-gradient(180deg,#f4f9ff 0%,#bcd6ff 16%,#5f8dff 36%,#ffffff 46%,#2b5cff 58%,#0d2c86 84%,#7ea6ff 100%);
  background-size:100% 210%;
  animation:shine 4.5s ease-in-out infinite alternate;
  -webkit-background-clip:text;background-clip:text;color:transparent;
  filter:drop-shadow(0 -1px 1px rgba(0,0,0,.95)) drop-shadow(0 1px 0 rgba(210,228,255,.5)) drop-shadow(0 0 10px rgba(43,92,255,.4))}
.wordmark .twenty{display:inline-block;font-family:'Bowlby One',Impact,"Arial Narrow Bold","Franklin Gothic Medium Cond","Helvetica Neue Condensed Black",sans-serif;
  font-weight:900;font-style:italic;letter-spacing:.02em;padding-right:.1em;
  font-size:96px;position:relative;z-index:2;margin-left:.08em;
  background:linear-gradient(180deg,#ffffff 0%,#f4f8ff 20%,#aebdd2 38%,#ffffff 47%,#c3d0e2 58%,#7e8ea6 80%,#eef3fa 100%);
  background-size:100% 210%;
  animation:shine 4.5s ease-in-out infinite alternate;
  -webkit-background-clip:text;background-clip:text;color:transparent;
  filter:drop-shadow(0 -1px 1px rgba(0,0,0,.95)) drop-shadow(0 1px 0 rgba(255,255,255,.4)) drop-shadow(0 0 9px rgba(215,230,255,.3))}
/* Phone wordmark + crowd (owner, Oct 30): TOP a little bigger than the 20;
   the mark stays narrow enough that the artist bunches flank it from
   OUTSIDE the letters instead of standing behind them. Placed after the
   base wordmark rules on purpose — later rules win. */
@media (max-width:560px){header.site{padding-top:26px}.wordmark .top{font-size:48px}.wordmark .twenty{font-size:48px}.crowd{height:80px;opacity:.95;bottom:108px}.crowd.cl{left:-8px}.crowd.cr{right:-8px}.crowd.cc{height:146px;bottom:58px}}
@media (max-width:400px){.wordmark .top{font-size:44px}.wordmark .twenty{font-size:44px}.crowd{height:76px;bottom:106px}.crowd.cl{left:-10px}.crowd.cr{right:-10px}.crowd.cc{height:140px;bottom:68px}}
.blaze{height:11px;width:100%;margin:7px auto 0;position:relative;
  background:
   radial-gradient(16px 11px at 16% 100%,rgba(255,45,0,.85),transparent 70%),
   radial-gradient(22px 13px at 33% 100%,rgba(255,90,0,.95),transparent 70%),
   radial-gradient(18px 12px at 50% 100%,rgba(255,179,0,.9),transparent 70%),
   radial-gradient(24px 13px at 67% 100%,rgba(255,90,0,.95),transparent 70%),
   radial-gradient(16px 11px at 84% 100%,rgba(255,45,0,.85),transparent 70%);
  filter:blur(.3px);animation:flick 2.6s ease-in-out infinite;transform-origin:50% 100%}
@keyframes flick{0%,100%{transform:scaleY(1);opacity:1}30%{transform:scaleY(1.14);opacity:.92}55%{transform:scaleY(.93);opacity:1}75%{transform:scaleY(1.08);opacity:.95}}
.blaze-line{height:2px;width:100%;margin:1px auto 0;border-radius:2px;
  background:linear-gradient(90deg,transparent,var(--fire3) 25%,var(--fire2) 50%,var(--fire3) 75%,transparent)}
.hotline{margin-top:5px;font-size:11px;font-weight:800;letter-spacing:3.5px;white-space:nowrap;overflow:hidden}
.hotline .tick{display:inline-block;padding-right:12px;
  background:linear-gradient(90deg,#ff7a18,#ffc933,#ff7a18);-webkit-background-clip:text;background-clip:text;color:transparent;
  animation:tickmove 22s linear infinite}
@keyframes tickmove{from{transform:translateX(0)}to{transform:translateX(-100%)}}
.tagline{color:var(--dim);font-size:11px;letter-spacing:3px;text-transform:uppercase;margin-top:5px}
nav.main{display:flex;flex-wrap:wrap;gap:4px 22px;justify-content:center;padding:14px 0 4px}
nav.main a{flex:0 0 auto;text-decoration:none;color:#c9cdd6;padding:6px 2px;
  font-size:15px;font-weight:800;letter-spacing:.4px;border-bottom:2px solid transparent}
nav.main a.active{color:#fff;border-bottom:2px solid var(--accent)}
.panel{position:relative;background:linear-gradient(180deg,#1a1b20,#0a0a0c);border:1px solid #3a3d45;border-radius:18px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.14),inset 0 -18px 28px rgba(0,0,0,.38),0 12px 26px rgba(0,0,0,.5);
  padding:18px;margin:18px 0;overflow:hidden}
.panel::before{content:"";position:absolute;left:0;right:0;top:0;height:55%;
  background:linear-gradient(180deg,rgba(255,255,255,.13),rgba(255,255,255,0));pointer-events:none}
.chrome-frame{border:1px solid transparent;border-radius:20px;padding:2px;
  background:linear-gradient(#101013,#0a0a0c) padding-box,var(--chrome) border-box;
  box-shadow:0 8px 22px rgba(0,0,0,.55)}
.chrome-frame .panel{background-image:
  radial-gradient(560px 240px at 50% 116%,rgba(255,122,24,.17),transparent 62%),
  radial-gradient(420px 300px at 6% -12%,rgba(43,92,255,.13),transparent 60%),
  radial-gradient(380px 260px at 98% -4%,rgba(140,60,255,.10),transparent 60%),
  linear-gradient(180deg,#1a1b20,#0a0a0c)}
.chrome-frame .panel{margin:0;border-color:#232429;border-radius:18px;box-shadow:none}
.chrome-frame .panel::before{display:none}
h1{font-size:25px;margin:12px 0 4px;font-weight:900;letter-spacing:.2px} h2{font-size:20px;margin:4px 0 10px;letter-spacing:.6px;font-weight:900;text-transform:uppercase} h3{font-size:16px;margin:14px 0 6px}
h1,h2{font-family:'Anton',sans-serif}
h2{letter-spacing:1px}
.sub{color:var(--dim);font-size:14px;line-height:1.5}
.tabs{display:flex;flex-wrap:wrap;gap:4px 18px;padding:6px 0 2px}
.tabs a,.tabs button{flex:0 0 auto;text-decoration:none;cursor:pointer;color:#c9cdd6;padding:6px 2px;
  background:none;border:none;border-bottom:2px solid transparent;border-radius:0;
  font-size:14.5px;font-weight:800;font-family:inherit}
.tabs a.active,.tabs button.active{color:#fff;border-bottom:2px solid var(--accent)}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.chip{border:1px solid #43464e;border-radius:999px;padding:5px 11px;font-size:13px;color:var(--ink);
  background:linear-gradient(180deg,#1d1d20,#101012)}
.chip b{color:#fff}
.btn{display:inline-block;cursor:pointer;text-decoration:none;text-align:center;min-height:48px;
  padding:13px 20px;border-radius:999px;border:1px solid #767b86;background:var(--chrome);
  color:#0b0b0d;font-weight:800;font-size:15px;font-family:inherit;
  box-shadow:inset 0 1px 0 #fff,0 5px 12px rgba(0,0,0,.5)}
.btn:active{transform:translateY(1px)}
.btn-blue{background:linear-gradient(180deg,#7198ff,#2b5cff 48%,#1740b4);color:#fff;border-color:#0f2c7d;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.5),0 5px 12px rgba(0,0,0,.5)}
.btn-block{display:block;width:100%}
.np-top{display:flex;align-items:center;gap:14px}
#npPanel{scroll-margin-top:0px}
@media (max-width:700px){
  /* One tap on PLAYLIST LIVE frames the whole now-playing panel on a
     phone screen (owner request, Nov 1): the cover gives up height on
     short screens so the big rank through the Share button fit at once. */
  #npCover{width:min(100%,calc(100vh - 448px));width:min(100%,calc(100dvh - 448px));height:auto;aspect-ratio:1/1;display:block;margin-left:auto;margin-right:auto}
}
.np-bigrank{font-family:Impact,"Arial Narrow Bold",sans-serif;font-weight:900;font-style:italic;font-size:56px;line-height:.9;padding-right:.06em;background:linear-gradient(180deg,#ffffff 0%,#f4f8ff 20%,#aebdd2 38%,#ffffff 47%,#c3d0e2 58%,#7e8ea6 80%,#eef3fa 100%);background-size:100% 210%;animation:shine 4.5s ease-in-out infinite alternate;-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 -1px 1px rgba(0,0,0,.95)) drop-shadow(0 1px 0 rgba(255,255,255,.4)) drop-shadow(0 0 9px rgba(215,230,255,.3))}
.np-ranklab{font-size:10px;letter-spacing:2px;color:var(--dim);text-transform:uppercase;margin-top:3px}
.cover{width:100%;aspect-ratio:1/1;object-fit:cover;border-radius:16px;border:1px solid #4a4e58;display:block;
  box-shadow:0 10px 24px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.2)}
/* The Spinner — the Top 20 covers ride a rotating 3D ring (SpinQuest-style
   motion, owner request): front cover big and glowing, the ring keeps
   turning on its own and swings to each song as it plays. */
.ringwrap{position:relative;height:308px;margin-top:10px;perspective:720px;overflow:hidden;
  -webkit-mask-image:linear-gradient(90deg,transparent,#000 10%,#000 90%,transparent);
  mask-image:linear-gradient(90deg,transparent,#000 10%,#000 90%,transparent)}
.ring{position:absolute;left:50%;top:38%;width:0;height:0;transform-style:preserve-3d;
  transition:transform 1.1s cubic-bezier(.25,.8,.25,1)}
.cell{position:absolute;left:-50px;top:-66px;width:100px;text-align:center;cursor:pointer;backface-visibility:hidden;
  transition:opacity .8s ease,transform .45s ease}
.cell img{width:100px;height:100px;border-radius:14px;border:1px solid #4a4e58;object-fit:cover;display:block;
  box-shadow:0 14px 28px rgba(0,0,0,.62),inset 0 1px 0 rgba(255,255,255,.25)}
.cellin{position:relative;transition:transform .45s cubic-bezier(.2,.9,.3,1.35)}
.cellin::after{content:"";position:absolute;inset:0;height:100px;border-radius:14px;pointer-events:none;
  background:linear-gradient(155deg,rgba(120,170,255,.22),rgba(255,255,255,.06) 40%,transparent 62%)}
.cell:hover .cellin,.cell.pop .cellin{transform:scale(1.25)}
.cell.front .cellin::after{background:linear-gradient(155deg,rgba(120,170,255,.34),rgba(255,255,255,.10) 40%,transparent 62%)}
.cell .ct{margin-top:7px;font-size:11.5px;font-weight:700;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cell .ca{font-size:10.5px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cell:hover .ct,.cell.pop .ct{font-size:13px;color:#fff;white-space:normal;overflow:visible}
.cell:hover .ca,.cell.pop .ca{font-size:11.5px;color:#cfd6e4;white-space:normal;overflow:visible}
.cell.front img{border-color:#aeb6c4;
  box-shadow:0 0 0 1px rgba(255,255,255,.3),0 0 30px rgba(43,92,255,.4),0 18px 34px rgba(0,0,0,.68)}
.cell:hover img,.cell.pop img{border-color:#8fb4ff;
  box-shadow:0 0 0 1px rgba(160,195,255,.55),0 0 34px rgba(43,92,255,.55),0 20px 38px rgba(0,0,0,.7)}
.ringnow{text-align:center;font-size:13px;color:var(--dim);margin-top:4px}
.ringnow b{color:#fff}
.spinlabel{display:inline-block;margin:16px 0 0;padding:6px 14px;border-radius:999px;font-size:12px;font-weight:900;
  letter-spacing:2px;color:#e3edff;border:1px solid #5f8dff;
  background:linear-gradient(180deg,#4a7de6,#1c46a8 55%,#122c6e);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.5),0 0 16px rgba(43,92,255,.35);transition:box-shadow .6s ease,filter .6s ease}
.cell.playing .cellin{transform:scale(1.45)}
.cell.playing img{border-color:#d7e6ff;
  box-shadow:0 0 0 1px rgba(210,230,255,.7),0 0 48px rgba(43,92,255,.75),0 22px 40px rgba(0,0,0,.72)}
.cell.playing .ct{font-size:13.5px;color:#fff;white-space:normal;overflow:visible}
.spinlabel.lit{filter:brightness(1.3);animation:litpulse 1.6s ease-in-out infinite}
@keyframes litpulse{0%,100%{box-shadow:inset 0 1px 0 rgba(255,255,255,.5),0 0 16px rgba(43,92,255,.4)}50%{box-shadow:inset 0 1px 0 rgba(255,255,255,.6),0 0 34px rgba(43,92,255,.85)}}
.ringwrap{transition:opacity .6s ease}
.ringwrap.lit{background:radial-gradient(300px 150px at 50% 46%,rgba(43,92,255,.17),transparent 68%)}
.ringwrap.dim{opacity:.72}
.ttdeck{position:absolute;left:50%;bottom:0;transform:translateX(-50%);width:min(96%,620px);z-index:0;pointer-events:none;padding-bottom:0.6%}
.tt-stage{position:relative}
.tt-base{display:block;width:100%;height:auto;filter:drop-shadow(0 16px 20px rgba(0,0,0,.5))}
.tt-vinyl{position:absolute;left:15.64%;top:17.61%;width:59.36%;height:17.91%;border-radius:50%;overflow:hidden;z-index:1;background:repeating-radial-gradient(ellipse at 50% 50%,#08090f 0 2px,#141826 2px 4px);box-shadow:0 2px 10px rgba(0,0,0,.55),inset 0 0 0 2px rgba(200,210,220,.25),inset 0 0 42px rgba(0,0,0,.85)}
.tt-sheen{position:absolute;inset:0;border-radius:50%;background:linear-gradient(118deg,transparent 26%,rgba(255,255,255,.10) 44%,transparent 58%),linear-gradient(295deg,transparent 55%,rgba(255,255,255,.05) 72%,transparent 86%);filter:blur(9px)}
.tt-labelwrap{position:absolute;left:50%;top:50%;width:43%;height:400%;transform:translate(-50%,-50%) scaleY(.108)}
.tt-label{position:absolute;inset:0;animation:ttspin 12s linear infinite}
.tt-label svg{display:block;width:100%;height:100%}
.tt-spindle{position:absolute;left:50%;top:50%;width:2.6%;aspect-ratio:1;transform:translate(-50%,-50%);border-radius:50%;background:radial-gradient(circle at 38% 35%,#ffe9a8,#c9a227 60%,#7a5f14);z-index:2;box-shadow:0 0 4px rgba(0,0,0,.6)}
.tt-arm{position:absolute;inset:0;z-index:2;background:url(/deck.webp?v=chrome1) center/100% 100% no-repeat;clip-path:polygon(71% 2%,80% 4%,80.5% 17%,74% 22%,64% 28%,59% 31%,55.5% 31%,54% 23%,57% 17%,61% 16%,68% 10%)}
.tt-shadow{position:absolute;left:4%;right:4%;bottom:1%;height:3.4%;background:radial-gradient(ellipse at center,rgba(0,0,0,.65),transparent 70%);filter:blur(4px);z-index:-1}
.tt-foot{position:absolute;bottom:0;width:7.4%;z-index:-1}
@keyframes ttspin{to{transform:rotate(360deg)}}
.prog{display:block;height:5px;background:#232429;border-radius:99px;overflow:hidden;margin-top:6px}
.prog i{display:block;height:100%;background:linear-gradient(90deg,#2b5cff,#7db1ff);border-radius:99px;transition:width .5s linear}
.stagegrid{display:block}
.ringsrow{display:flex;flex-direction:column}
.ringcol{min-width:0}
.homegrid{display:block}
.ctabar{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.ctabar .cta-txt{flex:1;min-width:210px}
.ctabar .cta-txt b{display:block;font-size:15.5px;color:#fff}
.ctabar .cta-txt span{color:var(--dim);font-size:13px}
.ctabar .cta-btn{min-height:40px;padding:9px 18px;font-size:13.5px;white-space:nowrap;margin-left:auto}
@media (min-width:700px){
  .app{max-width:720px;padding:0 22px 40px}
  .songcover{max-width:520px;margin-left:auto;margin-right:auto}
  .homegrid{display:grid;grid-template-columns:1fr 1fr;gap:0 18px;align-items:start}
}
@media (min-width:1024px){
  .app{max-width:1120px;padding:0 28px 48px}
  .stagegrid{display:grid;grid-template-columns:5fr 7fr;gap:18px;align-items:start}
  .stagegrid>.panel{margin-top:0}
  .ringsrow{flex-direction:row;gap:10px}
  .ringcol{flex:1}
  h1{font-size:29px}
  h2{font-size:22px}
}
@media (min-width:1400px){
  .app{max-width:1400px}
  .herovid{max-width:920px;margin-left:auto;margin-right:auto}
  #npCover{max-width:480px;margin-left:auto;margin-right:auto}
}
@media (min-width:1750px){
  .app{max-width:1560px}
}
.statstrip{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}
.stat{background:linear-gradient(180deg,#1a1b20,#0c0c0f);border:1px solid #2c2e35;border-radius:12px;padding:9px 4px;text-align:center;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.06)}
.stat b{display:block;font-size:16px;color:#fff}
.stat span{font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:#9aa3b2}
.upnext{position:absolute;top:44%;right:2px;z-index:5;display:flex;align-items:center;gap:7px;
  padding:6px 9px;border-radius:999px;font-size:10.5px;font-weight:900;letter-spacing:1px;color:#eaf2ff;
  background:linear-gradient(180deg,rgba(38,84,205,.92),rgba(16,38,96,.92));border:1px solid #7db1ff;
  box-shadow:0 0 18px rgba(43,92,255,.5);animation:nextnudge 1s ease-in-out infinite}
.upnext[hidden]{display:none}
.upnext img{width:26px;height:26px;border-radius:7px;object-fit:cover;border:1px solid rgba(255,255,255,.5)}
.picktag{display:inline-block;margin-left:7px;padding:2px 8px;border-radius:999px;font-size:9.5px;font-weight:900;
  letter-spacing:1px;vertical-align:2px;color:#231a04;white-space:nowrap;
  background:linear-gradient(180deg,#ffe9a8,#e8b93c 55%,#b8860b);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.7),0 0 10px rgba(232,185,60,.35)}
.pickchip{border-color:#caa64b;color:#ffd97a}
.rowlink{transition:padding .35s ease,background .35s ease,box-shadow .35s ease}
.rowlink .thumb{transition:width .35s ease,height .35s ease}
.rowlink.expanded{background:linear-gradient(180deg,rgba(43,92,255,.14),rgba(43,92,255,.03));border-radius:14px;
  box-shadow:inset 0 0 0 1px rgba(125,177,255,.45),0 0 22px rgba(43,92,255,.22);padding-top:14px;padding-bottom:14px}
.rowlink.expanded .thumb{width:96px;height:96px;border-radius:12px}
.rowlink.expanded .t{font-size:18px}
.rowlink.expanded .rank{font-size:26px}
.openhint{display:none}
.herovid{position:relative;margin:14px 0 6px;border:1px solid #454a56;border-radius:18px;overflow:hidden;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 14px 30px rgba(0,0,0,.55);background:#000}
.herovid video{display:block;width:100%;aspect-ratio:16/9;object-fit:cover}
@media (min-width:1400px){.herovid{margin-left:auto;margin-right:auto}}
.rowlink.expanded .openhint{display:block;font-size:11px;color:#9db9ff;margin-top:5px;letter-spacing:.4px}
.upnext .arr{font-size:14px}
@keyframes nextnudge{0%,100%{transform:translateX(0)}50%{transform:translateX(5px)}}
.ringwrap{touch-action:pan-y;cursor:grab}
.ring.drag{transition:none}
.ring.live{transition:none}
.ringwrap img{-webkit-user-drag:none;user-drag:none}
.cell{-webkit-user-select:none;user-select:none}
nav.main a,.tabs a,.tabs button{position:relative}
@keyframes sheen{0%,55%{left:-70%}85%,100%{left:130%}}
.row{display:flex;gap:11px;align-items:center;padding:10px 4px;border-bottom:1px solid #232429;text-decoration:none;color:var(--ink)}
.row:last-child{border-bottom:none}
.row .rank{font-size:20px;font-weight:800;width:32px;text-align:center;flex:0 0 auto}
.row .thumb{width:46px;height:46px;border-radius:10px;border:1px solid #4a4e58;object-fit:cover;flex:0 0 auto;box-shadow:0 4px 10px rgba(0,0,0,.45)}
.row .meta{flex:1;min-width:0}
.row .t{display:block;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .a{display:block;color:var(--dim);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .t + br,.row .a + br{display:none}
.row .artistlink{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row .nums{text-align:right;font-size:12.5px;color:var(--dim);flex:0 0 auto}
.row .nums b{color:var(--ink);font-size:15px}
.row.playing{background:linear-gradient(90deg,rgba(43,92,255,.14),transparent);border-radius:10px}
.move{width:52px;text-align:right;font-size:12.5px;flex:0 0 auto;font-weight:700}
.move .up{color:var(--up)}
.move .down{color:var(--down)}
.move .flat{color:var(--flat)}
.move .new{color:var(--newgreen)}
.rankwrap{display:flex;flex-direction:column;align-items:center;gap:3px;width:38px;flex:0 0 auto}
.rankwrap .move{width:auto;text-align:center;font-size:12px}
.rankpill{font-size:8.5px;font-weight:900;letter-spacing:.6px;padding:1.5px 5px;border-radius:5px;line-height:1.25;white-space:nowrap}
.rankpill.new{background:var(--newgreen);color:#03140a}
.rankpill.reentry{background:#454b57;color:#e6e9ef;border:1px solid #6a707c}
.rankbadge{flex:0 0 auto;min-width:46px;text-align:center;font-weight:900;font-size:14.5px;padding:5px 7px;border-radius:9px;
  background:var(--chrome);color:#0b0b0d;box-shadow:inset 0 1px 0 #fff,0 3px 8px rgba(0,0,0,.45)}
.gainchip{flex:0 0 auto;font-weight:800;font-size:13px;color:#03140a;background:var(--up);
  border-radius:999px;padding:5px 11px;box-shadow:0 0 12px rgba(46,224,111,.28)}
.crownbadge{display:inline-block;vertical-align:2px;margin-left:7px;font-size:10.5px;font-weight:900;letter-spacing:1px;
  padding:3.5px 8px;border-radius:999px;color:#241100;white-space:nowrap;
  background:linear-gradient(180deg,#ffe27a,#ffb300 55%,#e07b00);
  box-shadow:inset 0 1px 0 #fff6cf,0 0 12px rgba(255,179,0,.35)}
.votebtn{flex:0 0 auto;cursor:pointer;border:1px solid #0f2c7d;border-radius:999px;padding:11px 18px;
  min-height:46px;font-family:inherit;font-size:14px;font-weight:800;color:#fff;
  background:linear-gradient(180deg,#7198ff,#2b5cff 48%,#1740b4);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.5),0 4px 10px rgba(0,0,0,.5)}
.votebtn:active{transform:translateY(1px)}
.stats{display:block;margin-top:3px;font-size:10.5px;letter-spacing:1.2px;line-height:1.6;text-transform:uppercase;color:var(--dim);white-space:normal}
.stats b{color:#eceef1;font-weight:800}
.chartdate{text-align:center;font-size:12.5px;font-weight:800;letter-spacing:2.5px;color:#dfe3ea;margin:12px 0 2px;text-transform:uppercase}
.hero{display:flex;flex-wrap:wrap;gap:13px;align-items:center;padding:14px 12px;margin-bottom:6px;border-radius:16px;text-decoration:none;color:var(--ink);
  border:1px solid transparent;
  background:linear-gradient(180deg,rgba(255,255,255,.10),rgba(255,255,255,0) 46%) padding-box,linear-gradient(180deg,#191a1f,#0c0c0e) padding-box,linear-gradient(180deg,#f2f4f8,#9aa1ae 50%,#e8ebf0) border-box;
  box-shadow:0 0 22px rgba(210,218,232,.13),0 10px 22px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.18)}
.hero .rank{font-size:36px;font-weight:900;line-height:1;
  background:linear-gradient(180deg,#ffffff,#c9cedb 55%,#f4f6fa);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero .cover-lg{width:96px;height:96px;border-radius:12px;border:1px solid #565b66;object-fit:cover;flex:0 0 auto}
.hero .meta{flex:1;min-width:0}
.hero .t{display:block;font-size:19px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero .t + br{display:none}
.hero .artistlink{display:block;color:var(--dim);font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hero .a{color:var(--dim);font-size:13.5px}
.hero .herobar{flex:1 1 100%;display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-top:1px solid #232429;padding-top:9px}
.hero .herobar .stats{margin-top:0}
.hero .herobar .nums{flex:0 0 auto;text-align:right;font-size:12.5px;color:var(--dim)}
.hero .herobar .nums b{color:var(--ink);font-size:15px}
.hero .nums{text-align:right;font-size:12.5px;color:var(--dim);flex:0 0 auto}
.hero .nums b{color:var(--ink);font-size:15px}
.ne{border:1px solid transparent;border-radius:16px;padding:13px 14px;margin:14px 0;
  background:linear-gradient(180deg,#150d08,#0b0906) padding-box,linear-gradient(90deg,#7a2400,#ff5a00,#ffb300,#ff5a00,#7a2400) border-box;
  box-shadow:0 0 20px rgba(255,90,0,.16)}
.ne-banner{text-align:center;font-size:15px;font-weight:900;letter-spacing:3px;margin-bottom:6px;
  background:linear-gradient(90deg,#ff7a18,#ffd23e,#ff7a18);-webkit-background-clip:text;background-clip:text;color:transparent}
.ne .row{border-bottom-color:#2b1c10}
.ne-tag{display:inline-block;font-size:11px;font-weight:900;letter-spacing:1.2px;color:#ffb300;text-transform:uppercase}
.ne-more,.viewmore{display:block;width:100%;margin-top:10px;cursor:pointer;background:none;border:none;color:var(--ink);
  font-family:inherit;font-size:14.5px;font-weight:700;padding:9px 0 3px;text-align:center}
.ne-more{color:#ffb300}
.bar-row{display:grid;grid-template-columns:1fr auto;gap:3px 10px;margin-top:12px}
.bar-row .lbl{font-weight:600;font-size:14.5px}
.bar-row .val{font-weight:800}
.bar{grid-column:1/-1;height:9px;background:#232429;border-radius:99px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--chrome);border-radius:99px}
.note{color:var(--dim);font-size:13.5px;line-height:1.5;margin:5px 0 2px}
.craftbig{font-size:44px;font-weight:900;line-height:1}
.rankline{display:flex;justify-content:space-between;gap:10px;padding:10px 2px;border-bottom:1px solid #232429;font-size:14.5px}
.rankline:last-child{border-bottom:none}
.rankline .where{color:var(--dim)}
.rankline .dist{color:var(--dim);font-size:13px;text-align:right}
label{display:block;font-size:12px;color:var(--dim);letter-spacing:.6px;text-transform:uppercase;margin-top:12px}
input,select,textarea{width:100%;background:#101012;border:1px solid #3a3d44;color:var(--ink);border-radius:12px;
  padding:13px 14px;font-size:16px;margin-top:6px;font-family:inherit}
input[type=file]{padding:11px 14px;font-size:14px}
.playerbar{position:sticky;bottom:10px;z-index:6;margin-top:14px}
.playerbar .panel{display:flex;gap:12px;align-items:center;padding:10px 12px;margin:0}
.playerbar img{width:52px;height:52px;border-radius:10px;border:1px solid #43464e;object-fit:cover}
.playerbar .meta{flex:1;min-width:0}
.playerbar .t{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.playerbar .a{color:var(--dim);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.playbtn{flex:0 0 auto;width:68px;height:50px;border-radius:13px;cursor:pointer;border:1px solid #84888f;
  background:var(--chrome);box-shadow:inset 0 1px 0 #fff,0 6px 14px rgba(0,0,0,.55);
  color:var(--accent);font-size:24px;line-height:1;display:flex;align-items:center;justify-content:center;font-family:inherit}
.playbtn:active{transform:translateY(1px)}
.btn{box-shadow:inset 0 1px 0 rgba(255,255,255,.5),inset 0 -10px 16px rgba(0,0,0,.16),0 6px 16px rgba(0,0,0,.45)}
.err{border-color:#e8e8ec}
.rowlink{position:relative}
.rowlink .stretch{position:absolute;inset:0;z-index:1;border-radius:inherit}
.artistlink{position:relative;z-index:2;color:var(--dim);font-size:13px;text-decoration:none}
.artistlink:hover,.artistlink:active{color:#fff;text-decoration:underline}
.avatar{width:120px;height:120px;border-radius:50%;border:2px solid #565b66;object-fit:cover;display:block}
.avatar-init{width:120px;height:120px;border-radius:50%;border:2px solid #565b66;display:flex;align-items:center;justify-content:center;
  font-size:42px;font-weight:900;letter-spacing:1px;color:#fff;flex:0 0 auto;
  background:linear-gradient(140deg,#3d3f47,#141416 60%);text-shadow:0 2px 8px rgba(0,0,0,.7)}
.avatar-sm{width:46px;height:46px;font-size:17px;border-width:1px}
.btn-danger{background:linear-gradient(180deg,#3a3d44,#22242a);color:#ffb3b3;border-color:#6e3a3a;box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 5px 12px rgba(0,0,0,.5)}
.rules{list-style:none;margin:8px 0;padding:0}
.rules li{padding:9px 2px;border-bottom:1px solid #232429;font-size:14.5px;line-height:1.5}
.rules li:last-child{border-bottom:none}
.rules b{color:#fff}
footer.site{color:#5c6069;font-size:12px;text-align:center;padding:26px 8px 6px;line-height:1.6}
.installbar{position:fixed;left:50%;transform:translateX(-50%);bottom:12px;z-index:60;width:calc(100% - 20px);max-width:410px;
  display:none;align-items:center;gap:11px;padding:11px 13px;border-radius:16px;color:var(--ink);
  background:linear-gradient(180deg,#1b1b1f,#0d0d0f);border:1px solid #4a4e57;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 12px 30px rgba(0,0,0,.65)}
.installbar.show{display:flex}
.installbar img{width:44px;height:44px;border-radius:10px;flex:0 0 auto;border:1px solid #43464e}
.installbar .ib-meta{flex:1;min-width:0}
.installbar .ib-t{font-weight:800;font-size:14.5px;line-height:1.25}
.installbar .ib-s{color:var(--dim);font-size:12.5px;line-height:1.35;margin-top:1px}
.installbar .ib-go{flex:0 0 auto;cursor:pointer;border:1px solid #0f2c7d;border-radius:999px;padding:10px 15px;
  font-family:inherit;font-size:13.5px;font-weight:800;color:#fff;min-height:42px;
  background:linear-gradient(180deg,#7198ff,#2b5cff 48%,#1740b4)}
.installbar .ib-x{flex:0 0 auto;cursor:pointer;background:none;border:none;color:var(--dim);font-size:19px;line-height:1;padding:6px;font-family:inherit}
audio{width:100%;margin-top:10px}
.flexbtns{display:flex;gap:10px;margin-top:12px}
.flexbtns form{flex:1}
.flexbtns .btn{width:100%}
`;

const DEFAULT_OG_DESC = "TOP 20 — the first-of-its-kind chart algorithm for independent artists. Every uploaded song is judged by the 15-point scale evaluation and ranked daily. Only songs uploaded to TOP 20 are ever judged.";

function layout(title, active, body, opts = {}) {
  const nav = [
    ["/", "stage", "The Stage"],
    ["/charts", "charts", "Charts"],
    ["/upload", "upload", "Upload"],
    ["/profile", "profile", "Profile"],
    ["/my-profile", "myprofile", "My Profile"],
    ["/dashboard", "dashboard", "Dashboard"],
    ["/djs", "djs", "DJs"],
    ["/viewcast", "viewcast", "Viewcast"],
    ["/throwback", "throwback", "Throwback"],
    ["/how-it-works", "how", "How It Works"],
    ["/admin/outbox", "outbox", "Outbox"],
  ].map(([href, key, label]) =>
    `<a href="${href}" class="${active === key ? "active" : ""}">${label}</a>`).join("");
  // Open Graph + Twitter cards: pages are fully server-rendered, so links
  // shared to Facebook / TikTok / anywhere open and read complete with no
  // login and no JavaScript needed.
  const meta = opts.meta || {};
  const ogTitle = meta.title || `${title} — TOP 20`;
  const ogDesc = meta.description || DEFAULT_OG_DESC;
  const ogType = meta.type || "website";
  const ogTags = `
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(ogDesc)}">
<meta property="og:type" content="${esc(ogType)}">
<meta property="og:site_name" content="TOP 20">${meta.image ? `
<meta property="og:image" content="${esc(meta.image)}">${meta.image.includes("/card/") || meta.image.includes("/pcard/") ? `
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="1200">
<meta property="og:image:type" content="image/jpeg">` : ""}${meta.imageW ? `
<meta property="og:image:width" content="${meta.imageW}">
<meta property="og:image:height" content="${meta.imageH}">` : ""}` : ""}${meta.video ? `
<meta property="og:video" content="${esc(meta.video)}">
<meta property="og:video:secure_url" content="${esc(meta.video)}">
<meta property="og:video:type" content="video/mp4">
<meta property="og:video:width" content="${meta.videoW || 960}">
<meta property="og:video:height" content="${meta.videoH || 540}">` : ""}
<meta name="twitter:card" content="${meta.image ? "summary_large_image" : "summary"}">
<meta name="twitter:title" content="${esc(ogTitle)}">
<meta name="twitter:description" content="${esc(ogDesc)}">${meta.image ? `
<meta name="twitter:image" content="${esc(meta.image)}">` : ""}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#000000">
<link rel="icon" type="image/png" sizes="48x48" href="/icons/icon-48x48.png?v=3">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192x192.png?v=3">
<link rel="shortcut icon" href="/favicon.ico?v=3">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Top 20">
<title>${esc(title)} — TOP 20</title>${ogTags}<style>${CSS}</style></head>
<body><div class="app">
<button type="button" class="appchip" id="appChip" aria-label="Download the Top 20 app"><img src="/icons/icon-192x192.png" alt=""><span class="blinkwrap"><span class="appchip-t">DOWNLOAD APP TODAY</span><span class="appchip-free">· FREE ·</span><span class="appchip-s">for your home screen</span></span></button>
<header class="site">
  <img class="crowd cc" src="/crowd-center.webp?v=7" alt="" aria-hidden="true">
  <img class="crowd cl" src="/crowd-left.webp?v=7" alt="" aria-hidden="true">
  <img class="crowd cr" src="/crowd-right.webp?v=7" alt="" aria-hidden="true">
  <div class="logoband">
    <a href="/" aria-label="HOT TOP 20 — home"><img class="site-logo" src="/logo.png?v=2" alt="HOT TOP 20"></a>
  </div>
  ${opts.home ? `<div class="hotline"><span class="tick">— HOT 20 — TRENDING NOW — CHARTS BY CRAFT, NOT JUST CLOUT — GREAT SONGS HOLD THEIR SPOT — NEW ENTRIES HIT AT MIDNIGHT — DJ'S HOT PICKS — EVERY SATURDAY — </span><span class="tick">— HOT 20 — TRENDING NOW — CHARTS BY CRAFT, NOT JUST CLOUT — GREAT SONGS HOLD THEIR SPOT — NEW ENTRIES HIT AT MIDNIGHT — DJ'S HOT PICKS — EVERY SATURDAY — </span></div>` : ""}
  <div class="tagline">Charts by craft, not just clout</div>
  ${(() => { try { const v = viewCountGet(); return v.show ? `<div style="text-align:right;color:#ffd166;font-weight:900;font-size:30px;letter-spacing:.04em;padding:6px 14px 2px;text-shadow:0 2px 10px rgba(0,0,0,.8)">👁 ${Number(v.total || 0).toLocaleString("en-US")} <span style="font-size:16px;letter-spacing:.14em">VIEWS</span></div>` : ""; } catch (e) { return ""; } })()}
  <nav class="main">${nav}</nav>
</header>
${body}
<footer class="site">TOP 20 — the Stage plays only the Top 20, 24/7.<br>
Fall off the chart and the rotation moves on. Check your rank on the Dashboard.<br>
<a href="/how-it-works" style="color:var(--accent);font-weight:700;text-decoration:none">How it works →</a> · <a href="/advertise" style="color:var(--accent);font-weight:700;text-decoration:none">Advertise →</a> · <a href="/terms" style="color:var(--accent);font-weight:700;text-decoration:none">Terms →</a><br>
<a href="/admin/login" style="color:#8a8f99;font-size:11.5px;text-decoration:none">Staff Login</a> · <a href="/dj/login" style="color:#8a8f99;font-size:11.5px;text-decoration:none">DJ Login</a> · <a href="/ar" style="color:#8a8f99;font-size:11.5px;text-decoration:none">A&amp;R Mode</a> · <a href="/preflight" style="color:#8a8f99;font-size:11.5px;text-decoration:none">Pre-Flight Check</a></footer>
</div>
<div class="installbar" id="installBar" role="dialog" aria-label="Install Top 20">
  <img src="/icons/icon-192x192.png" alt="">
  <div class="ib-meta"><div class="ib-t">Add Top 20 to your home screen</div>
  <div class="ib-s" id="installHint">Your chart, your Stage — one tap away, no app store.</div></div>
  <button type="button" class="ib-go" id="installGo">Install</button>
  <button type="button" class="ib-x" id="installX" aria-label="Dismiss">✕</button>
</div>
<script>
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  });
}
(function () {
  var DISMISS_KEY = 'top20.installDismissed';
  var SHOWN_KEY = 'top20.installShown';
  var chip = document.getElementById('appChip');
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (standalone) { if (chip) chip.style.display = 'none'; return; }
  var bar = document.getElementById('installBar');
  if (!bar) return;
  var barDismissed = false;
  try { barDismissed = !!localStorage.getItem(DISMISS_KEY); } catch (e) {}
  var deferred = null;
  var isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);
  function showBar(force) {
    try {
      if (!force) {
        if (sessionStorage.getItem(SHOWN_KEY)) return;
        sessionStorage.setItem(SHOWN_KEY, '1');
      }
    } catch (e) {}
    if (isIOS && !deferred) {
      document.getElementById('installHint').textContent = 'Tap Share, then \u201CAdd to Home Screen\u201D — Top 20 lives on your phone like an app.';
      document.getElementById('installGo').style.display = 'none';
    }
    if (!isIOS && !deferred) {
      document.getElementById('installHint').textContent = 'Open your browser menu and choose Install app or Add to Home screen — Top 20 lives on your phone like an app.';
      document.getElementById('installGo').style.display = 'none';
    }
    bar.classList.add('show');
  }
  function schedule() { setTimeout(function () { if (!barDismissed && (deferred || isIOS)) showBar(); }, 3500); }
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    schedule();
  });
  if (isIOS) schedule();
  document.getElementById('installX').addEventListener('click', function () {
    bar.classList.remove('show');
    try { localStorage.setItem(DISMISS_KEY, '1'); } catch (e) {}
  });
  document.getElementById('installGo').addEventListener('click', function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () {
      deferred = null;
      bar.classList.remove('show');
    }).catch(function () {});
  });
  window.addEventListener('appinstalled', function () { bar.classList.remove('show'); if (chip) chip.style.display = 'none'; });
  if (chip) chip.addEventListener('click', function () {
    if (deferred) {
      deferred.prompt();
      deferred.userChoice.then(function (c) {
        if (c && c.outcome === 'accepted') chip.style.display = 'none';
        deferred = null;
      }).catch(function () {});
    } else {
      showBar(true);
    }
  });
})();
</script>
<script>
window.__BUILD = "${BUILD}";
// One audible player across ALL open copies of the site (owner hit
// "stacked" sound with the site open in several tabs — each tab's Stage
// or video kept playing over the others). Any tab that starts audible
// playback claims the sound via localStorage; every other tab hears the
// claim (storage event) and goes quiet: Stage stopped, hero muted, any
// other player paused. Muted autoplay (the hero loop) never claims.
(function () {
  var KEY = "t20-audio-claim";
  var TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);
  function claim() { try { localStorage.setItem(KEY, JSON.stringify({ tab: TAB, at: Date.now() })); } catch (e) {} }
  function audible(el) { return el && (el.tagName === "AUDIO" || el.tagName === "VIDEO") && !el.muted && el.volume !== 0; }
  document.addEventListener("play", function (e) { if (audible(e.target)) claim(); }, true);
  document.addEventListener("volumechange", function (e) { var el = e.target; if (audible(el) && !el.paused) claim(); }, true);
  window.addEventListener("storage", function (e) {
    if (e.key !== KEY || !e.newValue) return;
    var c = null; try { c = JSON.parse(e.newValue); } catch (err) {}
    if (!c || c.tab === TAB) return;
    if (window.__stopStage) window.__stopStage();
    if (window.__muteHero) window.__muteHero();
    document.querySelectorAll("audio,video").forEach(function (el) { if (el.id !== "heroVid") { try { el.pause(); } catch (err) {} } });
  });
  // Self-heal a stale open page: if the site was rebuilt while this
  // page sat open (an hours-old page kept stacking sound because the
  // fixes had not been written when it loaded), reload ONCE when the
  // page comes back into view on the newer build.
  function checkBuild() {
    var mine = window.__BUILD || "";
    if (!mine || mine === "dev") return;
    fetch("/version", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.build || j.build === mine) return;
      var key = "t20-healed-" + j.build;
      try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1"); } catch (e) {}
      location.reload();
    }).catch(function () {});
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) checkBuild(); });
  checkBuild();
  // When the site is left — tab switched, app switched, page closed —
  // EVERYTHING stops (owner: a leftover media player kept playing
  // outside the website). Nothing on this site is meant to play in the
  // background.
  function stopEverything() {
    if (window.__stopStage) window.__stopStage();
    if (window.__muteHero) window.__muteHero();
    document.querySelectorAll("audio,video").forEach(function (el) { try { el.pause(); } catch (err) {} });
    // Kill any floating picture-in-picture window too — that little
    // corner player WAS the doubled soundtrack: the video popped out
    // of the page and kept playing over the page's own copy.
    try { if (document.pictureInPictureElement && document.exitPictureInPicture) document.exitPictureInPicture().catch(function () {}); } catch (err) {}
  }
  document.addEventListener("visibilitychange", function () { if (document.hidden) stopEverything(); });
  window.addEventListener("pagehide", stopEverything);
})();
</script>
</body></html>`;
}

function absUrl(req, webPath) {
  if (!webPath) return "";
  return `${req.protocol}://${req.get("host")}${webPath}`;
}

// Artist photo, or a styled initial avatar when they have no photo on file.
function avatarHtml(user, { small = false } = {}) {
  if (user.photo_path) {
    return `<img class="${small ? "thumb" : "avatar"}" src="${esc(user.photo_path)}" alt="${esc(user.name)}">`;
  }
  const words = String(user.name || "?").replace(/[^A-Za-z ]/g, "").split(/\s+/).filter(Boolean);
  const initials = ((words[0]?.[0] || "A") + (words[1]?.[0] || "")).toUpperCase();
  return `<span class="avatar-init${small ? " avatar-sm" : ""}" aria-hidden="true">${esc(initials)}</span>`;
}

// A profile counts as set up when the artist name + home city are on file.
function hasProfile(user) {
  return !!(user && String(user.name || "").trim() && String(user.city || "").trim());
}

// Artist genres (owner, Nov 1, 2026): a profile carries up to THREE
// genres — plenty of records live in more than one lane (a rap record
// can ride Southern Soul too). users.genres holds the comma-joined
// picks; users.genre stays the FIRST pick (the primary) for every spot
// that still expects one genre. Profiles saved before the picks existed
// read as their single primary.
function genreList(user) {
  const raw = String((user && user.genres) || "").split(",").map((g) => g.trim()).filter((g) => GENRES.includes(g));
  const list = [...new Set(raw)].slice(0, 3);
  if (!list.length && user && GENRES.includes(user.genre)) list.push(user.genre);
  return list;
}
function genreDisplay(user) {
  return genreList(user).join(", ");
}

const PROFILE_FIELDS = [
  ["name", "Artist name"], ["city", "Home city"], ["state", "Home state"],
  ["genre", "Genre"], ["photo_path", "Photo"], ["bio", "Bio"],
  ["history", "History"], ["years_in_game", "Years in the game"], ["age", "Age"],
  ["facebook", "Facebook"], ["instagram", "Instagram"], ["tiktok", "TikTok"], ["youtube", "YouTube"],
];

// Social links: artists may paste a full link or just their handle.
function socialUrl(platform, v) {
  const s = String(v || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const dom = { facebook: "facebook.com", instagram: "instagram.com", tiktok: "tiktok.com", youtube: "youtube.com" }[platform];
  const di = dom ? s.toLowerCase().indexOf(dom + "/") : -1;
  const h = (di >= 0 ? s.slice(di + dom.length + 1) : s).replace(/^@/, "").replace(/\/+$/, "");
  if (platform === "facebook") return "https://facebook.com/" + h;
  if (platform === "instagram") return "https://instagram.com/" + h;
  if (platform === "tiktok") return "https://tiktok.com/@" + h;
  if (platform === "youtube") return "https://youtube.com/@" + h;
  return s;
}
// The judging search finds the artist by their socials — Facebook,
// Instagram and TikTok are required on the profile (owner, Oct 31 2026).
function missingSocials(user) {
  if (!user) return ["Facebook", "Instagram", "TikTok"];
  return [["facebook", "Facebook"], ["instagram", "Instagram"], ["tiktok", "TikTok"]]
    .filter(([k]) => !String(user[k] || "").trim()).map(([, label]) => label);
}
function profileCompleteness(user) {
  const filled = PROFILE_FIELDS.filter(([key]) => {
    const v = user[key];
    return v !== null && v !== undefined && String(v).trim() !== "";
  }).length;
  return { filled, total: PROFILE_FIELDS.length };
}

// QUICK SPECS (owner + A&R feedback, Nov 2, 2026): the dense prose under
// each point stays — but a busy executive reads numbers first. This strip
// renders the analyzer's pure figures as bold badges above the 15 bars
// wherever a scorecard shows: Loudness, True Peak, Hook arrival, BPM,
// Peak/Average, Dynamics, Length. Renders nothing for songs judged
// before the numbers were kept (the owner can re-measure those from his
// admin desk; the seed showcase songs were never truly measured).
function quickSpecsHtml(judge) {
  if (!judge || !judge.metrics) return "";
  let m = null;
  try { m = JSON.parse(judge.metrics); } catch { m = null; }
  if (!m) return "";
  const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const chip = (label, val) => `<span style="display:inline-block;margin:0 6px 6px 0;padding:7px 11px;border:1px solid #3a4a6b;border-radius:999px;background:#0a1122;color:#cfe0ff;font-size:12.5px;white-space:nowrap">${label} <b style="color:#fff;font-size:13.5px">${val}</b></span>`;
  const chips = [];
  if (m.lufs != null) chips.push(chip("🔊 Loudness", `${m.lufs} LUFS`));
  if (m.truePeak != null) chips.push(chip("📈 True peak", `${m.truePeak} dBTP`));
  if (m.hookStartSec != null) chips.push(chip("🎯 Hook lands", mmss(m.hookStartSec)));
  if (m.bpm) chips.push(chip("🥁 Tempo", `${m.bpm} BPM`));
  if (m.keyRoot) chips.push(chip("🎼 Key", `${m.keyRoot} ${m.keyMode || ""}`.trim()));
  if (m.crestDb != null) chips.push(chip("📊 Peak/Average", `${m.crestDb} dB`));
  if (m.lra != null) chips.push(chip("🎚 Dynamics", `${m.lra} LU`));
  if (m.durationSec != null) chips.push(chip("⏱ Length", mmss(m.durationSec)));
  if (!chips.length) return "";
  return `<div style="margin:14px 0 2px"><div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px;margin-bottom:8px">⚡ Quick Specs — the pure numbers</div>${chips.join("")}</div>`;
}

function scoreBars(judge, { withNotes = true } = {}) {
  const notes = JSON.parse(judge.notes || "{}");
  return CATEGORIES.map((c) => {
    const v = judge[c.key];
    return `<div class="bar-row"><span class="lbl">${c.label}</span><span class="val">${v}/10</span>
      <span class="bar"><i style="width:${v * 10}%"></i></span></div>
      ${withNotes ? `<p class="note">${esc(notes[c.key] || "")}</p>` : ""}`;
  }).join("");
}

function songRanks(songId) {
  const date = latestChartDate(db);
  if (!date) return { date, ranks: [] };
  const rows = db.prepare(
    "SELECT * FROM chart_entries WHERE song_id = ? AND chart_date = ?"
  ).all(songId, date);
  const levelOrder = { national: 0, regional: 1, local: 2 };
  rows.sort((a, b) =>
    (a.genre === OVERALL) - (b.genre === OVERALL) ||
    levelOrder[a.level] - levelOrder[b.level]);
  const rank20 = db.prepare(
    `SELECT chart_score FROM chart_entries
     WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ? AND rank = 20`
  );
  for (const r of rows) {
    r.distance = null;
    if (r.rank > 20) {
      const cut = rank20.get(r.chart_date, r.level, r.genre, r.region_key);
      if (cut) r.distance = Math.round((cut.chart_score - r.chart_score) * 10) / 10;
    }
  }
  return { date, ranks: rows };
}

function rankLines(ranks) {
  if (!ranks.length) return `<p class="sub">Not ranked yet — charts recalculate daily.</p>`;
  return ranks.map((r) => `
    <div class="rankline">
      <span>${cap(r.level)} ${esc(r.genre)} <span class="where">· ${esc(r.region_key === "ALL" ? "National" : r.region_key)}</span></span>
      <span><b>#${r.rank}</b>${r.distance != null ? `<div class="dist">${r.distance} pts from the Top 20</div>` : ""}</span>
    </div>`).join("");
}

/* ------------------------- Billboard-style chart data ------------------------ */

function fmtChartDate(date) {
  if (!date) return "";
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
  }).toUpperCase();
}

// Per-chart history for one chart (level/genre/region), computed from
// chart_entries: LW, PEAK, WEEKS on chart (Top 20), weeks at #1, and
// new / re-entry detection for today's Top 20.
function chartContext(date, level, genre, regionKey) {
  const ctx = { prevDate: null, stats: new Map(), prevTop20: new Set(), todayTop20: new Set() };
  if (!date) return ctx;
  ctx.prevDate = previousChartDate(db, date);
  const hist = db.prepare(
    "SELECT song_id, chart_date, rank FROM chart_entries WHERE level = ? AND genre = ? AND region_key = ?"
  ).all(level, genre, regionKey);
  const bySong = new Map();
  for (const h of hist) {
    if (!bySong.has(h.song_id)) bySong.set(h.song_id, []);
    bySong.get(h.song_id).push(h);
  }
  for (const [songId, rows] of bySong) {
    const st = { lw: null, peak: null, weeks: 0, weeksAt1: 0, inPrevTop20: false, top20BeforePrev: false, todayRank: null };
    const weekDates = new Set(), at1Dates = new Set();
    for (const r of rows) {
      if (st.peak == null || r.rank < st.peak) st.peak = r.rank;
      if (r.rank <= 20) {
        const wk = Math.floor(new Date(r.chart_date + "T00:00:00Z").getTime() / 604800000);
        weekDates.add(wk);
        if (r.rank === 1) at1Dates.add(wk);
        if (r.chart_date === ctx.prevDate) st.inPrevTop20 = true;
        else if (r.chart_date < date) st.top20BeforePrev = true;
      }
      if (r.chart_date === ctx.prevDate) st.lw = r.rank <= 20 ? r.rank : null;
      if (r.chart_date === date) st.todayRank = r.rank;
    }
    st.weeks = weekDates.size;
    st.weeksAt1 = at1Dates.size;
    ctx.stats.set(songId, st);
    if (st.inPrevTop20) ctx.prevTop20.add(songId);
    if (st.todayRank != null && st.todayRank <= 20) ctx.todayTop20.add(songId);
  }
  return ctx;
}

// Days charted: distinct chart days the song has held a spot on THE chart —
// the National Overall Top 20 (the one the Stage plays). A song whose first
// day on it is the latest chart day is a NEW ENTRY, Day 1.
function daysCharted(songId) {
  const r = db.prepare(
    "SELECT COUNT(DISTINCT chart_date) AS days, MIN(chart_date) AS first_date FROM chart_entries WHERE song_id = ? AND rank <= 20 AND level = 'national' AND genre = 'Overall' AND region_key = 'ALL'"
  ).get(songId);
  return { days: r && r.days ? r.days : 0, first: r ? r.first_date : null };
}

// Days in the bucket: distinct chart days the song has held a Top 100
// spot on ONE chart — the wider net behind the narrator's climbing
// announcement for ranks 21-100 (owner, Nov 1, 2026). fresh = the
// song's first day in that chart's Top 100 is the latest chart day.
function daysOnChart(songId, level, genre, regionKey, maxRank, date) {
  const r = db.prepare(
    "SELECT COUNT(DISTINCT chart_date) AS days, MIN(chart_date) AS first_date FROM chart_entries WHERE song_id = ? AND rank <= ? AND level = ? AND genre = ? AND region_key = ?"
  ).get(songId, maxRank, level, genre, regionKey);
  return { days: r && r.days ? r.days : 0, fresh: !!(r && r.days > 0 && r.first_date === date) };
}

function moveHtml(prevRank, rank) {
  if (prevRank == null) return `<span class="new">• New</span>`;
  if (prevRank > rank) return `<span class="up">+${prevRank - rank} ▲</span>`;
  if (prevRank < rank) return `<span class="down">−${rank - prevRank} ▼</span>`;
  return `<span class="flat">—</span>`;
}

function statsLine(st) {
  if (!st || st.peak == null) return "";
  const parts = [
    `LW <b>${st.lw == null ? "–" : st.lw}</b>`,
    `PEAK <b>${st.peak}</b>`,
    `WEEKS <b>${st.weeks}</b>`,
  ];
  if (st.weeksAt1 > 0) parts.push(`WEEKS AT NO. 1 <b>${st.weeksAt1}</b>`);
  return `<span class="stats">${parts.join(" · ")}</span>`;
}

function rankPill(st, rank) {
  if (!st || rank > 20 || st.inPrevTop20) return "";
  return st.top20BeforePrev
    ? `<span class="rankpill reentry">RE-ENTRY</span>`
    : `<span class="rankpill new">NEW</span>`;
}

// Today's Top 20 songs in a chart that were NOT in that chart's Top 20 on
// the previous chart date — the "new entries" (includes re-entries).
function newEntryRows(date, level, genre, regionKey, ctx) {
  if (!date) return [];
  return db.prepare(`
    SELECT ce.rank, ce.song_id, s.title, s.cover_path, u.id AS artist_id, u.name AS artist
    FROM chart_entries ce
    JOIN songs s ON s.id = ce.song_id
    JOIN users u ON u.id = s.artist_id
    WHERE ce.chart_date = ? AND ce.level = ? AND ce.genre = ? AND ce.region_key = ? AND ce.rank <= 20
    ORDER BY ce.rank
  `).all(date, level, genre, regionKey).filter((e) => !ctx.prevTop20.has(e.song_id));
}

function newEntriesSection(idPrefix, list) {
  if (!list.length) return "";
  const row = (e) => `
    <div class="row rowlink" data-song="${e.song_id}">
      <a class="stretch" href="/song/${e.song_id}" aria-label="${esc(e.title)}"></a>
      <img class="thumb" src="${esc(e.cover_path)}" alt="">
      <span class="meta"><span class="ne-tag">🔥 New Entry #${e.rank}</span><br>
      <span class="t">${esc(e.title)}</span><br><a class="artistlink" href="/artist/${e.artist_id}">${esc(e.artist)}</a></span>
      <span class="move"><span class="new">• New</span></span>
    </div>`;
  const first = list.slice(0, 3).map(row).join("");
  const rest = list.slice(3);
  return `<div class="ne">
    <div class="ne-banner">🔥 NEW ENTRIES 🔥</div>
    ${first}
    ${rest.length ? `<div id="${idPrefix}More" hidden>${rest.map(row).join("")}</div>
    <button type="button" class="ne-more" id="${idPrefix}Btn">Show ${rest.length} more ↓</button>
    <script>
    document.getElementById('${idPrefix}Btn').addEventListener('click', function () {
      var m = document.getElementById('${idPrefix}More');
      var open = m.hidden;
      m.hidden = !open;
      this.textContent = open ? 'Show less ↑' : 'Show ${rest.length} more ↓';
    });
    </script>` : ""}
  </div>`;
}

function emailSubject(n) {
  return `You charted: #${n.rank} on the ${cap(n.level)} ${n.genre} Top 20`;
}

// Billboard-style chart row: rank (+ NEW / RE-ENTRY pill under it), cover,
// title / artist / stats line to the side, movement marker at the right edge.
// opts.stats=false gives the lighter home-page variant (no LW/PEAK/WEEKS).
function billboardRow(e, ctx, prevMap, { stats = true } = {}) {
  const st = ctx.stats.get(e.song_id);
  return `
  <div class="row rowlink" data-song="${e.song_id}" data-rank="${e.rank}">
    <a class="stretch" href="/song/${e.song_id}" aria-label="${esc(e.title)}"></a>
    <span class="rankwrap"><span class="rank">${e.rank}</span>${rankPill(st, e.rank)}<span class="move">${moveHtml(prevMap.get(e.song_id), e.rank)}</span></span>
    <img class="thumb" src="${esc(e.cover_path)}" alt="">
    <span class="meta"><span class="t">${esc(e.title)}</span>${e.dj_pick ? `<span class="picktag">🎧 DJ Pick</span>` : ""}<br><a class="artistlink" href="/artist/${e.artist_id}">${esc(e.artist)}</a>${stats ? statsLine(st) : ""}<span class="openhint">▶ Playing — tap again to open the song page →</span></span>
    <span class="nums">Craft <b>${e.craft_score}</b><br>Chart <b>${e.chart_score}</b></span>
  </div>`;
}

// #1 gets the hero treatment (unlike Billboard): bigger cover, bigger rank,
// thin platinum-tinted border — with the full stats line.
function heroRow(e, ctx, prevMap) {
  const st = ctx.stats.get(e.song_id);
  return `
  <div class="hero rowlink" data-song="${e.song_id}" data-rank="${e.rank}">
    <a class="stretch" href="/song/${e.song_id}" aria-label="${esc(e.title)}"></a>
    <span class="rankwrap"><span class="rank">${e.rank}</span>${rankPill(st, e.rank)}</span>
    <img class="cover-lg" src="${esc(e.cover_path)}" alt="">
    <span class="meta"><span class="t">${esc(e.title)}</span>${e.dj_pick ? `<span class="picktag">🎧 DJ Pick</span>` : ""}<br><a class="artistlink" href="/artist/${e.artist_id}">${esc(e.artist)}</a></span>
    <span class="herobar">${statsLine(st)}<span class="nums">Craft <b>${e.craft_score}</b> · Chart <b>${e.chart_score}</b></span><span class="move">${moveHtml(prevMap.get(e.song_id), e.rank)}</span></span>
  </div>`;
}

function chartEntriesFor(date, level, genre, regionKey, limit = 100) {
  if (!date) return [];
  return db.prepare(`
    SELECT ce.*, s.title, s.cover_path, u.id AS artist_id, u.name AS artist, j.craft_score
    FROM chart_entries ce
    JOIN songs s ON s.id = ce.song_id
    JOIN users u ON u.id = s.artist_id
    JOIN judge_scores j ON j.song_id = s.id
    WHERE ce.chart_date = ? AND ce.level = ? AND ce.genre = ? AND ce.region_key = ?
    ORDER BY ce.rank LIMIT ${limit}
  `).all(date, level, genre, regionKey);
}

// DJ'S HOT PICKS reads: the latest Saturday's picks, with each pick's
// current National Overall rank on the given chart date.
function latestPickDate() {
  const r = db.prepare("SELECT MAX(pick_date) AS d FROM dj_picks").get();
  return r ? r.d : null;
}
function djHotPicks(pickDate, chartDate) {
  if (!pickDate) return [];
  return db.prepare(`
    SELECT s.id, s.title, s.cover_path, u.id AS artist_id, u.name AS artist, ce.rank AS nowRank
    FROM dj_picks p
    JOIN songs s ON s.id = p.song_id
    JOIN users u ON u.id = s.artist_id
    LEFT JOIN chart_entries ce ON ce.song_id = s.id AND ce.chart_date = ?
      AND ce.level = 'national' AND ce.genre = 'Overall' AND ce.region_key = 'ALL'
    WHERE p.pick_date = ? ORDER BY p.id
  `).all(chartDate, pickDate);
}

function prevRankMap(ctx, level, genre, regionKey) {
  const map = new Map();
  if (ctx.prevDate) {
    for (const r of db.prepare(
      "SELECT song_id, rank FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ?"
    ).all(ctx.prevDate, level, genre, regionKey)) map.set(r.song_id, r.rank);
  }
  return map;
}

// TOP RISERS (owner feature): the 3 songs rising the fastest just OUTSIDE
// the Top 20 — today's ranks 21-50 in one chart, ordered by places gained
// vs the previous chart date. A song that wasn't in yesterday's Top 50
// (lower, or not charted at all) counts as coming from #51.
function topRisers(date, level, genre, regionKey) {
  if (!date) return [];
  const prevDate = previousChartDate(db, date);
  if (!prevDate) return [];
  const prev = new Map();
  for (const r of db.prepare(
    "SELECT song_id, rank FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ?"
  ).all(prevDate, level, genre, regionKey)) prev.set(r.song_id, r.rank);
  const today = db.prepare(`
    SELECT ce.rank, ce.song_id, s.title, s.cover_path, s.audio_path, u.id AS artist_id, u.name AS artist
    FROM chart_entries ce
    JOIN songs s ON s.id = ce.song_id
    JOIN users u ON u.id = s.artist_id
    WHERE ce.chart_date = ? AND ce.level = ? AND ce.genre = ? AND ce.region_key = ?
      AND ce.rank BETWEEN 21 AND 50
    ORDER BY ce.rank
  `).all(date, level, genre, regionKey);
  const out = [];
  for (const e of today) {
    const yRank = prev.has(e.song_id) ? prev.get(e.song_id) : null;
    const base = yRank != null && yRank <= 50 ? yRank : 51;
    const gain = base - e.rank;
    if (gain > 0) {
      const dc = daysOnChart(e.song_id, level, genre, regionKey, 100, date);
      out.push({ ...e, prevRank: yRank, gain, days: dc.days, fresh: dc.fresh });
    }
  }
  out.sort((a, b) => b.gain - a.gain || a.rank - b.rank);
  return out.slice(0, 3);
}

function risersHtml(list) {
  if (!list.length) return "";
  const rows = list.map((e) => `
    <div class="row rowlink" data-song="${e.song_id}" data-id="${e.song_id}" data-rank="${e.rank}" data-days="${e.days || 0}" data-fresh="${e.fresh ? 1 : 0}" data-audio="${esc(e.audio_path)}" data-demo="${String(e.audio_path || "").replace(/^\//, "").startsWith("audio/") ? 1 : 0}" data-title="${esc(e.title)}" data-artist="${esc(e.artist)}" data-cover="${esc(e.cover_path)}">
      <a class="stretch" href="/song/${e.song_id}" aria-label="${esc(e.title)}"></a>
      <span class="rankbadge">#${e.rank}</span>
      <img class="thumb" src="${esc(e.cover_path)}" alt="">
      <span class="meta"><span class="t">${esc(e.title)}</span><br><a class="artistlink" href="/artist/${e.artist_id}">${esc(e.artist)}</a><span class="openhint">Playing now — tap again to open the song page →</span></span>
      <span class="gainchip">▲ ${e.gain}</span>
    </div>`).join("");
  return `<div class="panel riserspanel">
    <h2 style="margin-top:0">TOP RISERS</h2>
    <p class="sub" style="margin-top:-4px">Rising the fastest — not in the Top 20 yet. These are knocking on the door.</p>
    ${rows}
  </div>`;
}

/* --------------------------- Profile video -------------------------------- */
// ONE video per artist, attached to one of the artist's own live songs:
// the song's music video, or a video bio — the artist telling the story
// of that song. A new upload replaces the old one (file + row deleted).

const VIDEO_EXTS = [".mp4", ".webm", ".mov"];
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, VIDEO_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".mp4";
      cb(null, `video-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || "").toLowerCase();
    if (VIDEO_EXTS.includes(ext)) return cb(null, true);
    const err = new Error("bad-video-type");
    err.code = "BAD_VIDEO_TYPE";
    cb(err);
  },
});

// Runs multer for the video field and turns its errors into plain 400s.
function videoUploadMw(req, res, next) {
  videoUpload.single("video")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "BAD_VIDEO_TYPE") {
      return videoError(res, req.body?.from || "profile",
        "That file isn't a video we can use — upload an MP4, WebM, or MOV file.",
        String(req.body?.email || "").trim().toLowerCase());
    }
    if (err.code === "LIMIT_FILE_SIZE") {
      return videoError(res, req.body?.from || "profile",
        "That video is too large — profile videos are capped at 200 MB.",
        String(req.body?.email || "").trim().toLowerCase());
    }
    return videoError(res, req.body?.from || "profile",
      "The video upload didn't go through — try again.",
      String(req.body?.email || "").trim().toLowerCase());
  });
}

function videoBackHref(from, emailLc) {
  const q = emailLc ? `?email=${encodeURIComponent(emailLc)}` : "";
  return from === "dashboard" ? `/dashboard${q}` : `/profile${q}`;
}

function videoError(res, from, message, emailLc) {
  const back = videoBackHref(from, emailLc);
  return res.status(400).send(layout("Profile video", from === "dashboard" ? "dashboard" : "profile", `
  <div class="panel err"><h2 style="margin-top:0">Video upload stopped</h2>
  <p class="sub" style="color:#fff;font-size:16px">${esc(message)}</p>
  <p><a class="btn" href="${back}">Back</a></p></div>`));
}

function artistVideo(artistId) {
  return db.prepare(`
    SELECT v.*, s.title AS song_title FROM videos v
    JOIN songs s ON s.id = v.song_id
    WHERE v.artist_id = ? ORDER BY v.id DESC LIMIT 1
  `).get(artistId);
}

function videoKindLabel(v) {
  return v.kind === "music_video"
    ? `MUSIC VIDEO — &ldquo;${esc(v.song_title)}&rdquo;`
    : `VIDEO BIO — about &ldquo;${esc(v.song_title)}&rdquo;`;
}

// The embedded player block shown on the artist page and the song page.
function videoDisplayHtml(v) {
  return `<div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">${videoKindLabel(v)}</div>
    <video controls preload="metadata" playsinline disablepictureinpicture src="${esc(v.video_path)}" style="width:100%;border-radius:12px;margin-top:10px;background:#000"></video>
  </div>`;
}

// The "Your profile video" management section (profile edit view +
// dashboard): current video + the upload/replace form.
function videoPanelHtml(user, from) {
  const v = artistVideo(user.id);
  const liveSongs = db.prepare(
    "SELECT id, title FROM songs WHERE artist_id = ? AND status = 'live' ORDER BY id"
  ).all(user.id);
  const back = videoBackHref(from, user.email);
  let inner = `<h2 style="margin-top:0">Your profile video</h2>
  <p class="sub">One video. Make it count — the music video for your song, or sit down and tell the story of it. Your video lives on your profile page and on that song's page.</p>`;
  if (v) {
    inner += `<div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">${videoKindLabel(v)}</div>
    <video controls preload="metadata" playsinline disablepictureinpicture src="${esc(v.video_path)}" style="width:100%;border-radius:12px;margin-top:8px;background:#000"></video>
    <p class="note">Uploading a new video below replaces this one.</p>`;
  }
  if (!liveSongs.length) {
    inner += `<p class="note" style="color:#ffb3b3">Upload a song first — your video has to belong to one of your songs.</p>`;
  } else {
    inner += `<form method="post" action="/profile/video" enctype="multipart/form-data">
      <input type="hidden" name="email" value="${esc(user.email)}">
      <input type="hidden" name="from" value="${from}">
      <label>Video file — MP4, WebM or MOV, up to 200 MB<input name="video" type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" required></label>
      <label>Which song is this video for?<select name="song_id" required>
        ${liveSongs.map((s) => `<option value="${s.id}" ${v && v.song_id === s.id ? "selected" : ""}>${esc(s.title)}</option>`).join("")}
      </select></label>
      <label>What kind of video is it?<select name="kind" required>
        <option value="music_video" ${v && v.kind === "music_video" ? "selected" : ""}>Music video for this song</option>
        <option value="video_bio" ${v && v.kind === "video_bio" ? "selected" : ""}>Video bio — the story of this song</option>
      </select></label>
      <button class="btn btn-blue btn-block" type="submit">${v ? "Replace my video" : "Add my video"}</button>
    </form>`;
  }
  return `<div class="panel">${inner}</div>`;
}

// Replace semantics: delete the artist's previous video row(s) AND the
// old file(s), then insert the new one. One video per artist, always.
app.post("/profile/video", videoUploadMw, (req, res) => {
  const from = req.body.from === "dashboard" ? "dashboard" : "profile";
  const emailLc = String(req.body.email || "").trim().toLowerCase();
  const cleanup = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
  const fail = (msg) => { cleanup(); return videoError(res, from, msg, emailLc); };
  if (!req.file) return fail("Choose a video file to upload.");
  const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(emailLc);
  if (!hasProfile(user)) return fail("Set up your profile first — your video lives on your profile page.");
  const kind = ["music_video", "video_bio"].includes(req.body.kind) ? req.body.kind : null;
  if (!kind) return fail("Tell us what kind of video it is — the music video for the song, or a video bio about it.");
  const songId = Number(req.body.song_id);
  if (!Number.isFinite(songId) || !songId) {
    return fail("Pick which song this video belongs to — your video has to belong to one of your songs.");
  }
  const song = db.prepare("SELECT * FROM songs WHERE id = ? AND artist_id = ?").get(songId, user.id);
  if (!song) return fail("That song isn't one of yours — your video has to belong to one of your songs.");
  if (song.status !== "live") return fail("That song isn't live anymore — pick one of your live songs for the video.");

  const old = db.prepare("SELECT * FROM videos WHERE artist_id = ?").all(user.id);
  for (const o of old) {
    if (o.video_path.startsWith("/uploads/videos/")) {
      fs.unlink(path.join(PUBLIC_DIR, o.video_path), () => {});
    }
  }
  db.prepare("DELETE FROM videos WHERE artist_id = ?").run(user.id);
  db.prepare("INSERT INTO videos (artist_id, song_id, video_path, kind) VALUES (?, ?, ?, ?)")
    .run(user.id, song.id, `/uploads/videos/${req.file.filename}`, kind);
  res.redirect(videoBackHref(from, emailLc));
});

function emailBody(n, artistName, songTitle, dateStr) {
  return `Hi ${artistName} — your song "${songTitle}" entered the ${cap(n.level)} ${n.genre} Top 20 at #${n.rank} on ${dateStr}. ` +
    `Only the Top 20 plays on the Stage, so your song is now in rotation, 24/7, while it holds its spot. ` +
    `Come back to TOP 20 any time to watch your rank — and remember, any day a song can pop into the Top 20.` +
    `\n\n⭐ Share your accomplishment — you made HOT TOP 20! A spot like this only lasts so long, so post it today and let everybody know.` +
    (n.song_id ? `\nYour song page: https://hottop20.com/song/${n.song_id}` : ``) +
    `\n\n— HOT TOP 20`;
}

/* ------------------------- AUTO-EMAIL (owner, Nov 16, 2026) -------------------------
   The app emails artists by itself the moment their song earns a spot:
   a Top 20 chart entry, a DJ Pick, or a DJ Booth Hot Spot. Sending runs
   through Resend when RESEND_API_KEY is set on the server; with no key
   the system logs the email it WOULD have sent and the admin draft list
   stays the record — nothing ever fails because mail is off. */
const MAIL_FROM = process.env.MAIL_FROM || "HOT TOP 20 <noreply@hottop20.com>";
async function sendEmail(to, subject, text) {
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { console.log("[mail] skip (no usable address) subject=" + subject); return { sent: false, reason: "no-address" }; }
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.log("[mail] NOT SENT (mail not switched on) to=" + to + " subject=" + subject); return { sent: false, reason: "unconfigured" }; }
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text }),
    });
    if (!r.ok) { console.log("[mail] FAILED http " + r.status + " to=" + to + " subject=" + subject); return { sent: false, reason: "http-" + r.status }; }
    console.log("[mail] sent to=" + to + " subject=" + subject);
    return { sent: true };
  } catch (e) { console.log("[mail] ERROR " + (e && e.message) + " to=" + to); return { sent: false, reason: "error" }; }
}
function mailDeskCard() {
  const on = !!process.env.RESEND_API_KEY;
  return `<details class="panel" style="border:2px solid ${on ? "#3fae5a" : "#c0392b"}">
    <summary style="cursor:pointer;font-weight:900;font-size:19px;color:#fff">\u2709\uFE0F Artist email \u2014 ${on ? "SWITCHED ON" : "NOT SWITCHED ON"} <span class="sub" style="font-weight:400;font-size:14px">\u2014 tap to open the tester</span></summary>
    <p class="sub" style="margin-top:12px">${on
      ? "The app can see its Resend key, and artist emails (Hot Spot, Top 20 chart entry, DJ Pick) send from <b style=\"color:#fff\">" + esc(MAIL_FROM) + "</b>. If an artist says an email never came, run the test below \u2014 it shows Resend\u2019s own answer."
      : "The app <b style=\"color:#fff\">cannot see a key named RESEND_API_KEY</b> in its server settings, so artist emails are being held as ready-to-send. Check the Render Environment row: the name must be exactly RESEND_API_KEY."}</p>
    <form method="post" action="/admin/mail/test">
      <label class="sub">Send a test email to<br>
      <input type="email" name="email" required placeholder="your email address" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <button class="btn btn-blue" type="submit">Send the test email</button>
    </form>
  </details>`;
}

function artistContact(userId) {
  try { return db.prepare("SELECT name, email FROM users WHERE id = ?").get(userId) || {}; } catch (e) { return {}; }
}
function mailStampGet(key) { try { const r = db.prepare("SELECT value FROM admin_config WHERE key = ?").get(key); return r ? r.value : ""; } catch (e) { return ""; } }
function mailStampSet(key, value) { try { db.prepare("INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value)); } catch (e) {} }

function djPickEmailText(artistName, songTitle, songId) {
  return {
    subject: "🎧 You're a DJ Pick on HOT TOP 20",
    text: "Hi " + artistName + " — the HOT TOP 20 DJ panel picked your song \"" + songTitle + "\" as one of this week's DJ Picks!\n\n" +
      "Your song carries the 🎧 DJ Pick badge in the National Overall Top 20 — the DJs heard it, and they chose it.\n\n" +
      "⭐ Share your accomplishment — a moment like this only lasts so long, so post it today and let everybody know.\n\n" +
      "Your song page: https://hottop20.com/song/" + songId + "\n\n— HOT TOP 20",
  };
}

// Charts hook: every fresh Top 20 notification becomes an email. A song
// that landed as a DJ Pick gets the DJ Pick email instead of the chart
// email. One email per notification, stamped so re-runs never re-send.
function emailChartNotifications(created, date) {
  (async () => {
    for (const n of created) {
      try {
        const stampKey = "emailed_notif_" + n.id;
        if (mailStampGet(stampKey)) continue;
        const entry = db.prepare("SELECT dj_pick FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ? AND song_id = ?").get(date, n.level, n.genre, n.region_key, n.song_id);
        const song = db.prepare("SELECT title FROM songs WHERE id = ?").get(n.song_id);
        const contact = artistContact(n.user_id);
        if (!contact.email) { console.log("[mail] no email on file for user " + n.user_id + " (song " + n.song_id + ")"); mailStampSet(stampKey, "no-email " + new Date().toISOString()); continue; }
        let subject, text;
        if (entry && entry.dj_pick) { const p = djPickEmailText(contact.name || "artist", song ? song.title : "", n.song_id); subject = p.subject; text = p.text; }
        else { subject = emailSubject(n); text = emailBody(n, contact.name || "artist", song ? song.title : "", date); }
        const r = await sendEmail(contact.email, subject, text);
        mailStampSet(stampKey, (r.sent ? "sent " : "queued ") + new Date().toISOString());
      } catch (e) { console.log("[mail] notification " + (n && n.id) + " failed: " + (e && e.message)); }
    }
  })();
}
setNotifyHook(emailChartNotifications);

/* --------------------------------- Stage ---------------------------------- */

function stagePlaylist(genreKey, date) {
  if (!date) return [];
  return db.prepare(`
    SELECT s.id, s.title, s.audio_path, s.cover_path, u.name AS artist,
           ce.rank, ce.dj_pick, j.craft_score,
           (SELECT count FROM engagements WHERE song_id = s.id AND type = 'play') AS plays,
           (SELECT count FROM engagements WHERE song_id = s.id AND type = 'like') AS likes,
           (SELECT count FROM engagements WHERE song_id = s.id AND type = 'share') AS shares
    FROM chart_entries ce
    JOIN songs s ON s.id = ce.song_id
    JOIN users u ON u.id = s.artist_id
    JOIN judge_scores j ON j.song_id = s.id
    WHERE ce.chart_date = ? AND ce.level = 'national' AND ce.genre = ? AND ce.region_key = 'ALL' AND ce.rank <= 20
    ORDER BY ce.rank
  `).all(date, genreKey).map((r) => {
    const dc = daysCharted(r.id);
    return {
      id: r.id, title: r.title, artist: r.artist, cover: r.cover_path,
      audio: r.audio_path, rank: r.rank, craft: r.craft_score,
      demo: String(r.audio_path || "").replace(/^\//, "").startsWith("audio/") ? 1 : 0,
      plays: r.plays || 0, likes: r.likes || 0, shares: r.shares || 0,
      days: dc.days, fresh: dc.days > 0 && dc.first === date, pick: !!r.dj_pick,
    };
  });
}

// ================= DJ BOOTH — TODAY'S HOT SPOTS (owner feature,
// Nov 13, 2026) =================
// A DJ booth on the home page featuring TODAY'S HOT SPOTS: two songs
// at a time, dealt by BUZZ from the engagement signals the site
// already tracks (weighted plays/likes/shares/saves + the artist buzz
// score — the same ingredients the chart engine reads, used read-only
// here). A Hot Spot song does NOT have to be charting, and a Hot Spot
// NEVER touches a score, a rank, or the chart — it is a showcase, like
// the Spotlight of the Week. The owner can place any live song into
// Hot Spot 1 or 2 from his desk (immediate, like chart placements) or
// clear the slot back to the buzz deal. Slate size, slot length, play
// length and page position are owner settings (admin_config
// 'hotspot_settings'). Slice 2 (Nov 13, 2026): the DJ call is now
// HEARD — generic Hot Spot calls in the same Take B voice (hs-sting,
// hs-one, hs-two, hs-spot, baked into announce-data-2) chain ahead of
// the song's own title-<id> clip, then the song joins at its clock
// offset; the on-screen call line stays as the visual twin.
const HOTSPOT_DEFAULTS = { spotsPerDay: 8, slotHours: 6, playSeconds: 45, position: "top" };
function hotspotSettings() {
  let s = {};
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = 'hotspot_settings'").get();
    if (row && row.value) s = JSON.parse(row.value) || {};
  } catch (e) { s = {}; }
  const out = { ...HOTSPOT_DEFAULTS };
  const spd = parseInt(s.spotsPerDay, 10);
  if (spd >= 2 && spd <= 24) out.spotsPerDay = spd;
  const sh = parseFloat(s.slotHours);
  if (sh >= 1 && sh <= 24) out.slotHours = sh;
  const ps = parseInt(s.playSeconds, 10);
  if (!Number.isNaN(ps) && ps >= 0 && ps <= 3600) out.playSeconds = ps;
  if (["top", "below", "lower"].includes(s.position)) out.position = s.position;
  return out;
}
function hotspotSaveSettings(s) {
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('hotspot_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(s));
}
function hotspotPlacedId(slot) {
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = ?").get("hotspot_slot" + slot);
    if (!row || !row.value) return 0;
    const rec = JSON.parse(row.value);
    return rec && rec.song_id ? Number(rec.song_id) : 0;
  } catch (e) { return 0; }
}
function hotspotBuzzRows() {
  const { ENGAGEMENT_WEIGHTS } = require("./config");
  const caseSql = Object.entries(ENGAGEMENT_WEIGHTS).map(([t, w]) => "WHEN '" + t + "' THEN " + w).join(" ");
  const rows = db.prepare(`
    SELECT s.id, s.title, s.genre, s.cover_path, s.audio_path, u.name AS artist, u.buzz_score,
      COALESCE((SELECT SUM(count * CASE type ${caseSql} ELSE 0 END) FROM engagements WHERE song_id = s.id), 0) AS heat,
      COALESCE((SELECT count FROM engagements WHERE song_id = s.id AND type = 'play'), 0) AS plays,
      COALESCE((SELECT count FROM engagements WHERE song_id = s.id AND type = 'like'), 0) AS likes,
      COALESCE((SELECT count FROM engagements WHERE song_id = s.id AND type = 'share'), 0) AS shares
    FROM songs s JOIN users u ON u.id = s.artist_id
    WHERE s.status = 'live'`).all();
  for (const r of rows) r.heat = (r.heat || 0) + (r.buzz_score || 0);
  rows.sort((a, b) => (b.heat - a.heat) || (a.id - b.id));
  return rows;
}
function hotspotCard(r, placed) {
  return { id: r.id, title: r.title, artist: r.artist, genre: r.genre, cover: r.cover_path, audio: r.audio_path,
    plays: r.plays || 0, likes: r.likes || 0, shares: r.shares || 0, placed: !!placed };
}
// The pair on the decks right now: the day's buzz slate (top
// spotsPerDay by heat), two at a time, rotating every slotHours;
// an owner placement wins its slot while it stands.
function todaysHotSpots() {
  const settings = hotspotSettings();
  const rows = hotspotBuzzRows();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const slate = rows.slice(0, Math.min(settings.spotsPerDay, rows.length));
  const pairCount = Math.max(1, Math.ceil(slate.length / 2));
  const slotMs = settings.slotHours * 3600 * 1000;
  const pairIndex = Math.floor(Date.now() / slotMs) % pairCount;
  const dealt = [slate[pairIndex * 2] || null, slate[pairIndex * 2 + 1] || null];
  const pair = dealt.map((r, i) => {
    const pid = hotspotPlacedId(i + 1);
    if (pid && byId.has(pid)) return hotspotCard(byId.get(pid), true);
    return r ? hotspotCard(r, false) : null;
  });
  return { settings, pair, slateCount: slate.length, pairIndex, pairCount,
    slateCards: slate.map((r) => hotspotCard(r, false)) };
}
// AUTO-EMAIL — HOT SPOTS (owner, Nov 16, 2026): the moment a song takes
// a deck, its artist is emailed. A hand placement emails once per
// placement; a buzz-dealt song emails once per day while it holds the
// deck. Stamps live in admin_config so rotations, re-runs and restarts
// never re-send.
function hotspotEmailText(artistName, card, slot) {
  return {
    subject: "🔥 You made the Hot Spot today on HOT TOP 20",
    text: "Hi " + artistName + " — your song \"" + card.title + "\" made Hot Spot " + (slot === 1 ? "One" : "Two") + " today in the DJ Booth on HOT TOP 20!\n\n" +
      "Your song is in the booth rotation today — no commercial interruption, just your song in play.\n\n" +
      "⭐ Share your accomplishment — a Hot Spot only lasts so long, so post it today and tell your people to come listen.\n\n" +
      "Listen here: https://hottop20.com\nYour song page: https://hottop20.com/song/" + card.id + "\n\n— HOT TOP 20",
  };
}
async function emailHotSpotSlot(slot, force) {
  const hs = todaysHotSpots();
  const card = hs.pair[slot - 1];
  if (!card) return { status: "empty" };
  let identity;
  if (card.placed) {
    let setOn = "";
    try { const row = db.prepare("SELECT value FROM admin_config WHERE key = ?").get("hotspot_slot" + slot); if (row && row.value) setOn = JSON.parse(row.value).set_on || ""; } catch (e) {}
    identity = "placed:" + card.id + ":" + setOn;
  } else {
    identity = "dealt:" + card.id + ":" + todayStr();
  }
  const stampKey = "hs_emailed_" + slot;
  if (!force && mailStampGet(stampKey) === identity) return { status: "already" };
  const song = db.prepare("SELECT artist_id FROM songs WHERE id = ?").get(card.id);
  const contact = song ? artistContact(song.artist_id) : {};
  const record = (status, reason) => { try { mailStampSet("hs_mail_last_" + slot, JSON.stringify({ identity, status, reason: reason || "", artist: contact.name || card.artist || "", email: contact.email || "", title: card.title || "", at: new Date().toISOString() })); } catch (e) {} };
  if (!contact.email) { mailStampSet(stampKey, identity); record("no-email"); console.log("[mail] hot spot " + slot + ": no email on file for song " + card.id); return { status: "no-email" }; }
  const m = hotspotEmailText(contact.name || card.artist, card, slot);
  const r = await sendEmail(contact.email, m.subject, m.text);
  mailStampSet(stampKey, identity);
  record(r.sent ? "sent" : "queued", r.reason || "");
  return { status: r.sent ? "sent" : "queued", artist: contact.name || card.artist, email: contact.email };
}
function hotspotEmailSweep() { emailHotSpotSlot(1).catch(() => {}); emailHotSpotSlot(2).catch(() => {}); }
setTimeout(hotspotEmailSweep, 90000);
setInterval(hotspotEmailSweep, 15 * 60 * 1000);

function hotspotBoothHtml(hs) {
  const pairCards = hs.pair.filter(Boolean);
  if (!pairCards.length) return "";
  const st = hs.settings;
  // Booth radio play order: the featured pair first (owner placements
  // already applied), then the rest of today's buzz slate in buzz
  // order, each song once.
  const inPair = new Set(pairCards.map((c) => c.id));
  const playOrder = pairCards.concat((hs.slateCards || []).filter((c) => !inPair.has(c.id)));
  // The booth is a radio, not a player: its position is a pure
  // function of the clock. One playback cycle is the whole play order
  // at playSeconds a song, and cycleStart is the start of the current
  // cycle on the global timeline — so whoever opens the booth lands
  // on the song (and the second inside it) that is on air right now,
  // and closing/reopening rejoins live, never from the top.
  let cycleStart = 0, cycleLenMs = 0;
  if (st.playSeconds > 0 && playOrder.length) {
    cycleLenMs = playOrder.length * st.playSeconds * 1000;
    cycleStart = Math.floor(Date.now() / cycleLenMs) * cycleLenMs;
  }
  const catchLine = `<p class="hs-catch">🔥 Want to get in the Hot Spot? <a href="/profile">Create a profile</a> and load your song.</p>`;
  const vu = (cls) => `<div class="hs-vu ${cls}" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span></div>`;
  const tabDeck = (c, i) => `
      <div class="hs-tdeck">
        <div class="hs-twrap">
          <div class="hs-tdisc"><img src="${esc(c.cover)}" alt=""></div>
          <div class="hs-tarm"></div>
          <div class="hs-tonlab">HOT SPOT ${i === 0 ? "ONE" : "TWO"}</div>
        </div>
        <div class="hs-tsong">${esc(c.artist)} — ${esc(c.title)}</div>
      </div>`;
  const deck = (c, i) => `
      <div class="hs-deck" id="hsDeck${i}">
        <div class="hs-disc"><img src="${esc(c.cover)}" alt=""></div>
        <div class="hs-arm"></div>
        <div class="hs-decklab">HOT SPOT ${i + 1}</div>
      </div>`;
  const card = (c, i) => `
    <div class="hs-card">
      <div class="hs-badge">🔥 TODAY’S HOT SPOT ${i === 0 ? "ONE" : "TWO"}</div>
      <a class="row" href="/song/${c.id}">
        <img class="thumb" src="${esc(c.cover)}" alt="">
        <span class="meta"><span class="t">${esc(c.title)}</span><br><span class="a">${esc(c.artist)}</span></span>
        <span class="nums"><b>${esc(c.genre)}</b></span>
      </a>
      <p class="hs-buzz">Getting a buzz — ▶ ${fmtNum(c.plays)} plays · ♥ ${fmtNum(c.likes)} · ⤴ ${fmtNum(c.shares)}</p>
      <button type="button" class="hs-play" data-hs-play="${i}">▶ Play</button>
      <button type="button" class="hs-share" data-hs-share="${c.id}" data-hs-title="${esc(c.title)}" data-hs-artist="${esc(c.artist)}">⤴ Share</button>
    </div>`;
  return `
  <div class="panel hs-booth" id="hsBooth">
    <style>
    .hs-booth{border:1px solid rgba(255,120,60,.55);background:linear-gradient(180deg,rgba(255,90,40,.10),rgba(20,10,16,.25));overflow:hidden}
    .hs-onair{display:inline-block;color:#ff5d47;font-weight:900;letter-spacing:2px;font-size:11px;animation:hsBlink 1.2s steps(1) infinite}
    @keyframes hsBlink{0%,55%{opacity:1}56%,100%{opacity:.25}}
    .hs-tabhead{font-weight:900;letter-spacing:1px;font-size:15px;color:#fff}
    .hs-tabrow{display:flex;align-items:center;justify-content:center;gap:16px;margin-top:10px;flex-wrap:wrap}
    .hs-tdeck{width:132px;text-align:center}
    .hs-twrap{position:relative;width:112px;margin:0 auto}
    .hs-tdisc{width:104px;height:104px;margin:0 auto;border-radius:50%;background:radial-gradient(circle,#111 0 26%,#1c1c22 27% 55%,#0a0a0e 56% 78%,#22222a 79% 100%);border:2px solid rgba(255,217,138,.5);display:flex;align-items:center;justify-content:center;animation:hsSpin 1.6s linear infinite;box-shadow:0 6px 18px rgba(0,0,0,.55)}
    .hs-tdisc img{width:52px;height:52px;border-radius:50%;object-fit:cover;border:2px solid #ffd98a}
    .hs-tarm{position:absolute;top:2px;right:4px;width:34px;height:5px;border-radius:3px;background:linear-gradient(90deg,#cfd6e4,#7c8698);transform:rotate(24deg);transform-origin:right center;z-index:2}
    .hs-tonlab{position:absolute;left:50%;transform:translateX(-50%);bottom:9px;background:rgba(0,0,0,.78);color:#ffd98a;font-size:10.5px;font-weight:900;letter-spacing:1.2px;padding:3px 9px;border-radius:999px;border:1px solid rgba(255,217,138,.65);white-space:nowrap;z-index:2}
    .hs-tsong{margin-top:7px;font-size:11.5px;color:#dfe8ff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .hs-mid{display:flex;flex-direction:column;align-items:center;gap:9px;min-width:158px}
    .hs-vu{display:flex;align-items:flex-end;gap:3px;height:26px;justify-content:center}
    .hs-vu span{display:block;width:5px;height:100%;border-radius:2px;background:linear-gradient(180deg,#ff5d47,#ffd98a 55%,#39ff6a);transform-origin:bottom;animation:hsVu .55s ease-in-out infinite alternate}
    .hs-vu span:nth-child(1){animation-duration:.48s}
    .hs-vu span:nth-child(2){animation-duration:.67s;animation-delay:.08s}
    .hs-vu span:nth-child(3){animation-duration:.41s;animation-delay:.15s}
    .hs-vu span:nth-child(4){animation-duration:.74s;animation-delay:.04s}
    .hs-vu span:nth-child(5){animation-duration:.53s;animation-delay:.19s}
    .hs-vu span:nth-child(6){animation-duration:.62s;animation-delay:.11s}
    .hs-vu span:nth-child(7){animation-duration:.45s;animation-delay:.02s}
    .hs-vu span:nth-child(8){animation-duration:.58s;animation-delay:.13s}
    .hs-vu span:nth-child(9){animation-duration:.44s;animation-delay:.06s}
    .hs-vu span:nth-child(10){animation-duration:.7s;animation-delay:.17s}
    .hs-vu span:nth-child(11){animation-duration:.5s;animation-delay:.09s}
    .hs-vu span:nth-child(12){animation-duration:.64s;animation-delay:.21s}
    .hs-vu span:nth-child(13){animation-duration:.47s;animation-delay:.03s}
    .hs-vu.live span{animation:none}
    @keyframes hsVu{from{transform:scaleY(.3)}to{transform:scaleY(1)}}
    .hs-open{background:linear-gradient(180deg,#ff9a5c,#e2543e);color:#fff;border:1px solid #a32e1c;border-radius:999px;padding:12px 20px;font-weight:900;letter-spacing:1px;cursor:pointer}
    .hs-catch{text-align:center;color:#ffe9b0;font-weight:700;font-size:13.5px;margin:10px 4px 2px}
    .hs-catch a{color:#ffd98a;text-decoration:underline}
    .hs-stage{display:flex;align-items:flex-start;justify-content:center;gap:10px;margin:12px 0 4px}
    .hs-deck{position:relative;width:118px;text-align:center}
    .hs-disc{width:104px;height:104px;margin:0 auto;border-radius:50%;background:radial-gradient(circle,#111 0 26%,#1c1c22 27% 55%,#0a0a0e 56% 78%,#22222a 79% 100%);border:2px solid rgba(255,217,138,.5);display:flex;align-items:center;justify-content:center;animation:hsSpin 1.6s linear infinite;animation-play-state:paused;box-shadow:0 6px 18px rgba(0,0,0,.55)}
    .hs-deck.on .hs-disc{animation-play-state:running}
    .hs-disc img{width:96px;height:96px;border-radius:50%;object-fit:cover;border:2px solid #ffd98a}
    @keyframes hsSpin{to{transform:rotate(360deg)}}
    .hs-arm{position:absolute;top:2px;right:8px;width:34px;height:5px;border-radius:3px;background:linear-gradient(90deg,#cfd6e4,#7c8698);transform:rotate(24deg);transform-origin:right center}
    .hs-decklab{margin-top:6px;font-size:11px;font-weight:900;letter-spacing:1.5px;color:#ffd98a}
    .hs-call{text-align:center;font-weight:800;color:#ffe9b0;font-size:15.5px;margin:8px 4px 2px}
    .hs-cards{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}
    @media (max-width:560px){.hs-cards{grid-template-columns:1fr}}
    .hs-card{border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:10px;background:rgba(0,0,0,.25)}
    .hs-badge{font-size:11px;font-weight:900;letter-spacing:1.2px;color:#ff9a5c;margin-bottom:6px}
    .hs-buzz{color:#bcd;font-size:12.5px;margin:8px 0}
    .hs-share{background:rgba(255,190,60,.12);border:1px solid rgba(255,190,60,.45);color:#ffd98a;border-radius:999px;padding:7px 13px;font-size:12px;font-weight:800;cursor:pointer}
    .hs-play{background:rgba(57,255,106,.10);border:1px solid rgba(57,255,106,.5);color:#9dffb0;border-radius:999px;padding:7px 13px;font-size:12px;font-weight:800;cursor:pointer;margin-right:8px}
    .hs-play:disabled{opacity:.65;cursor:default}
    .hs-stat{color:#bcd;font-size:12.5px;text-align:center;margin-top:10px}
    </style>
    <div class="hs-tab" id="hsTab">
      <span class="hs-onair">● ON AIR</span>
      <span class="hs-tabhead">🎧 THE DJ BOOTH — featuring TODAY’S HOT SPOTS</span>
      <div class="hs-tabrow">
        ${tabDeck(pairCards[0], 0)}
        <div class="hs-mid">
          ${vu("")}
          <button type="button" class="hs-open" id="hsOpenBtn">🎧 OPEN THE BOOTH</button>
        </div>
        ${pairCards[1] ? tabDeck(pairCards[1], 1) : ""}
      </div>
      ${catchLine}
    </div>
    <div class="hs-full" id="hsFull" hidden>
      <p class="sub" style="margin:12px 0 0">The booth is <b style="color:#ffd98a">always on</b> — the songs getting a buzz, whether they’re charting or not. Two at a time on the decks, a fresh pair every ${st.slotHours} hour${st.slotHours === 1 ? "" : "s"}, and the whole slate rolling behind them. Open it and you hear it <b style="color:#fff">live, right where it’s at</b> — nothing else cuts in.</p>
      <div class="hs-stage">
        ${pairCards.map((c, i) => deck(c, i)).join(vu("hs-vu-mid"))}
      </div>
      <div class="hs-call" id="hsCall"></div>
      <div class="hs-cards">${pairCards.map((c, i) => card(c, i)).join("")}</div>
      <p class="hs-stat" id="hsStat">The booth is on the air.</p>
      ${catchLine}
    </div>
    <audio id="hsAudio" preload="none"></audio>
    <script>
    (function () {
      var cfg = ${JSON.stringify({ songs: playOrder.map((c) => ({ id: c.id, title: c.title, artist: c.artist, audio: "/booth/track/" + c.id, ht: !!ANN["title-" + c.id] })), playSecs: st.playSeconds, cycleStart: cycleStart, cycleLenMs: cycleLenMs, v: 20 }).replace(/</g, "\\u003c")};
      var audio = document.getElementById('hsAudio');
      var openBtn = document.getElementById('hsOpenBtn');
      var full = document.getElementById('hsFull');
      var callEl = document.getElementById('hsCall');
      var statEl = document.getElementById('hsStat');
      if (!audio || !openBtn || !full || !cfg.songs.length) return;
      var decks = [document.getElementById('hsDeck0'), document.getElementById('hsDeck1')];
      var isOpen = false, cur = -1, timers = [], fadeInt = null, mode = 'idle', chain = null, chainGen = 0, previewTop = false;
      function clearTimers() { for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]); timers = []; }
      function later(fn, ms) { timers.push(setTimeout(fn, ms)); }
      function fadeTo(target, ms, done) {
        if (fadeInt) { clearInterval(fadeInt); fadeInt = null; }
        var from = 0; try { from = audio.volume; } catch (e) {}
        var steps = Math.max(1, Math.round(ms / 50)), n = 0;
        fadeInt = setInterval(function () {
          n++;
          try { audio.volume = Math.max(0, Math.min(1, from + (target - from) * (n / steps))); } catch (e) {}
          if (n >= steps) { clearInterval(fadeInt); fadeInt = null; if (done) done(); }
        }, 50);
      }
      // LIVE METER (owner, Nov 17, 2026): the VU bars are fed by the
      // actual booth audio through an analyser — the song (and the
      // DJ's call) move the bars, like a real radio meter. Same bars,
      // same look, a little wider with more bars. Built lazily on the
      // first open (a tap is the gesture Web Audio needs); if anything
      // fails the bars keep their CSS dance and the music never stops.
      var actx = null, analyser = null, freqData = null, meterRaf = null, vuSets = null, vuLevels = null;
      var VU_BANDS = [[1,2],[3,4],[5,6],[7,9],[10,13],[14,18],[19,24],[25,31],[32,40],[41,51],[52,65],[66,82],[83,104]];
      function ensureMeter() {
        if (actx) { if (actx.state === 'suspended') { try { actx.resume(); } catch (e) {} } return; }
        try {
          var AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          var ctx = new AC();
          var srcNode = ctx.createMediaElementSource(audio);
          var an = ctx.createAnalyser();
          an.fftSize = 256;
          an.smoothingTimeConstant = 0.55;
          srcNode.connect(an);
          an.connect(ctx.destination);
          actx = ctx; analyser = an;
          freqData = new Uint8Array(an.frequencyBinCount);
          vuSets = [];
          vuLevels = [];
          for (var b = 0; b < VU_BANDS.length; b++) vuLevels.push(0);
          var vus = document.querySelectorAll('#hsBooth .hs-vu');
          for (var i = 0; i < vus.length; i++) { vus[i].classList.add('live'); vuSets.push(vus[i].querySelectorAll('span')); }
          window.__hsVuLive = true;
        } catch (e) { actx = null; analyser = null; }
      }
      function drawMeter() {
        meterRaf = requestAnimationFrame(drawMeter);
        if (!analyser || !freqData || !vuSets) return;
        analyser.getByteFrequencyData(freqData);
        for (var b = 0; b < VU_BANDS.length; b++) {
          var lo = VU_BANDS[b][0], hi = VU_BANDS[b][1], sum = 0;
          for (var k = lo; k <= hi; k++) sum += freqData[k];
          var v = (sum / ((hi - lo + 1) * 255)) * (0.9 + b * 0.09);
          if (v > 1) v = 1;
          if (v > vuLevels[b]) vuLevels[b] = v; else vuLevels[b] *= 0.8;
          var t = 'scaleY(' + (0.07 + 0.93 * vuLevels[b]).toFixed(3) + ')';
          for (var s = 0; s < vuSets.length; s++) { if (vuSets[s][b]) vuSets[s][b].style.transform = t; }
        }
      }
      function startMeter() {
        ensureMeter();
        if (analyser && meterRaf === null) { meterRaf = requestAnimationFrame(drawMeter); }
      }
      function stopMeter() {
        if (meterRaf !== null) { cancelAnimationFrame(meterRaf); meterRaf = null; }
        var vus = document.querySelectorAll('#hsBooth .hs-vu');
        for (var i = 0; i < vus.length; i++) vus[i].classList.remove('live');
        window.__hsVuLive = false;
      }
      function updatePlayBtns() {
        var btns = document.querySelectorAll('[data-hs-play]');
        for (var i = 0; i < btns.length; i++) {
          var idx = parseInt(btns[i].getAttribute('data-hs-play'), 10);
          if (isOpen && idx === cur) { btns[i].textContent = '\uD83C\uDFA7 On air now'; btns[i].disabled = true; }
          else { btns[i].textContent = '\u25B6 Play'; btns[i].disabled = false; }
        }
      }
      function callFor(i) {
        var s = cfg.songs[i];
        if (i === 0) return '🎙️ “TODAY’S HOT SPOT ONE — ' + s.artist + ', ' + s.title + '”';
        if (i === 1) return '🎙️ “TODAY’S HOT SPOT TWO — ' + s.artist + ', ' + s.title + '”';
        return '🎙️ “HOT SPOT — ' + s.artist + ', ' + s.title + '”';
      }
      // Slice 2 — the DJ's voice: the call chain that plays ahead of
      // each song. Featured decks get the scratch sting + their own
      // call; the rest of the slate gets the short call. The song's
      // recorded title clip rides last when one exists; a song with
      // no title clip is called by the generic call alone, and if the
      // generic clips fail the song still plays with no call.
      function callKeysFor(idx) {
        var s = cfg.songs[idx], keys = [];
        if (idx === 0 || idx === 1) { keys.push(idx === 0 ? 'hs-one' : 'hs-two'); } /* Dec 22, 2026 (Dale): no sting/beep between Hot Spot songs — narrator call only */
        else keys.push('hs-spot');
        if (s.ht) keys.push('title-' + s.id);
        return keys;
      }
      function playChain(idx, done) {
        chainGen++;
        chain = { gen: chainGen, keys: callKeysFor(idx), i: 0, done: done };
        chainStep();
      }
      function chainStep() {
        if (!chain || !isOpen) { chain = null; return; }
        var gen = chain.gen;
        if (gen !== chainGen) { chain = null; return; }
        if (chain.i >= chain.keys.length) { var d = chain.done; chain = null; if (mode === 'chain') mode = 'idle'; d(); return; }
        var key = chain.keys[chain.i]; chain.i++;
        var served = chain.i;
        mode = 'chain';
        try { audio.volume = 1; } catch (e) {}
        audio.src = '/ann/' + key + '.mp3?v=' + cfg.v;
        var p = audio.play(); if (p && p.catch) p.catch(function () { if (chain && chain.gen === gen && chain.i === served) chainStep(); });
      }
      function stopChain() {
        chainGen++;
        chain = null;
        if (mode === 'chain') mode = 'idle';
      }
      function livePos() {
        var per = cfg.playSecs * 1000;
        var el = (Date.now() - cfg.cycleStart) % cfg.cycleLenMs;
        if (el < 0) el += cfg.cycleLenMs;
        var idx = Math.floor(el / per);
        return { idx: idx, offset: (el - idx * per) / 1000, remainMs: per - (el - idx * per) };
      }
      // The booth turns to whatever song the clock says is on air:
      // the DJ calls it first (chain), then the song joins at the
      // offset the clock has reached by the time the call ends.
      function beginAtLive() {
        if (!isOpen) return;
        var idx;
        if (cfg.playSecs > 0 && cfg.cycleLenMs > 0) idx = livePos().idx;
        else idx = (cur + 1) % cfg.songs.length;
        startChainFor(idx);
      }
      function startChainFor(idx) {
        if (!isOpen) return;
        stopChain();
        clearTimers();
        if (fadeInt) { clearInterval(fadeInt); fadeInt = null; }
        try { audio.pause(); } catch (e) {}
        cur = idx;
        var s = cfg.songs[cur];
        if (window.__stopStage) { try { window.__stopStage(); } catch (e) {} }
        if (window.__muteHero) { try { window.__muteHero(); } catch (e) {} }
        callEl.textContent = callFor(cur);
        statEl.textContent = 'In the booth now: ' + s.title + ' by ' + s.artist + ' — live on the booth radio.';
        for (var d = 0; d < decks.length; d++) { if (decks[d]) decks[d].classList.toggle('on', d === cur); }
        updatePlayBtns();
        playChain(cur, function () { startSong(); });
      }
      function startSong() {
        if (!isOpen) return;
        var offset = 0, remainMs = 0, fromTop = previewTop; previewTop = false;
        if (!fromTop && cfg.playSecs > 0 && cfg.cycleLenMs > 0) {
          var p = livePos();
          if (p.idx !== cur) { startChainFor(p.idx); return; }
          offset = p.offset; remainMs = p.remainMs;
        }
        var s = cfg.songs[cur];
        clearTimers();
        try { audio.pause(); } catch (e) {}
        mode = 'song';
        audio.src = s.audio;
        var seekTo = offset;
        var onMeta = function () {
          audio.removeEventListener('loadedmetadata', onMeta);
          if (seekTo > 0.5) { try { audio.currentTime = seekTo; } catch (e) {} }
        };
        audio.addEventListener('loadedmetadata', onMeta);
        try { audio.volume = 0; } catch (e) {}
        var pr = audio.play(); if (pr && pr.catch) pr.catch(function () {});
        if (fromTop && cfg.playSecs > 0) {
          var adv = function () {
            audio.removeEventListener('loadedmetadata', adv);
            var d = audio.duration || 0;
            if (d > 0) later(function () { beginAtLive(); }, (d + 0.8) * 1000);
          };
          audio.addEventListener('loadedmetadata', adv);
        }
        fadeTo(1, 900);
        try { fetch('/api/play/' + s.id, { method: 'POST' }); } catch (e) {}
        if (cfg.playSecs > 0 && remainMs > 0) {
          if (remainMs > 1600) later(function () { fadeTo(0, 1200); }, remainMs - 1200);
          later(function () { beginAtLive(); }, remainMs);
        }
      }
      function openBooth(startIdx) {
        isOpen = true;
        startMeter();
        full.hidden = false;
        openBtn.textContent = '✖ CLOSE THE BOOTH';
        cur = -1;
        if (typeof startIdx === 'number') { previewTop = true; startChainFor(startIdx); }
        else beginAtLive();
      }
      function closeBooth() {
        isOpen = false;
        stopMeter();
        openBtn.textContent = '🎧 OPEN THE BOOTH';
        stopChain();
        clearTimers();
        fadeTo(0, 350, function () { try { audio.pause(); } catch (e) {} });
        for (var d = 0; d < decks.length; d++) { if (decks[d]) decks[d].classList.remove('on'); }
        updatePlayBtns();
        full.hidden = true;
      }
      openBtn.addEventListener('click', function () { if (isOpen) closeBooth(); else openBooth(); });
      audio.addEventListener('ended', function () {
        if (!isOpen) return;
        if (mode === 'chain') { chainStep(); return; }
        if (!(cfg.playSecs > 0)) beginAtLive();
      });
      audio.addEventListener('error', function () {
        if (!isOpen) return;
        if (mode === 'chain') { chainStep(); return; }
        if (!(cfg.playSecs > 0)) beginAtLive();
      });
      var pbtns = document.querySelectorAll('[data-hs-play]');
      for (var p2 = 0; p2 < pbtns.length; p2++) pbtns[p2].addEventListener('click', function () {
        var idx = parseInt(this.getAttribute('data-hs-play'), 10);
        if (!isOpen) openBooth(idx);
        else { previewTop = true; startChainFor(idx); }
      });
      var sbtns = document.querySelectorAll('[data-hs-share]');
      for (var s2 = 0; s2 < sbtns.length; s2++) sbtns[s2].addEventListener('click', function () {
        var id = this.getAttribute('data-hs-share');
        var t = this.getAttribute('data-hs-title'), a = this.getAttribute('data-hs-artist');
        var url = window.location.origin + '/song/' + id;
        var text = '🔥 TODAY’S HOT SPOT — “' + t + '” by ' + a + ' in the DJ Booth on HOT TOP 20';
        try { fetch('/song/' + id + '/engage', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'type=share' }); } catch (e) {}
        var self = this;
        if (navigator.share) { navigator.share({ title: document.title, text: text, url: url }).catch(function () {}); }
        else if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text + ' ' + url).then(function () {
            var old = self.textContent;
            self.textContent = '✓ Link copied';
            setTimeout(function () { self.textContent = old; }, 2200);
          }, function () {});
        }
      });
    })();
    </script>
  </div>`;
}
function hsMailLine(slot, dealt) {
  if (!dealt) return "";
  let identity;
  if (dealt.placed) {
    let setOn = "";
    try { const row = db.prepare("SELECT value FROM admin_config WHERE key = ?").get("hotspot_slot" + slot); if (row && row.value) setOn = JSON.parse(row.value).set_on || ""; } catch (e) {}
    identity = "placed:" + dealt.id + ":" + setOn;
  } else identity = "dealt:" + dealt.id + ":" + todayStr();
  let rec = null;
  try { const raw = mailStampGet("hs_mail_last_" + slot); if (raw) rec = JSON.parse(raw); } catch (e) {}
  const when = (iso) => { try { return new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit", month: "short", day: "numeric" }); } catch (e) { return ""; } };
  if (rec && rec.identity === identity) {
    if (rec.status === "sent") return `<p class="sub" style="margin:2px 0 10px;color:#7dd87d">\u2709\uFE0F Email SENT to <b style="color:#fff">${esc(rec.artist)}</b> (${esc(rec.email)}) — ${esc(when(rec.at))} Central</p>`;
    if (rec.status === "no-email") return `<p class="sub" style="margin:2px 0 10px;color:#ffb35c">\u26A0\uFE0F No email on file for <b style="color:#fff">${esc(rec.artist)}</b> — no email went out for this Hot Spot. Get their email onto their account and it sends next time.</p>`;
    return `<p class="sub" style="margin:2px 0 10px;color:#ffb35c">\u2709\uFE0F Email for <b style="color:#fff">${esc(rec.artist)}</b> is QUEUED — ${rec.reason === "unconfigured" ? "mail is not switched on, so it is being held as ready-to-send" : "the send did not go through — it is being held as ready-to-send"}. (${esc(when(rec.at))})</p>`;
  }
  if (mailStampGet("hs_emailed_" + slot) === identity)
    return `<p class="sub" style="margin:2px 0 10px;color:#9fb6dd">\u2709\uFE0F The email for this placement fired when you set it. (Full on-desk email records show here from your next placement on.)</p>`;
  return "";
}
function hsEmailInit(songs, pid) {
  const s = (songs || []).find((x) => x.id === pid);
  if (!s) return "Pick a song above — its artist's email shows right here.";
  if (s.email) return "\u2709\uFE0F " + esc(s.artist) + "'s email: " + esc(s.email) + " — they get the Hot Spot email the moment you set this deck.";
  return "\u26A0\uFE0F No email on file for " + esc(s.artist) + " — they can't be emailed until it's on their account.";
}
function hotspotAdminHtml(songs) {
  const hs = todaysHotSpots();
  const st = hs.settings;
  const selStyle = "width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff";
  const slotForm = (slot) => {
    const pid = hotspotPlacedId(slot);
    const dealt = hs.pair[slot - 1];
    return `
    <form method="post" action="/admin/hotspots/place" style="margin:12px 0">
      <input type="hidden" name="slot" value="${slot}">
      <label class="sub">HOT SPOT ${slot} — on the deck now: <b style="color:#fff">${dealt ? esc(dealt.title) + " — " + esc(dealt.artist) : "—"}</b>${dealt ? (dealt.placed ? " (your pick)" : " (buzz deal)") : ""}<br>
      ${hsMailLine(slot, dealt)}
      <select id="hsSel${slot}" onchange="hsShowEmail(${slot})" name="song_id" style="${selStyle}">
        <option value="">— Buzz deal (no placement) —</option>
        ${songs.map((s) => `<option data-email="${esc(s.email || "")}" data-artist="${esc(s.artist)}" value="${s.id}"${s.id === pid ? " selected" : ""}>${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)}) — ${s.email ? esc(s.email) : "NO EMAIL ON FILE"}</option>`).join("")}
      </select><br>
      <span id="hsEmail${slot}" style="font-size:15px">${hsEmailInit(songs, pid)}</span></label>
      <button class="btn btn-blue" type="submit">Set Hot Spot ${slot}</button>
    </form>${dealt ? `
    <form method="post" action="/admin/hotspots/send" style="margin:2px 0 16px">
      <input type="hidden" name="slot" value="${slot}">
      <button class="btn" type="submit" style="background:#14532d;color:#fff;border:1px solid #3fae5a">\u2709\uFE0F Send the Hot Spot email to ${esc(dealt.artist)} now</button>
      <span class="sub"> — for the song on this deck right now. Auto-send fires when you set a deck; this button sends it by hand, any time.</span>
    </form>` : ""}`;
  };
  return `
  <div class="panel" style="border:2px solid #ff7847">
    <h2 style="margin-top:0">🔥 DJ BOOTH — TODAY’S HOT SPOTS</h2>
    <p class="sub">The DJ booth on the home page, featuring TODAY’S HOT SPOTS — two songs at a time, dealt by <b style="color:#fff">buzz</b> (plays, likes, shares and the artist buzz score). A Hot Spot does <b style="color:#fff">not</b> have to be charting, and it never touches a score or a rank — it’s a showcase. Place a song yourself and it takes that deck immediately; clear it and the buzz deal runs that deck again. Pairs rotate on their own every slot.</p>
    ${slotForm(1)}
    ${slotForm(2)}
    <script>
    function hsShowEmail(slot){
      var sel=document.getElementById('hsSel'+slot); if(!sel) return;
      var line=document.getElementById('hsEmail'+slot); if(!line) return;
      var opt=sel.options[sel.selectedIndex];
      if(!opt || !opt.value){ line.textContent='Buzz deal — no placement on this deck, so no email to send.'; line.style.color='#9fb6dd'; return; }
      var em=opt.getAttribute('data-email')||''; var ar=opt.getAttribute('data-artist')||'That artist';
      if(em){ line.textContent='\u2709\uFE0F '+ar+'\u2019s email: '+em+' — they get the Hot Spot email the moment you set this deck.'; line.style.color='#7dd87d'; }
      else { line.textContent='\u26A0\uFE0F No email on file for '+ar+' — they can\u2019t be emailed until it\u2019s on their account.'; line.style.color='#ffb35c'; }
    }
    </script>
    <form method="post" action="/admin/hotspots/settings" style="margin-top:16px">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">
        <label class="sub">Hot Spots per day (slate)<br>
          <input type="number" name="spots_per_day" min="2" max="24" value="${st.spotsPerDay}" style="${selStyle}"></label>
        <label class="sub">Hours per pair (slot)<br>
          <input type="number" name="slot_hours" min="1" max="24" step="any" value="${st.slotHours}" style="${selStyle}"></label>
        <label class="sub">Seconds played per song (0 = whole song)<br>
          <input type="number" name="play_seconds" min="0" max="3600" value="${st.playSeconds}" style="${selStyle}"></label>
        <label class="sub">Booth position on the home page<br>
          <select name="position" style="${selStyle}">
            <option value="top"${st.position === "top" ? " selected" : ""}>Top — above the Stage</option>
            <option value="below"${st.position === "below" ? " selected" : ""}>Below the Stage</option>
            <option value="lower"${st.position === "lower" ? " selected" : ""}>Lower — under the chart block</option>
          </select></label>
      </div>
      <button class="btn btn-blue" type="submit">Save booth settings</button>
    </form>
    <p class="note" style="margin-top:10px">The DJ call is on-screen for now — the DJ voice has no “hot spot” call recorded yet, so nothing is faked.</p>
  </div>`;
}

app.get("/", (req, res) => {
  const date = latestChartDate(db);
  const channels = [
    { label: "Main Stage", list: stagePlaylist(OVERALL, date) },
    ...GENRES.map((g) => ({ label: g, list: stagePlaylist(g, date) })),
  ];
  const first = channels[0].list[0];

  // Home chart block: National Overall Top 20, Billboard-lite rows.
  const homeCtx = chartContext(date, "national", OVERALL, "ALL");
  const homePrev = prevRankMap(homeCtx, "national", OVERALL, "ALL");
  const homeEntries = chartEntriesFor(date, "national", OVERALL, "ALL", 20);
  const homeNewHtml = newEntriesSection("homeNe", newEntryRows(date, "national", OVERALL, "ALL", homeCtx));
  let homeRisersHtml = risersHtml(topRisers(date, "national", OVERALL, "ALL"));
  try {
    const rrow = db.prepare("SELECT value FROM admin_config WHERE key = 'top_risers'").get();
    const rids = rrow && rrow.value ? JSON.parse(rrow.value) : [];
    const rrows = rids.map((id) => db.prepare(`SELECT s.id AS song_id, s.title, s.cover_path, s.audio_path, u.id AS artist_id, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ? AND s.status = 'live'`).get(id)).filter(Boolean)
      .map((r, i) => ({ ...r, rank: 21 + i, gain: 5 - i, days: 1, fresh: 1 }));
    if (rrows.length) homeRisersHtml = risersHtml(rrows);
  } catch (e) {}
  // CITY DJs strip: the DJ of the Month race gets a home-page seat, with
  // the current Dallas leader named (djBoard/djMonth are hoisted helpers
  // from the DJ section below).
  const homeDjLeader = djBoard(djMonth(), "Dallas", "TX")[0];
  const homeDjHtml = `
  <div class="panel">
    <h2 style="margin-top:0">CITY DJs</h2>
    <p class="sub">The DJs who spin independents get their flowers too — vote your city's DJ of the Month.</p>
    ${homeDjLeader ? `<p class="sub" style="margin-top:8px">Dallas is riding with <b style="color:#fff">${esc(homeDjLeader.dj_name)}</b> — ${homeDjLeader.votes} vote${homeDjLeader.votes === 1 ? "" : "s"}.</p>` : ""}
    <p style="margin:10px 0 2px"><a href="/djs" style="color:var(--accent);font-weight:700;text-decoration:none">See the city boards →</a></p>
  </div>`;
  // DJ'S HOT PICKS panel: this Saturday's panel picks, front and center.
  const pickDate = latestPickDate();
  const djPickRows = djHotPicks(pickDate, date);
  const djPicksHtml = djPickRows.length ? `
  <div class="panel">
    <h2 style="margin-top:0">🎧 DJ's Hot Picks</h2>
    <p class="sub">Top 20 is strictly algorithmic — with <b style="color:#fff">one exception</b>. All week, a panel of DJs votes on 3 songs that are already hot — and at 12 AM Saturday those picks step straight into the Top 20. After Saturday, the algorithm treats them like everybody else — their spot rides on their score, same as every song on the chart.</p>
    ${djPickRows.map((p) => `
    <a class="row" href="/song/${p.id}">
      <img class="thumb" src="${esc(p.cover_path)}" alt="">
      <span class="meta"><span class="t">${esc(p.title)}</span><br><span class="a">${esc(p.artist)}</span></span>
      <span class="nums">${p.nowRank ? `NOW <b>#${p.nowRank}</b>` : "<b>Top 20</b>"}</span>
    </a>`).join("")}
    <p class="note" style="margin-top:8px">This week's picks — ${fmtChartDate(pickDate)}. A new panel, new picks, every Saturday.</p>
  </div>` : "";
  // SPOTLIGHT OF THE WEEK (owner feature): the 16th Law in action — the
  // owner names one artist worth recognizing. Recognition only: the
  // spotlight never touches a score or a rank. Set from the admin area
  // (admin_config 'spotlight'); hidden until the owner picks somebody.
  let spotlightHtml = "";
  try {
    const srow = db.prepare("SELECT value FROM admin_config WHERE key = 'spotlight'").get();
    const spot = srow && srow.value ? JSON.parse(srow.value) : null;
    if (spot && spot.song_id) {
      const s = db.prepare(`
        SELECT s.id, s.title, s.cover_path, s.genre, u.name AS artist FROM songs s
        JOIN users u ON u.id = s.artist_id WHERE s.id = ? AND s.status = 'live'`).get(spot.song_id);
      if (s) {
        const rk = db.prepare(`SELECT rank FROM chart_entries WHERE chart_date = ? AND level = 'national' AND genre = ? AND region_key = 'ALL' AND song_id = ?`).get(date, OVERALL, s.id);
        const dc = daysCharted(s.id);
        spotlightHtml = `
  <div class="panel" style="border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.12),rgba(255,170,40,.04))">
    <h2 style="margin-top:0;color:#ffd98a">⭐ SPOTLIGHT OF THE WEEK</h2>
    <p class="sub">The <b style="color:#fff">16th Law</b> at work — beyond the 15 points, our staff watches for the gift: pure raw talent and the value an artist brings. Every week, one artist gets named <b style="color:#fff">worth recognizing</b>.</p>
    <a class="row" href="/song/${s.id}">
      <img class="thumb" src="${esc(s.cover_path)}" alt="">
      <span class="meta"><span class="t">${esc(s.title)}</span><br><span class="a">${esc(s.artist)}</span></span>
      <span class="nums">${rk ? `NOW <b>#${rk.rank}</b>` : `<b>${esc(s.genre)}</b>`}</span>
    </a>
    ${spot.note ? `<p class="sub" style="margin-top:10px;font-style:italic;color:#ffe9b0">“${esc(spot.note)}”</p>` : ""}
    <p class="note" style="margin-top:8px">${dc.days ? `Day ${dc.days} on the chart · ` : ""}Named ${esc(fmtChartDate(spot.set_on))}. The spotlight is an honor — chart spots still ride on the scores.</p>
  </div>`;
      }
    }
  } catch (e) { spotlightHtml = ""; }
  let newReleasesHtml = "";
  try {
    const nrow = db.prepare("SELECT value FROM admin_config WHERE key = 'new_releases'").get();
    const ids = nrow && nrow.value ? JSON.parse(nrow.value) : [];
    const rows = ids.map((id) => db.prepare(`SELECT s.id, s.title, s.cover_path, s.genre, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ? AND s.status = 'live'`).get(id)).filter(Boolean);
    if (rows.length) newReleasesHtml = `<div class="panel" style="border:1px solid rgba(80,220,255,.55)"><h2 style="margin-top:0;color:#7fe7ff">🆕 NEW RELEASES</h2><p class="sub">Fresh uploads, hand-picked — people are putting music up right now.</p>${rows.map((s) => `<a class="row" href="/song/${s.id}"><img class="thumb" src="${esc(s.cover_path)}" alt=""><span class="meta"><span class="t">${esc(s.title)}</span><br><span class="a">${esc(s.artist)}</span></span><span class="nums"><b>NEW</b></span></a>`).join("")}</div>`;
  } catch (e) { newReleasesHtml = ""; }
  // DJ BOOTH — TODAY'S HOT SPOTS: the showcase pair, placed by the
  // owner's position setting (top / below the Stage / lower). It never
  // touches the chart — it only reads engagement for the buzz deal.
  const hsNow = todaysHotSpots();
  const boothHtml = hotspotBoothHtml(hsNow);
  function ttDeck() {
    var foot = '<svg class="tt-foot" style="POS" viewBox="0 0 46 30"><rect x="3" y="2" width="40" height="20" rx="7" fill="#0a0a0c" stroke="#2b2e33"/><path d="M5,9 L41,9 M5,15 L41,15" stroke="#202227" stroke-width="2"/><ellipse cx="23" cy="23" rx="21" ry="5" fill="#000" stroke="#26282d"/></svg>';
    return '<div class="ttdeck" aria-hidden="true">' +
      '<div class="tt-shadow"></div>' +
      '<div class="tt-stage">' +
      '<img class="tt-base" src="/deck.webp?v=chrome1" alt="">' +
      '<div class="tt-vinyl"><div class="tt-sheen"></div><div class="tt-labelwrap"><div class="tt-label"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="49" fill="#0b0714"/><circle cx="50" cy="50" r="47.5" fill="none" stroke="#ff4fd8" stroke-width="1.6" opacity=".85"/><circle cx="50" cy="50" r="38" fill="none" stroke="rgba(120,220,255,.35)" stroke-width=".8"/><circle cx="50" cy="12.5" r="3.4" fill="#ffd34d"/><text x="50" y="45" text-anchor="middle" font-size="13.5" font-weight="800" fill="#7fe7ff" letter-spacing="1">HOT</text><text x="50" y="61" text-anchor="middle" font-size="13.5" font-weight="800" fill="#7fe7ff" letter-spacing="1">TOP 20</text><circle cx="50" cy="50" r="3.6" fill="#05060a"/></svg></div></div><div class="tt-spindle"></div></div>' +
      '<div class="tt-arm"></div>' +
      '</div></div>';
  }
  const boothAt = (pos) => (hsNow.settings.position === pos ? boothHtml : "");
  const homeFirst = homeEntries.slice(0, 5);
  const homeRest = homeEntries.slice(5);
  const homeChartHtml = homeEntries.length ? `
  <div class="chartdate">Today's Top 20 — ${fmtChartDate(date)}</div>
  <div class="panel" style="margin-top:6px">
    <div id="homeChart">${homeFirst.map((e, i) => i === 0 ? heroRow(e, homeCtx, homePrev) : billboardRow(e, homeCtx, homePrev, { stats: false })).join("")}</div>
    ${homeRest.length ? `<div id="homeMore" hidden>${homeRest.map((e) => billboardRow(e, homeCtx, homePrev, { stats: false })).join("")}</div>
    <button type="button" class="viewmore" id="homeMoreBtn">View ${homeRest.length} More ↓</button>
    <script>
    document.getElementById('homeMoreBtn').addEventListener('click', function () {
      var m = document.getElementById('homeMore');
      var open = m.hidden;
      m.hidden = !open;
      this.textContent = open ? 'Show Less ↑' : 'View ${homeRest.length} More ↓';
    });
    </script>` : ""}
    <p style="text-align:center;margin:10px 0 2px"><a href="/charts?level=national&amp;genre=${encodeURIComponent(OVERALL)}" style="color:var(--accent);font-weight:700;text-decoration:none">See the full charts →</a></p>
  </div>` : "";

  const howStrip = `
  <div class="panel">
    <h2 style="margin-top:0">How it works</h2>
    <p class="sub"><b style="color:#fff">Part 1 — The Search.</b> The algorithm searches Facebook, Instagram, TikTok, YouTube, the music platforms where independents promote, and the open web — gathering everything it can find about you and your songs.</p>
    <p class="sub"><b style="color:#fff">Part 2 — The Judging.</b> Every song uploaded here is scored by the 15-point scale evaluation, 1–10 on each point, fitted genre by genre — then the charts recalculate daily. And the artist has to be real — <b style="color:#fff">no AI artists, no AI vocals</b>. A producer may use AI tools, but he still has to produce the song — generating the whole instrumental from a prompt is not producing. If a song turns out to cross that line, it comes off the charts immediately.</p>
    <p style="margin:10px 0 2px"><a href="/how-it-works" style="color:var(--accent);font-weight:700;text-decoration:none">See how it works →</a></p>
  </div>`;
  const stageRules = `
  <div class="panel">
    <h2 style="margin-top:0">How the Stage runs</h2>
    <p class="sub">The rotation plays the Top 20 in order, 1 through 20, 24 hours a day.</p>
    <p class="sub">Your music is being evaluated 24 hours a day — the algorithm never sleeps.</p>
    <p class="sub">New entries come into play at 12:00 midnight, every night — that's when the new chart takes effect and knocked-off songs leave the rotation.</p>
    <p class="sub"><b style="color:#fff">A great song holds its spot.</b> New entries can hit at midnight any night, but nobody loses a Top 20 spot for not uploading — a song only moves when hotter songs out-score it. So put your hottest material up here and keep doing what you're doing — that's what got you into the Top 20 in the first place. And a song that slides out of the 20 doesn't disappear — it stays in the big Top 100, ready to climb back.</p>
    <p class="sub">Same rule in the Top 100: a song only leaves the hundred when a hotter new entry out-scores it — every song faces the same evaluation. The 15-point scale evaluation measures every song on these 15 points: Mix Quality · Mastering &amp; Sound Quality · Hook Strength · Melody · Lyrical Quality · Song Structure · Vocal Delivery &amp; Performance · Production &amp; Instrumentation · Groove &amp; Rhythm · Emotional Impact · Dynamics &amp; Energy · Originality &amp; Identity · Replay Value · Radio &amp; Commercial Readiness · Cover Art &amp; Presentation. And even a song that falls out of the Top 100 still stays in the system — it's just not one of the Hot 100 right now.</p>
    <p class="sub"><b style="color:#fff">Give it time to be judged.</b> The system takes 24 hours to run a song through the full 15-point scale evaluation — it has to collect the data on you and your song first. So if you don't see your song in the Top 100 today or tomorrow, that doesn't mean anything — just wait. And if a week or so goes by and it still hasn't cracked the hundred, your song may just not be strong enough to break through yet — but don't pull it down. Leave it up, keep doing what you're doing, and keep giving your song its opportunity — the algorithm is checking 24 hours a day, and songs move when the numbers say so.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.10),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">The 16th Law</h2>
    <p class="sub">The 15 points measure your song. The 16th law is <b style="color:#fff">pure raw talent</b> — the gift no machine can value. Motown saw it in a young Michael Jackson; the world saw it in New Edition, and in a young Chris Brown. Our staff is always looking for that gift, and the law is simple: <b style="color:#fff">talent like that does not escape.</b> When we see it, you get the opportunity to grow right here on Top 20.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.10),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">The Fan Bonus</h2>
    <p class="sub">The 15 points judge your song — but your people can push it. Every <b style="color:#fff">like</b> and <b style="color:#fff">share</b> from your song's page is a <b style="color:#fff">bonus</b> on top of your chart score (up to +6, counted at the midnight chart change). Sitting deep in the Top 100? Work your fans — their likes and shares lift you up the chart. Craft still rules: the bonus helps you climb, it can't crown a song by itself.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(201,162,39,.7)">
    <h2 style="margin-top:0">🎙️ VIEWCAST — THE TALK OF THE CHARTS</h2>
    <p class="sub">The uploads, the artists, and what's hot this week — filmed in the Viewcast studio, right here on Top 20.</p>
    <p style="margin:8px 0 2px"><a href="/viewcast" style="display:inline-block;background:#f2c14e;color:#131313;font-weight:800;border-radius:9px;padding:11px 18px;text-decoration:none">🎙️ Watch Viewcast</a></p>
  </div>`;

  const tabs = channels.map((c, i) =>
    `<button type="button" data-ch="${i}" class="${i === 0 ? "active" : ""}">${esc(c.label)}</button>`).join("");
  const body = `
  <div class="plj-wrap"><style>
  .plj-wrap { text-align:center; margin:12px 0 2px; }
  .plj { display:inline-flex; align-items:center; gap:11px; font-family:inherit; font-weight:900; letter-spacing:2.5px; font-size:15px; color:#46ff7d; background:linear-gradient(180deg,#1c2635,#090e16); border:none; border-radius:999px; padding:12px 24px; cursor:pointer; box-shadow:0 0 0 2px rgba(216,230,255,.9), 0 0 20px rgba(57,255,106,.35), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -8px 14px rgba(0,0,0,.55); text-shadow:0 0 8px rgba(57,255,106,.65); }
  .plj:active { transform:scale(.97); }
  .plj-dot { width:10px; height:10px; border-radius:50%; background:#39ff6a; box-shadow:0 0 12px #39ff6a; animation:pljblink 1.05s steps(1) infinite; }
  @keyframes pljblink { 0%,55% { opacity:1; } 56%,100% { opacity:.12; } }
  .plj-arrow { font-size:12px; color:#d8e6ff; text-shadow:0 0 6px rgba(216,230,255,.8); animation:pljbob 1.2s ease-in-out infinite; }
  @keyframes pljbob { 0%,100% { transform:translateY(-1.5px); } 50% { transform:translateY(2px); } }
  .plj-push { display:inline-block; vertical-align:middle; margin-right:10px; font-weight:900; letter-spacing:2px; font-size:12.5px; color:#ffd98a; text-shadow:0 0 8px rgba(255,190,60,.5); }
  .plj-push .arr { display:inline-block; color:#46ff7d; text-shadow:0 0 8px rgba(57,255,106,.7); animation:pljnudge 1.2s ease-in-out infinite; }
  @keyframes pljnudge { 0%,100% { transform:translateX(0); } 50% { transform:translateX(4px); } }
  </style><span class="plj-push">PUSH <span class="arr">➜</span></span><button type="button" class="plj" id="playlistJump" aria-label="Jump to the live playlist"><span class="plj-arrow">▼</span><span class="plj-dot"></span>PLAYLIST LIVE<span class="plj-arrow">▼</span></button></div>
  <div class="herovid" style="position:relative"><video id="heroVid" src="/hero.mp4" poster="/hero-poster.jpg" autoplay muted loop playsinline disablepictureinpicture preload="auto" aria-label="Top 20 welcome video — artists performing on stage"></video><button type="button" id="heroSound" aria-label="Turn the welcome video sound on or off" style="position:absolute;right:10px;bottom:10px;background:rgba(10,10,18,.72);border:1px solid rgba(255,190,60,.65);color:#ffd98a;border-radius:999px;padding:8px 14px;font-size:12.5px;font-weight:800;letter-spacing:.4px;cursor:pointer">🔊 SOUND ON</button></div>
  <script>
  (function () {
    var v = document.getElementById("heroVid"), b = document.getElementById("heroSound");
    if (!v || !b) return;
    // One sound at a time on this page: the Stage player and the welcome
    // video both carry the DJ's voice — if both play, he sounds stacked.
    window.__muteHero = function () { if (!v.muted) { v.muted = true; b.textContent = "🔊 SOUND ON"; } };
    // Sound model (owner): phones forbid any website from playing sound
    // before the visitor's first touch, so the video's sound turns ON at
    // that first touch anywhere on the page — no button hunt — unless
    // the visitor has turned it off, a choice the site remembers.
    var choseOff = false;
    try { choseOff = localStorage.getItem("heroSound") === "off"; } catch (e) {}
    function soundOn() {
      if (window.__stopStage) window.__stopStage();
      v.muted = false;
      try { v.currentTime = 0; } catch (e) {}
      var p = v.play(); if (p && p.catch) p.catch(function () {});
      b.textContent = "🔈 SOUND OFF";
    }
    function soundOff() { v.muted = true; b.textContent = "🔊 SOUND ON"; }
    b.addEventListener("click", function () {
      if (v.muted) { try { localStorage.removeItem("heroSound"); } catch (e) {} choseOff = false; soundOn(); }
      else { try { localStorage.setItem("heroSound", "off"); } catch (e) {} choseOff = true; soundOff(); }
    });
    if (!choseOff) {
      var arm = function (e) {
        var t = e.target;
        if (t && t.closest && t.closest("button, a, input, select, textarea, audio, video")) return;
        document.removeEventListener("pointerdown", arm, true);
        if (v.muted) soundOn();
      };
      document.addEventListener("pointerdown", arm, true);
    }
    // The video's sound zone is the top of the page (owner): scroll down
    // past the video and its sound cuts off by itself — the video keeps
    // playing on mute and the Stage owns the sound below. Scroll back up
    // and, if the Stage isn't playing and the visitor hasn't chosen off,
    // the sound rejoins the video right where it is.
    var scrolledMute = false;
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        var en = entries[0]; if (!en) return;
        if (!en.isIntersecting) {
          if (!v.muted) { v.muted = true; b.textContent = "🔊 SOUND ON"; scrolledMute = true; }
        } else if (scrolledMute) {
          scrolledMute = false;
          var stageBusy = false;
          try { stageBusy = !!(window.__stageAudible && window.__stageAudible()); } catch (e) {}
          if (!choseOff && !stageBusy && v.muted) { v.muted = false; var p2 = v.play(); if (p2 && p2.catch) p2.catch(function () {}); b.textContent = "🔈 SOUND OFF"; }
        }
      }, { threshold: 0.12 });
      io.observe(v);
    }
    // Coming back to the tab: the video itself resumes (still muted
    // unless its sound was on) — the Stage stays as the visitor left it.
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && v.paused) { var p3 = v.play(); if (p3 && p3.catch) p3.catch(function () {}); }
    });
    // PLAYLIST LIVE jump button (above the video): one tap glides down
    // to the Stage, the video's sound cuts off, and the current song
    // starts if the playlist isn't already playing.
    var pj = document.getElementById("playlistJump");
    if (pj) pj.addEventListener("click", function () {
      scrolledMute = false;
      if (!v.muted) { v.muted = true; b.textContent = "🔊 SOUND ON"; }
      var tgt = document.getElementById("npPanel") || document.getElementById("channelTabs");
      if (tgt) tgt.scrollIntoView({ behavior: "smooth", block: "start" });
      var busy = false;
      try { busy = !!(window.__stageAudible && window.__stageAudible()); } catch (e) {}
      if (!busy) { var pb = document.getElementById("playBtn"); if (pb) pb.click(); }
    });
  })();
  </script>
  <div id="rolloutBar" title="Tap to hear it" style="margin:12px 0 2px;padding:14px 14px 12px;border:1px solid rgba(255,190,60,.65);border-radius:12px;background:linear-gradient(180deg,rgba(14,24,52,.92),rgba(6,10,22,.94));text-align:center;cursor:pointer">
    <div style="font-family:Anton,sans-serif;letter-spacing:2.5px;font-size:15px;color:#ffd98a">⏳ THE TOP 20 ROLLOUT — JANUARY 5 🔊</div>
    <div style="display:flex;justify-content:center;gap:10px;margin:10px 0 8px">
      <div style="min-width:64px;padding:8px 4px;border-radius:10px;background:rgba(255,190,60,.10);border:1px solid rgba(255,190,60,.35)"><div id="cdD" style="font-family:Anton,sans-serif;font-size:30px;color:#fff;line-height:1">--</div><div style="font-size:10px;letter-spacing:2px;color:#ffd98a;margin-top:4px">DAYS</div></div>
      <div style="min-width:64px;padding:8px 4px;border-radius:10px;background:rgba(255,190,60,.10);border:1px solid rgba(255,190,60,.35)"><div id="cdH" style="font-family:Anton,sans-serif;font-size:30px;color:#fff;line-height:1">--</div><div style="font-size:10px;letter-spacing:2px;color:#ffd98a;margin-top:4px">HOURS</div></div>
      <div style="min-width:64px;padding:8px 4px;border-radius:10px;background:rgba(255,190,60,.10);border:1px solid rgba(255,190,60,.35)"><div id="cdM" style="font-family:Anton,sans-serif;font-size:30px;color:#fff;line-height:1">--</div><div style="font-size:10px;letter-spacing:2px;color:#ffd98a;margin-top:4px">MIN</div></div>
      <div style="min-width:64px;padding:8px 4px;border-radius:10px;background:rgba(255,190,60,.10);border:1px solid rgba(255,190,60,.35)"><div id="cdS" style="font-family:Anton,sans-serif;font-size:30px;color:#fff;line-height:1">--</div><div style="font-size:10px;letter-spacing:2px;color:#ffd98a;margin-top:4px">SEC</div></div>
    </div>
    <div style="font-size:13.5px;line-height:1.45;color:#e8eaf0"><b style="color:#fff">Upload your song now</b> and get prepared — the Top 100 bucket fills first, then the Top 20 rollout begins January 5. <a href="/upload" style="color:#ffd98a;font-weight:800;text-decoration:none">Upload your song →</a></div>
  </div>
  <script>
  (function () {
    var target = new Date("2027-01-05T06:00:00Z").getTime(); // Jan 5, 2027, 12:00 AM Central (pushed by Dale Dec 30, 2026: steady getting more people, club seminar tonight, push to the 5th)
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    function tick() {
      var left = target - Date.now();
      var d = document.getElementById("cdD"), h = document.getElementById("cdH"),
          m = document.getElementById("cdM"), s = document.getElementById("cdS");
      if (!d) return;
      if (left <= 0) {
        d.textContent = "00"; h.textContent = "00"; m.textContent = "00"; s.textContent = "00";
        var bar = document.getElementById("rolloutBar");
        if (bar) bar.querySelector("div").textContent = "🔥 THE TOP 20 ROLLOUT IS ON";
        return;
      }
      d.textContent = pad(Math.floor(left / 86400000));
      h.textContent = pad(Math.floor(left / 3600000) % 24);
      m.textContent = pad(Math.floor(left / 60000) % 60);
      s.textContent = pad(Math.floor(left / 1000) % 60);
      setTimeout(tick, 1000);
    }
    // Tap the rollout box and the DJ voice (Take B) reads the line under
    // the clock out loud (owner request, Oct 31). Taps on the Upload link
    // inside the box still navigate — they are left alone.
    var rb = document.getElementById("rolloutBar");
    var rAudio = null;
    if (rb) rb.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest("a")) return;
      if (!rAudio) rAudio = new Audio("/ann/rollout.mp3?v=3");
      try { rAudio.currentTime = 0; } catch (err) {}
      var p = rAudio.play(); if (p && p.catch) p.catch(function () {});
    });
    tick();
  })();
  </script>
  <div style="margin:12px 0 2px;padding:10px 14px;border:1px solid rgba(255,190,60,.55);border-radius:12px;background:linear-gradient(180deg,rgba(255,170,40,.14),rgba(255,170,40,.05));color:#ffd98a;font-size:13.5px;line-height:1.45;text-align:center">🎧 <b style="color:#fff">STAGE SHOWCASE</b> — these covers are on display for show right now. <b style="color:#fff">The Top 20 rollout begins January 5.</b> Artists — get your song uploaded and judged now, and be ready when the real rotation begins.</div>
  ${boothAt("top")}
  <div class="tabs" id="channelTabs">${tabs}</div>
  ${first ? `
  <div class="stagegrid">
  <div class="chrome-frame" id="npPanel"><div class="panel">
    <div class="np-top"><div class="np-bigrank" id="npBigRank">#${first.rank}</div><div><div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Now playing — <span id="npChannel">Main Stage</span></div><div class="np-ranklab">National rank</div></div></div>
    <img class="cover" id="npCover" src="${esc(first.cover)}" alt="cover" style="margin-top:10px">
    <h1 id="npTitle">${esc(first.title)}</h1>
    <div class="sub" id="npArtist">${esc(first.artist)}</div>
    <div class="chips">
      <span class="chip">Craft score <b id="npCraft">${first.craft}</b></span>
      <span class="chip">Only the Top 20 plays — 24/7</span>
    </div>
    <div class="chips" style="margin-top:8px">
      <span class="chip">▶ <b id="npPlays">${fmtNum(first.plays || 0)}</b> plays</span>
      <span class="chip">♥ <b id="npLikes">${fmtNum(first.likes || 0)}</b> likes</span>
      <span class="chip" id="npSharesChip" style="cursor:pointer" title="Share this song">⤴ <b id="npShares">${fmtNum(first.shares || 0)}</b> shares</span>
      <span class="chip" id="npDays">${first.fresh ? "🔥 New entry · Day 1" : "Days charted · " + (first.days || 0)}</span>
      <span class="chip pickchip" id="npPick"${first.pick ? "" : " hidden"}>🎧 DJ's Hot Pick</span>
    </div>
    <button type="button" id="npShareBtn" class="btn" style="margin-top:12px">⤴ Share this song</button>
    <p class="sub" id="npShareMsg" style="margin:6px 0 0"></p>
    <div id="npShareMenu" class="panel" style="display:none;padding:12px;margin-top:8px;text-align:left">
      <p class="sub" style="margin:0 0 10px"><b style="color:#fff">Share this song</b> — pick where it goes:</p>
      <div style="display:grid;gap:8px">
        <a id="npShareFb" data-npdest="facebook" target="_blank" rel="noopener" href="#" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">📘&nbsp; Share to Facebook</a>
        <a id="npShareWa" data-npdest="whatsapp" target="_blank" rel="noopener" href="#" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">💬&nbsp; Share to WhatsApp</a>
        <a id="npShareX" data-npdest="x" target="_blank" rel="noopener" href="#" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">✖️&nbsp; Share to X</a>
        <button type="button" id="npShareCopy" style="display:block;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">🔗&nbsp; Copy the link</button>
        <button type="button" id="npShareNative" style="display:none;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">📲&nbsp; More options — Instagram and more</button>
      </div>
      <p class="note" style="margin:10px 0 0">Instagram sits under "More options" — that opens the share panel built into the phone, where Instagram lives.</p>
    </div>
    <script>
    (function(){
      var btn = document.getElementById('npShareBtn');
      var menu = document.getElementById('npShareMenu');
      var msg = document.getElementById('npShareMsg');
      if (!btn || !menu) return;
      var cur = { id: ${first.id}, title: ${JSON.stringify(first.title)}, artist: ${JSON.stringify(first.artist)}, shares: ${Number(first.shares || 0)} };
      var countedFor = 0;
      function songUrl(){ return location.origin + '/song/' + cur.id + '?s=2'; } // ?s= share-version tail: Facebook caches a page's share card the first time it sees the link — the tail makes it fetch the current card (bump the number when share plumbing changes)
      function words(){ return '"' + cur.title + '" by ' + cur.artist + ' — playing now on the TOP 20 Stage'; }
      function refresh(){
        var u = encodeURIComponent(songUrl());
        document.getElementById('npShareFb').href = 'https://www.facebook.com/sharer/sharer.php?u=' + u;
        document.getElementById('npShareWa').href = 'https://wa.me/?text=' + encodeURIComponent(words() + ' ' + songUrl());
        document.getElementById('npShareX').href = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(words()) + '&url=' + u;
      }
      function count(){
        if (countedFor === cur.id) return; countedFor = cur.id; cur.shares++;
        var el = document.getElementById('npShares'); if (el) el.textContent = cur.shares.toLocaleString('en-US');
        try { fetch('/song/' + cur.id + '/engage', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'type=share', keepalive: true }); } catch (e) {}
      }
      window.__npShareSet = function(t){ cur = { id: t.id, title: t.title, artist: t.artist, shares: t.shares || 0 }; refresh(); };
      function toggle(){
        var open = menu.style.display !== 'none';
        menu.style.display = open ? 'none' : 'block';
      }
      btn.addEventListener('click', toggle);
      var chip = document.getElementById('npSharesChip');
      if (chip) chip.addEventListener('click', toggle);
      var dests = menu.querySelectorAll('[data-npdest]');
      for (var i = 0; i < dests.length; i++) dests[i].addEventListener('click', function(){ count(); msg.textContent = 'Opening your pick — thanks for spreading the word.'; });
      function fallbackCopy(done){
        var ta = document.createElement('textarea');
        ta.value = songUrl(); ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta); done();
      }
      var copyBtn = document.getElementById('npShareCopy');
      if (copyBtn) copyBtn.addEventListener('click', function(){
        var done = function(){ count(); msg.textContent = 'Link copied — paste it anywhere you like.'; };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(songUrl()).then(done, function(){ fallbackCopy(done); });
        else fallbackCopy(done);
      });
      var nativeBtn = document.getElementById('npShareNative');
      if (nativeBtn && navigator.share) {
        nativeBtn.style.display = 'block';
        nativeBtn.addEventListener('click', function(){
          navigator.share({ title: document.title, text: words(), url: songUrl() }).then(function(){ count(); msg.textContent = 'Shared — thanks for spreading the word.'; }, function(){});
        });
      }
      refresh();
    })();
    </script>
  </div></div>
  <div class="panel" style="border:1px solid rgba(120,180,255,.45)">
    <details>
      <summary style="cursor:pointer;font-size:1.25em;font-weight:700;color:#bfe0ff">📰 Music News ▾</summary>
      <p class="sub" style="margin-top:8px">What's going on in music and entertainment — hip hop and R&amp;B first — right here, no need to leave.</p>
      <div id="musicNewsBox" style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:10px"><p class="sub">Loading the latest…</p></div>
    </details>
  </div>
  <script>
  (function(){
    var box = document.getElementById('musicNewsBox');
    fetch('/api/music-news').then(function(r){ return r.json(); }).then(function(j){
      if (!j.items || !j.items.length) { box.innerHTML = '<p class="sub">No headlines right now — check back soon.</p>'; return; }
      box.innerHTML = j.items.map(function(it){
        var d = it.date ? new Date(it.date).toLocaleDateString(undefined,{month:'short',day:'numeric'}) : '';
        var img = it.image ? '<img src="' + it.image + '" style="width:100%;aspect-ratio:16/10;object-fit:cover;border-radius:8px;display:block" loading="lazy" onerror="this.style.display=\'none\'">' : '<div style="width:100%;aspect-ratio:16/10;border-radius:8px;background:linear-gradient(135deg,#1b2a4a,#3a2f14);display:flex;align-items:center;justify-content:center;font-size:2em">📰</div>';
        return '<a href="' + it.link + '" target="_blank" rel="noopener" style="text-decoration:none;color:inherit;display:block">' + img + '<div style="color:#fff;font-weight:700;margin-top:8px;line-height:1.35">' + it.title + '</div><div class="sub" style="margin-top:3px">' + it.source + (d ? ' · ' + d : '') + '</div></a>';
      }).join('');
    }).catch(function(){ box.innerHTML = '<p class="sub">News is resting — check back soon.</p>'; });
  })();
  </script>
  <div class="panel">
    <h2 style="margin-top:0">In rotation</h2>
    <p class="sub">The Top 20 never sits still — the first 10 ride one spinner, the next 10 ride the other. The song that's playing sticks out big, with its timer running under it. Drag a spinner to look around — it always swings back to the song that's playing.</p>
    <div class="ringsrow"><div class="ringcol">
    <div class="spinlabel" id="spinLabelA">TOP 10</div>
    <div class="ringwrap" id="wrapA">${ttDeck()}<div class="ring" id="ringA"></div><div class="upnext" id="upNextA" hidden></div></div>
    <div class="ringnow" id="ringNowA"></div>
    </div><div class="ringcol" id="ringBBlock">
      <div class="spinlabel" id="spinLabelB">11 – 20</div>
      <div class="ringwrap" id="wrapB">${ttDeck()}<div class="ring" id="ringB"></div><div class="upnext" id="upNextB" hidden></div></div>
      <div class="ringnow" id="ringNowB"></div>
    </div></div>
  </div></div>
  ${boothAt("below")}
  ${plaqueStrip}
  ${dropStrip}
  ${djPicksHtml}
  ${spotlightHtml}
  ${newReleasesHtml}
  <div class="homegrid">
  ${homeNewHtml}
  ${homeChartHtml}
  ${homeRisersHtml}
  ${homeDjHtml}
  </div>
  ${boothAt("lower")}
  ${howStrip}
  <div class="panel ctabar">
    <div class="cta-txt"><b>Your music and your profile will speak for themselves.</b><span>Make your free artist profile, upload a song, and let the 15 judges do the rest.</span></div>
    <a class="btn btn-blue cta-btn" href="/profile">Create Profile</a>
  </div>
  ${stageRules}
  <div id="adBreak" hidden style="margin:12px 0 2px;border:1px solid rgba(255,190,60,.55);border-radius:14px;background:#05070d;padding:10px 12px;text-align:center">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px">
      <span style="color:#ffd98a;font-weight:800;letter-spacing:1.5px;font-size:12px">📣 ADVERTISEMENT</span>
      <span id="adCount" style="color:#bcd;font-size:12px"></span>
    </div>
    <img id="adImg" alt="Advertisement" style="display:none;width:100%;max-height:340px;object-fit:contain;border-radius:10px;background:#000">
    <video id="adVid" playsinline disablepictureinpicture style="display:none;width:100%;max-height:340px;border-radius:10px;background:#000"></video>
    <p class="note" style="margin:8px 0 0">Back to the countdown right after this.</p>
  </div>
  <div class="playerbar"><div class="panel">
    <img id="barThumb" src="${esc(first.cover)}" alt="">
    <div class="meta"><div class="t" id="barTitle">${esc(first.title)}</div><div class="a" id="barArtist">${esc(first.artist)}</div></div>
    <button type="button" class="playbtn" id="playBtn" aria-label="Play or pause">▶</button>
    <button type="button" id="djBtn" aria-label="Toggle the DJ announcement voice" style="flex:0 0 auto;background:rgba(255,190,60,.12);border:1px solid rgba(255,190,60,.45);color:#ffd98a;border-radius:999px;padding:7px 11px;font-size:11.5px;font-weight:800;letter-spacing:.4px;cursor:pointer">🎙️ DJ VOICE ON</button>
    <audio id="stageAudio" preload="none"></audio>

  </div></div>
  <script>
  const PLAYLISTS = ${JSON.stringify(channels.map((c) => c.list)).replace(/</g, "\\u003c")};
  const LABELS = ${JSON.stringify(channels.map((c) => c.label))};
  const ADS_BY_CH = ${JSON.stringify((() => { try { const all = db.prepare("SELECT kind, file_path, link_url, seconds, genre FROM ads WHERE active = 1 AND status = 'live' ORDER BY id").all().map((a) => ({ kind: a.kind, src: a.file_path, link: a.link_url || "", seconds: a.seconds, genre: a.genre || "All" })); return [OVERALL, ...GENRES].map((g) => (g === OVERALL ? all : all.filter((a) => a.genre === "All" || a.genre === g))); } catch (e) { return []; } })())};
  const ANN_KEYS = ${JSON.stringify(Object.keys(ANN))};
  const ANN_V = 38; // v38 dehiss+gate on all narrator clips (Jan 1, 2027, owner ear-stamped sample; hs-sting untouched); v37 re-records + re-ships title-67 + line-67 Rev Grimm "OMG On My God" in announce-data-1/2/3 (Dec 28, v36 push timed out, clips still 404 live); v36 adds title-67 + line-67 Rev Grimm "OMG On My God" in announce-data-1/2/3 (Dec 27); v35 adds title-66 + line-66 SNG "Taste Like (Rain)" in announce-data-1/2/3 (Dec 22); v34 adds title-63 + line-63 Melsincere "So I pray", title-64 + line-64 LUL JAIDA "CLOCK IT" feat. MICKO, title-65 + line-65 LUL JAIDA "COOK UP" feat. MAMA MILLION in announce-data-1/2/3 (Dec 20); v33 re-records + re-ships title-58 + line-58 + title-59 + line-59 + title-61 + line-61 and adds title-62 + line-62 for C-SIDE "BOOTY DO" + "BOOTY DO (clean edit)" and Lil Walldo "Magazine Chic" + "Pull up to the club" in announce-data-1/2/3 (Dec 20, v32 clips still 404 live); v32 re-records + re-ships title-58 + line-58 + title-59 + line-59 for C-SIDE "BOOTY DO" + "BOOTY DO (clean edit)" (v31 never landed live - still 404) and adds title-61 + line-61 for Lil Walldo "Magazine Chic" in announce-data-1/2/3 (Dec 20); v31 adds title-58 + line-58 + title-59 + line-59 for C-SIDE "BOOTY DO" + "BOOTY DO (clean edit)" in announce-data-1/2/3 (Dec 19); v30 re-records + re-ships title-57 + line-57 for Memphis Mō "The Ghetto/ I'm From The Ghetto" in announce-data-1/2/3 (Dec 19, live still ANN_V 26, title-57 404); v29 re-ships title-57 + line-57 for Memphis Mō "The Ghetto/ I'm From The Ghetto" in announce-data-1/2/3 (Dec 19, v28 title-57 still 404 live, line-57 stale take); v28 re-records + re-ships title-57 + line-57 for Memphis Mō "The Ghetto/ I'm From The Ghetto" in announce-data-1/2/3 (Dec 19, v27 title-57 still 404 live); v27 adds title-57 + line-57 for Memphis Mō "The Ghetto/ I'm From The Ghetto" in announce-data-1/2 (Dec 18); v26 re-records + re-ships title-56 + line-56 for Rev Grimm "Crazy 4 God" in announce-data-1/2/3 (Dec 18, v25 clips still 404 live); v25 adds title-56 + line-56 for Rev Grimm "Crazy 4 God" in announce-data-1/2/3 (Dec 18); v24 re-records + re-ships title-55 + line-55 for BUGSY LA (featuring Ray) "Nothing But Us" in announce-data-1/2/3 (Dec 17, v23 clips still 404 live); v23 adds title-55 + line-55 for BUGSY LA (featuring Ray) "Nothing But Us" (Dec 16); v22 re-records title-54 + line-54 for Da Shephard "So triple d" and ships them in announce-data-3 as well as data-1/data-2 (Dec 16, v21 title-54 still 404 live); v21 re-records title-54 + line-54 for Da Shephard "So triple d" and carries them in announce-data-3 (Dec 16, v20 never landed live - title-54 still 404); v20 re-records title-54 + line-54 for Da Shephard "So triple d" and carries title-53/title-54/line-54 in announce-data-3 (Dec 16, data-2 pushes never landed live - title-53/54 still 404); v19 re-ships title-54 + line-54 for Da Shephard "So triple d" (Dec 16, v18 never landed live - title-54/line-54 still 404); v18 adds title-53 + line-53 + title-54 + line-54 for Da Shephard "So triple d" (Dec 16); v17 re-ships title-52 + line-52 for Earnest Williams "Boots On" (Nov 9, v16 push never landed title-52 live — still 404); v16 re-ships title-52 + line-52 for Earnest Williams "Boots On" (Nov 9, v15 push never landed live — title-52 still 404); v15 re-ships title-52 + line-52 for Earnest Williams "Boots On" (Nov 9, v14 commit landed line-52 only — title-52 + server.js never reached the repo); v14 adds title-52 + line-52 for Earnest Williams "Boots On" (Nov 9); announcement voice generation (Take B radio voice; v13 re-ships title-51 + line-51 for New Nobility "Be Cool" (Nov 4, prior v12 never landed live); v12 re-ships title-51 + line-51 for New Nobility "Be Cool" (Nov 4, prior v11 never landed live); v11 adds title-51 + line-51 for New Nobility "Be Cool" (Nov 4); v10 re-ships title-50 + line-50 for Lady Rackz "Breathe" (Nov 3, prior v9 push never landed); v9 adds title-50 + line-50 for Lady Rackz "Breathe" (Nov 3); v8 adds title-49 + line-49 for SNG (owner, Nov 3); v7 re-records line-48 as "T Marvin"
  let ch = 0, idx = 0, lastCounted = "";
  let previewOn = false; // a Top Risers preview is playing outside the rotation
  const audio = document.getElementById('stageAudio');
  const $ = (id) => document.getElementById(id);
  // Radio DJ voice (owner request): before a song plays on the Stage, the
  // voice announces its number spot, title, artist and days charted.
  let loadSeq = 0;
  let djOn = true;
  try { djOn = localStorage.getItem('djVoice') !== '0'; } catch (e) {}
  function djLabel(){ const b = $('djBtn'); if (b) b.textContent = djOn ? '🎙️ DJ VOICE ON' : '🎙️ DJ VOICE OFF'; }
  // Stage ad slots (owner feature): after every 5 songs in the rotation,
  // one active ad plays (image for its seconds, video to its end — hard
  // capped at 30s). When the ad finishes, the rotation resumes with the
  // next song and its on-screen countdown keeps running as normal.
  const AD_EVERY = 5;
  let songsSinceAd = 0, adIdx = 0, adBusy = false, adSeq = 0, adCleanup = null;
  function stopAdVisual(){
    const box = $('adBreak'), vid = $('adVid'), img = $('adImg');
    if (vid) { try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (e) {} vid.style.display = 'none'; }
    if (img) { img.removeAttribute('src'); img.style.display = 'none'; }
    if (box) box.hidden = true;
  }
  function playAd(done){
    const pool = (typeof ADS_BY_CH !== 'undefined' && ADS_BY_CH[ch]) || [];
    if (!pool.length) { done(); return; }
    const ad = pool[adIdx % pool.length]; adIdx++;
    const my = ++adSeq;
    adBusy = true;
    const box = $('adBreak'), img = $('adImg'), vid = $('adVid'), cnt = $('adCount');
    box.hidden = false;
    let finished = false, timer = null, hard = null;
    const finish = () => {
      if (finished) return; finished = true;
      if (timer) clearInterval(timer);
      if (hard) clearTimeout(hard);
      stopAdVisual();
      adBusy = false; adCleanup = null;
      if (my === adSeq) done();
    };
    adCleanup = () => { if (timer) clearInterval(timer); if (hard) clearTimeout(hard); finished = true; stopAdVisual(); adBusy = false; adCleanup = null; };
    box.onclick = () => { if (ad.link) window.open(ad.link, '_blank', 'noopener'); };
    if (ad.kind === 'video') {
      img.style.display = 'none'; vid.style.display = 'block';
      vid.src = ad.src; vid.muted = false;
      cnt.textContent = 'Ad · video';
      vid.ontimeupdate = () => {
        const d = vid.duration || 0, c = vid.currentTime || 0;
        if (c >= 30) { finish(); return; }
        if (d > 0) cnt.textContent = 'Ad · ' + Math.max(0, Math.ceil(Math.min(d, 30) - c)) + 's left';
      };
      vid.onended = finish; vid.onerror = finish;
      vid.play().then(() => {}).catch(() => { vid.muted = true; vid.play().catch(() => finish()); });
      hard = setTimeout(finish, 32000);
    } else {
      vid.style.display = 'none'; img.style.display = 'block';
      img.src = ad.src;
      let remain = Math.max(3, Math.min(30, ad.seconds || 8));
      cnt.textContent = 'Ad · ' + remain + 's left';
      timer = setInterval(() => { remain -= 1; if (remain <= 0) { finish(); return; } cnt.textContent = 'Ad · ' + remain + 's left'; }, 1000);
      hard = setTimeout(finish, (remain + 1) * 1000);
    }
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  // Recorded DJ announcements (the owner's chosen voice — the ONE
  // narrator of Top 20): Top 20 = rank clip + "title by artist" clip +
  // days clip + the "Hot Top 20 — non-stop!" closer; the bucket =
  // number clip + "artist — title" line + "Non-stop and climbing!",
  // played in order before the song ON THE STAGE PLAYER ITSELF.
  // (A separate DJ audio element got blocked by phone autoplay rules at
  // automatic song changes — the tap that starts it is long past — which
  // left the DJ silent; the player element the listener started with a
  // tap stays allowed.) If any clip is missing, the song simply plays
  // with no call — never a different voice (owner, Nov 1, 2026).
  let djChain = 0, announcing = false, annStep = null;
  function djStop(){ djChain++; announcing = false; annStep = null; try { audio.ontimeupdate = null; audio.volume = 1; } catch (e) {} }
  function djAnnounce(t, done, bucket){
    if (!djOn || !t) { done(); return; }
    const daysKey = t.fresh ? 'days-fresh' : (t.days === 1 ? 'days-one' : (t.days >= 2 && t.days <= 100 ? 'days-' + t.days : null));
    // The bucket call is the owner's one clean line (Nov 1, 2026):
    // "Number 47 — Mike millzz — Get low — non-stop and climbing!"
    // No days line, no "brand new entry". The Top 20 call keeps its
    // full Stage format with the days line.
    // EVERY ranked song gets its call (owner, Nov 2, 2026): if the days
    // line can't be formed (a genre-channel song whose days read 0, or a
    // run past the recorded days clips), the call goes out WITHOUT the
    // days line — it never goes silent over a missing middle clip.
    let keys = bucket
      ? ['climb-' + t.rank, 'line-' + t.id, 'climb-closer']
      : (daysKey
        ? ['rank-' + t.rank, 'title-' + t.id, daysKey, 'closer']
        : ['rank-' + t.rank, 'title-' + t.id, 'closer']);
    // A missing artist/title middle clip (deleted or not yet recorded)
    // drops out of the call — the number and the ending always play.
    keys = keys.filter((k) => (k.indexOf('title-') !== 0 && k.indexOf('line-') !== 0) || ANN_KEYS.indexOf(k) !== -1);
    // ONE narrator, always (owner, Nov 1, 2026): the recorded voice or
    // no call at all. A phone robot voice once read a fresh song's name
    // and the song cut in over it — that fallback is gone for good.
    if (keys.some((k) => !k || ANN_KEYS.indexOf(k) === -1)) { done(); return; }
    const my = ++djChain;
    let i = 0, fired = false;
    const hard = setTimeout(() => { if (my === djChain) finish(); }, 12000);
    function finish(){
      if (fired) return; fired = true;
      clearTimeout(hard);
      if (my === djChain) { announcing = false; annStep = null; audio.onerror = null; audio.ontimeupdate = null; audio.volume = t.demo ? 0.3 : 1; audio.src = t.audio; } // demo hum tracks play turned DOWN (owner, Nov 2, 2026); the DJ call always stays full volume
      setTimeout(done, 450); // the narrator fully ends — a beat of quiet — then the song (owner, Nov 1)
    }
    const step = () => {
      if (fired || my !== djChain) return;
      if (i >= keys.length) { finish(); return; }
      audio.ontimeupdate = null; audio.volume = 1;
      audio.src = '/ann/' + keys[i] + '.mp3?v=' + ANN_V; i++;
      const served = i;
      if (i === keys.length) { // last clip: fade its tail out so the call ends clean, never clipped by the song
        audio.ontimeupdate = () => {
          const d = audio.duration || 0, c = audio.currentTime || 0;
          if (d > 0 && d - c < 0.35) audio.volume = Math.max(0, (d - c) / 0.35);
        };
      }
      const p = audio.play(); if (p && p.catch) p.catch(() => { if (i === served) finish(); }); // a stale rejection from a skipped clip must not kill the rest of the call
    };
    announcing = true;
    annStep = step;
    audio.onerror = () => { if (announcing && my === djChain) step(); }; // a clip that fails to play is SKIPPED — one bad clip can never kill a song's call (owner, Nov 2, 2026)
    step();
  }
  // The welcome video's SOUND ON button calls this: stop the Stage dead
  // (pending announcements invalidated) so the two never play at once.
  window.__stopStage = function(){ loadSeq++; djStop(); try { audio.pause(); } catch (e) {} };
  window.__stageAudible = function(){ return !audio.paused; };
  const rings = [
    { el: 'ringA', now: 'ringNowA', from: 0, to: 10, front: 0, dir: 1, hover: false, ang: 0, mode: 'spin', hold: false, dragging: false, resumeT: null },
    { el: 'ringB', now: 'ringNowB', from: 10, to: 20, front: 0, dir: -1, hover: false, ang: 0, mode: 'spin', hold: false, dragging: false, resumeT: null },
  ];
  let ringTimer = null;
  function ringList(r){ return PLAYLISTS[ch].slice(r.from, Math.min(r.to, PLAYLISTS[ch].length)); }
  function ringRadius(n){ return Math.round(50 / Math.tan(Math.PI / n)) + 8; }
  function buildRing(r){
    const list = ringList(r);
    const ring = $(r.el);
    if (r.el === 'ringB') $('ringBBlock').style.display = list.length ? '' : 'none';
    if (!list.length){ ring.innerHTML = ''; return; }
    if (r.front >= list.length) r.front = 0;
    const R = ringRadius(list.length), step = 360 / list.length;
    ring.innerHTML = list.map((t, i) =>
      '<div class="cell" data-gi="' + (r.from + i) + '" style="transform:rotateY(' + (i * step) + 'deg) translateZ(' + R + 'px)">' +
      '<div class="cellin"><img src="' + t.cover + '" alt="" draggable="false">' +
      '<div class="ct">#' + t.rank + ' ' + t.title + (t.pick ? ' 🎧' : '') + '</div><div class="ca">' + t.artist + '</div></div></div>').join('');
    ring.querySelectorAll('.cell').forEach((el, i) => {
      el.dataset.a = String(i * step);
      el.dataset.r = String(R);
      el.addEventListener('click', (e) => {
        if (dragMoved) { dragMoved = false; return; }
        lastInteract = Date.now();
        const t = PLAYLISTS[ch][parseInt(el.dataset.gi, 10)];
        if (!t) return;
        const touchy = (e.pointerType === 'touch') || window.matchMedia('(hover: none)').matches;
        if (touchy && !el.classList.contains('pop')) {
          ring.querySelectorAll('.cell').forEach((x) => x.classList.remove('pop'));
          el.classList.add('pop');
          r.hold = true; clearTimeout(r.resumeT); snapTo(r, i);
          r.resumeT = setTimeout(() => { el.classList.remove('pop'); r.hold = false; settle(r, 0); }, 2800);
          return;
        }
        location.href = '/song/' + t.id;
      });
      el.addEventListener('mouseenter', () => { r.hold = true; r.hover = true; clearTimeout(r.resumeT); lastInteract = Date.now(); snapTo(r, i); });
      el.addEventListener('mouseleave', () => { r.hold = false; r.hover = false; el.classList.remove('pop'); settle(r, 900); });
    });
    ring.classList.add('live');
    r.ang = -r.front * step;
    r.mode = 'spin';
    setRing(r);
    face(r, r.front);
    settle(r, 0);
  }
  function setRing(r){
    const list = ringList(r); if (!list.length) return;
    const R = ringRadius(list.length);
    $(r.el).style.transform = 'translateZ(' + (-R) + 'px) rotateY(' + r.ang + 'deg)';
  }
  function frontFromAng(r){
    const list = ringList(r); if (!list.length) return 0;
    const step = 360 / list.length;
    return ((Math.round(-r.ang / step) % list.length) + list.length) % list.length;
  }
  function isPlayingRing(r){
    const list = ringList(r); const local = idx - r.from;
    return !!(list.length && local >= 0 && local < list.length);
  }
  function face(r, front){
    const list = ringList(r); if (!list.length) return;
    r.front = front;
    $(r.el).querySelectorAll('.cell').forEach((el, i) => {
      el.classList.toggle('front', i === front);
      const d = Math.min(Math.abs(i - front), list.length - Math.abs(i - front));
      el.style.opacity = d === 0 ? '1' : d === 1 ? '.88' : d === 2 ? '.62' : '.4';
    });
    const t = list[front];
    if (t && !isPlayingRing(r)) $(r.now).innerHTML = 'Up front: <b>#' + t.rank + ' — ' + t.title + '</b> · ' + t.artist + ' · Craft ' + t.craft;
  }
  function spinRing(r){ setRing(r); face(r, frontFromAng(r)); }
  function snapTo(r, index){
    const list = ringList(r); if (!list.length) return;
    const step = 360 / list.length;
    const base = -index * step;
    r.ang = base + 360 * Math.round((r.ang - base) / 360);
    r.mode = 'snap';
    $(r.el).classList.remove('live');
    setRing(r); face(r, index);
  }
  function settle(r, delay){
    clearTimeout(r.resumeT);
    r.resumeT = setTimeout(() => {
      if (r.hold || r.dragging) return;
      if (isPlayingRing(r)) snapTo(r, idx - r.from);
      else { $(r.el).classList.add('live'); r.mode = 'spin'; }
    }, delay == null ? 900 : delay);
  }
  let lastTs = 0, faceClock = 0;
  function spinLoop(ts){
    requestAnimationFrame(spinLoop);
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.05, (ts - lastTs) / 1000); lastTs = ts;
    faceClock += dt;
    const doFace = faceClock > 0.18;
    if (doFace) faceClock = 0;
    rings.forEach((r) => {
      if (isPlayingRing(r)) { if (r.mode === 'spin' && !r.hold && !r.dragging) snapTo(r, idx - r.from); return; }
      if (r.mode !== 'spin' || r.hold || r.dragging) return;
      if (ringList(r).length < 2) return;
      r.ang += r.dir * 6.5 * dt;
      setRing(r);
      if (doFace) face(r, frontFromAng(r));
    });
  }
  requestAnimationFrame(spinLoop);
  function renderRings(){ rings.forEach(buildRing); }
  function syncRings(){
    rings.forEach((r) => {
      const list = ringList(r);
      const local = idx - r.from;
      const has = !!(list.length && local >= 0 && local < list.length);
      const wrap = $(r.el === 'ringA' ? 'wrapA' : 'wrapB');
      const label = $(r.el === 'ringA' ? 'spinLabelA' : 'spinLabelB');
      wrap.classList.toggle('lit', has);
      wrap.classList.toggle('dim', !has);
      label.classList.toggle('lit', has);
      $(r.el).querySelectorAll('.cell').forEach((el, i) => {
        const on = has && i === local;
        el.classList.toggle('playing', on);
        const a = parseInt(el.dataset.a, 10);
        const rr = parseInt(el.dataset.r, 10) + (on ? 40 : 0);
        el.style.transform = 'rotateY(' + a + 'deg) translateZ(' + rr + 'px)';
      });
      settle(r, 0);
    });
  }
  let lastInteract = 0, dragMoved = false, tickN = 0;
  function fmtN(n){ return (n || 0).toLocaleString('en-US'); }
  function fmtT(s){ if (!isFinite(s) || s < 0) s = 0; s = Math.floor(s); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
  function tick(){
    tickN++;
    let anc = null;
    rings.forEach((r) => {
      const list = ringList(r);
      const local = idx - r.from;
      if (list.length && local >= 0 && local < list.length) anc = { r, list, local };
    });
    if (previewOn) { const ua = $('upNextA'), ub = $('upNextB'); if (ua) ua.hidden = true; if (ub) ub.hidden = true; anc = null; }
    if (anc) {
      const t = anc.list[anc.local];
      if (announcing) {
        $(anc.r.now).innerHTML = '🎙️ <b>DJ announcing:</b> #' + t.rank + ' — ' + t.title + ' · ' + t.artist;
        const ua2 = $('upNextA'), ub2 = $('upNextB'); if (ua2) ua2.hidden = true; if (ub2) ub2.hidden = true;
        return;
      }
      const dur = audio.duration || 0, cur = audio.currentTime || 0;
      const pct = dur ? Math.min(100, Math.round(cur / dur * 100)) : 0;
      $(anc.r.now).innerHTML = (audio.paused ? 'Loaded: ' : '&#9654; Playing: ') + '<b>#' + t.rank + ' — ' + t.title + '</b> · ' + t.artist +
        '<br>' + fmtT(cur) + ' / ' + fmtT(dur) + '<span class="prog"><i style="width:' + pct + '%"></i></span>';
      const all = PLAYLISTS[ch];
      const nx = all.length > 1 ? all[(idx + 1) % all.length] : null;
      const upEl = $(anc.r.el === 'ringA' ? 'upNextA' : 'upNextB');
      const win = dur ? Math.min(25, dur * 0.45) : 0;
      if (nx && !audio.paused && dur > 0 && (dur - cur) <= win) {
        upEl.innerHTML = '<span>UP NEXT</span><img src="' + nx.cover + '" alt=""><span>#' + nx.rank + ' ' + nx.title + '</span><span class="arr">&#10132;</span>';
        upEl.hidden = false;
      } else upEl.hidden = true;
      const other = $(anc.r.el === 'ringA' ? 'upNextB' : 'upNextA');
      if (other) other.hidden = true;
    }
  }
  function startShowcase(){ stopShowcase(); ringTimer = setInterval(tick, 1000); }
  function stopShowcase(){ if (ringTimer) { clearInterval(ringTimer); ringTimer = null; } }
  function load(i, autoplay){
    const t = PLAYLISTS[ch][i]; if (!t) return;
    if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch (e) {} }
    djStop();
    if (adBusy) { adSeq++; if (adCleanup) adCleanup(); }
    previewOn = false;
    idx = i;
    audio.src = t.audio;
    audio.volume = t.demo ? 0.3 : 1;
    $('npCover').src = t.cover; $('npTitle').textContent = t.title;
    $('npArtist').textContent = t.artist; $('npBigRank').textContent = '#' + t.rank;
    $('npCraft').textContent = t.craft; $('npChannel').textContent = LABELS[ch];
    $('npPlays').textContent = fmtN(t.plays); $('npLikes').textContent = fmtN(t.likes); $('npShares').textContent = fmtN(t.shares); if (window.__npShareSet) window.__npShareSet(t);
    $('npDays').textContent = t.fresh ? '🔥 New entry · Day 1' : 'Days charted · ' + (t.days || 0);
    $('npPick').hidden = !t.pick;
    $('barThumb').src = t.cover; $('barTitle').textContent = t.title; $('barArtist').textContent = t.artist;
    syncRings();
    if (autoplay) { if (window.__muteHero) window.__muteHero(); const seq = ++loadSeq; djAnnounce(t, () => { if (seq === loadSeq) audio.play().catch(() => {}); }); }
  }
  document.querySelectorAll('#channelTabs button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#channelTabs button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      ch = parseInt(b.dataset.ch, 10);
      rings.forEach((r) => { r.front = 0; });
      $('spinLabelA').textContent = ch === 0 ? 'TOP 10' : LABELS[ch].toUpperCase();
      renderRings();
      load(0, false);
    });
  });
  let userPausedStage = false; // the visitor's own pause is never overridden (radio autostart below)
  $('playBtn').addEventListener('click', () => {
    if (window.__muteHero) window.__muteHero();
    if (!audio.paused) { audio.pause(); userPausedStage = true; return; }
    userPausedStage = false;
    if (!previewOn && audio.currentTime === 0 && audio.src) {
      const t = PLAYLISTS[ch][idx];
      if (t) { const seq = ++loadSeq; djAnnounce(t, () => { if (seq === loadSeq) audio.play().catch(() => {}); }); return; }
    }
    audio.play().catch(() => {});
  });
  $('djBtn').addEventListener('click', () => {
    djOn = !djOn;
    try { localStorage.setItem('djVoice', djOn ? '1' : '0'); } catch (e) {}
    if (!djOn && 'speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch (e) {} }
    djLabel();
  });
  djLabel();
  // Radio dial (owner, Oct 31): the moment the Stage — the now-playing
  // panel and the spindles — scrolls into view, the current song comes
  // ON by itself, DJ announcement first, exactly like turning a radio
  // dial. Phones allow sound only after the visitor's first touch, and
  // scrolling is a touch, so the dial arms on the first touch anywhere.
  // A visitor who pressed pause themselves is never overridden.
  let stageArmed = false, stageInView = false;
  function tryRadioStart(){
    if (!stageArmed || !stageInView || userPausedStage) return;
    if (document.hidden) return;
    if (!audio.paused || announcing || adBusy || previewOn) return;
    $('playBtn').click();
  }
  ['pointerdown', 'touchstart', 'keydown'].forEach((ev) => document.addEventListener(ev, function () {
    stageArmed = true; tryRadioStart();
  }, { capture: true, passive: true }));
  if ('IntersectionObserver' in window) {
    const rio = new IntersectionObserver((entries) => {
      stageInView = !!(entries[0] && entries[0].isIntersecting);
      if (stageInView) tryRadioStart();
    }, { threshold: 0.25 });
    const sg = document.querySelector('.stagegrid');
    if (sg) rio.observe(sg);
  }
  audio.addEventListener('play', () => {
    $('playBtn').textContent = '❚❚';
    if (!announcing && audio.currentSrc !== lastCounted) {
      lastCounted = audio.currentSrc;
      const t = PLAYLISTS[ch][idx];
      if (t) fetch('/api/play/' + t.id, { method: 'POST' }).catch(() => {});
    }
  });
  audio.addEventListener('pause', () => { $('playBtn').textContent = '▶'; });
  audio.addEventListener('ended', () => {
    if (announcing && annStep) { annStep(); return; }
    if (previewOn) { previewOn = false; return; }
    if (adBusy) return;
    const next = (idx + 1) % PLAYLISTS[ch].length;
    songsSinceAd++;
    if (((typeof ADS_BY_CH !== 'undefined' && ADS_BY_CH[ch]) || []).length && songsSinceAd >= AD_EVERY) { songsSinceAd = 0; playAd(() => load(next, true)); }
    else load(next, true);
  });
  // Drag or scroll a spinner by hand — the playing ring always swings back
  // to the song that's playing; the other ring goes back to spinning.
  rings.forEach((r) => {
    const wrap = $(r.el === 'ringA' ? 'wrapA' : 'wrapB');
    const ringEl = $(r.el);
    let startX = 0, startAng = 0;
    wrap.addEventListener('dragstart', (e) => e.preventDefault());
    wrap.addEventListener('pointerdown', (e) => {
      if (ringList(r).length < 2) return;
      r.dragging = true; dragMoved = false; startX = e.clientX; startAng = r.ang;
      clearTimeout(r.resumeT);
      ringEl.classList.add('live'); r.mode = 'hold';
      lastInteract = Date.now();
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!r.dragging) return;
      const list = ringList(r); if (!list.length) return;
      const step = 360 / list.length;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 8 && !dragMoved) { dragMoved = true; try { wrap.setPointerCapture(e.pointerId); } catch (err) {} }
      if (!dragMoved) return;
      r.ang = startAng + dx * (step / 44);
      setRing(r);
      lastInteract = Date.now();
    });
    const endDrag = () => {
      if (!r.dragging) return;
      r.dragging = false;
      ringEl.classList.remove('live');
      snapTo(r, frontFromAng(r));
      settle(r, 1400);
      lastInteract = Date.now();
      setTimeout(() => { dragMoved = false; }, 60);
    };
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('wheel', (e) => {
      const list = ringList(r); if (list.length < 2) return;
      e.preventDefault();
      clearTimeout(r.resumeT);
      const f = frontFromAng(r);
      snapTo(r, (((f + (e.deltaY > 0 ? 1 : -1)) % list.length) + list.length) % list.length);
      settle(r, 1400);
      lastInteract = Date.now();
    }, { passive: false });
  });
  // Two-click rows (owner request): the FIRST click on a home Top 20 chart
  // row or a Top Risers row lifts it up big in place — like the #1 hero —
  // and plays it. The SECOND click on the same row opens the song page.
  function collapseRows(except){
    document.querySelectorAll('.rowlink.expanded').forEach((x) => { if (x !== except) x.classList.remove('expanded'); });
  }
  document.querySelectorAll('#homeChart .rowlink, #homeMore .rowlink').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.artistlink')) return;
      if (row.classList.contains('expanded')) return; // second click — open the song page
      e.preventDefault();
      collapseRows(row);
      row.classList.add('expanded');
      const rank = parseInt(row.dataset.rank, 10);
      if (rank >= 1 && rank <= 20) {
        if (ch !== 0) document.querySelector('#channelTabs button[data-ch="0"]').click();
        load(rank - 1, true);
      }
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  });
  document.querySelectorAll('.riserspanel .rowlink').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.artistlink')) return;
      if (row.classList.contains('expanded')) return; // second click — open the song page
      e.preventDefault();
      collapseRows(row);
      row.classList.add('expanded');
      previewOn = true;
      djStop();
      if (window.__muteHero) window.__muteHero();
      audio.src = row.dataset.audio;
      audio.volume = row.dataset.demo === '1' ? 0.3 : 1;
      $('barThumb').src = row.dataset.cover;
      $('barTitle').textContent = row.dataset.title;
      $('barArtist').textContent = row.dataset.artist;
      // Risers live in the bucket (ranks 21-50): the narrator blesses the
      // preview with the climbing announcement before the song plays.
      const bt = { id: parseInt(row.dataset.id, 10), rank: parseInt(row.dataset.rank, 10), title: row.dataset.title, artist: row.dataset.artist, audio: row.dataset.audio, demo: row.dataset.demo === '1' ? 1 : 0, days: parseInt(row.dataset.days || '0', 10), fresh: row.dataset.fresh === '1' };
      const seq = ++loadSeq;
      djAnnounce(bt, () => { if (seq === loadSeq && previewOn) audio.play().catch(() => {}); }, true);
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  });
  renderRings(); load(0, false); startShowcase();
  </script>` : `<div class="panel"><h2>No songs yet</h2><p class="sub">Run the seed or upload the first song.</p></div>`}`;
  res.send(layout("The Stage", "stage", body, {
    home: true,
    meta: first ? {
      title: "TOP 20 — The Stage",
      description: `Now playing the National Overall Top 20. #1 today: "${first.title}" by ${first.artist}. The rotation plays the Top 20 in order, 1 through 20, 24 hours a day.`,
      image: absUrl(req, "/fb-poster.jpg"),
      imageW: 960,
      imageH: 540,
      type: "video.other",
      video: absUrl(req, "/hero.mp4"),
      videoW: 960,
      videoH: 540,
    } : {},
  }));
});

app.post("/api/play/:id", (req, res) => {
  db.prepare(
    `INSERT INTO engagements (song_id, type, count) VALUES (?, 'play', 1)
     ON CONFLICT(song_id, type) DO UPDATE SET count = count + 1`
  ).run(req.params.id);
  res.json({ ok: true });
});

/* --------------------------------- Charts --------------------------------- */

app.get("/charts", (req, res) => {
  const date = latestChartDate(db);
  const prevDate = date ? previousChartDate(db, date) : null;
  const CHART_GENRES = [...GENRES, OVERALL];
  const level = ["local", "regional", "national"].includes(req.query.level) ? req.query.level : "national";
  const genre = CHART_GENRES.includes(req.query.genre) ? req.query.genre : OVERALL;

  let regionKey = "ALL";
  let regionKeys = [];
  if (date && level !== "national") {
    regionKeys = db.prepare(
      "SELECT DISTINCT region_key FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? ORDER BY region_key"
    ).all(date, level, genre).map((r) => r.region_key);
    const fallback = level === "local" ? "Dallas, TX" : "South";
    regionKey = regionKeys.includes(req.query.region_key) ? req.query.region_key
      : regionKeys.includes(fallback) ? fallback : regionKeys[0];
  }

  const tier = [5, 10, 20].includes(Number(req.query.tier)) ? Number(req.query.tier) : 20;
  const entries = regionKey ? chartEntriesFor(date, level, genre, regionKey, 100) : [];
  const ctx = chartContext(date, level, genre, regionKey);
  const prevMap = prevRankMap(ctx, level, genre, regionKey);
  const chartNewHtml = newEntriesSection("chartNe", newEntryRows(date, level, genre, regionKey, ctx));
  const chartRisersHtml = regionKey ? risersHtml(topRisers(date, level, genre, regionKey)) : "";

  const qs = (over) => {
    const p = new URLSearchParams({ level, genre, tier: String(tier), ...over });
    if (level !== "national" && regionKey) p.set("region_key", regionKey);
    return `/charts?${p.toString()}`;
  };
  const levelTabs = ["local", "regional", "national"].map((l) =>
    `<a href="${qs({ level: l })}" class="${l === level ? "active" : ""}">${cap(l)}</a>`).join("");
  const genrePills = CHART_GENRES.map((g) =>
    `<a href="${qs({ genre: g })}" class="${g === genre ? "active" : ""}">${esc(g)}</a>`).join("");
  const tierTabs = [5, 10, 20].map((t) =>
    `<a href="${qs({ tier: String(t) })}" class="${t === tier ? "active" : ""}">Top ${t}</a>`).join("");
  const regionForm = level !== "national" && regionKeys.length ? `
    <form method="get" action="/charts" style="display:flex;gap:8px;margin-top:10px">
      <input type="hidden" name="level" value="${level}">
      <input type="hidden" name="genre" value="${esc(genre)}">
      <input type="hidden" name="tier" value="${tier}">
      <select name="region_key" style="margin:0;flex:1">${regionKeys.map((k) =>
        `<option value="${esc(k)}" ${k === regionKey ? "selected" : ""}>${esc(k)}</option>`).join("")}</select>
      <button class="btn" type="submit" style="min-height:46px">Go</button>
    </form>` : "";

  const topHtml = entries.slice(0, tier).map((e, i) =>
    i === 0 ? heroRow(e, ctx, prevMap) : billboardRow(e, ctx, prevMap)).join("");

  // Two-click rows on the charts too (owner request): first click lifts the
  // row and PLAYS the song in this page's player bar (the chart the visitor
  // is looking at becomes the queue); second click opens the song page.
  const audioMap = {};
  if (entries.length) {
    const ids = entries.map((e) => e.song_id).join(",");
    for (const r of db.prepare(`SELECT id, audio_path FROM songs WHERE id IN (${ids})`).all()) audioMap[r.id] = r.audio_path;
  }
  const chartQ = entries.map((e) => {
    const base = { id: e.song_id, title: e.title, artist: e.artist, cover: e.cover_path, audio: audioMap[e.song_id] || "", rank: e.rank, days: 0, fresh: false, demo: (audioMap[e.song_id] || "").replace(/^\//, "").startsWith("audio/") ? 1 : 0 };
    if (e.rank >= 21 && e.rank <= 100) {
      const dc = daysOnChart(e.song_id, level, genre, regionKey, 100, date);
      base.days = dc.days; base.fresh = dc.fresh;
    }
    return base;
  });
  const chartPlayer = entries.length ? `
  <div class="playerbar"><div class="panel">
    <img id="cBarThumb" src="${esc(entries[0].cover_path)}" alt="">
    <div class="meta"><div class="t" id="cBarTitle">${esc(entries[0].title)}</div><div class="a" id="cBarArtist">${esc(entries[0].artist)}</div></div>
    <button type="button" class="playbtn" id="cPlayBtn" aria-label="Play or pause">▶</button>
    <audio id="cAudio" preload="none"></audio>
  </div></div>
  <script>
  (function(){
    var Q = ${JSON.stringify(chartQ).replace(/</g, "\\u003c")};
    var ANN_KEYS = ${JSON.stringify(Object.keys(ANN))};
    var ANN_V = 38;
    var byId = {}; Q.forEach(function(s, i){ byId[s.id] = i; });
    var audio = document.getElementById('cAudio');
    var btn = document.getElementById('cPlayBtn');
    var cur = -1;
    function paint(){ var s = Q[cur]; if (!s) return;
      document.getElementById('cBarThumb').src = s.cover;
      document.getElementById('cBarTitle').textContent = s.title;
      document.getElementById('cBarArtist').textContent = s.artist; }
    // The bucket blessing, simplified by the owner (Nov 1, 2026): a
    // song at ranks 21-100 gets ONE clean call before it plays —
    // "Number 47 — Mike millzz — Get low — non-stop and climbing!"
    // No days line, no "brand new entry". Recorded clips only, through
    // this page's own player; if a clip isn't ready the song just
    // plays — ONE narrator on this site, never a phone robot voice.
    // The DJ VOICE switch on the Stage home page is the same switch
    // here (one stored preference).
    var annChain = 0, announcingC = false, annStepC = null;
    function announceBucket(s, done){
      var on = true; try { on = localStorage.getItem('djVoice') !== '0'; } catch (e) {}
      if (!on) { done(); return; }
      var keys = ['climb-' + s.rank, 'line-' + s.id, 'climb-closer'];
      keys = keys.filter(function (k) { return (k.indexOf('title-') !== 0 && k.indexOf('line-') !== 0) || ANN_KEYS.indexOf(k) !== -1; }); // a missing artist/title middle clip drops out — the number and the ending always play (owner, Nov 2, 2026)
      if (keys.some(function(k){ return !k || ANN_KEYS.indexOf(k) === -1; })) { done(); return; }
      var my = ++annChain, i = 0, fired = false;
      var hard = setTimeout(function(){ if (my === annChain) finish(); }, 12000);
      function finish(){ if (fired) return; fired = true; clearTimeout(hard); if (my === annChain) { announcingC = false; annStepC = null; audio.onerror = null; audio.ontimeupdate = null; audio.volume = 1; } setTimeout(done, 450); }
      var step = function(){ if (fired || my !== annChain) return; if (i >= keys.length) { finish(); return; } audio.ontimeupdate = null; audio.volume = 1; audio.src = '/ann/' + keys[i] + '.mp3?v=' + ANN_V; i++; var served = i; if (i === keys.length) { audio.ontimeupdate = function(){ var d = audio.duration || 0, c = audio.currentTime || 0; if (d > 0 && d - c < 0.35) audio.volume = Math.max(0, (d - c) / 0.35); }; } var p = audio.play(); if (p && p.catch) p.catch(function(){ if (i === served) finish(); }); };
      announcingC = true; annStepC = step;
      audio.onerror = function(){ if (announcingC && my === annChain) step(); };
      step();
    }
    // Top 20 songs get their full Stage call in this player too (owner,
    // Nov 2, 2026: the DJ announces EVERY ranked song, Top 20 and the
    // bucket alike). Same recorded voice, same DJ VOICE switch; if the
    // days line can't be formed it is dropped, never the whole call.
    function announceTop(s, done){
      var on = true; try { on = localStorage.getItem('djVoice') !== '0'; } catch (e) {}
      if (!on) { done(); return; }
      var daysKey = s.fresh ? 'days-fresh' : (s.days === 1 ? 'days-one' : (s.days >= 2 && s.days <= 100 ? 'days-' + s.days : null));
      var keys = daysKey ? ['rank-' + s.rank, 'title-' + s.id, daysKey, 'closer'] : ['rank-' + s.rank, 'title-' + s.id, 'closer'];
      keys = keys.filter(function (k) { return (k.indexOf('title-') !== 0 && k.indexOf('line-') !== 0) || ANN_KEYS.indexOf(k) !== -1; }); // a missing artist/title middle clip drops out — the number and the ending always play (owner, Nov 2, 2026)
      if (keys.some(function(k){ return !k || ANN_KEYS.indexOf(k) === -1; })) { done(); return; }
      var my = ++annChain, i = 0, fired = false;
      var hard = setTimeout(function(){ if (my === annChain) finish(); }, 12000);
      function finish(){ if (fired) return; fired = true; clearTimeout(hard); if (my === annChain) { announcingC = false; annStepC = null; audio.onerror = null; audio.ontimeupdate = null; audio.volume = 1; } setTimeout(done, 450); }
      var step = function(){ if (fired || my !== annChain) return; if (i >= keys.length) { finish(); return; } audio.ontimeupdate = null; audio.volume = 1; audio.src = '/ann/' + keys[i] + '.mp3?v=' + ANN_V; i++; var served = i; if (i === keys.length) { audio.ontimeupdate = function(){ var d = audio.duration || 0, c = audio.currentTime || 0; if (d > 0 && d - c < 0.35) audio.volume = Math.max(0, (d - c) / 0.35); }; } var p = audio.play(); if (p && p.catch) p.catch(function(){ if (i === served) finish(); }); };
      announcingC = true; annStepC = step;
      audio.onerror = function(){ if (announcingC && my === annChain) step(); };
      step();
    }
    function startSong(i){ var s = Q[i]; if (!s) return;
      audio.src = s.audio; audio.volume = s.demo ? 0.3 : 1; audio.play().catch(function(){});
      fetch('/api/play/' + s.id, { method: 'POST' }).catch(function(){}); }
    var playToken = 0;
    function playAt(i){ if (i < 0 || i >= Q.length || !Q[i].audio) return; cur = i;
      var tk = ++playToken;
      annChain++; announcingC = false; annStepC = null;
      audio.ontimeupdate = null; audio.volume = 1;
      paint();
      var s = Q[i];
      if (s.rank >= 21 && s.rank <= 100) { announceBucket(s, function(){ if (playToken === tk && cur === i) startSong(i); }); }
      else if (s.rank >= 1 && s.rank <= 20) { announceTop(s, function(){ if (playToken === tk && cur === i) startSong(i); }); }
      else startSong(i); }
    audio.addEventListener('play', function(){ btn.textContent = '❚❚'; });
    audio.addEventListener('pause', function(){ btn.textContent = '▶'; });
    audio.addEventListener('ended', function(){ if (announcingC && annStepC) { annStepC(); return; } if (cur >= 0 && cur < Q.length - 1) playAt(cur + 1); });
    btn.addEventListener('click', function(){
      if (cur < 0) { playAt(0); return; }
      if (audio.paused) audio.play().catch(function(){}); else audio.pause();
    });
    document.querySelectorAll('.rowlink').forEach(function(row){
      row.addEventListener('click', function(e){
        if (e.target.closest('.artistlink')) return;
        if (row.classList.contains('expanded')) return;
        var sid = row.getAttribute('data-song');
        if (!sid || !(sid in byId)) return;
        e.preventDefault();
        document.querySelectorAll('.rowlink.expanded').forEach(function(x){ if (x !== row) x.classList.remove('expanded'); });
        row.classList.add('expanded');
        playAt(byId[sid]);
        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
    });
  })();
  </script>` : "";

  const body = `
  <h1>${cap(level)} Top 20 — ${esc(genre)}</h1>
  <div class="chartdate">Today's Top 20 — ${fmtChartDate(date)}</div>
  <p class="sub">${level === "national" ? "The whole country." : level === "regional" ? "Your region: " + esc(regionKey || "") + "." : "Your city chart: " + esc(regionKey || "") + "."}
  ${prevDate ? `Movement vs ${esc(prevDate)}.` : ""} Ranked by craft first — popularity alone never tops this chart.</p>
  <div class="tabs">${levelTabs}</div>
  <div class="tabs">${genrePills}</div>
  ${regionForm}
  ${chartNewHtml}
  <div class="tabs" style="margin-top:10px">${tierTabs}</div>
  <div class="panel"><h2 style="margin-top:0">Top ${tier}</h2>
    ${topHtml || `<p class="sub">No songs on this chart yet.</p>`}
  </div>
  ${chartRisersHtml}
  ${entries.length > 20 ? `<div class="panel"><h2 style="margin-top:0">Extended rankings — Top 100</h2>
    <p class="sub">Standing, not charting: no Stage play yet — but any day these can pop into the Top 20.</p>
    ${entries.slice(20, 100).map((e) => billboardRow(e, ctx, prevMap)).join("")}</div>` : ""}
  ${chartPlayer}`;
  res.send(layout("Charts", "charts", body, {
    meta: {
      title: `${cap(level)} ${genre} Top 20 — TOP 20`,
      description: `Today's ${cap(level)} ${genre} Top 20 on TOP 20 — ranked by craft first, recalculated daily. Only songs uploaded to TOP 20 are ever judged.`,
      image: entries.length ? absUrl(req, entries[0].cover_path) : "",
    },
  }));
});

/* ---------------------------------- Song ---------------------------------- */

// The share-my-position card image (Dale's spec): composed live from
// today's chart. Uncharted songs (or an unreadable cover) fall back to
// the plain cover, so a share never breaks.
// Homepage share poster: the hero video's face with the rollout clock
// banded across the bottom — Dale wants the clock seen wherever the
// homepage link gets posted. Baked in as data (fbposter-data.js) and
// served from memory, same pattern as the hero video: the live server
// would not render it on demand, so it ships pre-rendered. The band
// carries the landing date instead of a day count, so it never goes
// stale; the ticking clock itself lives on the page.
let fbPosterBuf = null;
try { fbPosterBuf = Buffer.from(require("./fbposter-data"), "base64"); } catch { fbPosterBuf = null; }
app.get("/fb-poster.jpg", (req, res) => {
  if (!fbPosterBuf) return res.redirect(302, "/hero-poster.jpg");
  res.set("Content-Type", "image/jpeg");
  res.set("Cache-Control", "public, max-age=3600");
  res.send(fbPosterBuf);
});

// The Mastering Analyzer studio artwork (owner-directed, Nov 2, 2026):
// the metering-suite screen behind the mixer, baked in as data like
// the poster above. It heads the upload-result theater, where an
// artist watches their own record get measured.
let studioBuf = null;
try { studioBuf = Buffer.from(require("./studio-data"), "base64"); } catch { studioBuf = null; }
app.get("/studio.jpg", (req, res) => {
  if (!studioBuf) return res.status(404).send("not found");
  res.set("Content-Type", "image/jpeg");
  res.set("Cache-Control", "no-store, must-revalidate");
  res.send(studioBuf);
});

// A&R EXECUTIVE MODE (owner, Nov 2, 2026 — from the scorecard review
// Dale brought in): the discovery engine. An executive filters the live
// catalogue by genre, territory and the 15 points themselves — "South
// region, Groove & Rhythm over 9, Radio Readiness over 8" — and gets
// the matching records with their full scorecards one tap away. Every
// figure is the song's real judged score, the same numbers on its
// public page. Nothing here is hidden data: it is the public book,
// searchable the way the industry actually searches.
app.get("/ar", (req, res) => {
  const q = req.query;
  const genre = GENRES.includes(q.genre) ? q.genre : "";
  const scope = ["regional", "local"].includes(q.scope) ? q.scope : "all";
  const region = String(q.region || "");
  const cityKey = String(q.city || "");
  const crit1 = CATEGORIES.find((c) => c.key === q.crit1) || null;
  const crit2 = CATEGORIES.find((c) => c.key === q.crit2) || null;
  const min1 = Math.min(10, Math.max(0, Number(q.min1) || 0));
  const min2 = Math.min(10, Math.max(0, Number(q.min2) || 0));
  const minCraft = Math.min(100, Math.max(0, Number(q.craft) || 0));
  const regions = db.prepare("SELECT DISTINCT region FROM users WHERE region IS NOT NULL AND region <> '' ORDER BY region").all().map((r) => r.region);
  const cities = db.prepare("SELECT DISTINCT city || ', ' || state AS cs FROM users WHERE city IS NOT NULL AND city <> '' ORDER BY cs").all().map((r) => r.cs);
  let rows = db.prepare(`
    SELECT s.id, s.title, s.genre, s.cover_path, u.id AS artist_id, u.name AS artist, u.city, u.state, u.region,
           j.craft_score, ${CATEGORIES.map((c) => "j." + c.key).join(", ")}
    FROM songs s JOIN users u ON u.id = s.artist_id JOIN judge_scores j ON j.song_id = s.id
    WHERE s.status = 'live' ORDER BY j.craft_score DESC`).all();
  rows = rows.filter((r) =>
    (!genre || r.genre === genre) &&
    (scope !== "regional" || !region || r.region === region) &&
    (scope !== "local" || !cityKey || `${r.city}, ${r.state}` === cityKey) &&
    (!crit1 || Number(r[crit1.key]) >= min1) &&
    (!crit2 || Number(r[crit2.key]) >= min2) &&
    Number(r.craft_score) >= minCraft);
  const total = rows.length;
  rows = rows.slice(0, 50);
  const selStyle = "width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff";
  const critOptions = (sel) => `<option value="">Any point</option>` + CATEGORIES.map((c) => `<option value="${c.key}" ${sel === c.key ? "selected" : ""}>${esc(c.label)}</option>`).join("");
  const scoreChips = (r) => {
    const picks = [];
    if (crit1) picks.push([crit1, r[crit1.key]]);
    if (crit2 && crit2.key !== (crit1 && crit1.key)) picks.push([crit2, r[crit2.key]]);
    if (!picks.length) {
      const top = CATEGORIES.map((c) => [c, Number(r[c.key])]).sort((a, b) => b[1] - a[1]).slice(0, 3);
      picks.push(...top);
    }
    return picks.map(([c, v]) => `<span style="display:inline-block;margin:0 5px 5px 0;padding:5px 9px;border:1px solid #3a4a6b;border-radius:999px;background:#0a1122;color:#cfe0ff;font-size:12px;white-space:nowrap">${esc(c.label)} <b style="color:#fff">${v}</b></span>`).join("");
  };
  const body = `
  <h1>🎧 A&amp;R Executive Mode</h1>
  <p class="sub">Search the live catalogue the way the industry searches: by <b style="color:#fff">territory</b> and by the <b style="color:#fff">scores themselves</b>. Every record here was uploaded by an independent artist and judged on the same 15-Point Scale — the numbers below are the numbers on its public scorecard.</p>
  <div class="panel" style="border-left:3px solid var(--accent)">
    <h2 style="margin-top:0">🤝 Your A&amp;R profile</h2>
    <p class="sub">A&amp;Rs on Top 20 get their own profile — and it's your <b style="color:#fff">voting pass</b> for the Weekly Pick 3. Build it with the <b style="color:#fff">8-digit A&amp;R code</b> the owner hands out; show it publicly only if you flip it on.</p>
    <p style="margin:10px 0 0"><a class="btn btn-blue" href="/ar-profile">Open the A&amp;R profile creator →</a></p>
  </div>
  <form class="panel" method="get" action="/ar">
    <div class="grid">
      <div class="field"><label for="argenre">Genre</label>
        <select id="argenre" name="genre" style="${selStyle}"><option value="">All genres</option>${GENRES.map((g) => `<option value="${esc(g)}" ${genre === g ? "selected" : ""}>${esc(g)}</option>`).join("")}</select></div>
      <div class="field"><label for="arscope">Territory</label>
        <select id="arscope" name="scope" style="${selStyle}">
          <option value="all" ${scope === "all" ? "selected" : ""}>Everywhere</option>
          <option value="regional" ${scope === "regional" ? "selected" : ""}>By region</option>
          <option value="local" ${scope === "local" ? "selected" : ""}>By city</option>
        </select></div>
      <div class="field"><label for="arregion">Region (when "By region")</label>
        <select id="arregion" name="region" style="${selStyle}"><option value="">All regions</option>${regions.map((r) => `<option value="${esc(r)}" ${region === r ? "selected" : ""}>${esc(r)}</option>`).join("")}</select></div>
      <div class="field"><label for="arcity">City (when "By city")</label>
        <select id="arcity" name="city" style="${selStyle}"><option value="">All cities</option>${cities.map((c) => `<option value="${esc(c)}" ${cityKey === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="field"><label for="arcrit1">Score filter 1 — point</label>
        <select id="arcrit1" name="crit1" style="${selStyle}">${critOptions(crit1 && crit1.key)}</select></div>
      <div class="field"><label for="armin1">…at least</label>
        <input id="armin1" type="number" name="min1" min="0" max="10" step="0.5" value="${min1 || ""}" placeholder="e.g. 9" style="${selStyle}"></div>
      <div class="field"><label for="arcrit2">Score filter 2 — point</label>
        <select id="arcrit2" name="crit2" style="${selStyle}">${critOptions(crit2 && crit2.key)}</select></div>
      <div class="field"><label for="armin2">…at least</label>
        <input id="armin2" type="number" name="min2" min="0" max="10" step="0.5" value="${min2 || ""}" placeholder="e.g. 8" style="${selStyle}"></div>
      <div class="field"><label for="arcraft">Craft Score at least</label>
        <input id="arcraft" type="number" name="craft" min="0" max="100" step="1" value="${minCraft || ""}" placeholder="e.g. 75" style="${selStyle}"></div>
    </div>
    <button class="btn btn-blue btn-block" type="submit">Search the catalogue</button>
  </form>
  <p class="sub">${total} record${total === 1 ? "" : "s"} match${total === 1 ? "es" : ""}${total > 50 ? " — showing the top 50 by Craft Score" : ""}.</p>
  ${rows.length ? rows.map((r) => {
    const st = sharecard.headlineStanding(db, r.id);
    return `<div class="panel" style="padding:14px 16px">
      <a class="row" href="/song/${r.id}" style="border-bottom:none">
        <img class="thumb" src="${esc(r.cover_path)}" alt="">
        <span class="meta"><span class="t">${esc(r.title)}</span><br>
        <span class="a">${esc(r.artist)} · ${esc(r.city)}, ${esc(r.state)} · ${esc(r.genre)}</span></span>
        <span style="margin-left:auto;text-align:right;flex:none"><b style="color:#fff;font-size:20px">${r.craft_score}</b><br><span class="note">CRAFT</span></span>
      </a>
      <div style="margin-top:8px">${scoreChips(r)}</div>
      <p class="note" style="margin:4px 0 0">${st ? `Standing: #${st.rank} · ${esc(sharecard.chartLabelText(st))} · ` : ""}<a href="/song/${r.id}" style="color:var(--accent);font-weight:700;text-decoration:none">Full scorecard →</a> · <a href="/artist/${r.artist_id}" style="color:var(--accent);font-weight:700;text-decoration:none">Artist profile →</a></p>
    </div>`;
  }).join("") : `<div class="panel"><p class="sub" style="margin:0">No records match that combination yet. Loosen a filter — the catalogue grows every day.</p></div>`}
  ${panelRosterHtml("ar")}
  <div class="panel"><p class="sub" style="margin:0">A&amp;R on Top 20? <a href="/ar-profile/login" style="color:var(--accent);font-weight:700;text-decoration:none">Log in to your A&amp;R profile →</a> — build it, and show it here only if you want to.</p></div>
  <div class="panel"><p class="sub" style="margin:0">Artists: this is how executives will find you. Your profile and your uploads are <b style="color:#fff">FREE</b> — <a href="/upload" style="color:var(--accent);font-weight:700;text-decoration:none">put your record in the catalogue</a>.</p></div>`;
  res.send(layout("A&R Executive Mode", "", body));
});

app.get("/card/:id.jpg", async (req, res) => {
  const song = db.prepare(`
    SELECT s.*, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ?
  `).get(req.params.id);
  if (!song) return res.status(404).end();
  const standing = sharecard.headlineStanding(db, song.id);
  if (!standing) return res.redirect(`/pcard/${song.artist_id}.jpg`);
  // The cover must reach the renderer as bytes on THIS machine: read it
  // locally when present, else pull it from storage server-side (the
  // /pcard pattern). Redirecting Facebook to the raw cover path left
  // shares blank — its scraper won't chase the storage redirect
  // (owner report, Nov 1, 2026: a real artist's song share came out
  // blank while his profile card worked).
  let coverAbs = [path.join(__dirname, "public", song.cover_path), path.join(__dirname, song.cover_path)]
    .find((p) => fs.existsSync(p));
  let tmpFile = null;
  if (!coverAbs && storage.configured()) {
    try {
      const bytes = await storage.getObject(String(song.cover_path).replace(/^\//, ""));
      if (bytes && bytes.length) {
        const ext = (path.extname(song.cover_path) || ".jpg").toLowerCase();
        tmpFile = path.join(require("node:os").tmpdir(), `card-src-${song.id}${ext}`);
        fs.writeFileSync(tmpFile, bytes);
        coverAbs = tmpFile;
      }
    } catch { /* fall through to the profile card */ }
  }
  if (!coverAbs) return res.redirect(`/pcard/${song.artist_id}.jpg`);
  try {
    const buf = await sharecard.renderCard({
      songId: song.id, title: song.title, artist: song.artist,
      coverAbs, standing, chartDate: latestChartDate(db),
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    res.redirect(`/pcard/${song.artist_id}.jpg`);
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* temp cleanup */ } }
  }
});

// Accomplishment plaque (owner, Nov 2, 2026): the tall story-size picture an
// artist posts to Instagram Stories / TikTok to show their standing —
// cover, platinum rank, craft score, brand. Same rules as the share
// card: only for a song standing in a Top 100 today, cover read as
// bytes on this machine (disk or bucket), any failure falls back to
// the square share card rather than a broken image.
app.get("/badge/:id.jpg", async (req, res) => {
  const song = db.prepare(`
    SELECT s.*, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ?
  `).get(req.params.id);
  if (!song) return res.status(404).end();
  const standing = sharecard.headlineStanding(db, song.id);
  if (!standing) return res.redirect(`/card/${song.id}.jpg`);
  let coverAbs = [path.join(__dirname, "public", song.cover_path), path.join(__dirname, song.cover_path)]
    .find((p) => fs.existsSync(p));
  let tmpFile = null;
  if (!coverAbs && storage.configured()) {
    try {
      const bytes = await storage.getObject(String(song.cover_path).replace(/^\//, ""));
      if (bytes && bytes.length) {
        const ext = (path.extname(song.cover_path) || ".jpg").toLowerCase();
        tmpFile = path.join(require("node:os").tmpdir(), `badge-src-${song.id}${ext}`);
        fs.writeFileSync(tmpFile, bytes);
        coverAbs = tmpFile;
      }
    } catch { /* fall through to the share card */ }
  }
  if (!coverAbs) return res.redirect(`/card/${song.id}.jpg`);
  try {
    const judge = db.prepare("SELECT craft_score FROM judge_scores WHERE song_id = ?").get(song.id);
    const buf = await sharecard.renderBadge({
      songId: song.id, title: song.title, artist: song.artist,
      coverAbs, standing, chartDate: latestChartDate(db),
      craftScore: judge ? judge.craft_score : null,
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    res.redirect(`/card/${song.id}.jpg`);
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* temp cleanup */ } }
  }
});

// Facebook accomplishment plaque (owner, Nov 3, 2026): the story plaque is
// cropped-to-fill for Instagram/TikTok; Facebook gets its own 4:5
// plaque with the WHOLE cover shown head to toe, plus the counts and
// the measured specs. Same standing rule as the other cards; any
// failure falls back to the story plaque rather than a broken image.
app.get("/fbadge/:id.jpg", async (req, res) => {
  const song = db.prepare(`
    SELECT s.*, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ?
  `).get(req.params.id);
  if (!song) return res.status(404).end();
  const standing = sharecard.headlineStanding(db, song.id);
  if (!standing) return res.redirect(`/card/${song.id}.jpg`);
  let coverAbs = [path.join(__dirname, "public", song.cover_path), path.join(__dirname, song.cover_path)]
    .find((p) => fs.existsSync(p));
  let tmpFile = null;
  if (!coverAbs && storage.configured()) {
    try {
      const bytes = await storage.getObject(String(song.cover_path).replace(/^\//, ""));
      if (bytes && bytes.length) {
        const ext = (path.extname(song.cover_path) || ".jpg").toLowerCase();
        tmpFile = path.join(require("node:os").tmpdir(), `fbbadge-src-${song.id}${ext}`);
        fs.writeFileSync(tmpFile, bytes);
        coverAbs = tmpFile;
      }
    } catch { /* fall through to the story plaque */ }
  }
  if (!coverAbs) return res.redirect(`/badge/${song.id}.jpg`);
  try {
    const judge = db.prepare("SELECT craft_score, total_score, metrics FROM judge_scores WHERE song_id = ?").get(song.id);
    const eng = {};
    for (const r of db.prepare("SELECT type, count FROM engagements WHERE song_id = ?").all(song.id)) eng[r.type] = r.count;
    const bonus = supportBonus(eng.like || 0, eng.share || 0);
    const dc = daysCharted(song.id);
    const statsLine = [
      `PLAYS ${fmtNum(eng.play || 0)}`, `LIKES ${fmtNum(eng.like || 0)}`, `SHARES ${fmtNum(eng.share || 0)}`,
      bonus > 0 ? `FAN BONUS +${bonus.toFixed(1)}` : null,
    ].filter(Boolean).join(" · ");
    // Second line: chart tenure + total first, then the measured
    // specs — the renderer trims the tail if the line runs long.
    const line2 = [
      dc.days > 0 ? `DAYS CHARTED ${dc.days}` : "BRAND NEW ENTRY",
      judge && judge.total_score != null ? `TOTAL ${judge.total_score}/150` : null,
    ];
    try {
      const qs = judge && judge.metrics ? JSON.parse(judge.metrics) : null;
      if (qs) {
        const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
        line2.push(
          qs.bpm ? `TEMPO ${qs.bpm} BPM` : null,
          qs.keyRoot ? `KEY ${qs.keyRoot} ${String(qs.keyMode || "").toUpperCase()}`.trim() : null,
          qs.hookStartSec != null ? `HOOK ${mmss(qs.hookStartSec)}` : null,
          qs.lufs != null ? `${qs.lufs} LUFS` : null,
          qs.truePeak != null ? `PEAK ${qs.truePeak} dBTP` : null,
          qs.durationSec ? `LENGTH ${mmss(qs.durationSec)}` : null,
        );
      }
    } catch { /* the specs are a bonus — never block the plaque */ }
    const specsLine = line2.filter(Boolean).join(" · ");
    const buf = await sharecard.renderFbBadge({
      songId: song.id, title: song.title, artist: song.artist,
      coverAbs, standing, chartDate: latestChartDate(db),
      craftScore: judge ? judge.craft_score : null, statsLine, specsLine,
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    res.redirect(`/badge/${song.id}.jpg`);
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* temp cleanup */ } }
  }
});

// Profile share card (owner, Nov 1, 2026): the picture Facebook shows when
// an artist shares their profile. The artist's raw photo is served through
// a storage redirect that Facebook's scraper won't follow, so posts came
// out as the generic site card; this renders one finished card straight
// from the site (200, image bytes, no redirect) — photo, name, city,
// genre, best standing, and "songs play on this page". The source photo
// is read locally when present, else pulled from storage by the server
// itself. Any failure falls back to the photo/cover path, never a
// broken image.
// TOP 10 AWARD PLAQUES (owner, Nov 7, 2026) — the framed record plaque:
// download route, the public /plaques explainer, and the physical
// order form. Earned = Top 10 on the National Overall chart, current
// or any past chart day. Price + wait live in admin_config.
function plaqueCfg(key) {
  try {
    const r = db.prepare("SELECT value FROM admin_config WHERE key = ?").get(key);
    if (r) return String(JSON.parse(r.value) || "");
  } catch { /* not set */ }
  return "";
}

app.get("/award/:id.jpg", async (req, res) => {
  const song = db.prepare(`
    SELECT s.id, s.title, s.cover_path, u.name AS artist FROM songs s
    JOIN users u ON u.id = s.artist_id WHERE s.id = ?`).get(req.params.id);
  if (!song) return res.status(404).end();
  const award = sharecard.top10Standing(db, song.id);
  if (!award) return res.redirect(`/card/${song.id}.jpg`);
  let coverAbs = [path.join(__dirname, "public", song.cover_path), path.join(__dirname, song.cover_path)]
    .find((p) => fs.existsSync(p));
  let tmpFile = null;
  if (!coverAbs && storage.configured()) {
    try {
      const bytes = await storage.getObject(String(song.cover_path).replace(/^\//, ""));
      if (bytes && bytes.length) {
        const ext = (path.extname(song.cover_path) || ".jpg").toLowerCase();
        tmpFile = path.join(require("node:os").tmpdir(), `award-src-${song.id}${ext}`);
        fs.writeFileSync(tmpFile, bytes);
        coverAbs = tmpFile;
      }
    } catch { /* fall through to the story plaque */ }
  }
  if (!coverAbs) return res.redirect(`/card/${song.id}.jpg`);
  try {
    const judge = db.prepare("SELECT craft_score FROM judge_scores WHERE song_id = ?").get(song.id);
    const dc = daysCharted(song.id);
    const buf = await sharecard.renderPlaque({
      songId: song.id, title: song.title, artist: song.artist, coverAbs, award,
      craftScore: judge ? judge.craft_score : null, days: dc ? dc.days : 0,
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    res.redirect(`/card/${song.id}.jpg`);
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* temp cleanup */ } }
  }
});

// The three plaque samples (Amara Cole) for the home panel and
// /plaques page — rendered through renderPlaque itself (Dale, Nov 8
// 2026) so the samples carry the same clean sans name as real plaques,
// with no notes baked into the letters like the old masters had.
app.get("/plaque-sample/:tier.jpg", async (req, res) => {
  const tier = String(req.params.tier || "");
  const SAMPLES = {
    gold: { rank: 8, date: "2026-11-07" },
    platinum: { rank: 3, date: "2026-11-07" },
    numberone: { rank: 1, date: "2026-11-07" },
  };
  const s = SAMPLES[tier];
  if (!s) return res.status(404).end();
  const song = db.prepare(`
    SELECT s.id, s.title, s.cover_path, u.name AS artist FROM songs s
    JOIN users u ON u.id = s.artist_id WHERE s.id = 1`).get();
  if (!song) return res.status(404).end();
  const coverAbs = [path.join(__dirname, "public", song.cover_path), path.join(__dirname, song.cover_path)]
    .find((p) => fs.existsSync(p));
  if (!coverAbs) return res.status(404).end();
  try {
    const buf = await sharecard.renderPlaque({
      songId: "sample-" + tier, title: song.title, artist: song.artist, coverAbs,
      award: { rank: s.rank, tier, date: s.date },
      craftScore: tier === "numberone" ? 90 : null,
      days: tier === "numberone" ? 18 : 0,
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    res.status(500).end();
  }
});

// Music News box (owner, Dec 19, 2026): headlines pulled from Google News
// RSS, cached 30 minutes, shown in a scroll box above In rotation.
let newsCache = { at: 0, items: [] };
app.get("/api/music-news", async (req, res) => {
  try {
    if (Date.now() - newsCache.at > 30 * 60 * 1000 || !newsCache.items.length) {
      const feeds = [
        "https://news.google.com/rss/search?q=hip+hop+OR+rap+music+news+when:2d&hl=en-US&gl=US&ceid=US:en",
        "https://news.google.com/rss/search?q=R%26B+singer+OR+soul+music+concert+tour+when:2d&hl=en-US&gl=US&ceid=US:en",
      ];
      const items = [];
      for (const url of feeds) {
        try {
          const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
          const xml = await r.text();
          const blocks = xml.split("<item>").slice(1, 16);
          for (const b of blocks) {
            const pick = (tag) => { const m = b.match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">")); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() : ""; };
            let title = pick("title");
            const source = pick("source");
            if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
            const link = pick("link");
            const date = pick("pubDate");
            const imgM = b.match(/<media:content[^>]+url="([^"]+)"/) || b.match(/<enclosure[^>]+url="([^"]+)"/) || b.match(/<img[^>]+src="([^"]+)"/);
            if (title && link) items.push({ title, source, link, date, image: imgM ? imgM[1] : "" });
          }
        } catch { /* one feed down never breaks the box */ }
      }
      if (items.length) {
        items.sort((a, b) => new Date(b.date) - new Date(a.date));
        newsCache = { at: Date.now(), items: items.slice(0, 30) };
      }
    }
    res.json({ items: newsCache.items });
  } catch {
    res.json({ items: newsCache.items });
  }
});

app.get("/plaques", (req, res) => {
  const price = plaqueCfg("plaque_price");
  const eta = plaqueCfg("plaque_eta");
  const body = `
  <h1>🏆 Top 5 Award Plaques</h1>
  <p class="sub">When a record goes <b style="color:#fff">Top 5 on the National Overall chart</b>, it earns a real award plaque — the way the industry has always marked a hit. A slim black frame with <b style="color:#fff">HOT TOP 20</b> across the top, your <b style="color:#fff">cover art beside your number</b>, headphones wrapped around the record, and your <b style="color:#fff">weeks at number one and in the Top 20</b> printed on the plaque. Every plaque is <b style="color:#fff">free to download</b> — and you can <b style="color:#fff">order the real framed plaque</b> for your wall.</p>
  <div class="panel" style="border:1px solid rgba(255,196,77,.8);background:linear-gradient(180deg,rgba(255,170,40,.10),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">👑 Number One and Number Two — platinum and gold</h2>
    <img src="/awards/award-no1-platinum-gold.webp?v=6" alt="Number One platinum and gold plaque" style="width:100%;max-width:340px;display:block;margin:0 auto 10px;border-radius:10px">
    <p class="sub">The #1 and #2 plaques mix <b style="color:#fff">platinum and gold</b> — platinum record and writing, gold features — with your cover beside your number and your chart history printed on the plaque.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,196,77,.55)">
    <h2 style="margin-top:0;color:#ffd98a">🥇 Gold — spots #3 through #5</h2>
    <img src="/awards/award-no3-gold.webp?v=6" alt="Gold award plaque" style="width:100%;max-width:340px;display:block;margin:0 auto 10px;border-radius:10px">
    <p class="sub">The gold record, all gold, with your cover beside your number and your weeks printed on the plaque.</p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">How you get yours</h2>
    <p class="sub">1. <b style="color:#fff">Upload your song</b> — free — and let the 15-Point Scale judge it.<br>
    2. <b style="color:#fff">Reach the Top 5</b> on the National Overall chart. The plaque is yours from that day on — an award you earned is an award you keep.<br>
    3. <b style="color:#fff">Download it free</b> from your song's page, ready to post.<br>
    4. <b style="color:#fff">Order the real plaque</b> for your wall, straight from that same page.</p>
    <p class="sub" style="margin-top:10px">${price ? `The framed physical plaque is <b style="color:#fff">$${esc(price)}</b>.` : `Pricing for the framed physical plaque is being set now — place your order and we will confirm the price with you before anything is made.`}${eta ? ` Please allow <b style="color:#fff">${esc(eta)}</b> for your plaque to be made and shipped.` : ``}</p>
    <p style="margin-top:12px"><a class="btn btn-blue" href="/upload">Upload your song — free</a> <a class="btn" href="/charts" style="margin-left:8px">See the charts</a></p>
  </div>`;
  res.send(layout("Top 5 Award Plaques", "", body));
});

app.get("/order-plaque/:id", (req, res) => {
  const song = db.prepare(`
    SELECT s.id, s.title, s.cover_path, u.name AS artist FROM songs s
    JOIN users u ON u.id = s.artist_id WHERE s.id = ?`).get(req.params.id);
  if (!song) return res.status(404).end();
  const award = sharecard.top10Standing(db, song.id);
  if (!award) return res.redirect(`/song/${song.id}`);
  const price = plaqueCfg("plaque_price");
  const eta = plaqueCfg("plaque_eta");
  const tierName = award.tier === "gold" ? "Gold" : award.tier === "platinum" ? "Platinum" : "Number One deluxe";
  const err = req.query.err ? `<div class="panel err"><p class="sub" style="color:#fff">Please fill in your name, your email, and the full shipping address — every line of it — so your plaque reaches you.</p></div>` : "";
  const body = `
  <h1>📦 Order your plaque</h1>
  <p class="sub"><b style="color:#fff">&quot;${esc(song.title)}&quot;</b> — ${esc(song.artist)} reached <b style="color:#fff">#${award.rank} on the National Overall chart</b> and earned the <b style="color:#fff">${tierName}</b> plaque. This is the real framed plaque for your wall — your cover art, your record, your name on the plate.</p>
  <img src="/award/${song.id}.jpg" alt="Your award plaque" style="width:100%;border-radius:12px;border:1px solid rgba(255,190,60,.45)">
  <div class="panel" style="margin-top:12px">
    ${price ? `<p class="sub">Price: <b style="color:#fff;font-size:18px">$${esc(price)}</b>${eta ? ` · Please allow <b style="color:#fff">${esc(eta)}</b> for your plaque to be made and shipped.` : ``}</p>` : `<p class="sub">The price is being set now. Place your order and <b style="color:#fff">we will confirm the price with you by email before anything is made</b> — you pay nothing until you say go.${eta ? ` Please allow <b style="color:#fff">${esc(eta)}</b> once your plaque is in production.` : ``}</p>`}
    ${err}
    <form method="post" action="/order-plaque/${song.id}">
      <label>Your name<input name="buyer_name" required maxlength="120" autocomplete="name"></label>
      <label>Your email<input name="email" type="email" required maxlength="160" autocomplete="email"></label>
      <label>Ship to — name<input name="ship_name" required maxlength="120"></label>
      <label>Street address<input name="ship_street" required maxlength="200" autocomplete="street-address"></label>
      <label>City<input name="ship_city" required maxlength="80"></label>
      <label>State<input name="ship_state" required maxlength="40"></label>
      <label>ZIP code<input name="ship_zip" required maxlength="16"></label>
      <label>Anything we should know? (optional)<textarea name="notes" rows="2" maxlength="500"></textarea></label>
      <button class="btn btn-blue btn-block" type="submit" style="margin-top:12px">Place my order</button>
    </form>
    <p class="note" style="margin-top:10px">Your digital plaque stays free forever — <a href="/award/${song.id}.jpg" download>download it here</a>. This order is only for the physical framed plaque.</p>
  </div>`;
  res.send(layout("Order your plaque", "", body));
});

app.post("/order-plaque/:id", (req, res) => {
  const song = db.prepare(`
    SELECT s.id, s.title, u.name AS artist FROM songs s
    JOIN users u ON u.id = s.artist_id WHERE s.id = ?`).get(req.params.id);
  if (!song) return res.status(404).end();
  const award = sharecard.top10Standing(db, song.id);
  if (!award) return res.redirect(`/song/${song.id}`);
  const b = req.body || {};
  const clean = (v, n) => String(v || "").trim().slice(0, n);
  const row = {
    buyer_name: clean(b.buyer_name, 120), email: clean(b.email, 160),
    ship_name: clean(b.ship_name, 120), ship_street: clean(b.ship_street, 200),
    ship_city: clean(b.ship_city, 80), ship_state: clean(b.ship_state, 40),
    ship_zip: clean(b.ship_zip, 16), notes: clean(b.notes, 500),
  };
  if (!row.buyer_name || !row.email || !row.ship_name || !row.ship_street || !row.ship_city || !row.ship_state || !row.ship_zip) {
    return res.redirect("/order-plaque/" + song.id + "?err=1");
  }
  const tierName = award.tier === "gold" ? "Gold" : award.tier === "platinum" ? "Platinum" : "Number One deluxe";
  const info = db.prepare(`INSERT INTO plaque_orders
    (song_id, rank, tier, buyer_name, email, ship_name, ship_street, ship_city, ship_state, ship_zip, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    song.id, award.rank, tierName, row.buyer_name, row.email, row.ship_name,
    row.ship_street, row.ship_city, row.ship_state, row.ship_zip, row.notes || null);
  try { snapshotDb("plaque-order"); } catch { /* best-effort */ }
  const body = `
  <div class="panel" style="border:1px solid rgba(255,190,60,.55)">
    <h2 style="margin-top:0;color:#ffd98a">🏆 Order received — #${info.lastInsertRowid}</h2>
    <p class="sub" style="color:#fff;font-size:16px">Your ${tierName} plaque for <b>&quot;${esc(song.title)}&quot;</b> is on the books.</p>
    <p class="sub">We will email <b style="color:#fff">${esc(row.email)}</b> to confirm your order and the payment details before your plaque is made. Keep an eye on that inbox.</p>
    <p style="margin-top:12px"><a class="btn btn-blue" href="/song/${song.id}">Back to your song</a> <a class="btn" href="/award/${song.id}.jpg" download style="margin-left:8px">Download the digital plaque</a></p>
  </div>`;
  res.send(layout("Order received", "", body));
});


// DJ DROP STUDIO — home strip (owner, Nov 8, 2026): sits right under
// the plaque panel. The app + profile gates live on the page itself.
const dropStrip = `
  <div class="panel" style="border:1px solid rgba(120,200,255,.55);background:linear-gradient(180deg,rgba(70,150,255,.12),rgba(70,150,255,.03))">
    <h2 style="margin-top:0;color:#bfe0ff">🎙️ DJ Drop Studio</h2>
    <p class="sub">Artists \u2014 make your own <b style="color:#fff">DJ drop</b>, <b style="color:#fff">absolutely FREE</b>. Pick a style, say your name, and download a finished drop with the Hot Top 20 voice around it. Works inside the free Top 20 app \u2014 all you need is your artist profile loaded up.</p>
    <a class="btn btn-blue" href="/drops">Open the DJ Drop Studio \u2192</a>
  </div>`;

// TOP 10 AWARD PLAQUES — part 2 (owner, Nov 7, 2026): the home-page
// strip, the award buttons on the song page and the dashboard, the
// owner's orders card on Chart placements, and the price/wait save.
const plaqueStrip = `
  <div class="panel" style="border:1px solid rgba(120,180,255,.55);text-align:center">
    <p style="margin:0;color:#bfe0ff;font-weight:700">📦 Plaques, t-shirts and mugs open for ordering after <b style="color:#fff">January 15th</b> — placements are being set now, and orders start once the chart is in place.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,190,60,.65);background:linear-gradient(180deg,rgba(255,170,40,.12),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">🏆 Top 5 Award Plaques</h2>
    <p class="sub">Land a <b style="color:#fff">Top 5 spot on the National Overall chart</b> and the plaque is yours — <b style="color:#fff">download it free</b> from your song's page, or <b style="color:#fff">order the real framed plaque</b> for your wall. <b style="color:#fff">No. 1 and No. 2</b> are platinum and gold, <b style="color:#fff">No. 3–#5</b> are gold.</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <figure style="flex:1 1 150px;margin:0;text-align:center"><img src="/awards/award-no1-platinum-gold.webp?v=6" alt="Number One platinum and gold plaque" style="width:100%;border-radius:10px;border:1px solid rgba(255,196,77,.8)"><figcaption class="sub" style="margin-top:6px">👑 <b style="color:#ffd98a">NUMBER ONE</b> · platinum + gold</figcaption></figure>
      <figure style="flex:1 1 150px;margin:0;text-align:center"><img src="/awards/award-no3-gold.webp?v=6" alt="Gold plaque — spots 3 through 5" style="width:100%;border-radius:10px;border:1px solid rgba(255,196,77,.5)"><figcaption class="sub" style="margin-top:6px">🥇 <b style="color:#ffd98a">GOLD</b> · #3–#5</figcaption></figure>
    </div>
    <p style="margin-top:12px;text-align:center"><a class="btn btn-blue" href="/plaques">See the plaques — how to get yours</a></p>
  </div>`;
function awardButtons(songId, songObj) {
  const aw = sharecard.top10Standing(db, songId);
  if (!aw) return "";
  const tierName = aw.tier === "gold" ? "Gold" : aw.tier === "platinum" ? "Platinum" : "Number One deluxe";
  return `<p style="margin-top:10px"><a class="btn btn-blue btn-block" href="/award/${songId}.jpg" download>🏆 Download your Top 10 award plaque — ${tierName} (#${aw.rank} National Overall)</a></p>
    <p style="margin-top:10px"><a class="btn btn-blue btn-block" href="/order-plaque/${songId}">📦 Order the real framed plaque for your wall</a></p>`;
}
function plaqueOrdersCard() {
  let orders = [];
  try {
    orders = db.prepare("SELECT o.*, s.title, u.name AS artist FROM plaque_orders o JOIN songs s ON s.id = o.song_id JOIN users u ON u.id = s.artist_id ORDER BY o.id DESC LIMIT 100").all();
  } catch { orders = []; }
  const list = !orders.length
    ? `<p class="sub" style="margin-top:12px">No plaque orders yet.</p>`
    : `<details style="margin-top:14px"><summary style="cursor:pointer;font-weight:700;color:#ffd98a">📦 Plaque orders (${orders.length}) — tap to open the list ▾</summary>
      <p class="sub" style="margin-top:8px">Newest first. Email the buyer to confirm payment before the plaque is made.</p>` +
      orders.map((o) => `<div style="border-top:1px solid #232429;padding:10px 0">
        <b style="color:#fff">#${o.id} · ${esc(o.tier)} plaque (#${o.rank})</b> — &quot;${esc(o.title)}&quot; by ${esc(o.artist)}<br>
        <span class="sub">Buyer: ${esc(o.buyer_name)} · ${esc(o.email)}<br>
        Ship to: ${esc(o.ship_name)}, ${esc(o.ship_street)}, ${esc(o.ship_city)}, ${esc(o.ship_state)} ${esc(o.ship_zip)}<br>
        Ordered ${esc(o.created_at)}${o.notes ? `<br>Note: ${esc(o.notes)}` : ""}</span>
      </div>`).join("") + `</details>`;
  return `
  <div class="panel">
    <h2 style="margin-top:0">🏆 Plaque orders</h2>
    <p class="sub">Artists who earned a Top 10 plaque can order the real framed one from their song page. Orders land here. Set your price and your wait time — they show on the order page and on /plaques the moment you save them. The customer pays you directly; this desk just keeps the orders.</p>
    <form method="post" action="/admin/plaque-settings" style="display:grid;gap:8px;margin-top:10px">
      <label>Plaque price (just the number, like 149)<input name="price" inputmode="decimal" value="${esc(plaqueCfg("plaque_price"))}" placeholder="not set yet"></label>
      <label>Wait time (like: 2 to 3 weeks)<input name="eta" value="${esc(plaqueCfg("plaque_eta"))}" placeholder="not set yet"></label>
      <button class="btn btn-blue" type="submit">Save plaque price + wait time</button>
    </form>
    ${list}
  </div>`;
}
app.post("/admin/plaque-settings", requireAdmin, (req, res) => {
  const setCfg = (key, val) => db.prepare(
    "INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, JSON.stringify(String(val || "").trim().slice(0, 60)));
  setCfg("plaque_price", (req.body || {}).price);
  setCfg("plaque_eta", (req.body || {}).eta);
  try { snapshotDb("plaque-settings"); } catch { /* best-effort */ }
  res.redirect("/admin/placements?msg=" + encodeURIComponent("Plaque price + wait time saved — they now show on the order page and /plaques."));
});


// DJ DROP STUDIO (owner, Nov 8, 2026): preset DJ drops for artists with
// a loaded-up profile, inside the downloaded app. The voice frames were
// recorded once in the site DJ voice; the artist records just their own
// name; the studio stitches frame + name + frame with an effect and an
// optional music bed and hands back a finished MP3. Free, self-running.
const DROP_STYLES = [
  { n: 1, label: "The Classic", say: "You\u2019re listening to ___ \u2014 right here on Hot Top 20. Non-stop!", hint: "Say just your name, strong and clear \u2014 the studio adds everything around it." },
  { n: 2, label: "Keep It Locked", say: "This is ___ \u2014 keep it locked, right here on Hot Top 20!", hint: "Say just your name, smooth and easy." },
  { n: 3, label: "In The Mix", say: "You\u2019re in the mix with ___ \u2014 on Hot Top 20, baby!", hint: "Say your name like a DJ tag \u2014 bring the energy!" },
  { n: 4, label: "Turn It Up", say: "Turn it up! It\u2019s ___ \u2014 live, on Hot Top 20!", hint: "Say just your name, hyped up." },
  { n: 5, label: "You Already Know", say: "You already know what it is. It\u2019s ___ \u2014 and you\u2019re locked in to Hot Top 20!", hint: "Say just your name, confident, like you mean it." },
];
app.get("/drops", (req, res) => {
  const artist = dropArtist(req);
  const profileOk = !!artist;
  const isAdm = !!(artist && artist.admin);
  const errHtml = req.query.err ? `<p class="note" style="color:#ffb3b3">No loaded-up profile matches that email yet. Check the email on your profile \u2014 or create your profile first, it\u2019s free.</p>` : "";
  const styleCards = DROP_STYLES.map((s) => `
    <button type="button" class="dropStyle dropPick" data-n="${s.n}" style="display:block;width:100%;text-align:left;border-radius:14px;padding:14px 16px;margin:0 0 10px">
      <b>Style ${s.n} \u00b7 ${s.label}</b><br>
      <span style="font-weight:400;opacity:.85">\u201c${s.say}\u201d</span>
    </button>`).join("");
  const body = `
  <h1>🎙️ DJ Drop Studio</h1>
  <p class="sub">Make your own DJ drop \u2014 <b style="color:#fff">absolutely FREE</b>. Pick a style, say your name, and the studio builds your drop with the Hot Top 20 voice around it, your choice of effect, and music under it. Download it and play it anywhere.</p>

  <div class="panel" style="border:1px solid rgba(255,210,87,.5)">
    <h2 style="margin-top:0;color:#ffd98a">▶ Hear what a drop sounds like</h2>
    <p class="sub">Four real drops out of this studio — press play and hear yours before you make it.</p>
    <p class="sub" style="margin-bottom:4px"><b style="color:#fff">“Amara Cole”</b> — Style 1 · Hot Top 20 ending · Echo · Hip-Hop music</p>
    <audio controls preload="none" src="/drops/example/1.mp3" style="width:100%"></audio>
    <p class="sub" style="margin:12px 0 4px"><b style="color:#fff">“Mike Millzz”</b> — Style 3 · Hot Top 20 ending · Clean voice · House music</p>
    <audio controls preload="none" src="/drops/example/2.mp3" style="width:100%"></audio>
    <p class="sub" style="margin:12px 0 4px"><b style="color:#fff">“DJ Blaze”</b> — Style 4 · No-brand ending · Deep voice · R&amp;B music</p>
    <audio controls preload="none" src="/drops/example/3.mp3" style="width:100%"></audio>
    <p class="sub" style="margin:12px 0 4px"><b style="color:#fff">“Queen Nyla”</b> — Style 2 · Her own words ending · Radio voice · No music</p>
    <audio controls preload="none" src="/drops/example/4.mp3" style="width:100%"></audio>
  </div>

  <div id="dropGateProfile" class="panel" style="display:none">
    <h2 style="margin-top:0">Artists with a profile only</h2>
    <p class="sub">The Drop Studio is a free tool for Top 20 artists who have their profile loaded up. Type the email on your profile to open it.</p>
    ${errHtml}
    <form method="post" action="/drops/unlock">
      <label>Profile email<input name="email" type="email" required placeholder="you@example.com"></label>
      <button class="btn btn-blue btn-block" type="submit">Open the Drop Studio</button>
    </form>
    <p class="sub" style="margin-bottom:0">No profile yet? <a href="/profile" style="color:var(--accent);font-weight:700">Create yours \u2014 it\u2019s absolutely free \u2192</a></p>
  </div>

  <div id="dropGateApp" class="panel" style="display:none">
    <h2 style="margin-top:0">One more step \u2014 get the free app</h2>
    <p class="sub">The Drop Studio works inside the <b style="color:#fff">Top 20 app</b> on your phone. Download the app \u2014 <b style="color:#fff">it\u2019s absolutely FREE</b> \u2014 then open Top 20 from your home screen and come back to this page.</p>
    <button class="btn btn-blue btn-block" id="dropInstallBtn" type="button">\u2b07 Download the free app</button>
    <p class="sub" style="margin-bottom:0">On iPhone: tap <b style="color:#fff">Share</b>, then <b style="color:#fff">Add to Home Screen</b>. On Android the button above starts it \u2014 or use your browser menu: <b style="color:#fff">Install app</b>.</p>
  </div>

  <div id="dropStudio" style="display:none">
    <div class="panel" style="border:1px solid rgba(126,182,255,.55)">
      <h2 style="margin-top:0">Two ways to make your drop</h2>
      <p class="sub"><b style="color:#fff">Use our DJ voice</b> — pick a preset style, say your name, and the DJ voice does the rest. Or <b style="color:#fff">use your own voice</b> — record the whole drop yourself, say what you want (up to 20 seconds), and put our effects on it. Either way it is free — and you download it, because nothing is saved here.</p>
      <div>
        <button type="button" class="dropPick dropMode on" data-v="dj">🎙️ Use our DJ voice</button>
        <button type="button" class="dropPick dropMode" data-v="own">🗣️ Use my own voice</button>
      </div>
    </div>
    <div id="dropPresetWrap">
    <div class="panel">
      <h2 style="margin-top:0">1 \u00b7 Pick your style</h2>
      ${styleCards}
    </div>
    <div class="panel">
      <h2 style="margin-top:0">2 · Choose your ending</h2>
      <p class="sub">Every style can end with Hot Top 20 on it — or not. Making a drop for another DJ or a show somewhere else? Take the brand off, or say the ending yourself. Still free either way — it comes with your profile.</p>
      <div>
        <button type="button" class="dropPick dropEnd on" data-v="brand">Hot Top 20 ending</button>
        <button type="button" class="dropPick dropEnd" data-v="generic">DJ voice, no Hot Top 20</button>
        <button type="button" class="dropPick dropEnd" data-v="own">My own words</button>
        <button type="button" class="dropPick dropEnd" data-v="none">No ending</button>
      </div>
      <div id="dropEndRec" style="display:none;margin-top:8px">
        <p class="sub" style="margin-bottom:6px">Record your ending — like “on Power 105 with DJ Blaze!” Say it like you mean it.</p>
        <button class="btn btn-blue btn-block" id="dropEndBtn" type="button">● Record my ending</button>
        <p class="sub" id="dropEndState" style="margin:10px 0 6px">Not recorded yet.</p>
        <audio id="dropEndPrev" controls style="display:none;width:100%"></audio>
        <button type="button" id="dropEndDel" class="btn btn-block" style="display:none;background:#3a1620;color:#ff9db0;font-weight:700;margin-top:8px">🗑 Delete this ending</button>
      </div>
    </div>
    <div class="panel">
      <h2 style="margin-top:0">3 · Say your name</h2>
      <p class="sub" id="dropHint">${DROP_STYLES[0].hint}</p>
      <button class="btn btn-blue btn-block" id="dropRecBtn" type="button">\u25cf Record my name</button>
      <p class="sub" id="dropRecState" style="margin:10px 0 6px">Not recorded yet.</p>
      <audio id="dropNamePrev" controls style="display:none;width:100%"></audio>
      <button type="button" id="dropNameDel" class="btn btn-block" style="display:none;background:#3a1620;color:#ff9db0;font-weight:700;margin-top:8px">🗑 Delete this recording</button>
    </div>
    </div>
    <div class="panel" id="dropOwnPanel" style="display:none">
      <h2 style="margin-top:0">Record your whole drop</h2>
      <p class="sub">Say the whole drop in your own voice — your name, your DJ, your show, whatever you want — up to 20 seconds. Then pick your effect and your music below, same as always.</p>
      <button class="btn btn-blue btn-block" id="dropOwnBtn" type="button">● Record my drop</button>
      <p class="sub" id="dropOwnState" style="margin:10px 0 6px">Not recorded yet.</p>
      <audio id="dropOwnPrev" controls style="display:none;width:100%"></audio>
      <button type="button" id="dropOwnDel" class="btn btn-block" style="display:none;background:#3a1620;color:#ff9db0;font-weight:700;margin-top:8px">🗑 Delete this recording</button>
    </div>
    <div class="panel">
      <h2 style="margin-top:0">4 \u00b7 Pick your sound</h2>
      <p class="sub" style="margin-bottom:6px">Voice effect</p>
      <div>
        <button type="button" class="dropPick dropFx on" data-v="clean">Clean</button>
        <button type="button" class="dropPick dropFx" data-v="echo">Echo</button>
        <button type="button" class="dropPick dropFx" data-v="reverb">Reverb</button>
        <button type="button" class="dropPick dropFx" data-v="stutter">Stutter</button>
        <button type="button" class="dropPick dropFx" data-v="deep">Deep voice</button>
        <button type="button" class="dropPick dropFx" data-v="radio">Radio</button>
      </div>
      <div id="dropStutPanel" style="display:none">
        <p class="sub" style="margin:12px 0 6px">Put the stutter on</p>
        <div id="dropStutWhere">
          <button type="button" class="dropPick dropStutOn on" data-v="name">My name</button>
          <button type="button" class="dropPick dropStutOn" data-v="end">The end of the drop</button>
        </div>
        <p class="sub" style="margin:10px 0 6px">How much stutter — <span id="dropStutVal" style="color:#ffd98a;font-weight:800">4 repeats</span></p>
        <input type="range" id="dropStutAmt" min="2" max="6" step="1" value="4" style="width:100%">
      </div>
      <p class="sub" style="margin:12px 0 6px">Your voice volume — <span id="dropVolVal" style="color:#ffd98a;font-weight:800">100%</span></p>
      <input type="range" id="dropVol" min="50" max="150" step="5" value="100" style="width:100%">
      <p class="sub" style="margin:2px 0 0">Slide your voice up if the music is covering it, down if your voice is too hot. The music stays where it is — your voice moves.</p>
      <p class="sub" style="margin:12px 0 6px">Music under it</p>
      <div>
        <button type="button" class="dropPick dropBed on" data-v="none">No music</button>
        <button type="button" class="dropPick dropBed" data-v="hiphop">Hip-Hop</button>
        <button type="button" class="dropPick dropBed" data-v="rnb">R&amp;B</button>
        <button type="button" class="dropPick dropBed" data-v="house">House</button>
      </div>
    </div>
    <div class="panel">
      <h2 style="margin-top:0">5 \u00b7 Get your drop</h2>
      <button class="btn btn-blue btn-block" id="dropMakeBtn" type="button">🎙️ MAKE MY DROP \u2014 FREE</button>
      <p class="sub" id="dropMsg" style="margin:10px 0 6px"></p>
      <div id="dropResult" style="display:none">
        <audio id="dropPlayer" controls style="width:100%"></audio>
        <a id="dropDl" class="btn btn-block" href="#" download style="background:#ffd257;color:#131a2a;font-weight:800;text-align:center;margin-top:10px">\u2b07 Download my drop</a>
        <p class="sub" style="margin-top:10px">\u26a0\ufe0f Nothing is saved on Top 20 \u2014 download your drop now, because if you leave this page it\u2019s gone. Making another one is free, every time.</p>
        <p class="sub" style="margin-bottom:0">It\u2019s yours \u2014 play it in your mixes, your intros, anywhere.</p>
      </div>
    </div>
  </div>
  <style>
    .dropPick{border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.06);color:#fff;border-radius:999px;padding:9px 14px;margin:0 6px 8px 0;cursor:pointer;font-weight:700}
    .dropPick.on{background:#ffd257;color:#131a2a;border-color:#ffd257}
    button.dropStyle{border-radius:14px}
    button.dropStyle.on{background:rgba(255,210,87,.10);color:#fff;border-color:#ffd257}
  </style>
  <script>
  (function () {
    var PROFILE_OK = ${profileOk ? "true" : "false"};
    var IS_ADMIN = ${isAdm ? "true" : "false"};
    var standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    var gateProfile = document.getElementById("dropGateProfile");
    var gateApp = document.getElementById("dropGateApp");
    var studio = document.getElementById("dropStudio");
    if (!PROFILE_OK) { gateProfile.style.display = "block"; }
    else if (!standalone && !IS_ADMIN) { gateApp.style.display = "block"; }
    else { studio.style.display = "block"; }
    var installBtn = document.getElementById("dropInstallBtn");
    if (installBtn) installBtn.addEventListener("click", function () {
      var chip = document.getElementById("appChip");
      if (chip) { chip.click(); window.scrollTo(0, 0); }
    });
    var HINTS = { 1: "Say just your name, strong and clear \u2014 the studio adds everything around it.", 2: "Say just your name, smooth and easy.", 3: "Say your name like a DJ tag \u2014 bring the energy!", 4: "Say just your name, hyped up.", 5: "Say just your name, confident, like you mean it." };
    var selStyle = 1, selFx = "clean", selBed = "none", selEnding = "brand", endBlob = null, selMode = "dj", ownBlob = null, selVol = 1, selStutOn = "name", selStutAmt = 4;
    function pickWire(cls, attr, set) {
      var btns = document.querySelectorAll("." + cls);
      btns.forEach(function (b) { b.addEventListener("click", function () {
        var wasOn = b.classList.contains("on");
        btns.forEach(function (x) { x.classList.remove("on"); });
        b.classList.add("on"); set(b.getAttribute(attr), wasOn);
      }); });
    }
    pickWire("dropStyle", "data-n", function (v) { selStyle = Number(v); document.getElementById("dropHint").textContent = HINTS[selStyle] || HINTS[1]; maybeAutoMake(); });
    document.querySelectorAll(".dropStyle")[0].classList.add("on");
    var endRec = document.getElementById("dropEndRec");
    pickWire("dropEnd", "data-v", function (v) { selEnding = v; endRec.style.display = v === "own" ? "block" : "none"; maybeAutoMake(); });
    var endBtn = document.getElementById("dropEndBtn");
    var endState = document.getElementById("dropEndState");
    var endPrev = document.getElementById("dropEndPrev");
    var endRec2 = null, endChunks = [], endStream = null, endTimer = null, endSecs = 0;
    endBtn.addEventListener("click", function () {
      if (endRec2 && endRec2.state === "recording") { endRec2.stop(); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { endState.textContent = "This browser can’t record — open Top 20 in the app and try again."; return; }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        endStream = stream; endChunks = [];
        endRec2 = new MediaRecorder(stream);
        endRec2.ondataavailable = function (e) { if (e.data && e.data.size) endChunks.push(e.data); };
        endRec2.onstop = function () {
          clearInterval(endTimer);
          if (endStream) endStream.getTracks().forEach(function (t) { t.stop(); });
          endBlob = new Blob(endChunks, { type: endRec2.mimeType || "audio/webm" });
          endPrev.src = URL.createObjectURL(endBlob); endPrev.style.display = "block";
          endBtn.textContent = "↻ Record it again";
          endState.textContent = "Got it — that’s your ending.";
          document.getElementById("dropEndDel").style.display = "block";
          maybeAutoMake();
        };
        endRec2.start(); endSecs = 0;
        endBtn.textContent = "⏹ Stop";
        endState.textContent = "Recording… say your ending!";
        endTimer = setInterval(function () {
          endSecs++;
          endState.textContent = "Recording… " + endSecs + "s — say your ending!";
          if (endSecs >= 20 && endRec2 && endRec2.state === "recording") endRec2.stop();
        }, 1000);
      }).catch(function () { endState.textContent = "The mic was blocked — allow the microphone and try again."; });
    });
    pickWire("dropFx", "data-v", function (v, wasOn) { if (wasOn) { stopAllAudio(); return; } selFx = v; document.getElementById("dropStutPanel").style.display = v === "stutter" ? "block" : "none"; maybeAutoMake(); });
    pickWire("dropStutOn", "data-v", function (v) { selStutOn = v; maybeAutoMake(); });
    var stutSlider = document.getElementById("dropStutAmt");
    stutSlider.addEventListener("input", function () {
      selStutAmt = Number(stutSlider.value);
      document.getElementById("dropStutVal").textContent = stutSlider.value + " repeats";
    });
    stutSlider.addEventListener("change", function () { maybeAutoMake(); });
    pickWire("dropBed", "data-v", function (v, wasOn) { if (wasOn) { stopAllAudio(); return; } selBed = v; maybeAutoMake(); });
    var volSlider = document.getElementById("dropVol");
    volSlider.addEventListener("input", function () {
      selVol = Number(volSlider.value) / 100;
      document.getElementById("dropVolVal").textContent = volSlider.value + "%";
    });
    volSlider.addEventListener("change", function () { maybeAutoMake(); });
    var recBtn = document.getElementById("dropRecBtn");
    var recState = document.getElementById("dropRecState");
    var prev = document.getElementById("dropNamePrev");
    var mediaRec = null, recChunks = [], nameBlob = null, recStream = null, recTimer = null, recSecs = 0;
    recBtn.addEventListener("click", function () {
      if (mediaRec && mediaRec.state === "recording") { mediaRec.stop(); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { recState.textContent = "This browser can\u2019t record \u2014 open Top 20 in the app and try again."; return; }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        recStream = stream; recChunks = [];
        mediaRec = new MediaRecorder(stream);
        mediaRec.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
        mediaRec.onstop = function () {
          clearInterval(recTimer);
          if (recStream) recStream.getTracks().forEach(function (t) { t.stop(); });
          nameBlob = new Blob(recChunks, { type: mediaRec.mimeType || "audio/webm" });
          prev.src = URL.createObjectURL(nameBlob); prev.style.display = "block";
          recBtn.textContent = "\u21bb Record it again";
          recState.textContent = "Got it \u2014 your drop is building below with your picks on it. Tap an effect or the music and you\u2019ll hear it change.";
          document.getElementById("dropNameDel").style.display = "block";
          maybeAutoMake();
        };
        mediaRec.start(); recSecs = 0;
        recBtn.textContent = "\u23f9 Stop";
        recState.textContent = "Recording\u2026 say your name!";
        recTimer = setInterval(function () {
          recSecs++;
          recState.textContent = "Recording\u2026 " + recSecs + "s \u2014 say your name!";
          if (recSecs >= 20 && mediaRec && mediaRec.state === "recording") mediaRec.stop();
        }, 1000);
      }).catch(function () { recState.textContent = "The mic was blocked \u2014 allow the microphone and try again."; });
    });
    var presetWrap = document.getElementById("dropPresetWrap");
    var ownPanel = document.getElementById("dropOwnPanel");
    pickWire("dropMode", "data-v", function (v) {
      selMode = v;
      presetWrap.style.display = v === "dj" ? "block" : "none";
      ownPanel.style.display = v === "own" ? "block" : "none";
      document.getElementById("dropStutWhere").style.display = v === "own" ? "none" : "block";
      maybeAutoMake();
    });
    var ownBtn = document.getElementById("dropOwnBtn");
    var ownState = document.getElementById("dropOwnState");
    var ownPrev = document.getElementById("dropOwnPrev");
    var ownRec = null, ownChunks = [], ownStream = null, ownTimer = null, ownSecs = 0;
    ownBtn.addEventListener("click", function () {
      if (ownRec && ownRec.state === "recording") { ownRec.stop(); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { ownState.textContent = "This browser can’t record — open Top 20 in the app and try again."; return; }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        ownStream = stream; ownChunks = [];
        ownRec = new MediaRecorder(stream);
        ownRec.ondataavailable = function (e) { if (e.data && e.data.size) ownChunks.push(e.data); };
        ownRec.onstop = function () {
          clearInterval(ownTimer);
          if (ownStream) ownStream.getTracks().forEach(function (t) { t.stop(); });
          ownBlob = new Blob(ownChunks, { type: ownRec.mimeType || "audio/webm" });
          ownPrev.src = URL.createObjectURL(ownBlob); ownPrev.style.display = "block";
          ownBtn.textContent = "↻ Record it again";
          ownState.textContent = "Got it — that’s your drop, building below with your picks on it. Tap an effect or the music and you’ll hear it change.";
          document.getElementById("dropOwnDel").style.display = "block";
          maybeAutoMake();
        };
        ownRec.start(); ownSecs = 0;
        ownBtn.textContent = "⏹ Stop";
        ownState.textContent = "Recording… say your whole drop!";
        ownTimer = setInterval(function () {
          ownSecs++;
          ownState.textContent = "Recording… " + ownSecs + "s of 20 — say your whole drop!";
          if (ownSecs >= 20 && ownRec && ownRec.state === "recording") ownRec.stop();
        }, 1000);
      }).catch(function () { ownState.textContent = "The mic was blocked — allow the microphone and try again."; });
    });
    var makeBtn = document.getElementById("dropMakeBtn");
    var msg = document.getElementById("dropMsg");
    var result = document.getElementById("dropResult");
    var player = document.getElementById("dropPlayer");
    var dl = document.getElementById("dropDl");
    function stopAllAudio() {
      document.querySelectorAll("audio").forEach(function (a) { try { a.pause(); } catch (e) {} });
    }
    document.querySelectorAll("audio").forEach(function (a) {
      a.addEventListener("play", function () {
        document.querySelectorAll("audio").forEach(function (x) { if (x !== a) { try { x.pause(); } catch (e) {} } });
      });
    });
    var makeSeq = 0;
    function doMake(auto) {
      var fd = new FormData();
      if (selMode === "own") {
        if (!ownBlob) { if (!auto) msg.textContent = "Record your drop first, then make it."; return; }
        fd.append("ownclip", ownBlob, "own.webm");
        fd.append("mode", "own");
      } else {
        if (!nameBlob) { if (!auto) msg.textContent = "Record your name first (step 3), then make your drop."; return; }
        if (selEnding === "own" && !endBlob) { if (!auto) msg.textContent = "Record your ending first (step 2), or pick a different ending."; return; }
        fd.append("nameclip", nameBlob, "name.webm");
        if (selEnding === "own" && endBlob) fd.append("endclip", endBlob, "ending.webm");
        fd.append("mode", "dj");
      }
      fd.append("style", String(selStyle)); fd.append("effect", selFx); fd.append("bed", selBed); fd.append("ending", selEnding); fd.append("vol", String(selVol)); fd.append("stutterOn", selStutOn); fd.append("stutterAmt", String(selStutAmt));
      var seq = ++makeSeq;
      makeBtn.disabled = true; msg.textContent = "Making your drop…";
      fetch("/drops/make", { method: "POST", body: fd }).then(function (r) { return r.json(); }).then(function (j) {
        if (seq !== makeSeq) return;
        makeBtn.disabled = false;
        if (!j || !j.url) { msg.textContent = (j && j.error) || "Something went wrong — try again."; return; }
        msg.textContent = "That’s your drop with your picks on it — tap another effect or music and hear it change.";
        result.style.display = "block";
        player.src = j.url; dl.href = j.url + "?dl=1";
        if (auto) { var p = player.play(); if (p && p.catch) p.catch(function () {}); }
      }).catch(function () { if (seq !== makeSeq) return; makeBtn.disabled = false; msg.textContent = "Something went wrong — try again."; });
    }
    function maybeAutoMake() {
      if (selMode === "own") { if (ownBlob) doMake(true); }
      else if (nameBlob && !(selEnding === "own" && !endBlob)) doMake(true);
    }
    makeBtn.addEventListener("click", function () { doMake(false); });
    document.getElementById("dropNameDel").addEventListener("click", function () {
      nameBlob = null;
      prev.style.display = "none"; prev.removeAttribute("src");
      document.getElementById("dropNameDel").style.display = "none";
      recBtn.textContent = "● Record my name";
      recState.textContent = "Deleted — it’s gone. Record again whenever you’re ready.";
    });
    document.getElementById("dropEndDel").addEventListener("click", function () {
      endBlob = null;
      endPrev.style.display = "none"; endPrev.removeAttribute("src");
      document.getElementById("dropEndDel").style.display = "none";
      endBtn.textContent = "● Record my ending";
      endState.textContent = "Deleted — it’s gone. Record again whenever you’re ready.";
    });
    document.getElementById("dropOwnDel").addEventListener("click", function () {
      ownBlob = null;
      ownPrev.style.display = "none"; ownPrev.removeAttribute("src");
      document.getElementById("dropOwnDel").style.display = "none";
      ownBtn.textContent = "● Record my drop";
      ownState.textContent = "Deleted — it’s gone. Record again whenever you’re ready.";
    });
  })();
  </script>`;
  res.send(layout("DJ Drop Studio", "", body));
});
app.post("/drops/unlock", (req, res) => {
  const email = String((req.body || {}).email || "").trim().toLowerCase();
  const user = email ? db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email) : null;
  if (!user || !hasProfile(user)) return res.redirect("/drops?err=1");
  res.cookie("t20_drop", user.id + "-" + dropSig(user.id), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
  return res.redirect("/drops");
});
const dropUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
app.post("/drops/make", dropUpload.fields([{ name: "nameclip", maxCount: 1 }, { name: "endclip", maxCount: 1 }, { name: "ownclip", maxCount: 1 }]), (req, res) => {
  const artist = dropArtist(req);
  if (!artist) return res.status(403).json({ error: "The Drop Studio is for artists with a Top 20 profile." });
  const style = [1, 2, 3, 4, 5].includes(Number(req.body.style)) ? Number(req.body.style) : 1;
  const effect = ["clean", "echo", "reverb", "stutter", "deep", "radio"].includes(req.body.effect) ? req.body.effect : "clean";
  const bed = ["none", "hiphop", "rnb", "house"].includes(req.body.bed) ? req.body.bed : "none";
  const vol = Math.min(1.5, Math.max(0.5, Number(req.body.vol) || 1));
  const stutterOn = req.body.stutterOn === "name" ? "name" : "end";
  const stutterAmt = Math.min(6, Math.max(2, parseInt(req.body.stutterAmt, 10) || 4));
  // Pick where the stutter chops: the loudest slice-length window of
  // the clip (from 10% in), snapped to a nearby zero crossing. Falls
  // back to the old end-of-clip slice if the WAV can't be read.
  const sliceStartFor = (wavPath, dur, sl) => {
    try {
      const buf = fs.readFileSync(wavPath);
      let off = 12, dataOff = -1, dataLen = 0;
      while (off + 8 <= buf.length) {
        const id = buf.toString("ascii", off, off + 4);
        const len = buf.readUInt32LE(off + 4);
        if (id === "data") { dataOff = off + 8; dataLen = len; break; }
        off += 8 + len + (len % 2);
      }
      if (dataOff < 0) return Math.max(0, dur - sl);
      const n = Math.min(Math.floor(dataLen / 4), Math.floor(dur * 44100));
      const win = Math.max(1, Math.floor(sl * 44100));
      const lo = Math.floor(dur * 0.10 * 44100);
      const hi = Math.max(lo, n - win);
      let best = -1, bestStart = hi;
      for (let s = lo; s <= hi; s += 220) {
        let sum = 0, cnt = 0;
        for (let i = s; i < s + win; i += 4) {
          const v = (buf.readInt16LE(dataOff + i * 4) + buf.readInt16LE(dataOff + i * 4 + 2)) / 2;
          sum += v * v; cnt++;
        }
        const e = cnt ? sum / cnt : 0;
        if (e > best) { best = e; bestStart = s; }
      }
      for (let d = 0; d + 4 <= 441 * 4 && bestStart * 4 + d + 4 <= dataLen; d += 4) {
        const a = buf.readInt16LE(dataOff + bestStart * 4 + d);
        const b = buf.readInt16LE(dataOff + bestStart * 4 + d + 4);
        if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) { bestStart += d / 4; break; }
      }
      return bestStart / 44100;
    } catch (e) { return Math.max(0, dur - sl); }
  };
  if (req.body.mode === "own") {
    const ownFile = req.files && req.files.ownclip && req.files.ownclip[0];
    if (!ownFile || !ownFile.buffer || ownFile.buffer.length < 1000) return res.status(400).json({ error: "Record your drop first, then make it." });
    const dir0 = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "drop-"));
    try {
      const raw0 = path.join(dir0, "own-in");
      fs.writeFileSync(raw0, ownFile.buffer);
      const conv0 = (inp, outp, af) => { try { return execFileSync("ffmpeg", ["-y", "-v", "error", "-i", inp].concat(af ? ["-af", af] : []).concat(["-ar", "44100", "-ac", "2", outp])); } catch (e2) { e2.step = "conv:" + outp.split("/").pop(); throw e2; } };
      const dur0 = (p) => { try { return Number(JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", p], { encoding: "utf8" })).format.duration || 0); } catch (e2) { e2.step = "probe:" + p.split("/").pop(); throw e2; } };
      const ownW = path.join(dir0, "own.wav");
      conv0(raw0, ownW, "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,areverse");
      const od = dur0(ownW);
      if (!(od >= 0.3) || od > 20) return res.status(400).json({ error: "That recording doesn’t sound right — say your drop nice and clear, up to 20 seconds." });
      const FX0 = {
        clean: "acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
        reverb: "aecho=0.85:0.5:29|47|71|103|149|211:0.46|0.4|0.34|0.28|0.22|0.16,lowpass=f=7000,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
        echo: "aecho=0.8:0.75:70|110:0.35|0.25,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
        deep: "asetrate=35280,aresample=44100,atempo=1.25,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
        radio: "highpass=f=350,lowpass=f=3200,acompressor=threshold=-12dB:ratio=6:attack=5:release=100",
      };
      const total0 = (od + 0.7).toFixed(2);
      const run0 = (step, a) => { try { return execFileSync("ffmpeg", a); } catch (e2) { e2.step = step; throw e2; } };
      const args0 = ["-y", "-v", "error", "-i", ownW, "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo"];
      let graph0 = "[1:a]atrim=0:0.7,asetpts=PTS-STARTPTS[tail];[0:a][tail]concat=n=2:v=0:a=1[v0];";
      let bedTotal0 = total0;
      if (effect === "stutter") {
        const sl0 = Math.min(0.32, od / 4);
        const slSamples0 = Math.round(sl0 * 44100);
        const startSamples0 = Math.round(sliceStartFor(ownW, od, sl0) * 44100);
        bedTotal0 = (Number(total0) + stutterAmt * sl0).toFixed(2);
        graph0 += "[v0]aloop=loop=" + stutterAmt + ":size=" + slSamples0 + ":start=" + startSamples0 + ",acompressor=threshold=-18dB:ratio=3:attack=10:release=120,volume=" + vol + "[voice]";
      } else {
        graph0 += "[v0]" + FX0[effect] + ",volume=" + vol + "[voice]";
      }
      if (bed !== "none" && DROP["bed-" + bed]) {
        const bedP0 = path.join(dir0, "bed.mp3");
        fs.writeFileSync(bedP0, DROP["bed-" + bed]);
        args0.push("-stream_loop", "-1", "-i", bedP0);
        const fade0 = Math.max(0, Number(bedTotal0) - 0.9).toFixed(2);
        graph0 += ";[2:a]atrim=0:" + bedTotal0 + ",volume=0.60,afade=t=out:st=" + fade0 + ":d=0.9[bedm];[voice][bedm]amix=inputs=2:duration=first[out]";
      } else {
        graph0 += ";[voice]anull[out]";
      }
      const mix0 = path.join(dir0, "mix.wav");
      const out0 = path.join(dir0, "drop.mp3");
      args0.push("-filter_complex", graph0, "-map", "[out]", "-c:a", "pcm_s16le", mix0);
      run0("mix", args0);
      run0("loudnorm", ["-y", "-v", "error", "-i", mix0, "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-c:a", "libmp3lame", "-b:a", "192k", out0]);
      const buf0 = fs.readFileSync(out0);
      const token0 = crypto.randomBytes(9).toString("hex");
      const now0 = Date.now();
      for (const [k, v] of DROP_FILES) if (now0 - v.ts > 20 * 60 * 1000) DROP_FILES.delete(k);
      DROP_FILES.set(token0, { buf: buf0, ts: now0 });
      return res.json({ url: "/drops/file/" + token0 + ".mp3" });
    } catch (e) {
      return res.status(500).json({ error: "The drop couldn’t be made — try recording again.", hint: String((e && e.step) || "?") + " | " + String((e && e.stderr) || (e && e.message) || "").slice(-240) });
    } finally {
      try { fs.rmSync(dir0, { recursive: true, force: true }); } catch (e) {}
    }
  }
  const nameFile = req.files && req.files.nameclip && req.files.nameclip[0];
  if (!nameFile || !nameFile.buffer || nameFile.buffer.length < 1000) return res.status(400).json({ error: "Record your name first, then make your drop." });
  const ending = ["brand", "generic", "own", "none"].includes(req.body.ending) ? req.body.ending : "brand";
  const endFile = req.files && req.files.endclip && req.files.endclip[0];
  if (ending === "own" && (!endFile || !endFile.buffer || endFile.buffer.length < 1000)) return res.status(400).json({ error: "Record your ending, or pick a different ending." });
  if (!DROP["frame-" + style + "a"]) return res.status(500).json({ error: "That style is not ready yet." });
  if (ending === "brand" && !DROP["frame-" + style + "b"]) return res.status(500).json({ error: "That style is not ready yet." });
  if (ending === "generic" && !DROP["frame-" + style + "g"]) return res.status(500).json({ error: "That style is not ready yet." });
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "drop-"));
  try {
    const introP = path.join(dir, "intro.mp3");
    fs.writeFileSync(introP, DROP["frame-" + style + "a"]);
    const nameRaw = path.join(dir, "name-in");
    fs.writeFileSync(nameRaw, nameFile.buffer);
    let outroP = null;
    if (ending === "brand" || ending === "generic") {
      outroP = path.join(dir, "outro.mp3");
      fs.writeFileSync(outroP, DROP["frame-" + style + (ending === "brand" ? "b" : "g")]);
    } else if (ending === "own") {
      outroP = path.join(dir, "end-in");
      fs.writeFileSync(outroP, endFile.buffer);
    }
    const conv = (inp, outp, af) => { try { return execFileSync("ffmpeg", ["-y", "-v", "error", "-i", inp].concat(af ? ["-af", af] : []).concat(["-ar", "44100", "-ac", "2", outp])); } catch (e2) { e2.step = "conv:" + outp.split("/").pop(); throw e2; } };
    const introW = path.join(dir, "intro.wav"), nameW = path.join(dir, "name.wav");
    let outroW = null;
    const TRIMAF = "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,areverse";
    conv(introP, introW);
    conv(nameRaw, nameW, TRIMAF);
    if (outroP) {
      outroW = path.join(dir, "outro.wav");
      if (ending === "own") conv(outroP, outroW, TRIMAF); else conv(outroP, outroW);
    }
    const durOf = (p) => { try { return Number(JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", p], { encoding: "utf8" })).format.duration || 0); } catch (e2) { e2.step = "probe:" + p.split("/").pop(); throw e2; } };
    const nameDur = durOf(nameW);
    if (!(nameDur >= 0.3) || nameDur > 20) return res.status(400).json({ error: "That recording doesn\u2019t sound right \u2014 say just your name, nice and clear, and try again." });
    let outroDur = 0;
    if (outroW) {
      outroDur = durOf(outroW);
      if (ending === "own" && (!(outroDur >= 0.3) || outroDur > 20)) return res.status(400).json({ error: "That ending doesn\u2019t sound right \u2014 record it again, nice and clear." });
    }
    const FX = {
      clean: "acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
      reverb: "aecho=0.85:0.5:29|47|71|103|149|211:0.46|0.4|0.34|0.28|0.22|0.16,lowpass=f=7000,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
      echo: "aecho=0.8:0.75:70|110:0.35|0.25,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
      deep: "asetrate=35280,aresample=44100,atempo=1.25,acompressor=threshold=-18dB:ratio=3:attack=10:release=120",
      radio: "highpass=f=350,lowpass=f=3200,acompressor=threshold=-12dB:ratio=6:attack=5:release=100",
    };
    const total = (durOf(introW) + 0.13 + nameDur + (outroW ? 0.13 + outroDur : 0) + 0.7).toFixed(2);
    const outP = path.join(dir, "drop.mp3");
    const run = (step, args2) => { try { return execFileSync("ffmpeg", args2); } catch (e2) { e2.step = step; throw e2; } };
    const inputs = [introW, nameW];
    if (outroW) inputs.push(outroW);
    const lavfiIdx = inputs.length;
    const args = ["-y", "-v", "error"];
    for (const f of inputs) args.push("-i", f);
    args.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");
    let graph = "[" + lavfiIdx + ":a]asplit=" + (outroW ? "3[g0][g1][t0]" : "2[g0][t0]") + ";[g0]atrim=0:0.13,asetpts=PTS-STARTPTS[gapA];" + (outroW ? "[g1]atrim=0:0.13,asetpts=PTS-STARTPTS[gapB];" : "") + "[t0]atrim=0:0.7,asetpts=PTS-STARTPTS[tail];";
    const segs = ["[0:a]", "[gapA]", "[1:a]"];
    if (outroW) segs.push("[gapB]", "[2:a]");
    segs.push("[tail]");
    let bedTotal = total;
    if (effect === "stutter" && stutterOn === "name") {
      const slN = Math.min(0.32, nameDur / 4);
      const slSamplesN = Math.round(slN * 44100);
      const startSamplesN = Math.round(sliceStartFor(nameW, nameDur, slN) * 44100);
      bedTotal = (Number(total) + stutterAmt * slN).toFixed(2);
      const segsN = segs.map(function (s) { return s === "[1:a]" ? "[nm]" : s; });
      graph += "[1:a]aloop=loop=" + stutterAmt + ":size=" + slSamplesN + ":start=" + startSamplesN + "[nm];" + segsN.join("") + "concat=n=" + segsN.length + ":v=0:a=1[v0];[v0]acompressor=threshold=-18dB:ratio=3:attack=10:release=120,volume=" + vol + "[voice]";
    } else if (effect === "stutter") {
      const voiceEnd = Number(total) - 0.7;
      const tgtW = outroW || nameW;
      const tgtDur = outroW ? outroDur : nameDur;
      const sl = Math.min(0.32, tgtDur / 4);
      const slSamples = Math.round(sl * 44100);
      const startSamples = Math.round(((voiceEnd - tgtDur) + sliceStartFor(tgtW, tgtDur, sl)) * 44100);
      bedTotal = (Number(total) + stutterAmt * sl).toFixed(2);
      graph += segs.join("") + "concat=n=" + segs.length + ":v=0:a=1[v0];[v0]aloop=loop=" + stutterAmt + ":size=" + slSamples + ":start=" + startSamples + ",acompressor=threshold=-18dB:ratio=3:attack=10:release=120,volume=" + vol + "[voice]";
    } else {
      graph += segs.join("") + "concat=n=" + segs.length + ":v=0:a=1[v0];[v0]" + FX[effect] + ",volume=" + vol + "[voice]";
    }
    if (bed !== "none" && DROP["bed-" + bed]) {
      const bedP = path.join(dir, "bed.mp3");
      fs.writeFileSync(bedP, DROP["bed-" + bed]);
      args.push("-stream_loop", "-1", "-i", bedP);
      const bedIdx = lavfiIdx + 1;
      const fadeStart = Math.max(0, Number(bedTotal) - 0.9).toFixed(2);
      graph += ";[" + bedIdx + ":a]atrim=0:" + bedTotal + ",volume=0.60,afade=t=out:st=" + fadeStart + ":d=0.9[bedm];[voice][bedm]amix=inputs=2:duration=first[out]";
    } else {
      graph += ";[voice]anull[out]";
    }
    // Pass 1 renders the mix to WAV; pass 2 applies loudnorm on a plain
    // file input (kept separate from the complex graph for the live
    // ffmpeg 5.1, Nov 8, 2026).
    const mixP = path.join(dir, "mix.wav");
    args.push("-filter_complex", graph, "-map", "[out]", "-c:a", "pcm_s16le", mixP);
    run("mix", args);
    run("loudnorm", ["-y", "-v", "error", "-i", mixP, "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-c:a", "libmp3lame", "-b:a", "192k", outP]);
    const buf = fs.readFileSync(outP);
    const token = crypto.randomBytes(9).toString("hex");
    const now = Date.now();
    for (const [k, v] of DROP_FILES) if (now - v.ts > 20 * 60 * 1000) DROP_FILES.delete(k);
    DROP_FILES.set(token, { buf, ts: now });
    return res.json({ url: "/drops/file/" + token + ".mp3" });
  } catch (e) {
    return res.status(500).json({ error: "The drop couldn\u2019t be made \u2014 try recording again.", hint: String((e && e.step) || "?") + " | " + String((e && e.stderr) || (e && e.message) || "").slice(-240) });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});
app.get("/drops/example/:n", (req, res) => {
  const b = DROP["example-" + String(req.params.n || "").replace(/\.mp3$/i, "")];
  if (!b) return res.status(404).end();
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "public, max-age=86400");
  return res.send(b);
});
app.get("/drops/file/:token", (req, res) => {
  const token = String(req.params.token || "").replace(/\.mp3$/i, "");
  const hit = DROP_FILES.get(token);
  if (!hit) return res.status(404).end();
  res.setHeader("Content-Type", "audio/mpeg");
  if (req.query.dl) res.setHeader("Content-Disposition", "attachment; filename=\"hot-top-20-dj-drop.mp3\"");
  return res.send(hit.buf);
});
app.get("/pcard/:id.jpg", async (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!user || !hasProfile(user)) return res.status(404).end();
  const songs = db.prepare("SELECT id, cover_path FROM songs WHERE artist_id = ? AND status = 'live' ORDER BY id").all(user.id);
  // The card's face (owner, Nov 1, 2026): the ALBUM COVER of the artist's
  // record on Top 20 leads — that's the artwork people recognize and
  // look the artist up by, the way real labels push the cover, not the
  // profile picture (which for some artists is just a label logo). The
  // best-standing song's cover goes first; the profile photo is the
  // fallback for an artist with no song live yet.
  let standingLine = null, bestSongId = null;
  try {
    let bestRow = null, bestScore = null;
    for (const s of songs) {
      const row = sharecard.headlineStanding(db, s.id);
      if (!row) continue;
      const score = [row.level === "national" && row.genre === "Overall" ? 0 : row.level === "national" ? 1 : 2, row.rank];
      if (!bestScore || score[0] < bestScore[0] || (score[0] === bestScore[0] && score[1] < bestScore[1])) { bestRow = row; bestScore = score; bestSongId = s.id; }
    }
    if (bestRow) standingLine = `#${bestRow.rank} · ${sharecard.chartLabelText(bestRow)} · TOP ${bestRow.rank <= 20 ? 20 : 100}`;
    if (!bestSongId && songs.length) bestSongId = songs[0].id;
  } catch { standingLine = null; }
  const bestCover = bestSongId ? (songs.find((s) => s.id === bestSongId) || {}).cover_path : null;
  const candidates = [bestCover, ...songs.map((s) => s.cover_path), user.photo_path].filter((v, i, a) => v && a.indexOf(v) === i);
  let imageAbs = null, tmpFile = null;
  for (const cand of candidates) {
    const local = [path.join(__dirname, "public", cand), path.join(__dirname, cand)].find((p) => fs.existsSync(p));
    if (local) { imageAbs = local; break; }
    if (storage.configured()) {
      try {
        const bytes = await storage.getObject(String(cand).replace(/^\//, ""));
        if (bytes && bytes.length) {
          const ext = (path.extname(cand) || ".jpg").toLowerCase();
          tmpFile = path.join(require("node:os").tmpdir(), `pcard-src-${user.id}${ext}`);
          fs.writeFileSync(tmpFile, bytes);
          imageAbs = tmpFile;
          break;
        }
      } catch { /* try the next candidate */ }
    }
  }
  try {
    const buf = await sharecard.renderProfileCard({
      userId: user.id, name: user.name, city: user.city, state: user.state,
      genre: genreDisplay(user), imageAbs, standingLine,
    });
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(buf);
  } catch {
    if (candidates[0]) return res.redirect(candidates[0]);
    return res.redirect("/fb-poster.jpg");
  } finally {
    if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* temp cleanup */ } }
  }
});

// Booth track stream (owner, Nov 17, 2026): the DJ Booth plays its
// songs through this route so the audio is SAME-ORIGIN. Uploaded songs
// otherwise redirect to the R2 bucket (cross-origin, no CORS), and a
// Web Audio media-element tap silences cross-origin audio outright —
// the booth's live VU meter needs the tap, so the booth's songs come
// home through here: the local file when it is on disk, otherwise the
// bucket copy streamed through, with Range support for the booth's
// join-live seeking.
app.get("/booth/track/:id", async (req, res) => {
  try {
    const song = db.prepare("SELECT audio_path FROM songs WHERE id = ? AND status = 'live'").get(parseInt(req.params.id, 10));
    if (!song || !song.audio_path) return res.status(404).end();
    const ap = String(song.audio_path);
    const localFile = path.join(PUBLIC_DIR, "." + ap);
    if (ap.startsWith("/") && !ap.includes("..") && localFile.startsWith(PUBLIC_DIR) && fs.existsSync(localFile)) {
      return res.sendFile(localFile);
    }
    if (ap.startsWith("/uploads/") && storage.configured()) {
      const key = "uploads/" + ap.slice("/uploads/".length);
      if (req.method === "HEAD") {
        const h = await storage.headObject(key);
        if (!h) return res.status(404).end();
        res.set("Content-Type", h.contentType || "audio/mpeg");
        res.set("Content-Length", String(h.size || 0));
        res.set("Accept-Ranges", "bytes");
        return res.end();
      }
      const url = storage.presignGet(key, 3600);
      if (!url) return res.status(404).end();
      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 15000);
      let up;
      try { up = await fetch(url, { headers, signal: ctl.signal }); } finally { clearTimeout(t); }
      if (!up.ok && up.status !== 206) return res.status(502).end();
      res.status(up.status);
      for (const hn of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const v = up.headers.get(hn);
        if (v) res.set(hn, v);
      }
      res.set("Cache-Control", "no-store");
      if (!up.body) return res.end();
      const { Readable } = require("node:stream");
      const ns = Readable.fromWeb(up.body);
      req.on("close", () => { try { ns.destroy(); } catch (e) {} });
      ns.pipe(res);
      return;
    }
    return res.status(404).end();
  } catch (e) { try { res.status(500).end(); } catch (_) {} }
});

app.get("/song/:id", (req, res) => {
  const song = db.prepare(`
    SELECT s.*, u.name AS artist, u.city, u.state, u.email
    FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ?
  `).get(req.params.id);
  if (!song) return res.status(404).send(layout("Not found", "", `<div class="panel"><h2>Song not found</h2></div>`));
  const judge = db.prepare("SELECT * FROM judge_scores WHERE song_id = ?").get(song.id);
  const eng = {};
  for (const r of db.prepare("SELECT type, count FROM engagements WHERE song_id = ?").all(song.id)) eng[r.type] = r.count;
  const fanBonus = supportBonus(eng.like || 0, eng.share || 0);
  const dc = daysCharted(song.id);
  const dcNew = dc.days > 0 && dc.first === latestChartDate(db);
  // The DJ call on this page (owner, Nov 2, 2026: EVERY ranked song is
  // announced, Top 20 and the bucket alike) — the song's National Overall
  // standing drives the call, same as on the artist profile.
  const annDate = latestChartDate(db);
  const annRow = annDate ? db.prepare(
    "SELECT rank FROM chart_entries WHERE song_id = ? AND chart_date = ? AND level = 'national' AND genre = 'Overall' AND region_key = 'ALL'"
  ).get(song.id, annDate) : null;
  let songAnn = { mode: "", rank: 0, days: 0, fresh: false };
  if (annRow && annRow.rank <= 20) {
    songAnn = { mode: "top20", rank: annRow.rank, days: dc.days, fresh: dcNew };
  } else if (annRow && annRow.rank <= 100) {
    const bdc = daysOnChart(song.id, "national", OVERALL, "ALL", 100, annDate);
    songAnn = { mode: "bucket", rank: annRow.rank, days: bdc.days, fresh: bdc.fresh };
  }
  const { ranks } = songRanks(song.id);
  // Share-my-position (Dale's spec): the headline standing drives the
  // badge on this page, the words in the share sheet, and the card image
  // other sites show. No standing in the Top 100 — no badge, plain share.
  const headline = sharecard.headlineStanding(db, song.id);
  const headlineLabel = headline ? sharecard.chartLabelText(headline) : null;
  const headlineTier = headline ? (headline.rank <= 20 ? 20 : 100) : null;
  const shareText = headline
    ? `${headline.rank <= 20 ? "🔥" : "🎵"} #${headline.rank} on the ${headlineLabel} Top ${headlineTier} — "${song.title}" by ${song.artist}. Listen on TOP 20:`
    : null;
  const standingBadge = headline ? `<p style="margin:2px 0 10px"><span style="display:inline-block;background:linear-gradient(180deg,#ffdf8e,#f5b921);color:#231a00;font-weight:900;padding:${headline.rank <= 20 ? "9px 18px" : "6px 13px"};border-radius:999px;font-size:${headline.rank <= 20 ? "17px" : "13.5px"};letter-spacing:.4px">🏆 #${headline.rank} · ${esc(headlineLabel)} TOP ${headlineTier}</span></p>` : "";
  const songUrlAbs = absUrl(req, `/song/${song.id}?s=2`); // ?s= share-version tail: forces Facebook to fetch the current share card instead of its cached first scrape (bump when share plumbing changes)
  const shareWords = shareText || `"${song.title}" by ${song.artist} — TOP 20`;
  const encSongUrl = encodeURIComponent(songUrlAbs);
  const encShareWords = encodeURIComponent(shareWords);
  const encWaText = encodeURIComponent(shareWords + " " + songUrlAbs);
  const myPick = db.prepare("SELECT pick_date FROM dj_picks WHERE song_id = ? ORDER BY pick_date DESC LIMIT 1").get(song.id);
  const pickChip = myPick
    ? `<p style="margin:2px 0 10px"><span class="picktag" style="font-size:11px;padding:4px 11px">${myPick.pick_date === latestPickDate() ? "🎧 DJ's Hot Pick — this week" : "🎧 DJ's Hot Pick — " + fmtChartDate(myPick.pick_date)}</span></p>`
    : "";
  const songVideo = db.prepare(`
    SELECT v.*, s.title AS song_title FROM videos v
    JOIN songs s ON s.id = v.song_id WHERE v.song_id = ? ORDER BY v.id DESC LIMIT 1
  `).get(song.id);
  const removedNote = song.status !== "live"
    ? `<div class="panel"><p class="sub" style="margin:0">This song has been removed by the artist — only live songs are judged and charted.</p></div>` : "";
  const body = `
  <div class="chrome-frame songcover"><div class="panel" style="padding:10px">
    <img class="cover" src="${esc(song.cover_path)}" alt="cover">
  </div></div>
  <h1>${esc(song.title)}</h1>
  <p class="sub"><a href="/artist/${song.artist_id}" style="color:var(--accent);font-weight:700;text-decoration:none">${esc(song.artist)}</a> · ${esc(song.genre)} · ${esc(song.city)}, ${esc(song.state)}</p>
  ${pickChip}
  ${standingBadge}
  ${removedNote}
  <audio class="profile-audio" controls preload="metadata" src="${esc(song.audio_path)}" data-song="${song.id}" data-mode="${songAnn.mode}" data-rank="${songAnn.rank}" data-days="${songAnn.days}" data-fresh="${songAnn.fresh ? 1 : 0}" data-demo="${String(song.audio_path || "").replace(/^\//, "").startsWith("audio/") ? 1 : 0}"></audio>
  <script>document.querySelectorAll('audio[data-demo="1"]').forEach(function(a){ a.volume = 0.3; });</script>
  <script>
  (function () {
    var a = document.querySelector('audio.profile-audio');
    if (!a) return;
    var ANN_KEYS = ${JSON.stringify(Object.keys(ANN))};
    var ANN_V = 38;
    var annChain = 0;
    function djOnP() { try { return localStorage.getItem('djVoice') !== '0'; } catch (e) { return true; } }
    a._songSrc = a.getAttribute('src');
    a._demoVol = a.getAttribute('data-demo') === '1' ? 0.3 : 1; a.volume = a._demoVol;
    function announceSong(done) {
      var mode = a.getAttribute('data-mode');
      if (!djOnP() || !mode) { done(); return; }
      var days = parseInt(a.getAttribute('data-days') || '0', 10);
      var fresh = a.getAttribute('data-fresh') === '1';
      var daysKey = fresh ? 'days-fresh' : (days === 1 ? 'days-one' : (days >= 2 && days <= 100 ? 'days-' + days : null));
      var keys = mode === 'top20'
        ? (daysKey ? ['rank-' + a.getAttribute('data-rank'), 'title-' + a.getAttribute('data-song'), daysKey, 'closer'] : ['rank-' + a.getAttribute('data-rank'), 'title-' + a.getAttribute('data-song'), 'closer'])
        : ['climb-' + a.getAttribute('data-rank'), 'line-' + a.getAttribute('data-song'), 'climb-closer'];
      keys = keys.filter(function (k) { return (k.indexOf('title-') !== 0 && k.indexOf('line-') !== 0) || ANN_KEYS.indexOf(k) !== -1; }); // a missing artist/title middle clip drops out — the number and the ending always play (owner, Nov 2, 2026)
      if (keys.some(function (k) { return !k || ANN_KEYS.indexOf(k) === -1; })) { done(); return; }
      var my = ++annChain, i = 0, fired = false;
      var hard = setTimeout(function () { if (my === annChain) finish(); }, 12000);
      function finish() {
        if (fired) return; fired = true; clearTimeout(hard);
        if (my === annChain) { a._announcing = false; a._annStep = null; a.ontimeupdate = null; a.volume = a._demoVol || 1; a.src = a._songSrc; }
        setTimeout(done, 450);
      }
      var step = function () {
        if (fired || my !== annChain) return;
        if (i >= keys.length) { finish(); return; }
        a.ontimeupdate = null; a.volume = 1;
        a.src = '/ann/' + keys[i] + '.mp3?v=' + ANN_V; i++; var served = i;
        if (i === keys.length) { a.ontimeupdate = function () { var d = a.duration || 0, c = a.currentTime || 0; if (d > 0 && d - c < 0.35) a.volume = Math.max(0, (d - c) / 0.35); }; }
        var p = a.play(); if (p && p.catch) p.catch(function () { if (i === served) finish(); });
      };
      a._announcing = true; a._annStep = step;
      a.onerror = function () { if (a._announcing && my === annChain) step(); };
      step();
    }
    a.addEventListener('ended', function () { if (a._announcing && a._annStep) a._annStep(); });
    a.addEventListener('play', function () {
      if (a._announcing || a._announced) return;
      if (!a.getAttribute('data-mode') || !djOnP()) { a._announced = true; return; }
      a.pause();
      announceSong(function () { a._announced = true; a.play().catch(function () {}); });
    });
  })();
  </script>
  <div class="flexbtns">
    <form id="likeForm" method="post" action="/song/${song.id}/engage"><input type="hidden" name="type" value="like"><button class="btn" type="submit" id="likeBtn">♥ <span id="likeLabel">Like</span> (<span id="likeCount">${fmtNum(eng.like || 0)}</span>)</button></form>
    <form id="shareForm" method="post" action="/song/${song.id}/engage"><input type="hidden" name="type" value="share"><button class="btn" type="submit">⤴ Share (${fmtNum(eng.share || 0)})</button></form>
  </div>
  <p class="sub" id="shareMsg" style="margin-top:6px"></p>
  <div class="panel" style="padding:12px 14px">
    <p class="sub" style="margin:0">🔥 <b style="color:#fff">Fan Bonus: +${fanBonus.toFixed(1)}</b> — the likes and shares on this page are a <b style="color:#fff">bonus</b> on top of the chart score (up to +6, counted at the midnight chart change). ♥ ${fmtNum(eng.like || 0)} likes · ⤴ ${fmtNum(eng.share || 0)} shares so far — every one helps this song climb.</p>
  </div>
  <div id="shareMenu" class="panel" style="display:none;padding:12px;margin-top:2px">
    <p class="sub" style="margin:0 0 10px"><b style="color:#fff">Share this song</b> — pick where it goes:</p>
    <div style="display:grid;gap:8px">
      <a data-dest="facebook" target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=${encSongUrl}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">📘&nbsp; Share to Facebook</a>
      <a data-dest="whatsapp" target="_blank" rel="noopener" href="https://wa.me/?text=${encWaText}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">💬&nbsp; Share to WhatsApp</a>
      <a data-dest="x" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=${encShareWords}&url=${encSongUrl}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">✖️&nbsp; Share to X</a>
      <button type="button" id="shareCopy" style="display:block;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">🔗&nbsp; Copy the link</button>
      <button type="button" id="shareNative" style="display:none;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">📲&nbsp; More options — Instagram and more</button>
    </div>
    <p class="note" style="margin:10px 0 0">Instagram sits under "More options" — that opens the share panel built into the phone, where Instagram lives.</p>
  </div>
  <div class="statstrip">
    <div class="stat"><b>${fmtNum(eng.play || 0)}</b><span>plays</span></div>
    <div class="stat"><b>${fmtNum(eng.share || 0)}</b><span>shares</span></div>
    <div class="stat"><b>${fmtNum(eng.like || 0)}</b><span>likes</span></div>
    <div class="stat"><b>${dcNew ? "Day 1" : dc.days > 0 ? dc.days : "—"}</b><span>${dcNew ? "🔥 new entry" : dc.days > 0 ? "days charted" : "not charted yet"}</span></div>
  </div>
  <script>
  (function(){
    var form = document.getElementById('shareForm');
    var menu = document.getElementById('shareMenu');
    var msg = document.getElementById('shareMsg');
    var likeForm = document.getElementById('likeForm');
    if (likeForm) {
      var likeKey = 't20-liked-${song.id}';
      var likeCountEl = document.getElementById('likeCount');
      var likeLabelEl = document.getElementById('likeLabel');
      var likeBtnEl = document.getElementById('likeBtn');
      var likedNow = false;
      try { likedNow = !!localStorage.getItem(likeKey); } catch (e) {}
      var paintLike = function(){
        if (likeLabelEl) likeLabelEl.textContent = likedNow ? 'Liked' : 'Like';
        if (likeBtnEl) likeBtnEl.style.borderColor = likedNow ? '#ffc44d' : '';
      };
      paintLike();
      likeForm.addEventListener('submit', function(ev){
        ev.preventDefault();
        var going = likedNow ? 'unlike' : 'like';
        likedNow = !likedNow;
        try { if (likedNow) localStorage.setItem(likeKey, '1'); else localStorage.removeItem(likeKey); } catch (e) {}
        if (likeCountEl) {
          var n = parseInt(likeCountEl.textContent.replace(/[^0-9]/g, ''), 10) || 0;
          likeCountEl.textContent = Math.max(0, n + (likedNow ? 1 : -1)).toLocaleString('en-US');
        }
        paintLike();
        try { fetch(likeForm.action, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'type=' + going, keepalive: true }); } catch (e) {}
      });
    }
    if (!form || !menu) return;
    var url = location.origin + '/song/${song.id}?s=2';
    var shareCount = ${Number(eng.share || 0)};
    var counted = false;
    function count(){
      if (counted) return; counted = true; shareCount++;
      var b = form.querySelector('button');
      if (b) b.textContent = '⤴ Share (' + shareCount.toLocaleString('en-US') + ')';
      try {
        fetch('/song/${song.id}/engage', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'type=share', keepalive: true });
      } catch (e) {}
    }
    form.addEventListener('submit', function(e){
      e.preventDefault();
      var open = menu.style.display !== 'none';
      menu.style.display = open ? 'none' : 'block';
      if (!open) menu.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    var dests = menu.querySelectorAll('[data-dest]');
    for (var i = 0; i < dests.length; i++) {
      dests[i].addEventListener('click', function(){ count(); msg.textContent = 'Opening your pick — thanks for spreading the word.'; });
    }
    function fallbackCopy(done){
      var ta = document.createElement('textarea');
      ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta); done();
    }
    var copyBtn = document.getElementById('shareCopy');
    if (copyBtn) copyBtn.addEventListener('click', function(){
      var done = function(){ count(); msg.textContent = 'Link copied — paste it anywhere you like.'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function(){ fallbackCopy(done); });
      } else { fallbackCopy(done); }
    });
    var nativeBtn = document.getElementById('shareNative');
    if (nativeBtn && navigator.share) {
      nativeBtn.style.display = 'block';
      nativeBtn.addEventListener('click', function(){
        navigator.share({ title: document.title, text: ${JSON.stringify(shareText)} || document.title, url: url }).then(function(){
          count(); msg.textContent = 'Shared — thanks for spreading the word.';
        }, function(){});
      });
    }
  })();
  </script>
  ${songVideo ? videoDisplayHtml(songVideo) : ""}
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Craft score</div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:4px">
      <span class="craftbig">${judge.craft_score}</span><span class="sub">/ 100 · total ${judge.total_score} / 150 across the 15 judges</span>
    </div>
    ${quickSpecsHtml(judge)}
    ${scoreBars(judge)}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Where it stands</h2>
    ${rankLines(ranks)}
    ${sharecard.headlineStanding(db, song.id) ? `<p style="margin-top:14px"><a class="btn btn-blue btn-block" href="/badge/${song.id}.jpg" download>🏆 Show your accomplishments & rank status (tall plaque)</a></p>
    <p style="margin-top:10px"><a class="btn btn-blue btn-block" href="/fbadge/${song.id}.jpg" download>📘 Facebook plaque — full cover</a></p>
    <p class="note">The tall plaque is made for Instagram Stories and TikTok. The Facebook plaque is sized for Facebook and shows your WHOLE cover head to toe, plus your counts and your measured specs. Post them anywhere — they show your accomplishments and your rank status.</p>
    ${awardButtons(song.id)}` : ""}
    <p class="note" style="margin-top:10px">Only the Top 20 plays on the Stage. Any day, this song can pop in.</p>
  </div>
  ${isAdmin(req) ? (() => { const as = announceState(song.id); return `<div class="panel" style="border-left:3px solid #ffd98a">
    <h2 style="margin-top:0">🎙️ DJ announcement — owner</h2>
    ${as.redoPending ? `<p class="sub" style="margin:0">A re-record of this song's announcement is <b style="color:#fff">queued</b> — it will be re-recorded automatically in the DJ voice. Nothing else for you to do.</p>`
    : as.hasClips ? `<p class="sub">This song's DJ announcement is recorded — the DJ says the artist and the title. If it ever sounds wrong, tap below and it gets re-recorded automatically. No need to message anybody.</p>
    <form method="post" action="/admin/songs/${song.id}/announce-redo"><button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">🎙️ Re-record this song's DJ announcement</button></form>`
    : `<p class="sub" style="margin:0">This song has <b style="color:#fff">no DJ announcement clips yet</b> — it's already flagged automatically, and its voice will be recorded on its own. Nothing for you to do.</p>`}
  </div>`; })() : ""}
  ${song.lyrics ? `<div class="panel"><h2 style="margin-top:0">Lyrics</h2><p class="sub" style="white-space:pre-wrap">${esc(song.lyrics)}</p></div>` : ""}`;
  res.send(layout(song.title, "", body, {
    meta: {
      title: `"${song.title}" by ${song.artist} — TOP 20`,
      description: headline
        ? `#${headline.rank} on the ${headlineLabel} Top ${headlineTier} — "${song.title}" by ${song.artist} on TOP 20. Craft score ${judge.craft_score}/100 across the 15 judges — judged only because it was uploaded here.`
        : `${song.artist} · ${song.genre} · ${song.city}, ${song.state}. Craft score ${judge.craft_score}/100 across the 15 judges on TOP 20 — judged only because it was uploaded here.`,
      type: "music.song",
      image: headline ? absUrl(req, `/card/${song.id}.jpg`) : absUrl(req, `/pcard/${song.artist_id}.jpg`),
    },
  }));
});

app.post("/song/:id/engage", (req, res) => {
  if (req.body.type === "unlike") {
    // Taking a like back: the Like button is a toggle — one like per
    // visitor, tap again to undo it. Never below zero.
    db.prepare("UPDATE engagements SET count = MAX(count - 1, 0) WHERE song_id = ? AND type = 'like'").run(req.params.id);
    return res.redirect(`/song/${req.params.id}`);
  }
  const type = ["like", "save", "share"].includes(req.body.type) ? req.body.type : "like";
  db.prepare(
    `INSERT INTO engagements (song_id, type, count) VALUES (?, ?, 1)
     ON CONFLICT(song_id, type) DO UPDATE SET count = count + 1`
  ).run(req.params.id, type);
  res.redirect(`/song/${req.params.id}`);
});

/* --------------------------------- Upload --------------------------------- */

const songDisk = multer.diskStorage({
  destination: (req, file, cb) => cb(null, file.fieldname === "audio" ? AUDIO_UP : COVER_UP),
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "")
      || (file.fieldname === "audio" ? ".mp3" : ".png");
    cb(null, `${file.fieldname}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
  },
});
const upload = multer({ storage: songDisk, limits: { fileSize: 40 * 1024 * 1024 } });

// THE ANALYZER RUNS ONE RECORD AT A TIME (owner incident, Nov 2,
// 2026): reading a full song holds serious memory for the length of
// the read. Two records reading at once — an artist uploading while
// the owner quick-loads, or a double-tap retry stacking on itself —
// can push the studio's small server past its memory, kill the
// process, and leave the whole site answering 502 until it restarts.
// So every lane (upload, Pre-Flight, Quick Load, re-measure) waits
// its turn here: the same read, the same numbers, never two at once.
let analyzerChain = Promise.resolve();
function withAnalyzerLock(fn) {
  const run = analyzerChain.then(fn, fn);
  analyzerChain = run.then(() => undefined, () => undefined);
  return run;
}

app.get("/upload", (req, res) => {
  const checkEmail = String(req.query.email || "").trim().toLowerCase();
  let profileStatus = "";
  if (checkEmail) {
    const u = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(checkEmail);
    if (hasProfile(u)) {
      const miss = missingSocials(u);
      profileStatus = `<p class="note" style="color:#9fe8b6">✔ Profile found: <b style="color:#fff">${esc(u.name)}</b> · ${esc(u.city)}, ${esc(u.state)} — your uploads will post under this profile.</p>` +
        (miss.length
          ? `<p class="note" style="color:#ffd98a">⚠ Your profile is missing your ${miss.join(", ")} — the judging system searches those platforms to locate you. <a href="/profile?email=${encodeURIComponent(checkEmail)}" style="color:var(--accent);font-weight:700">Add them here →</a></p>`
          : `<p class="note" style="color:#9fe8b6">✔ Socials on file — the judging system can find you on Facebook, Instagram and TikTok.</p>`);
    } else {
      profileStatus = `<p class="note" style="color:#ffb3b3">No profile on file for ${esc(checkEmail)} yet. <a href="/profile?email=${encodeURIComponent(checkEmail)}" style="color:var(--accent);font-weight:700">Set up your profile first →</a></p>`;
    }
  }
  const body = `
  <h1>Upload your song</h1>
  <p class="sub">Song uploads are <b style="color:#fff">FREE right now</b>. Your song is judged on the 15 craft criteria the moment it lands, then ranked on your Local, Regional, National and Overall charts. Only songs uploaded to TOP 20 are ever judged or charted — nothing is imported from outside. <b style="color:#fff">Real artists only:</b> the voice on the song has to be really you — no AI artists, no AI vocals. A producer may use AI tools, but he still has to produce the song — prompting a machine to generate the whole instrumental is not producing. If a song is found to have an AI artist, or a fully generated instrumental passed off as produced, it is pulled from the Top 20 and the Top 100 immediately.</p>
  <div class="panel">
    <h2 style="margin-top:0">First — your profile</h2>
    <p class="sub"><b style="color:#fff">No profile, no recognition</b> — you need a profile page and at least one song uploaded to get recognized. Your artist name, home city and state come from your profile.</p>
    <form method="get" action="/upload">
      <label>Check your profile by email<input name="email" type="email" value="${esc(checkEmail)}" placeholder="you@example.com"></label>
      <button class="btn btn-block" type="submit">Check my profile</button>
    </form>
    ${profileStatus}
    <p style="margin:10px 0 2px"><a class="btn btn-blue btn-block" href="/profile${checkEmail ? `?email=${encodeURIComponent(checkEmail)}` : ""}">Set up / edit my profile</a></p>
  </div>
  <div class="panel">
    <form method="post" action="/upload" enctype="multipart/form-data">
      <label>Song title<input name="title" required maxlength="120"></label>
      <label>Your email (must match your profile)<input name="email" type="email" required maxlength="120" value="${esc(checkEmail)}"></label>
      <label>Genre<select name="genre">${GENRES.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("")}</select></label>
      <label>Lyrics (optional)<textarea name="lyrics" rows="4"></textarea></label>
      <label>Audio file — required, radio quality only<input name="audio" type="file" accept="audio/*" required onchange="t20Picked(this,'upPicked')"></label>
      <p class="note" id="upPicked" style="font-size:15px"></p>
      <p class="note">Radio quality only: WAV or FLAC, or MP3 / M4A at 192 kbps or better — the same quality radio stations send and accept. Lower-quality files are turned away.</p>
      <label>Cover art — REQUIRED<input name="cover" type="file" accept="image/*" required></label>
      <p class="note">No cover, no upload, no judging, no chart. Every song must have its CD-style cover.</p>
      <p class="note">Your cover is judged too — it's one of the 15 points. Artists who believe in themselves put in the work: quality artwork helps your score; anything slapped together will hurt it.</p>
      <p class="note">You can only have two songs live at a time — those are the only songs that get judged. Remove one from your Dashboard to put another up.</p>
      <div class="panel" style="border-color:rgba(255,190,60,.55);text-align:left">
        <h3 style="margin-top:0">📜 Terms &amp; Conditions — read before you upload</h3>
        <ul class="rules">
          <li><b>Your song, your rights:</b> you certify this song is yours — you are the artist, or an authorized representative of the label — and you control the rights to upload it.</li>
          <li><b>The permission:</b> you grant Hot Top 20 <b>exclusive permission to add and play your song</b> on hottop20.com — streaming it on the Stage, placing it on the charts and in the rotation.</li>
          <li><b>Promotion:</b> Hot Top 20 may use the song, its cover art, and your artist name and profile on chart pages, share cards and platform promotion.</li>
          <li><b>Real artists only:</b> no AI artists, no AI vocals — a producer may use AI tools, but he still has to produce the song.</li>
          <li><b>Your music stays yours:</b> uploading grants the permission above — it does not transfer ownership of your song.</li>
          <li><b>Taking it down:</b> remove your song any time from your dashboard and it leaves the rotation and the charts at the next chart change.</li>
        </ul>
        <p class="note"><a href="/terms" style="color:var(--accent);font-weight:700;text-decoration:none">Read the full Terms &amp; Conditions →</a></p>
        <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer">
          <input type="checkbox" name="consent" value="yes" required style="width:20px;height:20px;margin-top:2px;flex:none">
          <span><b style="color:#fff">I agree to the Terms &amp; Conditions.</b> I am the artist or an authorized label representative for this song, and I grant Hot Top 20 exclusive permission to add and play it on this platform. My consent is recorded with this upload.</span>
        </label>
      </div>
      <button class="btn btn-blue btn-block" type="submit" onclick="return t20Go(this,'upStatus','upPicked')">Upload &amp; get judged</button>
      <p class="note" id="upStatus" style="display:none;color:#9fe8b6;font-size:15px">⏳ Your song is uploading, then the analyzer reads it — a full song can take a minute or two. Keep this page open; your evaluation appears right here.</p>
      <div id="upProg" style="display:none;margin-top:10px"><div style="height:16px;border:1px solid rgba(120,190,255,.5);border-radius:8px;overflow:hidden;background:rgba(255,255,255,.08)"><div id="upBar" style="height:100%;width:0%;background:linear-gradient(90deg,#2f7bff,#57c7ff)"></div></div><p class="note" id="upProgTxt" style="font-size:15px;color:#cfe8ff;margin-top:6px"></p></div>
    </form>
  </div>
  <style>@keyframes t20slide{0%{transform:translateX(-110%)}100%{transform:translateX(310%)}}</style>
  <script>
  function t20Picked(inp,outId){var s=document.getElementById(outId);if(!s)return;if(inp.files&&inp.files.length){var f=inp.files[0];s.textContent="✔ Picked: "+f.name+" ("+(f.size/1048576).toFixed(1)+" MB) — now tap the button below.";s.style.color="#9fe8b6";}}
  function t20Go(btn,statusId,pickedId){
    var form=btn.form;if(!form)return true;
    if(window.__t20sent)return false;
    var inp=form.querySelector('input[type=file][name=audio]');
    if(inp&&(!inp.files||!inp.files.length)){var s=document.getElementById(pickedId);if(s){s.textContent="⚠ Pick your audio file first — tap the Audio file box and choose your record, then tap the button again.";s.style.color="#ffd98a";}if(inp.scrollIntoView)inp.scrollIntoView({block:"center"});return false;}
    if(!form.checkValidity()){form.reportValidity();return false;}
    window.__t20sent=true;btn.style.opacity=".65";btn.textContent="⏳ Loading your record — keep this page open…";
    var st=document.getElementById(statusId);if(st)st.style.display="block";
    t20Send(form,pickedId.replace("Picked",""));
    return false;
  }
  function t20Send(form,pre){
    var prog=document.getElementById(pre+"Prog"),bar=document.getElementById(pre+"Bar"),txt=document.getElementById(pre+"ProgTxt");
    if(!window.XMLHttpRequest||!window.FormData){form.submit();return;}
    if(prog)prog.style.display="block";
    if(txt)txt.textContent="⬆ Uploading your record — 0%. Keep this page open.";
    var xhr=new XMLHttpRequest();
    xhr.open("POST",form.action,true);
    xhr.upload.onprogress=function(e){if(e.lengthComputable){var pct=Math.round(e.loaded*100/e.total);if(bar){bar.style.animation="none";bar.style.transform="none";bar.style.width=pct+"%";}if(txt)txt.textContent="⬆ Uploading your record — "+pct+"% ("+(e.loaded/1048576).toFixed(1)+" of "+(e.total/1048576).toFixed(1)+" MB). Keep this page open.";}};
    xhr.upload.onload=function(){if(bar){bar.style.width="35%";bar.style.animation="t20slide 1.1s ease-in-out infinite alternate";}if(txt)txt.textContent="✔ Your record is up — the analyzer is reading it now. A full song can take a minute or two; your read appears right here.";};
    xhr.onload=function(){document.open();document.write(xhr.responseText);document.close();};
    xhr.onerror=function(){if(txt)txt.textContent="The connection stumbled — sending the regular way…";form.submit();};
    try{xhr.send(new FormData(form));}catch(err){form.submit();}
  }
  </script>`;
  res.send(layout("Upload", "upload", body));
});

function uploadError(res, message) {
  return res.status(400).send(layout("Upload", "upload", `
  <div class="panel err"><h2 style="margin-top:0">Upload stopped</h2>
  <p class="sub" style="color:#fff;font-size:16px">${esc(message)}</p>
  <p><a class="btn" href="/upload">Back to upload</a></p></div>`));
}

function profileGate(res, emailLc) {
  return res.status(400).send(layout("Upload", "upload", `
  <div class="panel err"><h2 style="margin-top:0">Set up your profile first</h2>
  <p class="sub" style="color:#fff;font-size:16px">No profile, no recognition — you need a profile page and at least one song uploaded to get recognized.</p>
  <p class="sub">There's no artist profile on file for ${esc(emailLc)} yet. Build your profile page — it takes a minute — then come back and upload. Your music and your profile will speak for themselves.</p>
  <p><a class="btn btn-blue btn-block" href="/profile?email=${encodeURIComponent(emailLc)}">Create my profile</a></p>
  <p><a class="btn btn-block" href="/upload">Back to upload</a></p></div>`));
}

// Radio-quality gate (owner widened it Nov 1, 2026): TOP 20 takes what
// radio takes AND what radio SENDS — lossless WAV/FLAC at any bitrate,
// or MP3 / M4A at 192 kbps or better (>= 180 kbps allows for VBR
// reporting, so a true 192 never bounces). Radio copies go out at
// 192 / 256 / 320 and as M4A every day; the gate stopped knocking them
// off at the owner's word — he reviews quality personally from here.
function probeAudioQuality(absPath) {
  try {
    const out = execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "a:0",
      "-show_entries", "stream=codec_name,bit_rate:format=bit_rate",
      "-of", "json", absPath,
    ], { encoding: "utf8" });
    const parsed = JSON.parse(out);
    const stream = (parsed.streams || [])[0] || {};
    const streamRate = parseInt(stream.bit_rate, 10) || 0;
    const formatRate = parseInt((parsed.format || {}).bit_rate, 10) || 0;
    return {
      codec: String(stream.codec_name || "").toLowerCase(),
      bitRate: Math.max(streamRate, formatRate),
    };
  } catch {
    return { codec: "", bitRate: 0 };
  }
}

const LOSSLESS_CODECS = ["pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_f64le", "pcm_u8", "flac", "alac"];
function isRadioQuality(q) {
  if (LOSSLESS_CODECS.includes(q.codec)) return true;
  if (q.codec === "mp3" || q.codec === "aac") return q.bitRate >= 180000;
  return false;
}

// THE ANALYZER THEATER — one builder for every lane that runs a record
// through the machine (chart uploads and the owner Quick Load).
function theaterHtml(title, genre, audioWeb, specs) {
  const THEATER_SUBS = {
    mix: "How the low end, mids and highs sit against each other",
    mastering: "Loudness, true peak and polish — the radio finish",
    hook: "When the hook lands — and how hard it hits",
    melody: "The tune the ear carries out the door",
    lyrics: "Your words — clarity, craft and weight",
    structure: "Verses, hooks and turns in the right places",
    vocals: "Delivery, presence and performance",
    production: "The instruments and the arrangement behind you",
    groove: "The pocket — drums, bass and bounce",
    emotion: "Whether the record makes anybody feel something",
    dynamics: "Energy, lift and breathing room",
    originality: "A sound that's yours, not a copy",
    replay: "Would they run it back?",
    radio_readiness: "Could radio play it exactly as it sits?",
    cover_art: "The picture that sells the song",
  };
  const theater = `
  <div class="panel" id="theaterPanel" style="padding:0;overflow:hidden">
    <style>@keyframes tPulse { 50% { opacity: .4 } }</style>
    <div id="tScreenView" style="overflow:hidden;aspect-ratio:2531/1613;width:100%">
    <div id="tScreenTrack" style="transition:transform 1.15s ease">
    <div style="position:relative">
      <img src="/studio.jpg?v=37" alt="The Top 20 Mastering Analyzer" style="width:100%;display:block">
      <div id="tOvlBpm" style="position:absolute;left:68.5%;top:18%;width:14.5%;background:rgba(4,10,22,.82);border:1px solid #2ee6a8;border-radius:6px;padding:3px 6px;animation:tPulse 1.6s infinite">
        <div style="font-size:8px;letter-spacing:1.5px;color:#57e6ff;line-height:1.1">TEMPO / BPM</div>
        <div id="tOvlBpmVal" style="font-size:clamp(10px,3.1vw,16px);font-weight:800;color:#fff;line-height:1.15">···</div>
      </div>
      <div id="tOvlKey" style="position:absolute;left:68%;top:29%;width:14.5%;background:rgba(4,10,22,.82);border:1px solid #2ee6a8;border-radius:6px;padding:3px 6px;animation:tPulse 1.6s infinite">
        <div style="font-size:8px;letter-spacing:1.5px;color:#57e6ff;line-height:1.1">KEY / NOTE</div>
        <div id="tOvlKeyVal" style="font-size:clamp(10px,3.1vw,16px);font-weight:800;color:#fff;line-height:1.15">···</div>
      </div>
      </div>
      <canvas id="tViz" width="1440" height="918" style="width:100%;height:auto;display:block;background:#0a0d12" aria-label="Top 20 Visualizer — the full spectrum of your record, live"></canvas>
    </div>
    </div>
    <div style="padding:18px">
      <h2 style="margin:6px 0 4px">🎚️ Your record is on the analyzer</h2>
      <p class="sub" style="margin:0 0 6px">“${esc(title.trim())}” — this is the machine that judges every record on Top 20: loudness, true peak, the full spectrum, measured against the <b style="color:#fff">${esc(genre)} reference chart</b> — the same cheat-sheet references the pros keep on their desks. Press play and watch it read <b style="color:#fff">your</b> song: the meters below are fed by your record, live — and the <b style="color:#fff">tempo and key</b> it locks onto are read from your actual file. Halfway through, the screen rolls over to the <b style="color:#fff">Visualizer</b> — the full spectrum picture of your record — while the deep points get read.</p>
      <p style="margin:14px 0"><button class="btn btn-blue btn-block" id="tStart" type="button" style="font-size:17px;padding:14px">▶ Play my record — watch it get measured</button></p>
      <div id="tStage" style="display:none">
        <div id="tDeck">
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:6px 0 10px">
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">SHORT TERM</div><div id="tShort" style="font-size:21px;font-weight:800;color:#57e6ff">—</div></div>
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">INTEGRATED</div><div id="tInt" style="font-size:21px;font-weight:800;color:#ff5a5a">—</div></div>
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">TRUE PEAK</div><div id="tPeak" style="font-size:21px;font-weight:800;color:#ffc44d">—</div></div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin:0 0 10px">
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">🥁 TEMPO — READ FROM YOUR FILE</div><div id="tTileBpm" style="font-size:21px;font-weight:800;color:#fff">—</div></div>
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">🎼 KEY — READ FROM YOUR FILE</div><div id="tTileKey" style="font-size:21px;font-weight:800;color:#fff">—</div></div>
          <div style="background:#0a1122;border:1px solid #22304f;border-radius:10px;padding:8px 10px"><div class="note" style="letter-spacing:1.5px">🎯 HOOK LANDS</div><div id="tTileHook" style="font-size:21px;font-weight:800;color:#fff">—</div></div>
        </div>
        <canvas id="tLevels" width="1440" height="460" style="width:100%;height:auto;display:block;background:#060b18;border:1px solid #22304f;border-radius:10px"></canvas>
        <p class="note" style="margin:10px 0 4px;letter-spacing:2px">SPECTRUM — YOUR SONG, LIVE</p>
        <canvas id="tSpec" width="1440" height="220" style="width:100%;height:auto;display:block;background:#060b18;border:1px solid #22304f;border-radius:10px"></canvas>
        <div style="display:flex;align-items:center;gap:8px;margin:10px 0 4px"><span class="note" style="width:14px">L</span><div style="flex:1;height:12px;background:#0a1122;border:1px solid #22304f;border-radius:6px;overflow:hidden"><div id="tML" style="height:100%;width:0%;background:linear-gradient(90deg,#2ee6a8,#ffc44d,#ff5a5a)"></div></div><span class="note" id="tLvl" style="width:74px;text-align:right">— dB</span></div>
        <div style="display:flex;align-items:center;gap:8px;margin:0 0 12px"><span class="note" style="width:14px">R</span><div style="flex:1;height:12px;background:#0a1122;border:1px solid #22304f;border-radius:6px;overflow:hidden"><div id="tMR" style="height:100%;width:0%;background:linear-gradient(90deg,#2ee6a8,#ffc44d,#ff5a5a)"></div></div><span class="note" style="width:74px"></span></div>
        <div id="tSegs" style="display:flex;gap:3px;margin:2px 0 10px">${CATEGORIES.map(() => `<div style="flex:1;height:6px;border-radius:3px;background:#22304f"></div>`).join("")}</div>
        <div style="display:flex;gap:14px;align-items:center">
          <canvas id="tWheel" width="236" height="236" style="width:118px;height:118px;flex:none"></canvas>
          <div style="flex:1;min-width:0">
            <p class="note" id="tPhaseKick" style="margin:0;letter-spacing:2px">THE 15-POINT SCALE — READING YOUR RECORD</p>
            <p id="tPhaseName" style="margin:2px 0 0;font-size:23px;font-weight:800;color:#fff">Warming up the analyzer…</p>
            <p class="sub" id="tPhaseSub" style="margin:2px 0 0">Every point gets read off your actual mix.</p>
          </div>
        </div>
        </div>
        <div id="tProc" style="display:none;text-align:center;padding:26px 6px 8px">
          <div id="tCount" style="font-size:52px;font-weight:800;color:#fff;font-variant-numeric:tabular-nums;line-height:1">50%</div>
          <p id="tProcStatus" style="margin:10px 0 0;font-size:21px;font-weight:800;letter-spacing:3px;color:#2ee6a8">READING</p>
          <p class="sub" id="tProcPoint" style="margin:4px 0 0">Reading your record…</p>
          <p id="tLockBpm" style="margin:8px 0 0;font-size:15px;font-weight:800;letter-spacing:1.5px;color:#5b6b8c">🥁 TEMPO — READING…</p>
          <p id="tLockKey" style="margin:4px 0 0;font-size:15px;font-weight:800;letter-spacing:1.5px;color:#5b6b8c">🎼 KEY — READING…</p>
          <div style="height:16px;background:#0a1122;border:1px solid #22304f;border-radius:8px;overflow:hidden;margin:16px 0 12px"><div id="tProcFill" style="height:100%;width:50%;background:#2ee6a8"></div></div>
          <div style="max-width:440px;margin:0 auto 4px">
            <div style="height:8px;background:#0a1122;border:1px solid #22304f;border-radius:5px;overflow:hidden;margin-bottom:5px"><div id="tPML" style="height:100%;width:0%;background:linear-gradient(90deg,#2ee6a8,#ffc44d,#ff5a5a)"></div></div>
            <div style="height:8px;background:#0a1122;border:1px solid #22304f;border-radius:5px;overflow:hidden"><div id="tPMR" style="height:100%;width:0%;background:linear-gradient(90deg,#2ee6a8,#ffc44d,#ff5a5a)"></div></div>
          </div>
        </div>
        <div style="height:6px;background:#0a1122;border-radius:3px;overflow:hidden;margin:14px 0 8px"><div id="tProgFill" style="height:100%;width:0%;background:linear-gradient(90deg,#ffc44d,#ff5a5a)"></div></div>
        <p class="note" style="margin:6px 0 0">Live feed — your song as it plays. The official readings land with your evaluation below.</p>
      </div>
      <p style="margin:12px 0 2px"><a href="#" id="tSkip" style="color:var(--accent);font-weight:700;text-decoration:none">Skip to my 15-point evaluation →</a></p>
      <audio id="tAudio" src="${audioWeb}" preload="auto"></audio>
    </div>
  </div>
  <script>
  (function () {
    var btn = document.getElementById("tStart"), stage = document.getElementById("tStage"),
        skip = document.getElementById("tSkip"), panel = document.getElementById("theaterPanel"),
        audio = document.getElementById("tAudio"),
        fill = document.getElementById("tProgFill"),
        kick = document.getElementById("tPhaseKick"), pname = document.getElementById("tPhaseName"),
        psub = document.getElementById("tPhaseSub"), segs = document.getElementById("tSegs");
    var DUR = 90000, startedAt = null, done = false, actx = null, raf = null, curPhase = -1;
    // HUMAN PACING (owner, Nov 2, 2026): a minute and a half, not a
    // minute — nothing real moves that fast, and a human feels the
    // work more when it takes its time. Each point carries its own
    // weight of the 100%, and the deep points (mix, mastering, hook,
    // lyrics, vocals, radio) PAUSE mid-read — the percent holds while
    // the machine sits in that part longer, then moves on.
    var PW = [7, 8, 7, 6, 7, 6, 7, 7, 6, 6, 6, 7, 6, 8, 6], PDEEP = { 0: 1, 1: 1, 2: 1, 4: 1, 6: 1, 13: 1 };
    var POINTS = ${JSON.stringify(CATEGORIES.map((c) => [c.label.toUpperCase(), THEATER_SUBS[c.key] || ""]))};
    var deck = document.getElementById("tDeck"), proc = document.getElementById("tProc"),
        count = document.getElementById("tCount"), pfill = document.getElementById("tProcFill"),
        pstatus = document.getElementById("tProcStatus"), ppoint = document.getElementById("tProcPoint");
    var procOn = false, finishing = false;
    // THE FACTUAL READS (owner, Nov 2, 2026): the server's own
    // measurements of THIS file, embedded in the page. During the pass
    // they LOCK IN one by one — the tiles fill, the badges on the
    // studio screen itself stop scanning and show the real numbers,
    // the key wheel lands on the song's real key. Nothing decorative:
    // a value the engine couldn't read stays blank.
    var READ = ${JSON.stringify(specs ? { bpm: specs.bpm, keyRoot: specs.keyRoot, keyMode: specs.keyMode, hookStartSec: specs.hookStartSec } : null)};
    var NOTES12 = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
    var locked = { bpm: false, key: false, hook: false };
    var tileBpm = document.getElementById("tTileBpm"), tileKey = document.getElementById("tTileKey"), tileHook = document.getElementById("tTileHook");
    var ovlBpm = document.getElementById("tOvlBpm"), ovlKey = document.getElementById("tOvlKey"),
        ovlBpmVal = document.getElementById("tOvlBpmVal"), ovlKeyVal = document.getElementById("tOvlKeyVal");
    var lockBpmEl = document.getElementById("tLockBpm"), lockKeyEl = document.getElementById("tLockKey");
    // SCREEN ROTATION (owner, Nov 2, 2026): the monitor carries TWO
    // screens now. Screen 1 is the studio (the mixer under the
    // analyzer). Halfway through the pass — when the loading and
    // analysis stretch opens — the screen SCROLLS up to screen 2,
    // the Visualizer, and scrolls home when the reading finishes.
    var screenTrack = document.getElementById("tScreenTrack"), vizOn = false;
    // Paint screen 2's idle frame up front, so the Visualizer reads
    // as a real machine even before the song starts feeding it.
    (function paintVizIdle() {
      var viz = document.getElementById("tViz"); if (!viz) return;
      var c = viz.getContext("2d"); if (!c) return;
      var W = viz.width, H = viz.height, rail = 176, plotW = W - rail - 18;
      c.fillStyle = "#0a0d12"; c.fillRect(0, 0, W, H);
      var topH = Math.round(H * 0.52);
      c.strokeStyle = "rgba(120,140,160,0.20)"; c.lineWidth = 1;
      c.fillStyle = "rgba(190,205,220,0.75)"; c.font = "600 17px sans-serif"; c.textAlign = "left";
      var dbl = [-5, -10, -15, -20, -25, -30, -35, -40, -45];
      for (var g = 0; g < dbl.length; g++) {
        var gy = 18 + (topH - 48) * (g / (dbl.length - 1));
        c.beginPath(); c.moveTo(46, gy); c.lineTo(plotW, gy); c.stroke();
        c.fillText(String(dbl[g]) + "dB", 2, gy + 5);
      }
      c.fillStyle = "#131a26"; c.fillRect(W - rail + 8, 10, rail - 16, H - 20);
      c.fillStyle = "#ffc44d"; c.font = "800 21px sans-serif"; c.fillText("TOP 20", W - rail + 22, 44);
      c.fillStyle = "#fff"; c.font = "800 19px sans-serif"; c.fillText("VISUALIZER", W - rail + 22, 70);
      c.fillStyle = "rgba(190,205,220,0.7)"; c.font = "600 15px sans-serif";
      c.fillText("FULL SPECTRUM", W - rail + 22, 108);
      c.fillText("BANDS + LEVELS", W - rail + 22, 130);
      c.fillText("FED BY YOUR", W - rail + 22, H - 64);
      c.fillText("RECORD, LIVE", W - rail + 22, H - 42);
    })();
    var wheel = document.getElementById("tWheel"), wctx = wheel ? wheel.getContext("2d") : null, lastScan = -1;
    function drawWheel(activePc, root, mode) {
      if (!wctx) return;
      var cx = 118, cy = 118, ro = 106, ri = 64;
      wctx.clearRect(0, 0, 236, 236);
      for (var pc = 0; pc < 12; pc++) {
        var a0 = (pc / 12) * Math.PI * 2 - Math.PI / 2 - Math.PI / 12 + 0.03;
        var a1 = ((pc + 1) / 12) * Math.PI * 2 - Math.PI / 2 - Math.PI / 12 - 0.03;
        wctx.beginPath();
        wctx.arc(cx, cy, ro, a0, a1); wctx.arc(cx, cy, ri, a1, a0, true); wctx.closePath();
        wctx.fillStyle = pc === activePc ? (root ? "#ffc44d" : "#1d4a6e") : "#12233f";
        wctx.fill();
        var am = (a0 + a1) / 2, lx = cx + Math.cos(am) * 85, ly = cy + Math.sin(am) * 85;
        wctx.fillStyle = pc === activePc && root ? "#060b18" : "#9fc6ee";
        wctx.font = "700 16px sans-serif"; wctx.textAlign = "center"; wctx.textBaseline = "middle";
        wctx.fillText(NOTES12[pc], lx, ly);
      }
      wctx.fillStyle = "#fff"; wctx.font = "800 30px sans-serif";
      wctx.fillText(root || "KEY", cx, cy - (root ? 10 : 0));
      if (root) { wctx.fillStyle = "#9fb6dd"; wctx.font = "700 14px sans-serif"; wctx.fillText(mode || "", cx, cy + 18); }
    }
    function lockRead(which) {
      if (!READ) return;
      if (which === "bpm" && READ.bpm) {
        tileBpm.textContent = READ.bpm + " BPM";
        ovlBpmVal.textContent = READ.bpm + " BPM";
        ovlBpm.style.animation = "none"; ovlBpm.style.borderColor = "#ffc44d";
        lockBpmEl.textContent = "✓ TEMPO READ — " + READ.bpm + " BPM"; lockBpmEl.style.color = "#ffc44d";
      }
      if (which === "key" && READ.keyRoot) {
        var label = READ.keyRoot + " " + (READ.keyMode || "");
        tileKey.textContent = label;
        ovlKeyVal.textContent = label.toUpperCase();
        ovlKey.style.animation = "none"; ovlKey.style.borderColor = "#ffc44d";
        lockKeyEl.textContent = "✓ KEY READ — " + label.toUpperCase(); lockKeyEl.style.color = "#ffc44d";
        drawWheel(NOTES12.indexOf(READ.keyRoot), READ.keyRoot, (READ.keyMode || "").toUpperCase());
      }
      if (which === "hook" && READ.hookStartSec != null) {
        tileHook.textContent = Math.floor(READ.hookStartSec / 60) + ":" + String(Math.round(READ.hookStartSec % 60)).padStart(2, "0");
      }
    }
    drawWheel(-1, "", "");
    function finish() {
      if (done) return; done = true;
      try {
        if (audio) { var v = audio.volume; var iv = setInterval(function () { v -= 0.12; if (v <= 0) { audio.pause(); clearInterval(iv); } else { audio.volume = Math.max(0, v); } }, 60); }
        if (actx) actx.close();
      } catch (e) {}
      if (raf) cancelAnimationFrame(raf);
      panel.style.display = "none";
      var r = document.getElementById("revealContent");
      r.style.display = "block";
      r.scrollIntoView({ behavior: "smooth" });
    }
    skip.addEventListener("click", function (e) { e.preventDefault(); finish(); });
    btn.addEventListener("click", function () {
      btn.style.display = "none"; stage.style.display = "block";
      startedAt = Date.now();
      if (audio) audio.play().catch(function () {});
      try {
        actx = new (window.AudioContext || window.webkitAudioContext)();
        var src = actx.createMediaElementSource(audio);
        var split = actx.createChannelSplitter(2);
        var anL = actx.createAnalyser(), anR = actx.createAnalyser(), anM = actx.createAnalyser();
        anM.fftSize = 512; anL.fftSize = 256; anR.fftSize = 256;
        src.connect(split); src.connect(anM); anM.connect(actx.destination);
        split.connect(anL, 0); split.connect(anR, 1);
        var lv = document.getElementById("tLevels"), lctx = lv.getContext("2d");
        var sp = document.getElementById("tSpec"), sctx = sp ? sp.getContext("2d") : null;
        if (sctx) { sctx.fillStyle = "#060b18"; sctx.fillRect(0, 0, sp.width, sp.height); }
        var NB = 16, barV = [], barP = [];
        for (var bi = 0; bi < NB; bi++) { barV.push(0); barP.push(0); }
        var freq = new Uint8Array(anM.frequencyBinCount), tdL = new Uint8Array(anL.fftSize), tdR = new Uint8Array(anR.fftSize), tdM = new Uint8Array(anM.fftSize);
        var mL = document.getElementById("tML"), mR = document.getElementById("tMR"), lvl = document.getElementById("tLvl");
        var pmL = document.getElementById("tPML"), pmR = document.getElementById("tPMR");
        var elS = document.getElementById("tShort"), elI = document.getElementById("tInt"), elP = document.getElementById("tPeak");
        var sumSq = 0, nSamp = 0, peak = 0, smooth = 0;
        function stats(an, buf) {
          an.getByteTimeDomainData(buf); var s = 0, pk = 0;
          for (var i = 0; i < buf.length; i++) { var d = (buf[i] - 128) / 128; s += d * d; if (Math.abs(d) > pk) pk = Math.abs(d); }
          sumSq += s; nSamp += buf.length; if (pk > peak) peak = pk;
          return Math.sqrt(s / buf.length);
        }
        // SCREEN 2 — THE VISUALIZER, LIVE (owner, Nov 2, 2026): the
        // filled spectrum curve, the band bars and the L/R level
        // meters from the pro visualizer Dale sent — every pixel of
        // it drawn from THIS song's live frequency data, the same
        // feed the deck runs on. The rail carries the reading state:
        // the point being judged, the percent, and the tempo / key /
        // hook reads the moment they lock.
        var viz = document.getElementById("tViz"), vctx = viz ? viz.getContext("2d") : null;
        var vizSm = new Float32Array(256), vizPk = new Float32Array(256);
        function drawViz(rL, rR) {
          if (!vctx) return;
          var W = viz.width, H = viz.height, rail = 176, plotW = W - rail - 18;
          vctx.fillStyle = "#0a0d12"; vctx.fillRect(0, 0, W, H);
          var bi, idx, tv;
          // Log-frequency spacing, like the pro visualizer: each
          // display column is an equal step from 24 Hz to 16 kHz, so
          // the low end spreads across the width instead of piling
          // into the first inch.
          var srH = actx ? actx.sampleRate / 2 : 22050;
          for (bi = 0; bi < 256; bi++) {
            var fHz = 24 * Math.pow(16000 / 24, bi / 256);
            idx = Math.max(0, Math.min(freq.length - 1, Math.floor(fHz / srH * freq.length)));
            tv = freq[idx] / 255;
            vizSm[bi] = Math.max(tv, vizSm[bi] * 0.88);
            vizPk[bi] = Math.max(vizSm[bi], vizPk[bi] * 0.995);
          }
          // ---- TOP: the filled spectrum curve
          var topH = Math.round(H * 0.52);
          vctx.strokeStyle = "rgba(120,140,160,0.20)"; vctx.lineWidth = 1;
          vctx.fillStyle = "rgba(190,205,220,0.75)"; vctx.font = "600 17px sans-serif"; vctx.textAlign = "left";
          var dbl = [-5, -10, -15, -20, -25, -30, -35, -40, -45];
          for (var g = 0; g < dbl.length; g++) {
            var gy = 18 + (topH - 48) * (g / (dbl.length - 1));
            vctx.beginPath(); vctx.moveTo(46, gy); vctx.lineTo(plotW, gy); vctx.stroke();
            vctx.fillText(String(dbl[g]) + "dB", 2, gy + 5);
          }
          function curveY(v) { return 18 + (1 - Math.pow(Math.max(0, Math.min(1, v)), 0.72)) * (topH - 48); }
          var grad = vctx.createLinearGradient(46, 0, plotW, 0);
          grad.addColorStop(0, "#17d465"); grad.addColorStop(0.35, "#a8e02c"); grad.addColorStop(0.6, "#ffd23e"); grad.addColorStop(0.82, "#ff8a3d"); grad.addColorStop(1, "#ff4d6d");
          var px, x;
          vctx.beginPath(); vctx.moveTo(46, topH - 30);
          for (px = 0; px <= 256; px++) { x = 46 + (plotW - 46) * (px / 256); vctx.lineTo(x, curveY(vizSm[Math.min(255, px)])); }
          vctx.lineTo(plotW, topH - 30); vctx.closePath(); vctx.fillStyle = grad; vctx.fill();
          vctx.beginPath();
          for (px = 0; px <= 256; px++) {
            x = 46 + (plotW - 46) * (px / 256);
            var y2 = curveY(vizPk[Math.min(255, px)]);
            if (px === 0) vctx.moveTo(x, y2); else vctx.lineTo(x, y2);
          }
          vctx.strokeStyle = "rgba(255,255,255,0.9)"; vctx.lineWidth = 2; vctx.stroke();
          vctx.fillStyle = "rgba(190,205,220,0.85)"; vctx.font = "600 16px sans-serif"; vctx.textAlign = "center";
          var fl = [[30, "30"], [60, "60"], [110, "110"], [180, "180"], [300, "300"], [500, "500"], [800, "800"], [1100, "1.10k"], [1400, "1.40k"], [1800, "1.80k"], [3000, "3k"], [6000, "6k"], [12000, "12k"]];
          for (var f2 = 0; f2 < fl.length; f2++) {
            var fx = 46 + (plotW - 46) * (Math.log(fl[f2][0] / 24) / Math.log(16000 / 24));
            if (fx > 40 && fx < plotW - 6) vctx.fillText(fl[f2][1], fx, topH - 8);
          }
          // ---- MIDDLE: the band bars
          var bandY0 = topH + 16, bandH = Math.round(H * 0.235), NB2 = 30;
          var bw2 = (plotW - 46) / NB2;
          vctx.strokeStyle = "rgba(120,140,160,0.35)";
          vctx.beginPath(); vctx.moveTo(46, bandY0 + bandH); vctx.lineTo(plotW, bandY0 + bandH); vctx.stroke();
          vctx.setLineDash([4, 5]); vctx.strokeStyle = "rgba(200,215,230,0.4)";
          vctx.beginPath(); vctx.moveTo(46, bandY0 + bandH * 0.55); vctx.lineTo(plotW, bandY0 + bandH * 0.55); vctx.stroke();
          vctx.setLineDash([]);
          var maxBlk = Math.floor(bandH / 12);
          for (var b2 = 0; b2 < NB2; b2++) {
            var s0 = Math.floor(b2 / NB2 * 256), s1 = Math.floor((b2 + 1) / NB2 * 256), bv = 0;
            for (var k2 = s0; k2 < s1; k2++) if (vizSm[k2] > bv) bv = vizSm[k2];
            var lit = Math.round(Math.pow(bv, 0.8) * maxBlk);
            for (var q2 = 0; q2 < lit; q2++) {
              vctx.fillStyle = q2 === lit - 1 ? "#ffffff" : "#c9d3dd";
              vctx.fillRect(46 + b2 * bw2 + 2, bandY0 + bandH - (q2 + 1) * 12 + 2, bw2 - 6, 9);
            }
          }
          // ---- BOTTOM: L/R level meters
          var mY0 = H - 104;
          vctx.fillStyle = "rgba(190,205,220,0.8)"; vctx.font = "600 15px sans-serif"; vctx.textAlign = "left";
          vctx.fillText("LEVEL METER", 46, mY0 - 10);
          var segN = Math.floor((plotW - 46) / 13);
          function meterRow(ry, rv, lab) {
            var db = 20 * Math.log10(Math.max(rv, 0.0001));
            var frac = Math.max(0, Math.min(1, (db + 60) / 60));
            var litN = Math.round(frac * segN);
            vctx.fillStyle = "rgba(220,230,240,0.9)"; vctx.font = "700 17px sans-serif"; vctx.fillText(lab, 10, ry + 16);
            for (var sg = 0; sg < segN; sg++) {
              if (sg >= litN) break;
              var sf = sg / segN;
              vctx.fillStyle = sf > 0.87 ? "#ff4d4d" : sf > 0.7 ? "#ffd23e" : "#2ee66b";
              vctx.fillRect(46 + sg * 13, ry, 10, 18);
            }
          }
          meterRow(mY0, rL, "L");
          meterRow(mY0 + 30, rR, "R");
          vctx.fillStyle = "rgba(190,205,220,0.7)"; vctx.font = "600 14px sans-serif"; vctx.textAlign = "center";
          var scl = [-50, -40, -30, -20, -10, 0];
          for (var s3 = 0; s3 < scl.length; s3++) {
            var sx = 46 + (plotW - 46) * ((scl[s3] + 60) / 60);
            if (sx < plotW) vctx.fillText(String(scl[s3]), sx, mY0 + 78);
          }
          // ---- RAIL: the reading state
          var rx = W - rail + 8;
          vctx.fillStyle = "#131a26"; vctx.fillRect(rx, 10, rail - 16, H - 20);
          vctx.textAlign = "left";
          vctx.fillStyle = "#ffc44d"; vctx.font = "800 21px sans-serif"; vctx.fillText("TOP 20", rx + 14, 44);
          vctx.fillStyle = "#fff"; vctx.font = "800 19px sans-serif"; vctx.fillText("VISUALIZER", rx + 14, 70);
          vctx.fillStyle = "rgba(190,205,220,0.7)"; vctx.font = "600 14px sans-serif"; vctx.fillText("NOW READING", rx + 14, 116);
          vctx.fillStyle = "#fff"; vctx.font = "800 19px sans-serif";
          var words = (curPhase >= 0 && POINTS[curPhase] ? POINTS[curPhase][0] : "YOUR RECORD").split(" "), line = "", ly = 142;
          for (var w2 = 0; w2 < words.length; w2++) {
            if ((line + " " + words[w2]).trim().length > 11 && line) { vctx.fillText(line.trim(), rx + 14, ly); ly += 23; line = ""; }
            line += " " + words[w2];
          }
          if (line.trim()) { vctx.fillText(line.trim(), rx + 14, ly); ly += 23; }
          vctx.fillStyle = "#2ee6a8"; vctx.font = "800 44px sans-serif"; vctx.fillText(count.textContent || "—", rx + 14, ly + 40);
          vctx.fillStyle = "rgba(190,205,220,0.85)"; vctx.font = "700 15px sans-serif";
          vctx.fillText(pstatus ? pstatus.textContent : "READING", rx + 14, ly + 66);
          vctx.strokeStyle = "rgba(120,140,160,0.35)"; vctx.beginPath(); vctx.moveTo(rx + 14, ly + 84); vctx.lineTo(rx + rail - 30, ly + 84); vctx.stroke();
          var ry2 = ly + 118;
          function railRead(lab, val, gold) {
            vctx.fillStyle = "rgba(190,205,220,0.7)"; vctx.font = "600 14px sans-serif"; vctx.fillText(lab, rx + 14, ry2);
            vctx.fillStyle = gold ? "#ffc44d" : "#fff"; vctx.font = "800 19px sans-serif"; vctx.fillText(val, rx + 14, ry2 + 24);
            ry2 += 56;
          }
          railRead("TEMPO", locked.bpm && READ && READ.bpm ? READ.bpm + " BPM" : "···", locked.bpm);
          railRead("KEY", locked.key && READ && READ.keyRoot ? (READ.keyRoot + " " + (READ.keyMode || "")).toUpperCase() : "···", locked.key);
          railRead("HOOK LANDS", locked.hook && READ && READ.hookStartSec != null ? Math.floor(READ.hookStartSec / 60) + ":" + String(Math.round(READ.hookStartSec % 60)).padStart(2, "0") : "···", locked.hook);
          railRead("TRUE PEAK", peak > 0 ? (20 * Math.log10(peak)).toFixed(1) + " dB" : "···", false);
          vctx.fillStyle = "rgba(190,205,220,0.7)"; vctx.font = "600 15px sans-serif";
          vctx.fillText("FED BY YOUR", rx + 14, H - 64);
          vctx.fillText("RECORD, LIVE", rx + 14, H - 42);
        }
        (function loop() {
          if (done) return; raf = requestAnimationFrame(loop);
          anM.getByteFrequencyData(freq);
          // THE LEVELS DECK (owner, Nov 2, 2026 — from Dale's Insight
          // screenshot): segmented vertical meters pumping per band,
          // peak-hold ticks, dB scale down the side. Not a printout —
          // the song's real energy, shown the way pro meters show it.
          var W = lv.width, H = lv.height;
          lctx.fillStyle = "#060b18"; lctx.fillRect(0, 0, W, H);
          lctx.strokeStyle = "rgba(70,100,150,0.28)"; lctx.lineWidth = 1;
          lctx.fillStyle = "rgba(160,180,210,0.8)"; lctx.font = "600 19px sans-serif";
          var grows = [0, -10, -20, -30, -40];
          for (var g = 0; g < grows.length; g++) {
            var gy = 26 + (H - 70) * (g / (grows.length - 1));
            lctx.beginPath(); lctx.moveTo(64, gy); lctx.lineTo(W - 16, gy); lctx.stroke();
            lctx.fillText(grows[g] === 0 ? "0" : String(grows[g]), 14, gy + 6);
          }
          var bw = (W - 100) / NB;
          for (var i = 0; i < NB; i++) {
            var idx = Math.floor(Math.pow(i / NB, 1.55) * freq.length * 0.85);
            var target = Math.min(1, freq[idx] / 255 * 1.3);
            barV[i] = Math.max(target, barV[i] * 0.86);
            if (barV[i] > barP[i]) barP[i] = barV[i]; else barP[i] = Math.max(barV[i], barP[i] - 0.0035);
            var x = 72 + i * bw, bwid = bw * 0.62, top = 26, bot = H - 44, bh = bot - top;
            var segsN = 26, sh = bh / segsN;
            for (var s2 = 0; s2 < segsN; s2++) {
              var frac = s2 / segsN;
              if (frac > barV[i]) break;
              lctx.fillStyle = frac > 0.86 ? "#ff5a5a" : frac > 0.68 ? "#ffc44d" : "#2ee6a8";
              lctx.fillRect(x, bot - (s2 + 1) * sh + 2, bwid, sh - 4);
            }
            lctx.fillStyle = "#ffffff";
            lctx.fillRect(x, bot - barP[i] * bh - 3, bwid, 3);
          }
          // THE SPECTRUM WATERFALL + KEY WHEEL SCAN (owner, Nov 2,
          // 2026): the spectrum scrolls like the real plug-in — every
          // column is this moment of the song's own frequency content.
          // Until the key locks, the wheel keeps sweeping the notes.
          if (sctx) {
            sctx.drawImage(sp, -4, 0);
            var rowsN = 44, rh = sp.height / rowsN;
            for (var r2 = 0; r2 < rowsN; r2++) {
              var bi2 = Math.floor(Math.pow(r2 / rowsN, 1.6) * freq.length * 0.8);
              var v2 = freq[bi2] / 255;
              sctx.fillStyle = v2 < 0.03 ? "#060b18" : "hsl(" + Math.round(160 - v2 * 160) + ",95%," + Math.round(8 + v2 * 45) + "%)";
              sctx.fillRect(sp.width - 4, sp.height - (r2 + 1) * rh, 4, rh);
            }
          }
          if (!locked.key) {
            var scanPc = Math.floor(Date.now() / 240) % 12;
            if (scanPc !== lastScan) { lastScan = scanPc; drawWheel(scanPc, "", ""); }
          }
          var rL = stats(anL, tdL), rR = stats(anR, tdR); stats(anM, tdM);
          smooth = smooth * 0.82 + Math.max(rL, rR) * 0.18;
          mL.style.width = Math.min(100, rL * 260) + "%";
          mR.style.width = Math.min(100, rR * 260) + "%";
          if (pmL) { pmL.style.width = Math.min(100, rL * 260) + "%"; pmR.style.width = Math.min(100, rR * 260) + "%"; }
          lvl.textContent = (20 * Math.log10(Math.max(smooth, 0.0001))).toFixed(1) + " dB";
          elS.textContent = (20 * Math.log10(Math.max(smooth, 0.0001))).toFixed(1);
          if (nSamp > 0) elI.textContent = (20 * Math.log10(Math.max(Math.sqrt(sumSq / nSamp), 0.0001))).toFixed(1);
          elP.textContent = peak > 0 ? (20 * Math.log10(peak)).toFixed(1) : "—";
          if (vizOn) drawViz(rL, rR);
        })();
      } catch (e) { /* meters unavailable in this browser — the reading clock still runs */ }
      (function tick() {
        if (done) return;
        var el = Date.now() - startedAt;
        var ph = Math.min(POINTS.length - 1, Math.floor(el / (DUR / 15)));
        var segMs = DUR / 15, q = Math.min(1, Math.max(0, (el - ph * segMs) / segMs));
        var base = 0; for (var k = 0; k < ph; k++) base += PW[k];
        var holding = false, f;
        if (PDEEP[ph]) {
          if (q < 0.34) f = q / 0.34 * 0.55;
          else if (q < 0.66) { f = 0.55; holding = true; }
          else f = 0.55 + (q - 0.66) / 0.34 * 0.45;
        } else f = q;
        var p = Math.min(1, (base + PW[ph] * f) / 100);
        fill.style.width = (p * 100) + "%";
        if (ph !== curPhase) {
          curPhase = ph;
          kick.textContent = "POINT " + (ph + 1) + " OF 15 — JUDGING";
          pname.textContent = POINTS[ph][0];
          psub.textContent = POINTS[ph][1];
          ppoint.textContent = "Judging point " + (ph + 1) + " of 15 — " + POINTS[ph][0];
          for (var si = 0; si < segs.children.length; si++) segs.children[si].style.background = si < ph ? "#ffc44d" : si === ph ? "#ff5a5a" : "#22304f";
        }
        // The factual reads lock in as their part of the pass arrives:
        // the hook early, the tempo as the processing view opens, the
        // key deeper in — so the artist WATCHES the machine read them.
        if (READ) {
          if (!locked.hook && el >= DUR * 0.20) { locked.hook = true; lockRead("hook"); }
          if (!locked.bpm && el >= DUR * 0.52) { locked.bpm = true; lockRead("bpm"); }
          if (!locked.key && el >= DUR * 0.68) { locked.key = true; lockRead("key"); }
        }
        // THE PROCESSING STRETCH (owner, Nov 2, 2026): the full screen
        // doesn't run the whole way. Halfway through, the deck steps
        // back and it's the green loading bar with a percent readout
        // climbing — 10%, 20%, 35%, 45%… — a slim live meter still
        // reading their song underneath, the judging point still
        // cycling. At 85% it flips to FINALIZING, then FINISHED, and
        // the 15-point evaluation pops up.
        if (!procOn && el >= DUR / 2) {
          procOn = true;
          deck.style.display = "none";
          proc.style.display = "block";
          // The screen rolls over to the Visualizer for the loading
          // and analysis stretch (owner, Nov 2, 2026).
          vizOn = true;
          if (screenTrack) screenTrack.style.transform = "translateY(-50%)";
        }
        if (procOn) {
          count.textContent = Math.round(p * 100) + "%";
          pfill.style.width = (p * 100) + "%";
          if (p >= 1) {
            if (!finishing) {
              finishing = true;
              pstatus.textContent = "FINISHED";
              pstatus.style.color = "#ffc44d";
              count.textContent = "100%";
              ppoint.textContent = "Your 15-point evaluation is ready.";
              if (screenTrack) screenTrack.style.transform = "translateY(0)";
              setTimeout(finish, 1400);
            }
            return;
          }
          if (p >= 0.85) { pstatus.textContent = "FINALIZING"; pstatus.style.color = "#ffc44d"; }
          else if (holding) { pstatus.textContent = "ANALYZING"; pstatus.style.color = "#2ee6a8"; }
          else { pstatus.textContent = "READING"; pstatus.style.color = "#2ee6a8"; }
        }
        if (p >= 1) { finish(); return; }
        setTimeout(tick, 100);
      })();
    });
  })();
  </script>`;
  return theater;
}

// Same-title guard (owner, Dec 16, 2026 — Da Shephard loaded the same
// song twice and ate both live slots): an artist cannot put up a title
// they already have live. Case/space/punctuation-insensitive.
function normSongTitle(t) {
  return String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function liveTitleClash(artistId, title) {
  const want = normSongTitle(title);
  if (!want) return null;
  // Remix exception (owner, Dec 16, 2026): the same title marked as a
  // remix is a different song and may sit beside the original.
  const wantRemix = /\bremix\b/.test(want);
  const rows = db.prepare(
    "SELECT id, title FROM songs WHERE artist_id = ? AND status = 'live'"
  ).all(artistId);
  return rows.find((r) => {
    const have = normSongTitle(r.title);
    if (/\bremix\b/.test(have) !== wantRemix) return false;
    return have === want;
  }) || null;
}

app.post("/upload", upload.fields([{ name: "audio", maxCount: 1 }, { name: "cover", maxCount: 1 }]), async (req, res) => {
  const audioFile = req.files?.audio?.[0];
  const coverFile = req.files?.cover?.[0];
  const cleanup = () => {
    for (const f of [audioFile, coverFile]) if (f) fs.unlink(f.path, () => {});
  };
  if (!req.body.consent) { cleanup(); return uploadError(res, "Upload stopped — the Terms & Conditions box wasn't checked. Hot Top 20 can only add and play a song with the artist's or label's permission on file, so that consent has to come first."); }
  if (!coverFile) { cleanup(); return uploadError(res, "Cover art is required — no cover, no upload, no judging, no chart."); }
  if (!audioFile) { cleanup(); return uploadError(res, "An audio file is required to upload a song."); }
  if (!isRadioQuality(probeAudioQuality(audioFile.path))) {
    cleanup();
    return uploadError(res, "That file isn't radio quality. Top 20 takes WAV or FLAC, or MP3 / M4A at 192 kbps or better — the same quality radio stations send and accept.");
  }
  const { title, email, genre, lyrics } = req.body;
  if (!title || !email || !GENRES.includes(genre)) {
    cleanup();
    return uploadError(res, "Please fill in the song title, your email, and a genre.");
  }

  const emailLc = String(email).trim().toLowerCase();
  const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(emailLc);
  // Recognition rule: no profile (artist name + home city on file), no upload.
  if (!hasProfile(user)) { cleanup(); return profileGate(res, emailLc); }

  // Hard rule: at most 2 live songs per artist — only live songs get judged.
  const liveCount = db.prepare(
    "SELECT COUNT(*) AS c FROM songs WHERE artist_id = ? AND status = 'live'"
  ).get(user.id).c;
  if (liveCount >= 2) {
    cleanup();
    return uploadError(res, "You can only have two songs live at a time — those are the only songs that get judged. Remove one to put another up.");
  }
  const clash = liveTitleClash(user.id, title);
  if (clash) {
    cleanup();
    return uploadError(res, `That song is already up — "${clash.title}" is live on your profile right now, so loading it again would eat your second slot. Load your other song instead, or remove "${clash.title}" from your Dashboard first if you want to replace it.`);
  }

  const audioWeb = `/uploads/audio/${audioFile.filename}`;
  const coverWeb = `/uploads/covers/${coverFile.filename}`;
  const songInfo = db.prepare(
    "INSERT INTO songs (artist_id, title, genre, audio_path, cover_path, lyrics, status, consent_at, consent_by) VALUES (?, ?, ?, ?, ?, ?, 'live', datetime('now'), ?)"
  ).run(user.id, title.trim(), genre, audioWeb, coverWeb, lyrics ? String(lyrics) : null, user.email);
  const songId = Number(songInfo.lastInsertRowid);

  // Judge v2 (measured): the spectrum analyzer reads the real file and the
  // genre templates score it. If a file can't be measured, Judge v1 covers
  // that one song so an upload never fails on the judging step.
  let judged = null;
  try { judged = await withAnalyzerLock(() => judgeMeasuredFile(audioFile.path, genre, coverFile.path, lyrics ? String(lyrics) : null, title ? String(title) : null)); } catch { judged = null; }
  if (!judged) judged = judgeAudioFile(audioFile.path, coverFile.path);
  const catCols = CATEGORIES.map((c) => c.key).join(", ");
  const placeholders = CATEGORIES.map(() => "?").join(", ");
  db.prepare(
    `INSERT INTO judge_scores (song_id, ${catCols}, total_score, craft_score, notes, metrics) VALUES (?, ${placeholders}, ?, ?, ?, ?)`
  ).run(songId, ...CATEGORIES.map((c) => judged.scores[c.key]), judged.totalScore, judged.craftScore, JSON.stringify(judged.notes),
    judged.measurements ? JSON.stringify(quickSpecs(judged.measurements)) : null);
  db.prepare("INSERT INTO engagements (song_id, type, count) VALUES (?, 'play', 0), (?, 'like', 0), (?, 'share', 0), (?, 'save', 0)")
    .run(songId, songId, songId, songId);

  mirrorUpload(audioFile.path); mirrorUpload(coverFile.path); snapshotDbSoon();
  const result = recalc(db);
  const myNotifications = result.notifications.filter((n) => n.song_id === songId);
  const judge = db.prepare("SELECT * FROM judge_scores WHERE song_id = ?").get(songId);
  const { ranks } = songRanks(songId);
  // The server's factual reads of THIS file (tempo, key, loudness, true
  // peak, hook point) — they drive the Theater's lock-ins and the
  // read strip on the reveal. Null when the file couldn't be measured.
  const specs = judged.measurements ? quickSpecs(judged.measurements) : null;
  const readParts = [];
  if (specs) {
    if (specs.bpm) readParts.push(`Tempo <b style="color:#fff">${specs.bpm} BPM</b>`);
    if (specs.keyRoot) readParts.push(`Key <b style="color:#fff">${esc(specs.keyRoot)} ${esc(specs.keyMode || "")}</b>`);
    if (specs.lufs != null) readParts.push(`Loudness <b style="color:#fff">${specs.lufs} LUFS</b>`);
    if (specs.truePeak != null) readParts.push(`True peak <b style="color:#fff">${specs.truePeak} dBTP</b>`);
    if (specs.hookStartSec != null) readParts.push(`Hook lands <b style="color:#fff">${Math.floor(specs.hookStartSec / 60)}:${String(Math.round(specs.hookStartSec % 60)).padStart(2, "0")}</b>`);
  }
  const readStrip = readParts.length ? `<div class="panel" style="border-left:3px solid #ffc44d"><p class="sub" style="margin:0">🎧 <b style="color:#fff">What the analyzer read on your record:</b> ${readParts.join(" · ")}</p></div>` : "";

  const emailsHtml = myNotifications.length ? `
  <div class="panel">
    <h2 style="margin-top:0">✉️ You charted — email sent</h2>
    ${myNotifications.map((n) => `
      <p class="sub" style="margin-top:12px"><b style="color:#fff">To:</b> ${esc(user.email)}<br>
      <b style="color:#fff">Subject:</b> ${esc(emailSubject(n))}</p>
      <p class="note">${esc(emailBody(n, user.name, title.trim(), result.date))}</p>`).join("")}
  </div>` : `
  <div class="panel"><h2 style="margin-top:0">Not in a Top 20 — yet</h2>
  <p class="sub">No chart email this time. Your exact ranks are below — charts recalculate daily, and any day you can pop into the Top 20. If you fall out later, we won't email that either: come back and check.</p></div>`;

  const body = `
  <h1>Judged &amp; ranked</h1>
  <p class="sub">"${esc(title)}" by ${esc(user.name)} was judged on all 15 criteria — cover art included — and placed on today's charts.</p>
  ${readStrip}
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Craft score</div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:4px">
      <span class="craftbig">${judge.craft_score}</span><span class="sub">/ 100 · total ${judge.total_score} / 150</span>
    </div>
    ${quickSpecsHtml(judge)}
    ${scoreBars(judge)}
    <p style="margin-top:14px"><a class="btn btn-blue btn-block" href="/song/${songId}">Open your song page</a></p>
  </div>
  <div class="panel"><h2 style="margin-top:0">Your ranks today</h2>${rankLines(ranks)}</div>
  ${emailsHtml}`;
  // THE ANALYZER THEATER (owner, Nov 2, 2026): Dale's call — when an
  // artist uploads, this screen pops up and WORKS: the metering-suite
  // studio on top, and below it a live feed driven by the artist's own
  // song playing in their browser (Web Audio) — spectrum bars dancing,
  // L/R meters pumping, SHORT TERM / INTEGRATED / TRUE PEAK readouts
  // ticking from the real signal, a loudness-history line drawing
  // itself, a loading line sweeping through the reading stages — and
  // at the end of the pass, the 15-point evaluation reveals below.
  // The official numbers are the server's; the theater is the artist
  // watching their record on the machine. Skip link for the impatient.
  const theater = theaterHtml(title, genre, audioWeb, specs);
  res.send(layout("Upload result", "upload", theater + `
  <div id="revealContent" style="display:none">${body}</div>`));
});

/* --------------------------- Pre-Flight Check --------------------------- */
// The paid private lane (owner, Nov 2, 2026 — from the scorecard review):
// an artist pays ONCE for the full 15-point scorecard as a private
// report BEFORE submitting the record anywhere. The track is judged by
// the same engine the charts run on, but it never enters the songs
// table — no chart, no public page, no profile. The report lives at an
// unguessable token link; the teaser shows the Quick Specs and the
// Craft Score, and the full 15 points with their written notes unlock
// when the owner releases the report in his desk (payment confirmed —
// a Stripe payment link when one is set, or any payment he takes).
function preflightPrice() {
  try {
    const r = db.prepare("SELECT value FROM admin_config WHERE key = 'preflight_price'").get();
    if (r) return String(JSON.parse(r.value));
  } catch { /* default below */ }
  return "9.99";
}
function preflightPayUrl() {
  try {
    const r = db.prepare("SELECT value FROM admin_config WHERE key = 'preflight_pay_url'").get();
    if (r) return String(JSON.parse(r.value));
  } catch { /* no link set */ }
  return "";
}
// Parked until the owner opens the lane (Dale, Nov 2, 2026): the price
// is set — $9.99, "a good price" — but Pre-Flight takes no reports
// until after the rollout is running. Parked is the DEFAULT: the page
// shows its pitch and a Coming Soon panel, and the owner flips the
// lane live from his desk when he's ready.
function preflightParked() {
  try {
    const r = db.prepare("SELECT value FROM admin_config WHERE key = 'preflight_parked'").get();
    if (r) return !!JSON.parse(r.value);
  } catch { /* default parked */ }
  return true;
}
function pfError(res, message) {
  return res.status(400).send(layout("Pre-Flight Check", "", `
  <div class="panel err"><h2 style="margin-top:0">Pre-Flight stopped</h2>
  <p class="sub" style="color:#fff;font-size:16px">${esc(message)}</p>
  <p><a class="btn" href="/preflight">Back to Pre-Flight</a></p></div>`));
}

app.get("/preflight", (req, res) => {
  const price = preflightPrice();
  const parked = preflightParked();
  const body = `
  <h1>🛫 Pre-Flight Check</h1>
  <p class="sub">Know before you submit. Run your record through the <b style="color:#fff">same 15-Point Scale</b> the Top 20 charts are judged on — every point measured, every point explained in writing — as a <b style="color:#fff">private report</b>. No chart entry. No public page. Nobody sees it but you.</p>
  <div class="panel">
    <h2 style="margin-top:0">What you get</h2>
    <p class="sub">⚡ <b style="color:#fff">Quick Specs</b> — loudness, true peak, hook arrival, tempo, dynamics: the pure numbers, up top.<br>
    🎚️ <b style="color:#fff">All 15 points scored</b> — Mix Quality, Mastering, Hook, Melody, Lyrics, Structure, Vocals, Production, Groove, Emotion, Dynamics, Originality, Replay, Radio Readiness, Cover Art — each with the engine's written note on YOUR record and what to fix.<br>
    🔒 <b style="color:#fff">Private forever</b> — this lane never touches the charts. When you're ready for the charts, uploads there are FREE.</p>
    <p class="sub">One flat fee: <b style="color:#fff;font-size:18px">$${esc(price)}</b> — the teaser (Quick Specs + your Craft Score) is free the moment your track is measured; the full report unlocks on payment.</p>
  </div>
  ${parked ? `<div class="panel" style="border-color:rgba(255,196,77,.65)">
    <h2 style="margin-top:0">🚧 Coming soon</h2>
    <p class="sub">Pre-Flight Check opens <b style="color:#fff">right after the Top 20 rollout lands — January 5, 2027</b> — at <b style="color:#fff">$${esc(price)}</b> a record. Park the record you're not sure about; when this opens, you'll know exactly where it stands before anybody else hears it.</p>
    <p class="sub">The charts are live <b style="color:#fff">now</b>, and uploads there are FREE — get your profile and your songs on the boards while the rollout fills them.</p>
    <p><a class="btn btn-blue btn-block" href="/upload">Upload to the charts — FREE</a></p>
  </div>` : `<form class="panel" method="post" action="/preflight" enctype="multipart/form-data">
    <h2 style="margin-top:0">Run my record</h2>
    <div class="grid">
      <div class="field"><label for="pfname">Artist name</label><input id="pfname" name="artist_name" maxlength="80" placeholder="Your artist name"></div>
      <div class="field"><label for="pfemail">Email</label><input id="pfemail" name="email" type="email" required placeholder="you@example.com"></div>
      <div class="field"><label for="pftitle">Song title</label><input id="pftitle" name="title" required maxlength="120" placeholder="Song title"></div>
      <div class="field"><label for="pfgenre">Genre</label><select id="pfgenre" name="genre" required>${GENRES.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("")}</select></div>
    </div>
    <div class="field"><label for="pflyrics">Lyrics (optional — sharpens the Lyrical Quality reading)</label><textarea id="pflyrics" name="lyrics" rows="4" placeholder="Paste the lyrics if you want that point read from your words"></textarea></div>
    <div class="grid">
      <div class="field"><label for="pfaudio">Your track — WAV/FLAC, or MP3/M4A at 192 kbps or better</label><input id="pfaudio" type="file" name="audio" accept="audio/*,.wav,.flac,.mp3,.m4a" required></div>
      <div class="field"><label for="pfcover">Cover art (required — it's point 15)</label><input id="pfcover" type="file" name="cover" accept="image/*" required></div>
    </div>
    <label class="sub" style="display:block;margin:10px 0 14px"><input type="checkbox" name="consent" required> This is my own record (or my label's), and I understand this report is a private measurement — not a chart entry, not a review by a person, and not a promise of any chart result.</label>
    <button class="btn btn-blue btn-block" type="submit">Measure my record</button>
    <p class="note" style="margin-top:10px">Your private report link appears on the next screen. Save it — it's the only key to your report.</p>
  </form>`}`;
  res.send(layout("Pre-Flight Check", "", body));
});

app.post("/preflight", upload.fields([{ name: "audio", maxCount: 1 }, { name: "cover", maxCount: 1 }]), async (req, res) => {
  const audioFile = req.files?.audio?.[0];
  const coverFile = req.files?.cover?.[0];
  const cleanup = () => { for (const f of [audioFile, coverFile]) if (f) fs.unlink(f.path, () => {}); };
  if (preflightParked()) { cleanup(); return pfError(res, "Pre-Flight Check opens right after the Top 20 rollout lands — January 5, 2027. The charts are live now, and uploads there are FREE."); }
  if (!req.body.consent) { cleanup(); return pfError(res, "The consent box wasn't checked — a Pre-Flight report can only run on a record that's yours to submit."); }
  if (!coverFile) { cleanup(); return pfError(res, "Cover art is required — Cover Art & Presentation is one of the 15 points, so the report needs the cover."); }
  if (!audioFile) { cleanup(); return pfError(res, "An audio file is required to measure a record."); }
  if (!isRadioQuality(probeAudioQuality(audioFile.path))) {
    cleanup();
    return pfError(res, "That file isn't radio quality. Pre-Flight takes WAV or FLAC, or MP3 / M4A at 192 kbps or better — the same quality radio stations send and accept.");
  }
  const { title, email, genre, lyrics, artist_name } = req.body;
  if (!title || !email || !String(email).includes("@") || !GENRES.includes(genre)) {
    cleanup();
    return pfError(res, "Please fill in the song title, a real email, and a genre.");
  }
  let judged = null;
  try { judged = await withAnalyzerLock(() => judgeMeasuredFile(audioFile.path, genre, coverFile.path, lyrics ? String(lyrics) : null, String(title))); } catch { judged = null; }
  if (!judged) judged = judgeAudioFile(audioFile.path, coverFile.path);
  const token = crypto.randomBytes(12).toString("hex");
  const audioWeb = `/uploads/audio/${audioFile.filename}`;
  const coverWeb = `/uploads/covers/${coverFile.filename}`;
  db.prepare(`INSERT INTO preflight_reports (token, email, artist_name, title, genre, audio_path, cover_path, scores, notes, metrics, total_score, craft_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(token, String(email).trim().toLowerCase(), String(artist_name || "").trim().slice(0, 80) || null, String(title).trim().slice(0, 120), genre,
      audioWeb, coverWeb, JSON.stringify(judged.scores), JSON.stringify(judged.notes),
      judged.measurements ? JSON.stringify(quickSpecs(judged.measurements)) : null,
      judged.totalScore, judged.craftScore);
  mirrorUpload(audioFile.path); mirrorUpload(coverFile.path); snapshotDbSoon();
  res.redirect(`/preflight/report/${token}`);
});

app.get("/preflight/report/:token", (req, res) => {
  const row = db.prepare("SELECT * FROM preflight_reports WHERE token = ?").get(req.params.token);
  if (!row) return res.status(404).send(layout("Report not found", "", `<div class="panel"><h2 style="margin-top:0">That report link doesn't open anything</h2><p class="sub">Check the address — a Pre-Flight report link is the only key to its report, and one wrong character closes it. <a href="/preflight">Start a Pre-Flight Check →</a></p></div>`));
  const judgeObj = { ...JSON.parse(row.scores || "{}"), notes: row.notes, metrics: row.metrics, craft_score: row.craft_score, total_score: row.total_score };
  const price = preflightPrice();
  const payUrl = preflightPayUrl();
  const head = `
  <h1>🛫 Pre-Flight Report</h1>
  <div class="panel">
    <div style="display:flex;gap:14px;align-items:center">
      <img src="${esc(row.cover_path)}" alt="" style="width:84px;height:84px;object-fit:cover;border-radius:10px;flex:none">
      <div>
        <p style="margin:0"><b style="color:#fff;font-size:19px">${esc(row.title)}</b></p>
        <p class="sub" style="margin:2px 0 0">${esc(row.artist_name || "Independent artist")} · ${esc(row.genre)}</p>
        <p class="note" style="margin:4px 0 0">🔒 Private report — this track is not on the Top 20 charts and this page is the only place it exists.</p>
      </div>
    </div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:14px">
      <span class="craftbig">${row.craft_score}</span><span class="sub">/ 100 Craft Score · total ${row.total_score} / 150 across the 15 points</span>
    </div>
    ${quickSpecsHtml(judgeObj)}
  </div>`;
  if (row.paid) {
    return res.send(layout("Pre-Flight Report", "", head + `
  <div class="panel">
    <h2 style="margin-top:0">The full 15-Point Scale</h2>
    ${scoreBars(judgeObj)}
    ${row.audio_path ? `<p style="margin-top:14px" class="sub">Your track, as measured:</p><audio controls preload="metadata" src="${esc(row.audio_path)}" style="width:100%"></audio>` : ""}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Ready to stand on it?</h2>
    <p class="sub">This report was private. The charts are public — and uploads are <b style="color:#fff">FREE</b>. If this record is as strong as its numbers, put it where the world can rank it.</p>
    <p><a class="btn btn-blue btn-block" href="/upload">Upload it to Top 20 — FREE</a></p>
  </div>`));
  }
  res.send(layout("Pre-Flight Report", "", head + `
  <div class="panel" style="border-color:rgba(255,196,77,.65)">
    <h2 style="margin-top:0">Your full report is ready 🔓</h2>
    <p class="sub">All 15 points are scored and written up for this record — ${CATEGORIES.map((c) => esc(c.label)).join(" · ")} — each with what the engine heard and what to fix before you submit anywhere.</p>
    <p class="sub">Unlock it for <b style="color:#fff;font-size:18px">$${esc(price)}</b>. The moment your payment is confirmed, this same page opens the full report — keep this link.</p>
    ${payUrl ? `<p><a class="btn btn-blue btn-block" href="${esc(payUrl)}" target="_blank" rel="noopener">Pay $${esc(price)} — unlock my full report</a></p>
    <p class="note">Paid and still locked after a few minutes? The studio confirms payments by hand during launch — yours is next in line.</p>`
    : `<p class="note">Card checkout opens with our payment launch — your report is measured, ready, and held under this link. The studio releases reports personally in the meantime; if you were sent here by the studio, your release is already being handled.</p>`}
  </div>`));
});

/* --------------------------- Artist profiles ------------------------------ */

const PHOTO_UP = path.join(PUBLIC_DIR, "uploads", "photos");
fs.mkdirSync(PHOTO_UP, { recursive: true });
const photoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, PHOTO_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".png";
      cb(null, `photo-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
});

// Create Profile form upload (owner, Nov 3, 2026): the profile form
// also takes an optional SONG right next to the profile photo — one
// form, three files, each routed to its own folder: photo to photos,
// songaudio to audio, songcover to covers. Same 40 MB cap as /upload.
const profileFormUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null,
      file.fieldname === "photo" ? PHOTO_UP : file.fieldname === "songaudio" ? AUDIO_UP : COVER_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "")
        || (file.fieldname === "songaudio" ? ".mp3" : ".png");
      cb(null, `${file.fieldname}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 40 * 1024 * 1024 },
});

function findOrCreateShell(emailLc) {
  let user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(emailLc);
  if (!user) {
    const buzz = 20 + (crypto.createHash("sha256").update(emailLc).digest()[0] % 60);
    const info = db.prepare(
      "INSERT INTO users (name, email, city, state, region, buzz_score) VALUES ('', ?, '', '', 'South', ?)"
    ).run(emailLc, buzz);
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid));
  }
  return user;
}

const RULES_PANEL = `
  <div class="ne">
    <div class="ne-banner">THE RULES OF TOP 20</div>
    <ul class="rules" style="margin-bottom:2px">
      <li>A <b>profile page + at least one song uploaded</b> is how you get recognized.</li>
      <li><b>Add your Facebook, Instagram and TikTok</b> to your profile — the judging system searches them to locate you and your music. No socials on file, and the system can't find you.</li>
      <li><b>Two live songs max</b> — those are the only songs that get judged. Remove one to put another up.</li>
      <li>Every song needs its <b>cover — and the cover is judged too</b>, one of the 15 points.</li>
      <li>Every uploaded song is judged on the <b>same 15 points</b>, 1–10 each.</li>
      <li>Audio must be <b>radio quality</b> — WAV or FLAC, or MP3 / M4A at 192 kbps or better, the same quality radio stations send and accept.</li>
      <li>New charts land at <b>12:00 midnight</b>, every night.</li>
      <li>The only chart email is the <b>entry email</b> — when you enter a Top 20. Falling off is never emailed.</li>
      <li><b>No pay, no labels</b> can move a song — the algorithm decides, and artists who believe in themselves put in the work. The one exception: <b>DJ's Hot Picks</b> — a DJ panel votes all week, and at 12 AM Saturday the 3 songs that are already hot step into the Top 20, badged for all to see.</li>
    </ul>
  </div>`;

app.get("/profile", (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  const intro = `
  <h1>Your artist profile</h1>
  <p class="sub">This is a professional platform. Your profile speaks for you — build it like a major artist. No profile and no song uploaded means no recognition.</p>`;
  if (!email) {
    return res.send(layout("Profile", "profile", `${intro}
    <div class="panel">
      <form method="get" action="/profile">
        <label>Your email<input name="email" type="email" required placeholder="you@example.com"></label>
        <button class="btn btn-blue btn-block" type="submit">Load / create my profile</button>
      </form>
      <p class="note">Demo tip: the seeded artists' emails look like queen.nyla@example.com.</p>
    </div>
    ${RULES_PANEL}`));
  }
  const user = findOrCreateShell(email);
  const comp = profileCompleteness(user);
  const body = `${intro}
  ${req.query.err ? `<div class="panel" style="border-left:3px solid #ff9d9d"><p class="sub" style="margin:0;color:#ffb3b3">${esc(req.query.err)}</p></div>` : ""}
  ${req.query.saved ? `<div class="panel" style="border-left:3px solid #7dff9a"><p class="sub" style="margin:0;color:#c9ffd6">✓ <b style="color:#fff">Profile saved.</b> It's yours — come back any time to add to it, and put a song on it whenever your song is ready.</p></div>` : ""}
  <div class="panel">
    <p class="sub" style="margin:0">Profile for <b style="color:#fff">${esc(email)}</b> — ${comp.filled} of ${comp.total} fields complete.
    ${hasProfile(user) ? `<a href="/artist/${user.id}" style="color:var(--accent);font-weight:700;text-decoration:none">View your public profile →</a>` : "Add your artist name and home city to go public."}</p>
  </div>
  <div class="panel">
    <form method="post" action="/profile" enctype="multipart/form-data">
      <input type="hidden" name="email" value="${esc(email)}">
      <label>Artist name<input name="name" required maxlength="80" value="${esc(user.name || "")}"></label>
      <label>Home city<input name="city" required maxlength="60" value="${esc(user.city || "")}"></label>
      <label>Home state (2 letters)<input name="state" required maxlength="2" style="text-transform:uppercase" value="${esc(user.state || "")}"></label>
      <div style="margin:14px 0 4px">
        <p class="sub" style="margin:0 0 4px"><b style="color:#fff">Your genres</b> — pick up to 3 that your music fits. Plenty of records live in more than one lane: if your rap also rides Southern Soul, claim both.</p>
        ${GENRES.map((g) => `<label style="display:inline-flex;align-items:center;gap:7px;margin:4px 10px 4px 0;font-weight:600"><input type="checkbox" name="genres" value="${esc(g)}" ${genreList(user).includes(g) ? "checked" : ""} style="width:20px;height:20px;accent-color:#f5b921"> ${esc(g)}</label>`).join("")}
        <p class="note" id="genreCapNote" style="margin:4px 0 0"></p>
      </div>
      <script>
      (function () {
        var boxes = document.querySelectorAll('input[name="genres"]');
        var note = document.getElementById('genreCapNote');
        function cap() {
          var n = 0; boxes.forEach(function (b) { if (b.checked) n++; });
          boxes.forEach(function (b) { b.disabled = !b.checked && n >= 3; });
          if (note) note.textContent = n >= 3 ? 'That is the max — 3 genres. Uncheck one to swap it.' : '';
        }
        boxes.forEach(function (b) { b.addEventListener('change', cap); });
        cap();
      })();
      </script>
      <div style="border:1px solid rgba(255,190,60,.45);border-radius:12px;padding:12px 12px 4px;margin:14px 0;background:rgba(255,170,40,.05)">
        <p class="sub" style="margin:0 0 6px"><b style="color:#ffd98a">Where the judging system finds you.</b> Before your songs are judged, the system searches the platforms below to locate you and your music — have your <b style="color:#fff">Facebook, Instagram and TikTok</b> on file before you upload (paste the full link or just your handle). Your profile saves either way — add these whenever you're ready.</p>
        <label>Facebook profile<input name="facebook" maxlength="160" placeholder="facebook.com/yourname or your page link" value="${esc(user.facebook || "")}"></label>
        <label>Instagram<input name="instagram" maxlength="160" placeholder="@yourhandle or instagram.com/yourhandle" value="${esc(user.instagram || "")}"></label>
        <label>TikTok<input name="tiktok" maxlength="160" placeholder="@yourhandle or tiktok.com/@yourhandle" value="${esc(user.tiktok || "")}"></label>
        <label>YouTube channel (if you have one)<input name="youtube" maxlength="160" placeholder="youtube.com/@yourchannel" value="${esc(user.youtube || "")}"></label>
      </div>
      <div style="border:1px solid rgba(255,196,77,.55);border-radius:12px;padding:12px 12px 6px;margin:14px 0;background:rgba(255,196,77,.06)">
        <p class="sub" style="margin:0 0 6px"><b style="color:#ffd98a">📸🎵 Your photo &amp; your song — right next to each other.</b> Load your profile photo and your record right here, together. The song is optional: attach it now and it goes straight into the 15-Point Scale Evaluation when you save your profile — no second trip. Radio quality only: WAV or FLAC, or MP3 / M4A at 192 kbps or better, and cover art is required with a song. No song ready? Just save your profile and upload any time.</p>
        <label>Profile photo (optional — leave blank and you get a styled initial avatar)<input name="photo" type="file" accept="image/*"></label>
        ${user.photo_path ? `<p class="note">Current photo: ${esc(user.photo_path)}</p>` : ""}
        <label>Your song — the record itself<input name="songaudio" type="file" accept="audio/*,.wav,.flac,.mp3,.m4a"></label>
        <label>Song title<input name="song_title" maxlength="120" placeholder="Your song's title"></label>
        <label>Song genre<select name="song_genre">${GENRES.map((g) => `<option value="${esc(g)}" ${g === (user.genre || GENRES[0]) ? "selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
        <label>Cover art (required with a song — the cover is judged too)<input name="songcover" type="file" accept="image/*"></label>
        <label>Lyrics (optional — paste them and Lyrical Quality reads your words)<textarea name="song_lyrics" rows="4"></textarea></label>
        <label style="display:flex;gap:9px;align-items:flex-start;font-weight:600">
          <input type="checkbox" name="song_consent" value="yes" style="width:20px;height:20px;margin-top:2px;flex:none">
          <span><b style="color:#fff">I agree to the Terms &amp; Conditions</b> for this song. I am the artist or an authorized label representative for this song, and I grant Hot Top 20 exclusive permission to add and play it on this platform. My consent is recorded with this upload. <a href="/terms" style="color:var(--accent);font-weight:700;text-decoration:none">Read the full Terms →</a></span>
        </label>
        <p class="note">Attaching a song? Saving takes a little longer — the analyzer reads your record. Keep this page open.</p>
      </div>
      <label>Bio<textarea name="bio" rows="3" maxlength="600">${esc(user.bio || "")}</textarea></label>
      <label>Age (optional — leave blank to keep it private)<input name="age" type="number" min="1" max="120" value="${user.age ?? ""}"></label>
      <label>Years in the game (optional)<input name="years_in_game" type="number" min="0" max="80" value="${user.years_in_game ?? ""}"></label>
      <label>Your history — where you started, how you got here<textarea name="history" rows="6" maxlength="4000">${esc(user.history || "")}</textarea></label>
      <button class="btn btn-blue btn-block" type="submit">Save my profile</button>
    </form>
  </div>
  ${hasProfile(user) ? videoPanelHtml(user, "profile") : ""}
  ${RULES_PANEL}
  <script>try { localStorage.setItem('t20-my-email', ${JSON.stringify(email)}); } catch (e) {}</script>`;
  res.send(layout("Profile", "profile", body));
});

/* --------------------- My Profile (owner, Nov 1, 2026) ---------------------
   A check-it-yourself door, right next to Profile in the nav: an artist
   enters the email they saved with and is told plainly whether their
   profile is on the site — live (with the door to it), started but not
   public yet, or not there — instead of guessing why a link 404s. The
   email is remembered on the phone so the check is one tap next time. */
app.get("/my-profile", (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  const intro = `
  <h1>My profile</h1>
  <p class="sub">Check for your artist profile — see if you're on hottop20.com. Enter the email you saved it with. On Top 20 doesn't only mean the Top 20 chart: your songs can be riding in the rest of the Top 100 too.</p>`;
  const form = (val) => `
    <div class="panel">
      <form method="get" action="/my-profile">
        <label>Your email<input name="email" type="email" required placeholder="you@example.com" value="${esc(val || "")}"></label>
        <button class="btn btn-blue btn-block" type="submit">Check my profile</button>
      </form>
    </div>`;
  if (!email) {
    return res.send(layout("My Profile", "myprofile", `${intro}${form("")}
  <script>try { var em = localStorage.getItem('t20-my-email'); if (em && !location.search) location.replace('/my-profile?email=' + encodeURIComponent(em)); } catch (e) {}</script>`));
  }
  const stash = `<script>try { localStorage.setItem('t20-my-email', ${JSON.stringify(email)}); } catch (e) {}</script>`;
  const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email);
  let result;
  if (!user) {
    result = `<div class="panel" style="border-left:3px solid #ff9d9d"><p class="sub" style="margin:0;color:#ffb3b3"><b style="color:#fff">No profile under that email yet.</b> If you saved one before, the email has to match the one you used — or create yours now.</p><p style="margin:10px 0 0"><a class="btn btn-blue" href="/profile?email=${encodeURIComponent(email)}">Create my profile</a></p></div>`;
  } else if (!hasProfile(user)) {
    result = `<div class="panel" style="border-left:3px solid #ffd98a"><p class="sub" style="margin:0;color:#ffe1a8"><b style="color:#fff">Your profile is started, but it isn't public yet.</b> Add your artist name and home city and it goes live.</p><p style="margin:10px 0 0"><a class="btn btn-blue" href="/profile?email=${encodeURIComponent(email)}">Finish my profile</a></p></div>`;
  } else {
    result = `<div class="panel" style="border-left:3px solid #7dff9a">
      <div style="display:flex;gap:14px;align-items:center">${avatarHtml(user)}<div style="min-width:0"><p class="sub" style="margin:0;color:#c9ffd6">✓ <b style="color:#fff">Your profile is live.</b></p><h2 style="margin:4px 0 0">${esc(user.name)}</h2><p class="sub" style="margin:4px 0 0">${esc(user.city)}, ${esc(user.state)}${genreList(user).length ? ` · ${esc(genreDisplay(user))}` : ""}</p></div></div>
      <p style="margin:12px 0 0"><a class="btn btn-blue" href="/artist/${user.id}">Open my profile →</a> <a class="btn" href="/profile?email=${encodeURIComponent(email)}" style="margin-left:8px">Edit my profile</a></p>
      <p class="sub" style="margin:8px 0 0">That page is yours — your songs play right on it, and that link works anywhere you share it.</p>
    </div>`;
  }
  res.send(layout("My Profile", "myprofile", `${intro}${result}${form(email)}${stash}`));
});

app.post("/profile", profileFormUpload.fields([{ name: "photo", maxCount: 1 }, { name: "songaudio", maxCount: 1 }, { name: "songcover", maxCount: 1 }]), async (req, res) => {
  const emailLc = String(req.body.email || "").trim().toLowerCase();
  if (!emailLc) return res.redirect("/profile");
  const user = findOrCreateShell(emailLc);
  const state = String(req.body.state || "").trim().toUpperCase().slice(0, 2);
  const parseOptInt = (v) => {
    const n = parseInt(String(v ?? "").trim(), 10);
    return Number.isFinite(n) ? n : null;
  };
  // Genre picks (owner, Nov 1, 2026): up to 3 checkboxes. The first
  // pick stays the primary (users.genre) for every one-genre spot; the
  // full set rides in users.genres. No picks on the form = keep what's
  // already on file (a save never wipes the artist's genres).
  const rawGenres = req.body.genres == null ? [] : (Array.isArray(req.body.genres) ? req.body.genres : [req.body.genres]);
  const picks = [...new Set(rawGenres.map((g) => String(g).trim()).filter((g) => GENRES.includes(g)))].slice(0, 3);
  const genre = picks.length ? picks[0] : (GENRES.includes(req.body.genre) ? req.body.genre : user.genre);
  const genresStr = picks.length ? picks.join(",") : (user.genres || null);
  const photoPath = req.files?.photo?.[0] ? `/uploads/photos/${req.files.photo[0].filename}` : user.photo_path;
  const socials = {
    facebook: String(req.body.facebook || "").trim().slice(0, 160),
    instagram: String(req.body.instagram || "").trim().slice(0, 160),
    tiktok: String(req.body.tiktok || "").trim().slice(0, 160),
    youtube: String(req.body.youtube || "").trim().slice(0, 160),
  };
  // Every profile SAVES (owner, Nov 1, 2026 — "just like Facebook"): a
  // missing social never throws the artist's information away. The save
  // always lands; the artist adds the rest whenever they're ready, and
  // comes back to put songs on the profile whenever a song is ready.
  db.prepare(
    `UPDATE users SET name = ?, city = ?, state = ?, region = ?, genre = ?, genres = ?, bio = ?,
       age = ?, years_in_game = ?, history = ?, photo_path = ?,
       facebook = ?, instagram = ?, tiktok = ?, youtube = ? WHERE id = ?`
  ).run(
    String(req.body.name || "").trim().slice(0, 80),
    String(req.body.city || "").trim().slice(0, 60),
    state,
    regionForState(state),
    genre || null,
    genresStr,
    String(req.body.bio || "").trim().slice(0, 600) || null,
    parseOptInt(req.body.age),
    parseOptInt(req.body.years_in_game),
    String(req.body.history || "").trim().slice(0, 4000) || null,
    photoPath || null,
    socials.facebook || null, socials.instagram || null, socials.tiktok || null, socials.youtube || null,
    user.id
  );
  const saved = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
  // A profile save seals the record book NOW, not on a timer — an
  // artist's profile must survive even a deploy minutes later.
  snapshotDbSoon();
  snapshotDb("profile-save");
  // UPLOAD A SONG ON THE SAME SAVE (owner, Nov 3, 2026): the artist
  // attached a song next to the profile photo — the profile is saved
  // either way (it always lands); the song then runs the same gates
  // as /upload, in the same order, and a gate failure sends them back
  // to the form with the reason while their profile stays saved.
  const songAudioFile = req.files?.songaudio?.[0] || null;
  const songCoverFile = req.files?.songcover?.[0] || null;
  const backWithErr = (msg) => {
    for (const f of [songAudioFile, songCoverFile]) if (f) fs.unlink(f.path, () => {});
    return res.redirect(`/profile?email=${encodeURIComponent(emailLc)}&err=${encodeURIComponent("Your profile saved — but the song didn't go up: " + msg)}`);
  };
  if (songAudioFile || songCoverFile || String(req.body.song_title || "").trim()) {
    if (!songAudioFile) return backWithErr("a cover or title came in, but no song file — attach the record itself and save again.");
    if (!req.body.song_consent) return backWithErr("the Terms & Conditions box for the song wasn't checked — consent has to come first.");
    if (!songCoverFile) return backWithErr("cover art is required with a song — no cover, no upload, no judging, no chart.");
    if (!isRadioQuality(probeAudioQuality(songAudioFile.path))) return backWithErr("that file isn't radio quality — WAV or FLAC, or MP3 / M4A at 192 kbps or better.");
    const songTitle = String(req.body.song_title || "").trim();
    const songGenre = String(req.body.song_genre || "");
    const songLyrics = String(req.body.song_lyrics || "");
    if (!songTitle || !GENRES.includes(songGenre)) return backWithErr("the song needs its title and a genre.");
    if (!hasProfile(saved)) return backWithErr("your profile needs an artist name and home city before a song can go up — both are on this form.");
    const liveCount = db.prepare("SELECT COUNT(*) AS c FROM songs WHERE artist_id = ? AND status = 'live'").get(user.id).c;
    if (liveCount >= 2) return backWithErr("you already have two songs live — those are the only songs that get judged. Remove one to put another up.");
    const clash = liveTitleClash(user.id, songTitle);
    if (clash) return backWithErr(`that song is already up — "${clash.title}" is live on your profile right now, so loading it again would eat your second slot. Load your other song instead, or remove "${clash.title}" from your Dashboard first if you want to replace it.`);

    const audioWeb = `/uploads/audio/${songAudioFile.filename}`;
    const coverWeb = `/uploads/covers/${songCoverFile.filename}`;
    const songInfo = db.prepare(
      "INSERT INTO songs (artist_id, title, genre, audio_path, cover_path, lyrics, status, consent_at, consent_by) VALUES (?, ?, ?, ?, ?, ?, 'live', datetime('now'), ?)"
    ).run(user.id, songTitle, songGenre, audioWeb, coverWeb, songLyrics ? songLyrics : null, saved.email);
    const songId = Number(songInfo.lastInsertRowid);
    let judged = null;
    try { judged = await withAnalyzerLock(() => judgeMeasuredFile(songAudioFile.path, songGenre, songCoverFile.path, songLyrics ? songLyrics : null, songTitle)); } catch { judged = null; }
    if (!judged) judged = judgeAudioFile(songAudioFile.path, songCoverFile.path);
    const catCols = CATEGORIES.map((c) => c.key).join(", ");
    const placeholders = CATEGORIES.map(() => "?").join(", ");
    db.prepare(
      `INSERT INTO judge_scores (song_id, ${catCols}, total_score, craft_score, notes, metrics) VALUES (?, ${placeholders}, ?, ?, ?, ?)`
    ).run(songId, ...CATEGORIES.map((c) => judged.scores[c.key]), judged.totalScore, judged.craftScore, JSON.stringify(judged.notes),
      judged.measurements ? JSON.stringify(quickSpecs(judged.measurements)) : null);
    db.prepare("INSERT INTO engagements (song_id, type, count) VALUES (?, 'play', 0), (?, 'like', 0), (?, 'share', 0), (?, 'save', 0)")
      .run(songId, songId, songId, songId);
    mirrorUpload(songAudioFile.path); mirrorUpload(songCoverFile.path); snapshotDbSoon();
    const result = recalc(db);
    const myNotifications = result.notifications.filter((n) => n.song_id === songId);
    const judge = db.prepare("SELECT * FROM judge_scores WHERE song_id = ?").get(songId);
    const { ranks } = songRanks(songId);
    const specs = judged.measurements ? quickSpecs(judged.measurements) : null;
    const readParts = [];
    if (specs) {
      if (specs.bpm) readParts.push(`Tempo <b style="color:#fff">${specs.bpm} BPM</b>`);
      if (specs.keyRoot) readParts.push(`Key <b style="color:#fff">${esc(specs.keyRoot)} ${esc(specs.keyMode || "")}</b>`);
      if (specs.lufs != null) readParts.push(`Loudness <b style="color:#fff">${specs.lufs} LUFS</b>`);
      if (specs.truePeak != null) readParts.push(`True peak <b style="color:#fff">${specs.truePeak} dBTP</b>`);
      if (specs.hookStartSec != null) readParts.push(`Hook lands <b style="color:#fff">${Math.floor(specs.hookStartSec / 60)}:${String(Math.round(specs.hookStartSec % 60)).padStart(2, "0")}</b>`);
    }
    const readStrip = readParts.length ? `<div class="panel" style="border-left:3px solid #ffc44d"><p class="sub" style="margin:0">🎧 <b style="color:#fff">What the analyzer read on your record:</b> ${readParts.join(" · ")}</p></div>` : "";
    const emailsHtml = myNotifications.length ? `
  <div class="panel">
    <h2 style="margin-top:0">✉️ You charted — email sent</h2>
    ${myNotifications.map((n) => `
      <p class="sub" style="margin-top:12px"><b style="color:#fff">To:</b> ${esc(saved.email)}<br>
      <b style="color:#fff">Subject:</b> ${esc(emailSubject(n))}</p>
      <p class="note">${esc(emailBody(n, saved.name, songTitle, result.date))}</p>`).join("")}
  </div>` : `
  <div class="panel"><h2 style="margin-top:0">Not in a Top 20 — yet</h2>
  <p class="sub">No chart email this time. Your exact ranks are below — charts recalculate daily, and any day you can pop into the Top 20. If you fall out later, we won't email that either: come back and check.</p></div>`;
    const body = `
  <h1>Profile live — and your song is judged &amp; ranked</h1>
  <p class="sub">Your artist profile is saved and public: <a href="/artist/${user.id}" style="color:var(--accent);font-weight:700;text-decoration:none">open it here</a>. And &quot;${esc(songTitle)}&quot; by ${esc(saved.name)} was judged on all 15 criteria — cover art included — and placed on today's charts.</p>
  ${readStrip}
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Craft score</div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:4px">
      <span class="craftbig">${judge.craft_score}</span><span class="sub">/ 100 · total ${judge.total_score} / 150</span>
    </div>
    ${quickSpecsHtml(judge)}
    ${scoreBars(judge)}
    <p style="margin-top:14px"><a class="btn btn-blue btn-block" href="/song/${songId}">Open your song page</a></p>
  </div>
  <div class="panel"><h2 style="margin-top:0">Your ranks today</h2>${rankLines(ranks)}</div>
  ${emailsHtml}`;
    const theater = theaterHtml(songTitle, songGenre, audioWeb, specs);
    return res.send(layout("Upload result", "profile", theater + `
  <div id="revealContent" style="display:none">${body}</div>`));
  }
  if (hasProfile(saved)) return res.redirect(`/artist/${user.id}?saved=1`);
  return res.redirect(`/profile?email=${encodeURIComponent(emailLc)}&saved=1`);
});

/* ---------------------- Delete a profile (owner, Nov 3, 2026) ---------
   One eraser for both doors: the owner's delete button on each artist
   page (staff session only) and the artist's own delete on their
   dashboard (typed-email confirmation). Removes every row that points
   at the artist or their songs — child tables first, FK order — plus
   the local media files; bucket copies stay orphaned, same as the
   site's other deletes. The caller recalculates and snapshots. */
function deleteProfileEverywhere(userId) {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!user) return null;
  const songs = db.prepare("SELECT * FROM songs WHERE artist_id = ?").all(userId);
  const vids = db.prepare("SELECT * FROM videos WHERE artist_id = ?").all(userId);
  const songIds = songs.map((s) => s.id);
  const del = (sql, v) => { try { db.prepare(sql).run(v); } catch { /* older books may lack a table */ } };
  for (const sid of songIds) {
    del("DELETE FROM score_corrections WHERE song_id = ?", sid);
    del("DELETE FROM admin_placements WHERE song_id = ?", sid);
    del("DELETE FROM dj_picks WHERE song_id = ?", sid);
    del("DELETE FROM notifications WHERE song_id = ?", sid);
    del("DELETE FROM chart_entries WHERE song_id = ?", sid);
    del("DELETE FROM engagements WHERE song_id = ?", sid);
    del("DELETE FROM judge_scores WHERE song_id = ?", sid);
    del("DELETE FROM videos WHERE song_id = ?", sid);
  }
  del("DELETE FROM videos WHERE artist_id = ?", userId);
  del("DELETE FROM notifications WHERE user_id = ?", userId);
  del("DELETE FROM songs WHERE artist_id = ?", userId);
  try {
    const sp = db.prepare("SELECT value FROM admin_config WHERE key = 'spotlight'").get();
    if (sp) { const v = JSON.parse(sp.value); if (v && songIds.includes(Number(v.song_id ?? v.songId))) del("DELETE FROM admin_config WHERE key = ?", "spotlight"); }
  } catch { /* no spotlight set */ }
  del("DELETE FROM users WHERE id = ?", userId);
  const unlinkWeb = (web) => { if (!web) return; fs.unlink(path.join(PUBLIC_DIR, String(web).replace(/^\//, "")), () => {}); };
  for (const s of songs) { unlinkWeb(s.audio_path); unlinkWeb(s.cover_path); }
  for (const v of vids) unlinkWeb(v.video_path);
  unlinkWeb(user.photo_path);
  return { name: user.name, email: user.email, songCount: songs.length };
}

app.get("/admin/profiles/:id/delete", requireAdmin, (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!user) return res.status(404).send(layout("Artist not found", "", `<div class="panel"><h2>Artist not found</h2><p class="sub">No profile with that number.</p></div>`));
  const songs = db.prepare("SELECT s.title, s.genre, s.status, j.craft_score FROM songs s LEFT JOIN judge_scores j ON j.song_id = s.id WHERE s.artist_id = ? ORDER BY s.id").all(user.id);
  res.send(layout("Delete profile", "", `
  <div class="panel" style="border-left:3px solid #ff9d9d">
    <h2 style="margin-top:0">🗑 Delete this profile?</h2>
    <p class="sub"><b style="color:#fff">${esc(user.name || "(no name yet)")}</b> · ${esc(user.email)}${user.city ? ` · ${esc(user.city)}, ${esc(user.state || "")}` : ""}</p>
    <p class="sub">This removes the profile, <b style="color:#fff">${songs.length} song${songs.length === 1 ? "" : "s"}</b>, all scores, engagements and chart history, then recalculates the charts without them. <b style="color:#fff">It can't be undone.</b></p>
    ${songs.length ? `<p class="sub">${songs.map((s) => `• ${esc(s.title)} (${esc(s.genre)}${s.status !== "live" ? ", removed" : ""}${s.craft_score != null ? `, Craft ${s.craft_score}` : ""})`).join("<br>")}</p>` : ""}
    <form method="post" action="/admin/profiles/${user.id}/delete">
      <button class="btn btn-danger btn-block" type="submit">Yes — delete ${esc(user.name || "this profile")} for good</button>
    </form>
    <p style="margin-top:10px"><a class="btn btn-block" href="/artist/${user.id}">Cancel — keep the profile</a></p>
  </div>`));
});

app.post("/admin/profiles/:id/delete", requireAdmin, (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!user) return res.redirect("/admin/placements");
  const gone = deleteProfileEverywhere(user.id);
  recalc(db); snapshotDb("profile-delete");
  res.send(layout("Profile deleted", "", `
  <div class="panel" style="border-left:3px solid #7dff9a"><h2 style="margin-top:0">Profile deleted</h2>
  <p class="sub"><b style="color:#fff">${esc(gone.name || gone.email)}</b> is gone — ${gone.songCount} song${gone.songCount === 1 ? "" : "s"} removed and the charts recalculated without them.</p>
  <p style="margin-top:10px"><a class="btn btn-blue" href="/admin/placements">Back to Chart placements</a></p></div>`));
});

app.get("/artist/:id", (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
  if (!user || !hasProfile(user)) {
    return res.status(404).send(layout("Artist not found", "profile",
      `<div class="panel"><h2>Artist not found</h2><p class="sub">This profile isn't public yet.</p></div>`));
  }
  const date = latestChartDate(db);
  const songs = db.prepare(`
    SELECT s.*, j.craft_score FROM songs s JOIN judge_scores j ON j.song_id = s.id
    WHERE s.artist_id = ? AND s.status = 'live' ORDER BY s.id
  `).all(user.id);
  const bestToday = db.prepare(`
    SELECT level, genre, region_key, rank FROM chart_entries
    WHERE song_id = ? AND chart_date = ? AND rank <= 20 ORDER BY rank ASC LIMIT 1
  `);
  const anyToday = db.prepare(`
    SELECT MIN(rank) AS best FROM chart_entries WHERE song_id = ? AND chart_date = ?
  `);
  const where = (r) => r.level === "national" ? "National"
    : r.level === "regional" ? `Regional · ${r.region_key}` : `Local · ${r.region_key}`;
  const support = supportBySong(db);
  // Narrator data per song (owner, Nov 1, 2026): when a visitor presses
  // play on this profile, a charted song gets the narrator's call first —
  // Top 20 wording at ranks 1-20, the climbing wording at 21-100, both
  // read off the National Overall chart, the one the Stage plays.
  const annFor = (songId) => {
    if (!date) return { mode: "", rank: 0, days: 0, fresh: false };
    const r = db.prepare(
      "SELECT rank FROM chart_entries WHERE song_id = ? AND chart_date = ? AND level = 'national' AND genre = 'Overall' AND region_key = 'ALL'"
    ).get(songId, date);
    if (!r) return { mode: "", rank: 0, days: 0, fresh: false };
    if (r.rank <= 20) {
      const dc = daysCharted(songId);
      return { mode: "top20", rank: r.rank, days: dc.days, fresh: dc.days > 0 && dc.first === date };
    }
    if (r.rank <= 100) {
      const dc = daysOnChart(songId, "national", OVERALL, "ALL", 100, date);
      return { mode: "bucket", rank: r.rank, days: dc.days, fresh: dc.fresh };
    }
    return { mode: "", rank: r.rank, days: 0, fresh: false };
  };
  const songCards = songs.map((s) => {
    const sup = support.get(s.id) || { likes: 0, shares: 0 };
    const bonusChip = `<span class="chip">🔥 Fan Bonus <b>+${supportBonus(sup.likes, sup.shares).toFixed(1)}</b></span>`;
    const best = date ? bestToday.get(s.id, date) : null;
    const any = date ? anyToday.get(s.id, date) : null;
    const standing = best
      ? `<span class="chip">In the Top 20 — best <b>#${best.rank}</b> ${esc(cap(best.level))} ${esc(best.genre)}</span>`
      : any && any.best != null
        ? `<span class="chip">Best rank today <b>#${any.best}</b></span>`
        : `<span class="chip">Not ranked yet</span>`;
    const ann = annFor(s.id);
    return `<div class="panel">
      <a class="row" href="/song/${s.id}" style="border-bottom:none">
        <img class="thumb" src="${esc(s.cover_path)}" alt="">
        <span class="meta"><span class="t">${esc(s.title)}</span><br><span class="a">${esc(s.genre)} · Craft ${s.craft_score}</span></span>
      </a>
      <div class="chips">${standing} ${bonusChip}</div>
      <audio class="profile-audio" controls preload="metadata" src="${esc(s.audio_path)}" data-song="${s.id}" data-mode="${ann.mode}" data-rank="${ann.rank}" data-days="${ann.days}" data-fresh="${ann.fresh ? 1 : 0}" data-demo="${String(s.audio_path || "").replace(/^\//, "").startsWith("audio/") ? 1 : 0}" data-title="${esc(s.title)}" data-artist="${esc(user.name)}" style="width:100%;margin-top:10px"></audio>
    </div>`;
  }).join("");
  const highlights = db.prepare(`
    SELECT level, genre, region_key, MIN(rank) AS best
    FROM chart_entries
    WHERE song_id IN (SELECT id FROM songs WHERE artist_id = ?) AND rank <= 20
    GROUP BY level, genre, region_key ORDER BY best ASC LIMIT 3
  `).all(user.id);
  const highlightsLine = highlights.length
    ? `<p class="sub"><b style="color:#fff">Chart highlights:</b> ${highlights.map((h) => `#${h.best} ${cap(h.level)} ${esc(h.genre)}${h.level === "national" ? "" : ` (${esc(h.region_key)})`}`).join(" · ")}</p>`
    : `<p class="sub"><b style="color:#fff">Chart highlights:</b> the first Top 20 entry is still ahead — charts recalculate daily.</p>`;
  const metaBits = [
    `${esc(user.city)}, ${esc(user.state)}`,
    genreList(user).length ? esc(genreDisplay(user)) : "",
    user.years_in_game != null ? `${user.years_in_game} year${user.years_in_game === 1 ? "" : "s"} in the game` : "",
    user.age != null ? `Age ${user.age}` : "", // age shows ONLY when the artist set it
  ].filter(Boolean).join(" · ");
  const profileVideo = artistVideo(user.id);
  // Profile sharing (owner fix, Nov 1, 2026): the post must open as the
  // ARTIST — their card picture (served by /pcard, no storage redirect
  // for Facebook to choke on) and their name — and the click lands here,
  // where the songs play. The button opens the same pick-where-it-goes
  // menu the song pages use; the phone's bare share sheet alone was
  // posting a naked link with the generic site card.
  const profileUrlAbs = absUrl(req, `/artist/${user.id}?s=2`); // ?s= share-version tail: forces Facebook to fetch the current profile card instead of its cached first scrape (bump when share plumbing changes)
  const profileWords = `${user.name} on TOP 20 — my songs play right on my profile. Tap to listen. Artists — your own TOP 20 profile and song uploads are FREE:`;
  const encProfileUrl = encodeURIComponent(profileUrlAbs);
  const encProfileWords = encodeURIComponent(profileWords);
  const encProfileWa = encodeURIComponent(`${profileWords} ${profileUrlAbs}`);
  const body = `
  ${req.query.saved ? `<div class="panel" style="border-left:3px solid #7dff9a"><p class="sub" style="margin:0;color:#c9ffd6">✓ <b style="color:#fff">Profile saved.</b> This page is yours — come back any time, and add songs whenever you're ready.</p></div>` : ""}
  <div class="panel">
    <div style="display:flex;gap:14px;align-items:center">
      ${avatarHtml(user)}
      <div style="min-width:0">
        <h1 style="margin:0">${esc(user.name)}</h1>
        <p class="sub" style="margin:4px 0 0">${metaBits}</p>
      </div>
    </div>
    ${highlightsLine}
    ${(() => {
      const links = [["facebook", "Facebook"], ["instagram", "Instagram"], ["tiktok", "TikTok"], ["youtube", "YouTube"]]
        .filter(([k]) => String(user[k] || "").trim())
        .map(([k, l]) => `<a href="${esc(socialUrl(k, user[k]))}" target="_blank" rel="noopener" style="color:var(--accent);font-weight:700;text-decoration:none">${l}</a>`);
      return links.length ? `<p class="sub" style="margin-top:8px"><b style="color:#fff">Find them:</b> ${links.join(" · ")}</p>` : "";
    })()}
    <p style="margin:12px 0 2px"><button class="btn" type="button" id="profileShareBtn">⤴ Share this profile</button> <span class="sub" id="profileShareMsg"></span></p>
    <div id="profileShareMenu" class="panel" style="display:none;padding:12px;margin-top:8px">
      <p class="sub" style="margin:0 0 10px"><b style="color:#fff">Share my profile</b> — pick where it goes. The post shows your picture and your name, and anyone who taps it lands right here, where your songs play.</p>
      <div style="display:grid;gap:8px">
        <a data-dest="facebook" target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=${encProfileUrl}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">📘&nbsp; Share to Facebook</a>
        <a data-dest="whatsapp" target="_blank" rel="noopener" href="https://wa.me/?text=${encProfileWa}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">💬&nbsp; Share to WhatsApp</a>
        <a data-dest="x" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=${encProfileWords}&url=${encProfileUrl}" style="display:block;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700;text-decoration:none">✖️&nbsp; Share to X</a>
        <button type="button" id="profileShareCopy" style="display:block;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">🔗&nbsp; Copy the link</button>
        <button type="button" id="profileShareNative" style="display:none;width:100%;font:inherit;text-align:left;cursor:pointer;padding:13px 14px;border-radius:10px;border:1px solid #3a4a6b;background:#0d1730;color:#fff;font-weight:700">📲&nbsp; More options — Instagram and more</button>
      </div>
      <p class="note" style="margin:10px 0 0">Instagram sits under "More options" — that opens the share panel built into the phone, where Instagram lives.</p>
    </div>
    <p class="sub" style="margin:6px 0 0">Send this page to your people — your songs play right here on the profile, no chart needed.</p>
  </div>
  ${user.bio ? `<div class="panel"><h2 style="margin-top:0">About</h2><p class="sub" style="white-space:pre-wrap">${esc(user.bio)}</p></div>` : ""}
  ${user.history ? `<div class="panel"><h2 style="margin-top:0">History</h2><p class="sub" style="white-space:pre-wrap">${esc(user.history)}</p></div>` : ""}
  ${profileVideo ? videoDisplayHtml(profileVideo) : ""}
  <h2 style="margin:16px 2px 4px">Live songs</h2>
  <p class="sub" style="margin:0 2px 8px">Press play — every song plays right here on the profile, and a charted song gets the narrator's call first.</p>
  ${songCards || `<div class="panel"><p class="sub">No live songs yet — <a href="/upload">upload the first one</a> and get recognized.</p></div>`}
  <div class="panel" style="margin-top:16px;border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.13),rgba(255,170,40,.04));text-align:center;padding:18px 16px">
    <h2 style="margin:0 0 6px">Want a profile like this?</h2>
    <p class="sub" style="margin:0 auto 12px;max-width:540px">This is what a TOP 20 artist profile looks like — your cover up front, your story in your own words, your songs playing right on the page, the narrator calling your record. <b style="color:#fff">It's FREE</b> — free profile, free uploads, judged on the 15-Point Scale like everybody else.</p>
    <a class="btn btn-blue" href="/profile">Create your FREE profile</a> <a class="btn" href="/upload" style="margin-left:8px">Upload your song</a>
  </div>
  ${isAdmin(req) ? `<div class="panel" style="margin-top:16px;border-left:3px solid #ff9d9d">
    <h2 style="margin-top:0">🛠 Owner tools</h2>
    <p class="sub">You're signed in as staff, so this panel is only showing for you — visitors never see it.</p>
    ${songs.length ? `<p class="sub" style="margin-top:10px"><b style="color:#fff">🎙️ DJ announcements</b> — if a song's name or title is ever said wrong, hit Redo and it's re-recorded automatically:</p>
    ${songs.map((s) => { const as = announceState(s.id); return `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--line)">
      <span style="min-width:0"><b style="color:#fff">${esc(s.title)}</b> <span class="note">${as.redoPending ? "re-record queued" : as.hasClips ? "announcement recorded" : "no clips yet — flagged automatically"}</span></span>
      ${!as.redoPending && as.hasClips ? `<form method="post" action="/admin/songs/${s.id}/announce-redo"><button class="mini" type="submit">🎙️ Redo name &amp; title</button></form>` : ""}
    </div>`; }).join("")}` : ""}
    <p class="sub" style="margin-top:12px">Deleting removes this profile, all its songs, scores and chart history, and the charts recalculate without them. It can't be undone.</p>
    <p style="margin:10px 0 0"><a class="btn btn-danger" href="/admin/profiles/${user.id}/delete">🗑 Delete this profile</a></p>
  </div>` : ""}
  <script>
  (function () {
    var audios = document.querySelectorAll('audio.profile-audio');
    // The narrator on the profile (owner, Nov 1, 2026): the first time a
    // charted song is pressed on this page, the DJ calls it before it
    // plays — Top 20 wording at ranks 1-20, "Non-stop and climbing!" at
    // 21-100 — through the song's own player, same as the Stage. This is
    // what a visiting artist hears when an artist posts their profile.
    // The Stage's DJ VOICE switch is the same switch here.
    var ANN_KEYS = ${JSON.stringify(Object.keys(ANN))};
    var ANN_V = 38;
    var annChain = 0;
    function djOnP() { try { return localStorage.getItem('djVoice') !== '0'; } catch (e) { return true; } }
    function countPlay(a) { if (a._counted) return; a._counted = true; fetch('/api/play/' + a.getAttribute('data-song'), { method: 'POST' }).catch(function () {}); }
    function cancelAnnounce(a) {
      if (!a._announcing) return;
      annChain++; a._announcing = false; a._announced = true; a._annStep = null;
      a.ontimeupdate = null; a.volume = a._demoVol || 1;
      if (a._songSrc) a.src = a._songSrc;
    }
    function announceProfile(a, done) {
      var mode = a.getAttribute('data-mode');
      if (!djOnP() || !mode) { done(); return; }
      var days = parseInt(a.getAttribute('data-days') || '0', 10);
      var fresh = a.getAttribute('data-fresh') === '1';
      var daysKey = fresh ? 'days-fresh' : (days === 1 ? 'days-one' : (days >= 2 && days <= 100 ? 'days-' + days : null));
      // Bucket call = the owner's one clean line (Nov 1, 2026):
      // number — artist — title — "Non-stop and climbing!", no days
      // line. Recorded voice or no call — never a phone robot voice.
      var keys = mode === 'top20'
        ? (daysKey
          ? ['rank-' + a.getAttribute('data-rank'), 'title-' + a.getAttribute('data-song'), daysKey, 'closer']
          : ['rank-' + a.getAttribute('data-rank'), 'title-' + a.getAttribute('data-song'), 'closer'])
        : ['climb-' + a.getAttribute('data-rank'), 'line-' + a.getAttribute('data-song'), 'climb-closer'];
      keys = keys.filter(function (k) { return (k.indexOf('title-') !== 0 && k.indexOf('line-') !== 0) || ANN_KEYS.indexOf(k) !== -1; }); // a missing artist/title middle clip drops out — the number and the ending always play (owner, Nov 2, 2026)
      if (keys.some(function (k) { return !k || ANN_KEYS.indexOf(k) === -1; })) { done(); return; }
      var my = ++annChain, i = 0, fired = false;
      var hard = setTimeout(function () { if (my === annChain) finish(); }, 12000);
      function finish() {
        if (fired) return; fired = true; clearTimeout(hard);
        if (my === annChain) { a._announcing = false; a._annStep = null; a.ontimeupdate = null; a.volume = a._demoVol || 1; a.src = a._songSrc; }
        setTimeout(done, 450);
      }
      var step = function () {
        if (fired || my !== annChain) return;
        if (i >= keys.length) { finish(); return; }
        a.ontimeupdate = null; a.volume = 1;
        a.src = '/ann/' + keys[i] + '.mp3?v=' + ANN_V; i++; var served = i;
        if (i === keys.length) { a.ontimeupdate = function () { var d = a.duration || 0, c = a.currentTime || 0; if (d > 0 && d - c < 0.35) a.volume = Math.max(0, (d - c) / 0.35); }; }
        var p = a.play(); if (p && p.catch) p.catch(function () { if (i === served) finish(); });
      };
      a._announcing = true; a._annStep = step;
      a.onerror = function () { if (a._announcing && my === annChain) step(); };
      step();
    }
    audios.forEach(function (a) {
      a._songSrc = a.getAttribute('src');
      a._demoVol = a.getAttribute('data-demo') === '1' ? 0.3 : 1; a.volume = a._demoVol; // demo hum tracks sit turned down (owner, Nov 2, 2026); the DJ call still plays full volume
      a.addEventListener('ended', function () { if (a._announcing && a._annStep) a._annStep(); });
      a.addEventListener('play', function () {
        audios.forEach(function (o) { if (o !== a) { cancelAnnounce(o); if (!o.paused) o.pause(); } });
        if (a._announcing) return;
        if (a._announced) { countPlay(a); return; }
        if (!a.getAttribute('data-mode') || !djOnP()) { a._announced = true; countPlay(a); return; }
        a.pause();
        announceProfile(a, function () {
          a._announced = true;
          a.play().catch(function () {});
        });
      });
    });
    var btn = document.getElementById('profileShareBtn');
    var menu = document.getElementById('profileShareMenu');
    var msg = document.getElementById('profileShareMsg');
    var url = location.origin + '/artist/${user.id}?s=2';
    if (btn && menu) {
      btn.addEventListener('click', function () {
        var open = menu.style.display !== 'none';
        menu.style.display = open ? 'none' : 'block';
        if (!open) menu.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      var dests = menu.querySelectorAll('[data-dest]');
      for (var i = 0; i < dests.length; i++) {
        dests[i].addEventListener('click', function () { if (msg) msg.textContent = 'Opening your pick — your post carries your picture and your name.'; });
      }
      var copyBtn = document.getElementById('profileShareCopy');
      if (copyBtn) copyBtn.addEventListener('click', function () {
        function done() { if (msg) msg.textContent = 'Link copied — paste it anywhere.'; }
        if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(url).then(done).catch(function () { fallbackCopyP(done); }); }
        else fallbackCopyP(done);
      });
      function fallbackCopyP(done) {
        var ta = document.createElement('textarea');
        ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta); done();
      }
      var nativeBtn = document.getElementById('profileShareNative');
      if (nativeBtn && navigator.share) {
        nativeBtn.style.display = 'block';
        nativeBtn.addEventListener('click', function () {
          navigator.share({ title: document.title, text: ${JSON.stringify(profileWords)}, url: url }).catch(function () {});
        });
      }
    }
  })();
  </script>`;
  // The shared post carries the artist's FULL profile description
  // (owner, Nov 1, 2026): their own bio leads — cut clean at a word,
  // never mid-word — so the post reads like their profile, not a stub.
  const bioText = String(user.bio || "").replace(/\s+/g, " ").trim();
  const bioCut = bioText.length > 300 ? bioText.slice(0, 300).replace(/\s+\S*$/, "") + "…" : bioText;
  const profileDesc = bioCut
    ? `${bioCut} — ${user.name} · ${user.city}, ${user.state}${genreList(user).length ? ` · ${genreDisplay(user)}` : ""} on TOP 20. Songs play right on the profile. Artists — profiles and uploads are FREE on Top 20.`
    : `${user.name} · ${user.city}, ${user.state}${genreList(user).length ? ` · ${genreDisplay(user)}` : ""}. Independent artist on TOP 20 — judged on craft, ranked daily. Songs play right on the profile. Artists — profiles and uploads are FREE on Top 20.`;
  res.send(layout(user.name, "profile", body, {
    meta: {
      title: `${user.name} — TOP 20 Artist`,
      description: profileDesc,
      type: "profile",
      image: absUrl(req, `/pcard/${user.id}.jpg`),
    },
  }));
});

/* -------------------------------- Dashboard ------------------------------- */

app.get("/dashboard", (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  let content = `
  <h1>Artist dashboard</h1>
  <p class="sub">Enter the email on your artist account to see every song's exact rank — including outside the Top 20 — and how far each one is from rotation. We email you when you chart. We never email a fall-off: this page is where you check.</p>
  <div class="panel">
    <form method="get" action="/dashboard">
      <label>Artist email<input name="email" type="email" value="${esc(email)}" placeholder="you@example.com"></label>
      <button class="btn btn-blue btn-block" type="submit">See my ranks</button>
    </form>
    <p class="note">Demo tip: try one of the seeded artist emails, e.g. queen.nyla@example.com or colton.ray@example.com.</p>
  </div>`;
  if (req.query.delerr) content += `<div class="panel" style="border-left:3px solid #ff9d9d"><p class="sub" style="margin:0;color:#ffb3b3">That confirmation email didn't match the account — <b style="color:#fff">nothing was deleted</b>. To delete a profile, type the exact email on the account in the delete box at the bottom of the dashboard.</p></div>`;
  if (email) {
    const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email);
    if (!user) {
      content += `<div class="panel"><h2 style="margin-top:0">No artist found</h2><p class="sub">No account uses ${esc(email)} yet. <a href="/upload">Upload a song</a> to create one.</p></div>`;
    } else {
      const songs = db.prepare(`
        SELECT s.*, j.craft_score FROM songs s JOIN judge_scores j ON j.song_id = s.id
        WHERE s.artist_id = ? ORDER BY s.id
      `).all(user.id);
      const live = songs.filter((s) => s.status === "live");
      const removed = songs.filter((s) => s.status !== "live");
      const comp = profileCompleteness(user);
      content += `<div class="panel"><h2 style="margin-top:0">${esc(user.name)}</h2>
        <p class="sub">${esc(user.city)}, ${esc(user.state)} · ${esc(user.region)} region · social buzz ${user.buzz_score}/100</p>
        <p class="sub"><b style="color:#fff">Song slots: ${live.length} of 2 used</b> — only live songs get judged. Remove one to put another up.</p>
        <p class="sub">Profile: ${comp.filled} of ${comp.total} fields complete.
        ${hasProfile(user)
          ? `<a href="/artist/${user.id}" style="color:var(--accent);font-weight:700;text-decoration:none">View your public profile →</a> · `
          : ""}<a href="/profile?email=${encodeURIComponent(user.email)}" style="color:var(--accent);font-weight:700;text-decoration:none">Edit profile →</a></p></div>`;
      if (hasProfile(user)) content += videoPanelHtml(user, "dashboard");
      // Load a song from the dashboard too (owner, Nov 3, 2026): any
      // place an artist manages their profile takes a song — this
      // form posts to the same /upload gates and Theater, with the
      // dashboard's email carried in a hidden field. Shown only
      // while a slot is open; the slots line above covers the full
      // case.
      if (hasProfile(user) && live.length < 2) content += `<div class="panel">
        <h2 style="margin-top:0">🎵 Load a song right here</h2>
        <p class="sub">You have ${2 - live.length} song slot${live.length === 1 ? "" : "s"} open — load a record straight from your dashboard. Same evaluation, same charts. Radio quality only: WAV or FLAC, or MP3 / M4A at 192 kbps or better, and cover art is required (the cover is judged too).</p>
        <form method="post" action="/upload" enctype="multipart/form-data">
          <input type="hidden" name="email" value="${esc(user.email)}">
          <label>Song title<input name="title" required maxlength="120" placeholder="Your song's title"></label>
          <label>Genre<select name="genre">${GENRES.map((g) => `<option value="${esc(g)}" ${g === (user.genre || GENRES[0]) ? "selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
          <label>Your song — the record itself<input name="audio" type="file" required accept="audio/*,.wav,.flac,.mp3,.m4a"></label>
          <label>Cover art<input name="cover" type="file" required accept="image/*"></label>
          <label>Lyrics (optional)<textarea name="lyrics" rows="4"></textarea></label>
          <label style="display:flex;gap:9px;align-items:flex-start;font-weight:600">
            <input type="checkbox" name="consent" value="yes" required style="width:20px;height:20px;margin-top:2px;flex:none">
            <span><b style="color:#fff">I agree to the Terms &amp; Conditions.</b> I am the artist or an authorized label representative for this song, and I grant Hot Top 20 exclusive permission to add and play it on this platform. My consent is recorded with this upload. <a href="/terms" style="color:var(--accent);font-weight:700;text-decoration:none">Read the full Terms →</a></span>
          </label>
          <button class="btn btn-blue btn-block" type="submit" style="margin-top:10px">Upload &amp; judge my song</button>
          <p class="note">The analyzer reads your record — keep this page open while it loads.</p>
        </form>
      </div>`;
      for (const s of live) {
        const { ranks } = songRanks(s.id);
        content += `<div class="panel">
          <a class="row" href="/song/${s.id}" style="border-bottom:1px solid #232429">
            <img class="thumb" src="${esc(s.cover_path)}" alt="">
            <span class="meta"><span class="t">${esc(s.title)}</span><br><span class="a">${esc(s.genre)} · Craft ${s.craft_score}</span></span>
          </a>
          ${rankLines(ranks)}
          ${sharecard.headlineStanding(db, s.id) ? `<p style="margin-top:10px"><a class="btn btn-blue btn-block" href="/badge/${s.id}.jpg" download>🏆 Show your accomplishments & rank status (tall plaque)</a></p>
          <p style="margin-top:10px"><a class="btn btn-blue btn-block" href="/fbadge/${s.id}.jpg" download>📘 Facebook plaque — full cover</a></p>
          ${awardButtons(s.id)}` : ""}
          <form method="post" action="/dashboard/remove" style="margin-top:10px">
            <input type="hidden" name="email" value="${esc(user.email)}">
            <input type="hidden" name="song_id" value="${s.id}">
            <button class="btn btn-danger btn-block" type="submit">Remove song — free the slot</button>
          </form>
        </div>`;
      }
      if (!live.length) content += `<div class="panel"><p class="sub">No live songs right now. <a href="/upload">Upload one</a> — a profile page plus at least one song is how you get recognized.</p></div>`;
      for (const s of removed) {
        content += `<div class="panel" style="opacity:.65">
          <div class="row" style="border-bottom:none">
            <img class="thumb" src="${esc(s.cover_path)}" alt="">
            <span class="meta"><span class="t">${esc(s.title)}</span><br><span class="a">${esc(s.genre)} · Craft ${s.craft_score} · REMOVED — not judged, not charted</span></span>
          </div>
        </div>`;
      }
      content += `<div class="panel" style="border-left:3px solid #ff9d9d">
        <h2 style="margin-top:0">Delete my profile</h2>
        <p class="sub">This removes your profile, every song on it, your scores and your chart history — for good, and it can't be undone. If you only want one song down, use its Remove button above instead.</p>
        <form method="post" action="/dashboard/delete-profile">
          <input type="hidden" name="email" value="${esc(user.email)}">
          <label>Type your account email to confirm<input name="confirm_email" type="email" required placeholder="${esc(user.email)}"></label>
          <button class="btn btn-danger btn-block" type="submit">🗑 Delete my profile — for good</button>
        </form>
      </div>`;
    }
  }
  res.send(layout("Dashboard", "dashboard", content));
});

// Delete my own profile (owner, Nov 3, 2026): the artist types the
// account email to confirm; a mismatch deletes nothing and bounces
// back to the dashboard with the reason showing.
app.post("/dashboard/delete-profile", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const confirmEmail = String(req.body.confirm_email || "").trim().toLowerCase();
  const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email);
  if (!user || confirmEmail !== email) {
    return res.redirect(`/dashboard?email=${encodeURIComponent(email)}&delerr=1`);
  }
  const gone = deleteProfileEverywhere(user.id);
  recalc(db); snapshotDb("profile-delete");
  return res.send(layout("Profile deleted", "dashboard", `
  <div class="panel" style="border-left:3px solid #7dff9a"><h2 style="margin-top:0">Profile deleted</h2>
  <p class="sub"><b style="color:#fff">${esc(gone.name || gone.email)}</b> is gone — ${gone.songCount} song${gone.songCount === 1 ? "" : "s"} removed with it, and the charts have recalculated. If you ever want back in, a fresh profile is free at <a href="/profile" style="color:var(--accent);font-weight:700">Create Profile</a>.</p></div>`));
});

// Remove a live song: frees one of the artist's two slots and takes the
// song out of judging and the charts via an immediate recalc.
app.post("/dashboard/remove", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const songId = Number(req.body.song_id);
  const user = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email);
  if (user && Number.isFinite(songId)) {
    const song = db.prepare("SELECT * FROM songs WHERE id = ? AND artist_id = ?").get(songId, user.id);
    if (song && song.status === "live") {
      db.prepare("UPDATE songs SET status = 'removed' WHERE id = ?").run(song.id);
      recalc(db);
    }
  }
  res.redirect(`/dashboard?email=${encodeURIComponent(email)}`);
});

/* ------------------------------ How It Works ------------------------------ */

app.get("/how-it-works", (req, res) => {
  const body = `
  <h1 style="text-align:center">The first-of-its-kind algorithm for independent artists</h1>
  <p class="sub" style="text-align:center">No labels. No payola. No hand-picks. Just your record, judged on its craft and measured against every other record uploaded here.</p>
  <div class="panel">
    <h2 style="margin-top:0">Part 1 — The Search</h2>
    <p class="sub">The algorithm searches Facebook, Instagram, TikTok, YouTube, the music platforms where independents promote, and the open web — gathering everything it can find about you and your songs: the posts, the buzz, the conversation around your music. Your music is being evaluated 24 hours a day — the algorithm never sleeps.</p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Part 2 — The Judging</h2>
    <p class="sub">Every song uploaded to TOP 20 is scored on <b style="color:#fff">15 points, 1–10 each</b> (total /150) — the same 15 for every song, fitted genre by genre:</p>
    <img src="/studio.jpg?v=37" alt="The TOP 20 mastering analyzer — the studio screen that reads every record against the 15-Point Scale" style="width:100%;border-radius:12px;border:1px solid #22304f;display:block;margin:12px 0 8px">
    <p class="sub"><b style="color:#fff">The Analyzer.</b> This is the machine that reads every record on TOP 20 — loudness, true peak, the full spectrum — measured against the same professional reference charts engineers keep on their desks. And you don't just get a number back: upload a song and you <b style="color:#fff">watch it work</b> — your record on the meters, point by point, until your 15-point evaluation lands.</p>
    <ul class="rules">${CATEGORIES.map((c, i) => `<li><b>${i + 1}. ${esc(c.label)}</b></li>`).join("")}</ul>
    <p class="sub">Yes — the cover is one of the points. Quality artwork helps your score; anything slapped together will hurt it. The craft score is then blended with real engagement (60% craft / 40% engagement, social buzz capped at about 10% of the total) to set the charts — chart position is never popularity alone, and the craft score can't be bought.</p>
    <p class="sub">Launch genres: <b style="color:#fff">${GENRES.join(" · ")}</b> — plus a cross-genre Overall chart at every level.</p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.10),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">The 16th Law</h2>
    <p class="sub">The 15-Point Scale Evaluation measures your song — point by point, the craft, the sound, the record. But the 16th law is about something no machine can measure: <b style="color:#fff">pure raw talent.</b></p>
    <p class="sub">Motown saw it in a young Michael Jackson. The world saw it in New Edition — and in a young Chris Brown. They were young, and the gift was already undeniable. If you have the eye, you recognize it from the door, before any number proves it.</p>
    <p class="sub">So the 16th law of TOP 20 is this: <b style="color:#fff">talent like that does not escape us.</b> Our staff is always looking for that raw, pure gift — and when we capture it, when we see it, that artist gets the opportunity to grow right here on Top 20.</p>
    <p class="sub" style="margin-bottom:0">Fifteen points measure the song. <b style="color:#ffd98a">The 16th law watches for the gift.</b></p>
  </div>
  <div class="panel" style="border:1px solid rgba(255,190,60,.55);background:linear-gradient(180deg,rgba(255,170,40,.10),rgba(255,170,40,.03))">
    <h2 style="margin-top:0;color:#ffd98a">The Fan Bonus — likes &amp; shares push the climb</h2>
    <p class="sub">Separate from the 15 points and the 16th law, there is a <b style="color:#fff">bonus</b>: the <b style="color:#fff">likes</b> and <b style="color:#fff">shares</b> your song earns right here on its TOP 20 page. They add bonus points on top of your chart score — up to <b style="color:#fff">+6</b> — counted fresh at every midnight chart change.</p>
    <p class="sub" style="margin-bottom:0">That's the road up out of the bucket: if your song is sitting at #60 or #85 in the Top 100, your people's activity is real leverage — every like and every share moves your number. The bonus rewards the push and early support counts most, and it is capped on purpose: <b style="color:#fff">craft still rules the chart</b> — the bonus helps a good song climb, it can't carry a weak one to #1.</p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">The Stage</h2>
    <p class="sub">The rotation plays the Top 20 in order, 1 through 20, 24 hours a day. New entries come into play at 12:00 midnight, every night — that's when the new chart takes effect and knocked-off songs leave the rotation.</p>
    <p class="sub"><b style="color:#fff">A great song holds its spot.</b> New entries can hit at midnight any night, but nobody loses a Top 20 spot for not uploading — a song only moves when hotter songs out-score it. So put your hottest material up here and keep doing what you're doing — that's what got you into the Top 20 in the first place. And a song that slides out of the 20 doesn't disappear — it stays in the big Top 100, ready to climb back.</p>
    <p class="sub">Same rule in the Top 100: a song only leaves the hundred when a hotter new entry out-scores it — every song faces the same evaluation. The 15-point scale evaluation measures every song on these 15 points: Mix Quality · Mastering &amp; Sound Quality · Hook Strength · Melody · Lyrical Quality · Song Structure · Vocal Delivery &amp; Performance · Production &amp; Instrumentation · Groove &amp; Rhythm · Emotional Impact · Dynamics &amp; Energy · Originality &amp; Identity · Replay Value · Radio &amp; Commercial Readiness · Cover Art &amp; Presentation. And even a song that falls out of the Top 100 still stays in the system — it's just not one of the Hot 100 right now.</p>
    <p class="sub"><b style="color:#fff">Give it time to be judged.</b> The system takes 24 hours to run a song through the full 15-point scale evaluation — it has to collect the data on you and your song first. So if you don't see your song in the Top 100 today or tomorrow, that doesn't mean anything — just wait. And if a week or so goes by and it still hasn't cracked the hundred, your song may just not be strong enough to break through yet — but don't pull it down. Leave it up, keep doing what you're doing, and keep giving your song its opportunity — the algorithm is checking 24 hours a day, and songs move when the numbers say so.</p>
  </div>
  <div class="ne">
    <div class="ne-banner">THE RULES</div>
    <ul class="rules" style="margin-bottom:2px">
      <li>Only songs <b>uploaded to TOP 20</b> are ever judged — if it isn't uploaded here, it isn't looked at.</li>
      <li><b>Two live songs per artist, max</b> — those are the only songs that get judged. Remove one to put another up.</li>
      <li>A <b>profile page + at least one song uploaded</b> is how you get recognized.</li>
      <li><b>Add your Facebook, Instagram and TikTok</b> to your profile — the judging system searches them to locate you and your music. No socials on file, and the system can't find you.</li>
      <li><b>No labels, no pay</b> can move a song. The algorithm decides — with one exception: <b>DJ's Hot Picks</b>. All week a panel of DJs votes on 3 songs that are already hot — and at 12 AM Saturday those picks step into the Top 20, badged for all to see. After Saturday, the algorithm treats them like everybody else.</li>
      <li><b>Real artists only — no AI artists.</b> The voice and the artist have to be real: your vocals, your ability, your work, your hours. A producer may use AI tools — that is not what this rule is about — but he still has to produce the song: prompting a machine to generate the whole instrumental, start to finish, is not producing. But an AI singer, an AI performer — a song with no real artist behind it — we can't grade that and we won't; it isn't fair to the real artists. If we find out the artist is AI — today, next week, whenever — the song is pulled from the Top 20 and out of the Top 100 immediately.</li>
      <li>Audio must be <b>radio quality</b> — WAV or FLAC, or MP3 / M4A at 192 kbps or better, the same quality radio stations send and accept.</li>
      <li>Charts <b>recalculate daily</b> — the new chart lands at 12:00 midnight.</li>
      <li>Only the <b>Top 20 plays on the Stage</b>.</li>
      <li>When you enter a Top 20, you get the email. Falling off is never emailed — you come back and check, like the pros check the charts.</li>
    </ul>
  </div>
  <div class="panel">
    <p class="sub" style="font-size:15.5px;line-height:1.65;color:#e8eaf0">This is a professional platform, built to have you shine — just like a major artist, because that's what you are. Even though you're independent, you're just as major as any other artist. Artists who believe in themselves put in the work — and your music and your profile will speak for themselves.</p>
    <p style="margin:12px 0 2px"><a class="btn btn-blue btn-block" href="/profile">Create your profile</a></p>
    <p style="margin:10px 0 2px"><a class="btn btn-block" href="/upload">Upload your song</a></p>
  </div>`;
  res.send(layout("How It Works", "how", body, {
    meta: {
      title: "How It Works — TOP 20",
      description: "The first-of-its-kind algorithm for independent artists: a 24/7 search across Facebook, Instagram, TikTok, YouTube and the web, then every uploaded song judged by the 15-point scale evaluation and ranked daily.",
    },
  }));
});

/* -------------------------------- City DJs -------------------------------- */
// DJ of the Month (owner feature): anybody can submit a DJ who supports
// independent artists — the DJ themselves, an artist, or a fan — and
// every city runs its own monthly race. One vote per person per DJ per
// month (the t20_voter cookie + a UNIQUE constraint in dj_votes). The
// top DJ in each city is crowned DJ of the Month: spotlight while the
// race runs, archived when the month closes. Recognition only — DJ
// votes never touch song scores or charts.

function djMonth(d = new Date()) {
  return d.toISOString().slice(0, 7); // 'YYYY-MM'
}
function djPrevMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}
function fmtMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US",
    { month: "long", year: "numeric", timeZone: "UTC" });
}
function djCityLabel(d) {
  return d.state ? `${d.city}, ${d.state}` : d.city;
}
function djBoardUrl(d) {
  return `/djs/city/${encodeURIComponent(d.city)}${d.state ? `?state=${encodeURIComponent(d.state)}` : ""}`;
}
const withMsg = (url, m) => url + (url.includes("?") ? "&" : "?") + "msg=" + m;

// One city's board for one month: submissions with live vote counts,
// ranked by votes desc (earliest submission wins a tie).
function djBoard(month, city, state) {
  return db.prepare(`
    SELECT d.*,
      (SELECT COUNT(*) FROM dj_votes v WHERE v.dj_id = d.id AND v.month = ?) AS votes
    FROM dj_submissions d
    WHERE d.month = ? AND LOWER(d.city) = LOWER(?)
      AND LOWER(COALESCE(d.state, '')) = LOWER(COALESCE(?, ''))
    ORDER BY votes DESC, d.id ASC
  `).all(month, month, city, state || null);
}

function djCities(month) {
  return db.prepare(`
    SELECT city, state, COUNT(*) AS djs FROM dj_submissions
    WHERE month = ? GROUP BY city, state ORDER BY city COLLATE NOCASE, state
  `).all(month);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {}
  }
  return out;
}

// The voter's identity: a long-lived random cookie, issued on first use.
function voterKey(req, res) {
  const existing = parseCookies(req).t20_voter;
  if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
  const key = crypto.randomBytes(16).toString("hex");
  res.cookie("t20_voter", key, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    httpOnly: true, sameSite: "lax", path: "/",
  });
  return key;
}

function djError(res, message) {
  return res.status(400).send(layout("Submit a DJ", "djs", `
  <div class="panel err"><h2 style="margin-top:0">Submission stopped</h2>
  <p class="sub" style="color:#fff;font-size:16px">${esc(message)}</p>
  <p><a class="btn" href="/djs/submit">Back to the form</a></p></div>`));
}

const DJ_MSGS = {
  thanks: "Thank you — your DJ is on the board. Now get your city voting.",
  voted: "Vote counted. The race runs all month — tell your city.",
  already: "You already voted for this DJ this month. One vote per person, per DJ, each month.",
  closed: "That month's race is over — voting has closed. This month's board is below.",
};
function djMsgHtml(req) {
  const m = DJ_MSGS[req.query.msg];
  if (!m) return "";
  return `<div class="panel" style="border-left:3px solid var(--accent)"><p class="sub" style="margin:0;color:#fff">${m}</p></div>`;
}

function djRowHtml(d, rank, { leader = false } = {}) {
  const place = [d.hood, djCityLabel(d)].filter(Boolean).join(" · ");
  return `
  <div class="row" style="align-items:flex-start">
    <span class="rankbadge" style="margin-top:2px">#${rank}</span>
    <span class="meta">
      <span class="t" style="white-space:normal">${esc(d.dj_name)}${leader ? `<span class="crownbadge">👑 LEADING</span>` : ""}</span><br>
      ${place ? `<span class="a">${esc(place)}</span>` : ""}
      ${d.support_text ? `<span class="note" style="display:block;margin:5px 0 0">${esc(d.support_text)}</span>` : ""}
      ${d.socials ? `<span style="display:block;color:var(--dim);font-size:13px;margin-top:4px">${esc(d.socials)}</span>` : ""}
      <span style="display:block;margin-top:6px;font-size:13px;color:var(--dim)"><b style="color:#fff;font-size:15.5px">${d.votes}</b> vote${d.votes === 1 ? "" : "s"} this month</span>
    </span>
    <form method="post" action="/djs/${d.id}/vote" style="margin:0"><button class="votebtn" type="submit">Vote</button></form>
  </div>`;
}

app.get("/djs", (req, res) => {
  const month = djMonth();
  const prev = djPrevMonth(month);
  const cities = djCities(month);
  const spotlights = cities
    .map((c) => ({ ...c, leader: djBoard(month, c.city, c.state)[0] }))
    .filter((c) => c.leader);
  const winners = djCities(prev)
    .map((c) => ({ ...c, winner: djBoard(prev, c.city, c.state)[0] }))
    .filter((c) => c.winner);

  // DJ'S HOT PICKS: this week's panel picks + the archive of past weeks.
  const hpChartDate = latestChartDate(db);
  const hpLatest = latestPickDate();
  const hpWeeks = db.prepare("SELECT DISTINCT pick_date FROM dj_picks ORDER BY pick_date DESC LIMIT 5").all().map((r) => r.pick_date);
  const hpRow = (p) => `
    <a class="row" href="/song/${p.id}">
      <img class="thumb" src="${esc(p.cover_path)}" alt="">
      <span class="meta"><span class="t">${esc(p.title)}</span><br><span class="a">${esc(p.artist)}</span></span>
      <span class="nums">${p.nowRank ? `NOW <b>#${p.nowRank}</b>` : "<b>Top 20</b>"}</span>
    </a>`;
  const hotPicksHtml = hpLatest ? `
  <div class="panel">
    <h2 style="margin-top:0">🎧 DJ's Hot Picks</h2>
    <p class="sub">The DJs are the industry — radio and the clubs. So every <b style="color:#fff">week</b>, a panel of DJs gets a say-so: they vote on <b style="color:#fff">3 songs that are already hot</b>, and at <b style="color:#fff">12 AM Saturday</b> those picks step straight into the Top 20. It's the one exception to the algorithm — and it's capped at 3 a week. The DJs take these records back to their stations and their clubs; after Saturday, the algorithm treats a pick like everybody else.</p>
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px;margin-top:10px">This week — ${fmtChartDate(hpLatest)}</div>
    ${djHotPicks(hpLatest, hpChartDate).map(hpRow).join("")}
    ${hpWeeks.filter((d) => d !== hpLatest).length ? `
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px;margin-top:14px">Past picks</div>
    ${hpWeeks.filter((d) => d !== hpLatest).map((d) => `
    <p class="sub" style="margin:8px 0 0"><b style="color:#fff">${fmtChartDate(d)}</b> — ${djHotPicks(d, hpChartDate).map((p) => esc(p.title)).join(" · ")}</p>`).join("")}` : ""}
  </div>` : "";

  const body = `
  <h1>City DJs</h1>
  <p class="sub">The DJs who spin independent artists get their flowers too. Every month, every city picks its <b style="color:#fff">DJ of the Month</b> — submit the DJ who's been holding independents down in your city, and vote. Anybody can submit: the DJ, an artist, a fan.</p>
  <p><a class="btn btn-blue btn-block" href="/djs/submit">Submit a DJ</a></p>
  ${djMsgHtml(req)}
  ${hotPicksHtml}
  ${panelRosterHtml("dj")}
  <div class="panel"><p class="sub" style="margin:0">Are you a DJ on the panel? <a href="/dj-profile/login" style="color:var(--accent);font-weight:700;text-decoration:none">Log in to your DJ profile →</a> — build it, and show it here only if you want to.</p></div>
  ${spotlights.length ? spotlights.map((c) => `
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">DJ of the Month race — ${esc(djCityLabel(c))} · ${fmtMonth(month)}</div>
    <h2 style="margin:8px 0 2px">${esc(c.leader.dj_name)}${c.leader.votes > 0 ? `<span class="crownbadge">👑 LEADING</span>` : ""}</h2>
    <p class="sub" style="margin:0">${c.leader.hood ? `${esc(c.leader.hood)} · ` : ""}<b style="color:#fff">${c.leader.votes} vote${c.leader.votes === 1 ? "" : "s"}</b>${c.leader.votes > 0 ? " and leading the city" : ""}</p>
    ${c.leader.support_text ? `<p class="note">${esc(c.leader.support_text)}</p>` : ""}
    <p style="margin:10px 0 2px"><a href="${djBoardUrl(c)}" style="color:var(--accent);font-weight:700;text-decoration:none">See the ${esc(c.city)} board →</a></p>
  </div>`).join("") : `<div class="panel"><p class="sub" style="margin:0">No DJs submitted yet this month. Be the first — <a href="/djs/submit" style="color:var(--accent);font-weight:700">submit a DJ</a>.</p></div>`}
  ${cities.length ? `
  <div class="panel">
    <h2 style="margin-top:0">Cities this month</h2>
    ${cities.map((c) => `
    <a class="row" href="${djBoardUrl(c)}">
      <span class="meta"><span class="t">${esc(djCityLabel(c))}</span><br><span class="a">${c.djs} DJ${c.djs === 1 ? "" : "s"} in the race</span></span>
      <span class="nums" style="font-size:17px">→</span>
    </a>`).join("")}
  </div>` : ""}
  ${winners.length ? `
  <div class="panel">
    <h2 style="margin-top:0">Past winners — DJ of the Month</h2>
    <p class="sub" style="margin-top:-4px">Crowned by their cities, and kept here for good.</p>
    ${winners.map((c) => `
    <a class="row" href="${djBoardUrl(c)}">
      <span class="meta"><span class="t">${esc(fmtMonth(prev))} — ${esc(djCityLabel(c))}</span><br><span class="a">👑 ${esc(c.winner.dj_name)} · ${c.winner.votes} vote${c.winner.votes === 1 ? "" : "s"}</span></span>
      <span class="nums" style="font-size:17px">→</span>
    </a>`).join("")}
  </div>` : ""}`;
  res.send(layout("City DJs", "djs", body, {
    meta: {
      title: "City DJs — DJ of the Month on TOP 20",
      description: "The DJs who spin independent artists get their flowers: submit your city's DJ and vote for DJ of the Month — a new race in every city, every month.",
    },
  }));
});

app.get("/djs/submit", (req, res) => {
  const body = `
  <h1>Submit a DJ</h1>
  <p class="sub">Put your city's DJ on the board. If they spin independent artists — really support them — they belong here. The DJ can submit themselves, or an artist or a fan can put them up. Voting runs all month; each city's top DJ is crowned DJ of the Month.</p>
  <form method="post" action="/djs/submit" class="panel">
    <label>DJ name *<input name="dj_name" required maxlength="80" placeholder="DJ …"></label>
    <label>City *<input name="city" required maxlength="60" placeholder="Dallas"></label>
    <label>State<input name="state" maxlength="30" placeholder="TX"></label>
    <label>Hood / neighborhood<input name="hood" maxlength="60" placeholder="Oak Cliff"></label>
    <label>How does this DJ support independent artists?<textarea name="support_text" rows="4" maxlength="600" placeholder="What do they actually do — the indie nights, the first spins, the shout-outs…"></textarea></label>
    <label>Socials / links<input name="socials" maxlength="200" placeholder="@handle · instagram.com/…"></label>
    <label>Your name<input name="submitted_by" maxlength="80" placeholder="Who's putting this DJ up?"></label>
    <button class="btn btn-blue btn-block" type="submit" style="margin-top:16px">Put them on the board</button>
  </form>`;
  res.send(layout("Submit a DJ", "djs", body));
});

app.post("/djs/submit", (req, res) => {
  const b = req.body || {};
  const clean = (v, max) => String(v || "").trim().slice(0, max);
  const djName = clean(b.dj_name, 80);
  const city = clean(b.city, 60);
  if (!djName) return djError(res, "A DJ name is required — who are we putting on the board?");
  if (!city) return djError(res, "A city is required — every DJ races for their own city.");
  let state = clean(b.state, 30);
  if (state.length === 2) state = state.toUpperCase();
  const row = {
    dj_name: djName,
    city,
    state: state || null,
    hood: clean(b.hood, 60) || null,
    support_text: clean(b.support_text, 600) || null,
    socials: clean(b.socials, 200) || null,
    submitted_by: clean(b.submitted_by, 80) || null,
    month: djMonth(),
  };
  db.prepare(`INSERT INTO dj_submissions (dj_name, city, state, hood, support_text, socials, submitted_by, month)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.dj_name, row.city, row.state, row.hood, row.support_text, row.socials, row.submitted_by, row.month);
  res.redirect(withMsg(djBoardUrl(row), "thanks"));
});

app.get("/djs/city/:city", (req, res) => {
  const month = djMonth();
  const prev = djPrevMonth(month);
  const wantState = req.query.state ? String(req.query.state) : null;
  const pairSql = `
    SELECT city, state FROM dj_submissions
    WHERE LOWER(city) = LOWER(?) ${wantState ? "AND LOWER(COALESCE(state, '')) = LOWER(?)" : ""}
    GROUP BY city, state ORDER BY MAX(month) DESC LIMIT 1`;
  const pair = wantState
    ? db.prepare(pairSql).get(req.params.city, wantState)
    : db.prepare(pairSql).get(req.params.city);
  if (!pair) {
    return res.status(404).send(layout("City DJs", "djs", `
    <div class="panel"><h2 style="margin-top:0">No DJs here yet</h2>
    <p class="sub">Nobody has submitted a DJ for ${esc(req.params.city)} yet. Put your city's DJ on the board — voting for ${fmtMonth(month)} is open.</p>
    <p><a class="btn btn-blue btn-block" href="/djs/submit">Submit a DJ</a></p></div>`));
  }
  const label = djCityLabel(pair);
  const rows = djBoard(month, pair.city, pair.state);
  const leaderId = rows.length && rows[0].votes > 0 ? rows[0].id : null;
  const lastWinner = djBoard(prev, pair.city, pair.state)[0];
  const body = `
  <h1>${esc(label)} DJs</h1>
  <p class="sub">The ${fmtMonth(month)} race for <b style="color:#fff">DJ of the Month — ${esc(label)}</b>. One vote per person, per DJ, this month. The winner is crowned at month's end and kept in the archive.</p>
  ${djMsgHtml(req)}
  <div class="panel">
    <h2 style="margin-top:0">This month's board</h2>
    ${rows.length ? rows.map((d, i) => djRowHtml(d, i + 1, { leader: d.id === leaderId })).join("")
      : `<p class="sub">No DJs on this city's board yet this month — <a href="/djs/submit" style="color:var(--accent);font-weight:700">submit the first one</a>.</p>`}
  </div>
  ${lastWinner ? `
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Last month's winner — ${fmtMonth(prev)}</div>
    <h2 style="margin:8px 0 2px">${esc(lastWinner.dj_name)} <span class="crownbadge">👑 DJ OF THE MONTH</span></h2>
    <p class="sub" style="margin:0">${lastWinner.hood ? `${esc(lastWinner.hood)} · ` : ""}<b style="color:#fff">${lastWinner.votes} vote${lastWinner.votes === 1 ? "" : "s"}</b></p>
    ${lastWinner.support_text ? `<p class="note">${esc(lastWinner.support_text)}</p>` : ""}
  </div>` : ""}
  <p><a class="btn btn-block" href="/djs/submit">Submit a DJ</a></p>
  <p style="text-align:center"><a href="/djs" style="color:var(--accent);font-weight:700;text-decoration:none">← All city boards</a></p>`;
  res.send(layout(`${label} DJs`, "djs", body, {
    meta: {
      title: `${label} DJ of the Month race — TOP 20`,
      description: `Vote for ${label}'s DJ of the Month on TOP 20 — the DJs who support independent artists, crowned by their city every month.`,
    },
  }));
});

app.post("/djs/:id/vote", (req, res) => {
  const dj = db.prepare("SELECT * FROM dj_submissions WHERE id = ?").get(req.params.id);
  if (!dj) {
    return res.status(404).send(layout("City DJs", "djs", `
    <div class="panel"><h2 style="margin-top:0">DJ not found</h2>
    <p class="sub">That DJ isn't on any board. <a href="/djs" style="color:var(--accent);font-weight:700">See the city boards →</a></p></div>`));
  }
  const back = djBoardUrl(dj);
  if (dj.month !== djMonth()) return res.redirect(withMsg(back, "closed"));
  const key = voterKey(req, res);
  try {
    db.prepare("INSERT INTO dj_votes (dj_id, voter_key, month) VALUES (?, ?, ?)")
      .run(dj.id, key, dj.month);
    return res.redirect(withMsg(back, "voted"));
  } catch {
    // UNIQUE (dj_id, voter_key, month): this person already voted.
    return res.redirect(withMsg(back, "already"));
  }
});

/* --------------------------- Admin (owner only) --------------------------- */
// Owner access is an 8-DIGIT CODE entered on the website itself, like
// the owner's Da Muzik Box DAW — no hosting-dashboard password. Only a
// salted SHA-256 fingerprint of the code is ever stored (a starter
// fingerprint is baked in below; when the owner changes his code from
// inside the admin area, the new fingerprint is saved in admin_config
// and wins). The login cookie is an HMAC keyed by the active
// fingerprint, so changing the code logs every old session out. Five
// wrong tries lock the door for 15 minutes.
const ADMIN_CODE_STARTER = { salt: "762e16443a1fd814", hash: "3db3a7fd6e0079100b83aaf09d8417e79f16b38e4d03ffeae762fdd35e92a060" };
function activeCodeRecord() {
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = 'admin_code'").get();
    if (row && row.value) return JSON.parse(row.value);
  } catch (e) { /* table may not exist on a pre-update DB */ }
  return ADMIN_CODE_STARTER;
}
function hashAdminCode(salt, code) {
  return crypto.createHash("sha256").update(salt + ":" + code).digest("hex");
}
function verifyAdminCode(code) {
  if (!/^\d{8}$/.test(String(code || ""))) return false;
  const rec = activeCodeRecord();
  const got = Buffer.from(hashAdminCode(rec.salt, String(code)));
  const want = Buffer.from(rec.hash);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function adminToken() {
  return crypto.createHmac("sha256", activeCodeRecord().hash).update("top20-admin-v1").digest("hex");
}
function isAdmin(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "t20_admin") {
      const got = Buffer.from(v.join("="));
      const want = Buffer.from(adminToken());
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    }
  }
  return false;
}
function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  return res.redirect("/admin/login");
}
const loginFails = new Map(); // ip -> { fails, until }
function loginLocked(ip) {
  const r = loginFails.get(ip);
  return r && r.until && r.until > Date.now();
}
function noteLoginFail(ip) {
  const r = loginFails.get(ip) || { fails: 0, until: 0 };
  r.fails += 1;
  if (r.fails >= 5) { r.until = Date.now() + 15 * 60 * 1000; r.fails = 0; }
  loginFails.set(ip, r);
}

/* --------------------------- Stage ads (owner) --------------------------- */

const AD_UP = path.join(PUBLIC_DIR, "uploads", "ads");
fs.mkdirSync(AD_UP, { recursive: true });
const AD_IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
const AD_VIDEO_EXTS = [".mp4", ".webm", ".mov"];
const adUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, AD_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
      cb(null, `ad-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 40 * 1024 * 1024 },
});

function probeDurationSec(absPath) {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", absPath], { encoding: "utf8" });
    return parseFloat((JSON.parse(out).format || {}).duration) || 0;
  } catch { return 0; }
}

// THROWBACK back end (owner, Dec 14, 2026): staff load throwbacks from
// the back end; public sees the deck + what staff loaded. GO LIVE and
// loading are staff/DJ only — never public.
const TB_UP = path.join(PUBLIC_DIR, "uploads", "throwback");
fs.mkdirSync(TB_UP, { recursive: true });
const tbUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TB_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
      cb(null, `tb-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});
function tbGet() {
  try {
    const r = db.prepare("SELECT value FROM admin_config WHERE key='throwback'").get();
    const v = r ? JSON.parse(r.value) : {};
    return { slots: Array.isArray(v.slots) ? v.slots : [], live: !!v.live };
  } catch { return { slots: [], live: false }; }
}
function tbSet(v) {
  db.prepare("INSERT INTO admin_config(key,value) VALUES('throwback',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(v));
}
app.get("/api/throwback", (req, res) => {
  const t = tbGet();
  res.json({ slots: t.slots, live: t.live, staff: isAdmin(req) || isDj(req) });
});
app.post("/admin/throwback/add", requireAdmin, (req, res) => {
  tbUpload.single("tbfile")(req, res, (err) => {
    const back = (m) => res.redirect("/admin/throwback?msg=" + encodeURIComponent(m));
    if (err) return back("Upload failed: " + err.message);
    const title = String(req.body.title || "").trim().slice(0, 120);
    const artist = String(req.body.artist || "").trim().slice(0, 120);
    const kind = ["song", "video", "picture"].includes(req.body.kind) ? req.body.kind : "song";
    const url = req.file ? `/uploads/throwback/${req.file.filename}` : String(req.body.url || "").trim().slice(0, 500);
    if (!url) return back("Pick a file or paste a link first.");
    const t = tbGet();
    t.slots.push({ id: Date.now().toString(36), title: title || "Throwback", artist, kind, url });
    tbSet(t);
    return back("Loaded. It is in the throwback line now.");
  });
});
app.post("/admin/throwback/remove", requireAdmin, (req, res) => {
  const t = tbGet();
  t.slots = t.slots.filter((s) => s.id !== String(req.body.id || ""));
  tbSet(t);
  res.redirect("/admin/throwback?msg=" + encodeURIComponent("Removed."));
});
app.post("/admin/throwback/move", requireAdmin, (req, res) => {
  const t = tbGet();
  const i = t.slots.findIndex((s) => s.id === String(req.body.id || ""));
  const j = i + (req.body.dir === "up" ? -1 : 1);
  if (i >= 0 && j >= 0 && j < t.slots.length) { const x = t.slots[i]; t.slots[i] = t.slots[j]; t.slots[j] = x; tbSet(t); }
  res.redirect("/admin/throwback");
});
app.post("/admin/throwback/live", requireAdmin, (req, res) => {
  const t = tbGet();
  t.live = req.body.live === "1";
  tbSet(t);
  res.redirect("/admin/throwback?msg=" + encodeURIComponent(t.live ? "Throwback is LIVE." : "Live is off."));
});
app.get("/admin/throwback", requireAdmin, (req, res) => {
  const t = tbGet();
  const rows = t.slots.map((s, i) => `<div style="display:flex;gap:8px;align-items:center;background:#16181d;border:1px solid #2a2e38;border-radius:10px;padding:10px 12px;margin:8px 0">
    <b style="color:#f2c14e">#${i + 1}</b>
    <span style="flex:1"><b>${esc(s.title)}</b>${s.artist ? " — " + esc(s.artist) : ""}<br><small style="color:#9aa0ad">${esc(s.kind)} · ${esc(s.url)}</small></span>
    <form method="post" action="/admin/throwback/move" style="display:inline"><input type="hidden" name="id" value="${esc(s.id)}"><input type="hidden" name="dir" value="up"><button>↑</button></form>
    <form method="post" action="/admin/throwback/move" style="display:inline"><input type="hidden" name="id" value="${esc(s.id)}"><input type="hidden" name="dir" value="down"><button>↓</button></form>
    <form method="post" action="/admin/throwback/remove" style="display:inline" onsubmit="return confirm('Remove this throwback?')"><input type="hidden" name="id" value="${esc(s.id)}"><button>Remove</button></form>
  </div>`).join("") || "<p>No throwbacks loaded yet. Load Throwback #1 below.</p>";
  const body = `<main style="max-width:760px;margin:0 auto;padding:20px">
    <h1>📻 Throwback — back end</h1>
    <p style="color:#9aa0ad">Staff only. Load the throwbacks here — #1 and #2 up front, the rest play in line. The public sees the deck and what you loaded. GO LIVE and loading never show to the public.</p>
    ${req.query.msg ? `<p style="background:#1d2b1d;border:1px solid #3a5f3a;padding:10px 12px;border-radius:10px">${esc(String(req.query.msg))}</p>` : ""}
    <h2>The line (${t.slots.length})</h2>${rows}
    <h2>Load a throwback</h2>
    <form method="post" action="/admin/throwback/add" enctype="multipart/form-data" style="background:#16181d;border:1px solid #2a2e38;border-radius:12px;padding:16px;display:grid;gap:10px">
      <label>Title <input name="title" style="width:100%;padding:10px" placeholder="Song title"></label>
      <label>Artist <input name="artist" style="width:100%;padding:10px" placeholder="Artist name"></label>
      <label>Kind <select name="kind" style="width:100%;padding:10px"><option value="song">Song</option><option value="video">Artist video</option><option value="picture">Artist picture</option></select></label>
      <label>File <input type="file" name="tbfile" accept="audio/*,video/*,image/*" style="width:100%"></label>
      <label>…or link <input name="url" style="width:100%;padding:10px" placeholder="https://…"></label>
      <button style="background:#f2c14e;color:#131313;font-weight:800;border:0;border-radius:9px;padding:13px;font-size:16px">Load it in</button>
    </form>
    <h2>Live</h2>
    <form method="post" action="/admin/throwback/live">
      <input type="hidden" name="live" value="${t.live ? "0" : "1"}">
      <button style="background:${t.live ? "#5f1d1d" : "#7a1414"};color:#fff;font-weight:800;border:0;border-radius:9px;padding:13px 22px;font-size:16px">${t.live ? "■ End live" : "● GO LIVE"}</button>
      <span style="color:#9aa0ad;margin-left:10px">${t.live ? "Throwback is live now." : "Not live."}</span>
    </form>
    <p style="margin-top:18px"><a href="/throwback" style="color:#f2c14e">See the Throwback deck →</a></p>
  </main>`;
  res.send(layout("Throwback back end", "throwback", body));
});

app.post("/admin/ads", requireAdmin, (req, res) => {
  adUpload.single("adfile")(req, res, (err) => {
    const back = (m) => res.redirect("/admin/placements?admsg=" + encodeURIComponent(m));
    if (err || !req.file) return back("Pick an image or video file for the ad first.");
    const ext = (path.extname(req.file.filename) || "").toLowerCase();
    const web = `/uploads/ads/${req.file.filename}`;
    const title = String(req.body.title || "").trim().slice(0, 80) || req.file.originalname;
    const genre = [...GENRES, "All"].includes(req.body.genre) ? req.body.genre : "All";
    let link = String(req.body.link_url || "").trim().slice(0, 300);
    if (link && !/^https?:\/\//i.test(link)) link = "";
    if (AD_IMAGE_EXTS.includes(ext)) {
      const seconds = Math.max(3, Math.min(30, parseInt(req.body.seconds, 10) || 8));
      db.prepare("INSERT INTO ads (kind, file_path, link_url, title, seconds, genre) VALUES ('image', ?, ?, ?, ?, ?)").run(web, link || null, title, seconds, genre);
      return back(`Image ad "${title}" is in the rotation on ${genre === "All" ? "all channels" : "the " + genre + " channel"} (${seconds}s between songs).`);
    }
    if (AD_VIDEO_EXTS.includes(ext)) {
      const dur = probeDurationSec(req.file.path);
      if (dur > 30.5) {
        fs.unlink(req.file.path, () => {});
        return back(`That video runs ${Math.round(dur)} seconds — ads cap at 30 seconds. Trim it and upload again.`);
      }
      db.prepare("INSERT INTO ads (kind, file_path, link_url, title, seconds, genre) VALUES ('video', ?, ?, ?, ?, ?)").run(web, link || null, title, Math.ceil(dur) || 0, genre);
      return back(`Video ad "${title}" is in the rotation on ${genre === "All" ? "all channels" : "the " + genre + " channel"}${dur ? ` (${Math.round(dur)}s)` : ""}.`);
    }
    fs.unlink(req.file.path, () => {});
    return back("That file type won't run as an ad — use JPG/PNG/WebP for images or MP4/WebM/MOV for video.");
  });
});

app.post("/admin/ads/:id/toggle", requireAdmin, (req, res) => {
  db.prepare("UPDATE ads SET active = 1 - active WHERE id = ?").run(req.params.id);
  res.redirect("/admin/placements");
});

app.post("/admin/ads/:id/delete", requireAdmin, (req, res) => {
  const ad = db.prepare("SELECT * FROM ads WHERE id = ?").get(req.params.id);
  if (ad) {
    db.prepare("DELETE FROM ads WHERE id = ?").run(ad.id);
    const abs = path.join(PUBLIC_DIR, ad.file_path.replace(/^\//, ""));
    fs.unlink(abs, () => {});
  }
  res.redirect("/admin/placements");
});

app.get("/terms", (req, res) => {
  const body = `
  <h1>Terms &amp; Conditions</h1>
  <p class="sub">The deal between Hot Top 20 and every artist and label on the platform — in plain words.</p>
  <div class="panel">
    <h2>1. Who can upload</h2>
    <ul class="rules">
      <li>Only the <b>artist</b>, or a <b>representative the label has authorized</b>, may upload a song.</li>
      <li>By uploading, you certify that you own the song or control every right needed to upload it and grant the permission below. If that isn't true, don't upload it.</li>
      <li><b>Real artists only:</b> no AI artists and no AI vocals. A producer may use AI tools, but he still has to produce the song — a fully generated instrumental passed off as produced counts as an AI upload.</li>
    </ul>
    <h2>2. The permission you grant</h2>
    <ul class="rules">
      <li>You grant Hot Top 20 <b>exclusive permission to add and play your song on hottop20.com</b>: streaming it on the 24/7 Stage, placing it on the Local, Regional and National charts, and keeping it in the rotation while it is live on your profile.</li>
      <li>Hot Top 20 may use the song, its <b>cover art</b>, and your <b>artist name and profile</b> on chart pages, song pages, share cards and in promotion of the platform.</li>
      <li>Your consent is <b>recorded with the upload</b> — the date, the time, and the account that certified it.</li>
    </ul>
    <h2>3. What does not change</h2>
    <ul class="rules">
      <li><b>Your music stays yours.</b> Uploading grants the permission above — it does not transfer ownership of your song, your masters or your publishing to Hot Top 20.</li>
      <li>Chart position is earned on the <b>15-Point Scale</b> and engagement — it is never sold and never promised.</li>
    </ul>
    <h2>4. Taking a song down</h2>
    <ul class="rules">
      <li>You can remove your song at any time from your dashboard. It leaves the rotation and the charts at the next midnight chart change.</li>
      <li>If a song is found to break these terms — including the real-artists rule, or a rights claim that checks out — it is pulled from the Top 20 and the Top 100 immediately.</li>
    </ul>
    <p class="note">Uploading a song means you agreed to these terms. The consent checkbox on the Upload page is the signature.</p>
  </div>
  <p style="text-align:center"><a class="ghost" href="/upload">← To the Upload page</a></p>`;
  res.send(layout("Terms & Conditions", "", body));
});

app.get("/advertise", (req, res) => {
  const sent = req.query.sent ? `<div class="panel" style="border-color:rgba(80,220,140,.6)"><h2>✔ Your ad is in</h2><p style="margin:0">Dale reviews every ad personally. When yours is approved it goes straight into the Stage rotation on your channel — watch the Stage and you'll see it roll between the songs.</p></div>` : "";
  const err = req.query.err ? `<p class="note" style="color:#ffb3ab">${esc(req.query.err)}</p>` : "";
  const body = `
  <h1>Advertise on Top 20</h1>
  <p class="sub">The Stage runs 24/7 — the charts in rotation, in front of independent artists and the fans who ride for them. Here's exactly how advertising works here, no fine print:</p>
  ${sent}${err}
  <div class="panel" style="border-color:rgba(255,190,60,.65)">
    <h2>📣 HOW IT WORKS</h2>
    <ul class="rules">
      <li><b>Your ad plays inside the Stage rotation, between songs</b> — one ad break after every 5 songs, right in the middle of the show.</li>
      <li><b>Pick your channel</b> — R&amp;B, Southern Soul, Hip-Hop, Trap, Country, Pop, Dance/Techno/House — or run it on <b>every channel at once</b>, Main Stage included.</li>
      <li><b>Image ads</b> (8 seconds on screen) or <b>video ads up to 30 seconds</b>.</li>
      <li>Your ad can <b>link straight to your store, your page or your event</b> — one tap and they're there.</li>
      <li><b>Every ad is reviewed by Dale personally</b> before it runs. Nothing hits the Stage without his eyes on it.</li>
    </ul>
  </div>
  <form class="panel" method="post" action="/advertise/submit" enctype="multipart/form-data">
    <h2>📤 SEND YOUR AD</h2>
    <div class="field"><label for="adfile2">Your ad — image or video (max 30 seconds)</label><input id="adfile2" type="file" name="adfile" accept="image/*,video/mp4,video/webm,video/quicktime" required></div>
    <div class="grid">
      <div class="field"><label for="subname">Your name / business</label><input id="subname" name="submitter" maxlength="80" required placeholder="e.g. Mesquite BBQ Co."></div>
      <div class="field"><label for="subcontact">Your email (so we can reach you)</label><input id="subcontact" name="contact" type="email" maxlength="120" required placeholder="you@business.com"></div>
    </div>
    <div class="grid">
      <div class="field"><label for="subgenre">Run my ad on</label><select id="subgenre" name="genre"><option value="All">All channels (incl. Main Stage)</option>${GENRES.map((g) => `<option value="${esc(g)}">${esc(g)} only</option>`).join("")}</select></div>
      <div class="field"><label for="sublink">Tap/click takes people here (optional)</label><input id="sublink" name="link_url" maxlength="300" placeholder="https://..."></div>
    </div>
    <div class="field"><label for="subnote">Anything Dale should know? (optional)</label><input id="subnote" name="note" maxlength="280" placeholder="e.g. Grand opening Nov 8 — push it on Hip-Hop and All channels if you can"></div>
    <button class="btn primary">Send my ad for review</button>
    <p class="note">Sending is free and commits you to nothing — your ad waits in Dale's review box until he puts it in rotation himself.</p>
  </form>
  <p style="text-align:center"><a class="ghost" href="/">← Back to the Stage</a></p>`;
  res.send(layout("Advertise on Top 20", "", body));
});

app.post("/advertise/submit", (req, res) => {
  adUpload.single("adfile")(req, res, (err) => {
    const backErr = (m) => res.redirect("/advertise?err=" + encodeURIComponent(m));
    if (err || !req.file) return backErr("Pick your ad file first — an image, or a video up to 30 seconds.");
    const submitter = String(req.body.submitter || "").trim().slice(0, 80);
    const contact = String(req.body.contact || "").trim().slice(0, 120);
    if (!submitter || !contact.includes("@")) {
      fs.unlink(req.file.path, () => {});
      return backErr("Add your name/business and a real email so Dale knows whose ad this is.");
    }
    const ext = (path.extname(req.file.filename) || "").toLowerCase();
    const web = `/uploads/ads/${req.file.filename}`;
    const genre = [...GENRES, "All"].includes(req.body.genre) ? req.body.genre : "All";
    let link = String(req.body.link_url || "").trim().slice(0, 300);
    if (link && !/^https?:\/\//i.test(link)) link = "";
    const note = String(req.body.note || "").trim().slice(0, 280);
    const title = submitter + " — ad";
    if (AD_IMAGE_EXTS.includes(ext)) {
      db.prepare("INSERT INTO ads (kind, file_path, link_url, title, seconds, genre, status, submitter, contact, note) VALUES ('image', ?, ?, ?, 8, ?, 'pending', ?, ?, ?)").run(web, link || null, title, genre, submitter, contact, note || null);
      return res.redirect("/advertise?sent=1");
    }
    if (AD_VIDEO_EXTS.includes(ext)) {
      const dur = probeDurationSec(req.file.path);
      if (dur > 30.5) {
        fs.unlink(req.file.path, () => {});
        return backErr(`That video runs ${Math.round(dur)} seconds — ads cap at 30 seconds. Trim it and send it again.`);
      }
      db.prepare("INSERT INTO ads (kind, file_path, link_url, title, seconds, genre, status, submitter, contact, note) VALUES ('video', ?, ?, ?, ?, ?, 'pending', ?, ?, ?)").run(web, link || null, title, Math.ceil(dur) || 0, genre, submitter, contact, note || null);
      return res.redirect("/advertise?sent=1");
    }
    fs.unlink(req.file.path, () => {});
    return backErr("That file type won't run as an ad — JPG/PNG/WebP for images, MP4/WebM/MOV for video.");
  });
});

app.post("/admin/ads/:id/approve", requireAdmin, (req, res) => {
  db.prepare("UPDATE ads SET status = 'live', active = 1 WHERE id = ?").run(req.params.id);
  res.redirect("/admin/placements?admsg=" + encodeURIComponent("Ad approved — it's in the rotation now."));
});

app.get("/admin/login", (req, res) => {
  if (isAdmin(req)) return res.redirect("/admin/placements");
  const ip = req.ip || "x";
  const body = `
  <h1>Owner login</h1>
  <div class="panel">
    <form method="post" action="/admin/login">
      <p class="sub" style="margin-top:0">This area is for the site owner only. Enter your 8-digit admin code.</p>
      ${req.query.err ? `<p class="note" style="color:#ff9d9d">That code didn't match. Try again.</p>` : ""}
      ${loginLocked(ip) ? `<p class="note" style="color:#ff9d9d">Too many wrong tries — the door is locked for a few minutes.</p>` : ""}
      <label class="sub">Admin code<br>
      <input type="password" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" pattern="[0-9]*" required
        style="width:100%;padding:14px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;font-size:22px;letter-spacing:6px;text-align:center"></label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Log in</button>
    </form>
  </div>`;
  res.send(layout("Owner login", "admin", body));
});

app.post("/admin/login", (req, res) => {
  const ip = req.ip || "x";
  if (loginLocked(ip)) return res.redirect("/admin/login?err=1");
  if (!verifyAdminCode(req.body.code)) { noteLoginFail(ip); return res.redirect("/admin/login?err=1"); }
  loginFails.delete(ip);
  res.cookie("t20_admin", adminToken(), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
  return res.redirect("/admin/placements");
});

// The owner changes his own code from inside the site — the new code
// never travels through chat, email, or a hosting dashboard.
app.post("/admin/code", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  if (!verifyAdminCode(req.body.current_code)) return back("That current code didn't match — code not changed.");
  const n1 = String(req.body.new_code || ""), n2 = String(req.body.new_code2 || "");
  if (!/^\d{8}$/.test(n1)) return back("The new code has to be exactly 8 digits.");
  if (n1 !== n2) return back("The new code didn't match itself — type it the same way twice.");
  const salt = crypto.randomBytes(8).toString("hex");
  const rec = { salt, hash: hashAdminCode(salt, n1) };
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('admin_code', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(rec));
  res.cookie("t20_admin", adminToken(), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
  return back("Your admin code is changed. Use the new code from now on — and keep it somewhere safe.");
});

app.post("/admin/logout", (req, res) => {
  res.clearCookie("t20_admin", { path: "/" });
  res.redirect("/");
});

/* --------------------- DJ panel (weekly Hot Picks) --------------------- */
// A SEPARATE login for the DJ panel only (owner request, Oct 31 2026):
// one shared DJ password that the owner creates/sets inside his admin
// area and hands to his DJs. The DJ session opens ONLY the picks panel
// below — never placements, never the admin code. Same storage pattern
// as the owner code: only a salted SHA-256 fingerprint is kept (a
// starter fingerprint is baked in; the owner's saved password in
// admin_config wins), and the session cookie is an HMAC keyed by the
// active fingerprint, so changing the password logs every DJ out.
const DJ_PASSWORD_STARTER = { salt: "9f2c41aa07b3d5e8", hash: "823810b1a960791d9dac2aa4a8c714c492c999bbc791ae94e95dbdc5f390325c" };
function activeDjRecord() {
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = 'dj_password'").get();
    if (row && row.value) return JSON.parse(row.value);
  } catch (e) { /* table may not exist on a pre-update DB */ }
  return DJ_PASSWORD_STARTER;
}
function verifyDjPassword(pw) {
  const s = String(pw || "");
  if (s.length < 6 || s.length > 64) return false;
  const rec = activeDjRecord();
  const got = Buffer.from(hashAdminCode(rec.salt, s));
  const want = Buffer.from(rec.hash);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function djToken() {
  return crypto.createHmac("sha256", activeDjRecord().hash).update("top20-dj-v1").digest("hex");
}
function isDj(req) {
  if (isAdmin(req)) return true; // the owner can always open the panel
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === "t20_dj") {
      const got = Buffer.from(v.join("="));
      const want = Buffer.from(djToken());
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    }
  }
  return false;
}
function requireDj(req, res, next) {
  if (isDj(req)) return next();
  return res.redirect("/dj/login");
}
const djLoginFails = new Map();
function djLoginLocked(ip) {
  const r = djLoginFails.get(ip);
  return r && r.until && r.until > Date.now();
}
function noteDjLoginFail(ip) {
  const r = djLoginFails.get(ip) || { fails: 0, until: 0 };
  r.fails += 1;
  if (r.fails >= 5) { r.until = Date.now() + 15 * 60 * 1000; r.fails = 0; }
  djLoginFails.set(ip, r);
}
// Picks are entered for the NEXT Saturday whose chart hasn't been
// dealt yet — the Pick 3 hits Saturday at 12 AM (owner, Nov 4, 2026),
// so the panel votes all week toward Saturday, and on Saturday itself
// the panel already targets the following Saturday.
function nextSaturdayStr() {
  const today = todayStr();
  const dow = new Date(today + "T12:00:00Z").getUTCDay();
  let delta = (6 - dow + 7) % 7;
  if (delta === 0) delta = 7;
  return new Date(new Date(today + "T12:00:00Z").getTime() + delta * 86400000).toISOString().slice(0, 10);
}
function prettyDate(s) {
  return new Date(s + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

app.get("/dj/login", (req, res) => {
  if (isDj(req)) return res.redirect("/dj");
  const ip = req.ip || "x";
  const body = `
  <h1>🎧 DJ panel login</h1>
  <div class="panel">
    <form method="post" action="/dj/login">
      <p class="sub" style="margin-top:0">For the Top 20 DJ panel. This password opens the weekly DJ's Hot Picks panel only — enter the password the owner gave you.</p>
      ${req.query.err ? `<p class="note" style="color:#ff9d9d">That password didn't match. Try again.</p>` : ""}
      ${djLoginLocked(ip) ? `<p class="note" style="color:#ff9d9d">Too many wrong tries — the door is locked for a few minutes.</p>` : ""}
      <label class="sub">DJ password<br>
      <input type="password" name="password" autocomplete="current-password" required
        style="width:100%;padding:14px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;font-size:18px;text-align:center"></label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Log in</button>
    </form>
    <p class="sub" style="margin:14px 0 0"><b style="color:#f5c542">👑 Owner / Administrator?</b> Your <b style="color:#fff">8-digit admin code works right here too</b> — put it in the box above and it opens everything, including your gold Owner's desk where you change the DJ Pick of the Week Top 3 yourself. Or use the <a href="/admin/login" style="color:#f5c542;font-weight:800">Administrator login</a> — same code, same full access.</p>
  </div>`;
  res.send(layout("DJ panel login", "", body + `
  <div class="panel">
    <h2 style="margin-top:0">🎧 DJ Profiles</h2>
    <p class="sub">On the panel? You also have your own <b style="color:#fff">DJ profile</b> — your name, your city, your face on Top 20, shown publicly only if you flip it on. It has its <b style="color:#fff">own 8-digit DJ code</b> (different from the panel password above) — the owner gives it out.</p>
    <p style="margin:10px 0 0"><a class="btn btn-blue" href="/dj-profile/login">DJ profile login →</a></p>
  </div>`));
});

app.post("/dj/login", (req, res) => {
  const ip = req.ip || "x";
  if (djLoginLocked(ip)) return res.redirect("/dj/login?err=1");
  // OWNER (Dec 23, 2026): the owner's own 8-digit admin code works at
  // this door too — it signs him in as administrator (full access,
  // Owner's desk included), not just as a DJ panel member.
  if (verifyAdminCode(req.body.password)) {
    djLoginFails.delete(ip);
    res.cookie("t20_admin", adminToken(), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
    return res.redirect("/dj");
  }
  if (!verifyDjPassword(req.body.password)) { noteDjLoginFail(ip); return res.redirect("/dj/login?err=1"); }
  djLoginFails.delete(ip);
  res.cookie("t20_dj", djToken(), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
  return res.redirect("/dj");
});

app.post("/dj/logout", (req, res) => {
  res.clearCookie("t20_dj", { path: "/" });
  res.redirect("/");
});

app.get("/dj", (req, res) => {
  // The panel page opens for the picks-password session, the owner,
  // or a profile-carrying DJ/A&R — but MAKING picks takes a profile
  // (or the owner): see canPick.
  if (!isDj(req) && !panelIdentity(req)) return res.redirect("/dj/login");
  const who = panelIdentity(req);
  const isOwner = isAdmin(req);
  const target = nextSaturdayStr();
  // Only songs whose ARTIST has a profile can be voted on (owner's
  // rule) — a record has to be loaded into Top 20 behind a real
  // profile before the panel can put it in.
  const songs = db.prepare(`
    SELECT s.id, s.title, s.genre, u.name AS artist FROM songs s
    JOIN users u ON u.id = s.artist_id
    WHERE s.status = 'live' AND u.name IS NOT NULL AND u.name <> '' AND u.city IS NOT NULL AND u.city <> ''
    ORDER BY s.title`).all();
  const myBallot = who
    ? db.prepare("SELECT song_id FROM pick_votes WHERE pick_date = ? AND profile_id = ? ORDER BY id").all(target, who.profile.id).map((r) => r.song_id)
    : [];
  const standings = db.prepare(`
    SELECT s.id, s.title, s.audio_path, u.name AS artist, COUNT(*) AS votes, COALESCE(j.craft_score, 0) AS craft
    FROM pick_votes v
    JOIN panel_profiles p ON p.id = v.profile_id
    JOIN songs s ON s.id = v.song_id AND s.status = 'live'
    JOIN users u ON u.id = s.artist_id
    LEFT JOIN judge_scores j ON j.song_id = v.song_id
    WHERE v.pick_date = ?
    GROUP BY v.song_id ORDER BY votes DESC, COALESCE(j.craft_score, 0) DESC, s.id ASC LIMIT 12`).all(target);
  const ballotsCast = db.prepare("SELECT COUNT(DISTINCT profile_id) AS c FROM pick_votes WHERE pick_date = ?").get(target).c;
  // Picks the OWNER set himself for the coming Saturday (his desk,
  // below). Rows for the target Saturday only ever come from his hand —
  // the ballot tally doesn't write picks until Saturday's chart is dealt.
  const ownerPicks = db.prepare(`
    SELECT p.id, p.song_id, s.title, u.name AS artist FROM dj_picks p
    JOIN songs s ON s.id = p.song_id JOIN users u ON u.id = s.artist_id
    WHERE p.pick_date = ? ORDER BY p.id`).all(target);
  // INSTANT PICKS (owner, Dec 18, 2026): a pick the owner sets can go
  // active TODAY instead of holding for Saturday 12 AM — his choice at
  // set time. An instant pick also keeps its Saturday row, so it stands
  // Saturday too. instantIds = his set picks already live today.
  const instantIds = new Set(db.prepare("SELECT song_id FROM dj_picks WHERE pick_date = ?").all(todayStr()).map((r) => r.song_id));
  const allInstant = ownerPicks.length > 0 && ownerPicks.every((p) => instantIds.has(p.song_id));
  // DEADLOCK AT THE LINE (owner, Nov 4, 2026): when the last seat and
  // the first song out are tied on votes, the Craft Score alone would
  // decide who sits — and a hot record can sit behind a score. The
  // owner gets the final say with his own ear: the panel below shows
  // him the tied songs with players, and putting one in is the same
  // set-pick power from his desk (it stands Saturday regardless).
  const pickBlocks = db.prepare(`
    SELECT b.id, b.song_id, s.title, u.name AS artist FROM pick_blocks b
    JOIN songs s ON s.id = b.song_id JOIN users u ON u.id = s.artist_id
    WHERE b.pick_date = ? ORDER BY b.id`).all(target);
  const blockedIds = new Set(pickBlocks.map((b) => b.song_id));
  const tallyList = standings.filter((s) => !ownerPicks.some((p) => p.song_id === s.id) && !blockedIds.has(s.id));
  const seatsLeft = Math.max(0, 3 - ownerPicks.length);
  // Saturday's Pick 3 if the chart dealt right now: the owner's set
  // picks first, then the tally's best in order (Power Pick panel).
  const projected = [
    ...ownerPicks.map((p) => ({ title: p.title, artist: p.artist, mine: true })),
    ...tallyList.slice(0, seatsLeft).map((s) => ({ title: s.title, artist: s.artist, mine: false, votes: s.votes })),
  ];
  let deadlock = null;
  if (isOwner && seatsLeft > 0 && tallyList.length > seatsLeft && tallyList[seatsLeft].votes === tallyList[seatsLeft - 1].votes) {
    const cutVotes = tallyList[seatsLeft - 1].votes;
    deadlock = {
      votes: cutVotes,
      group: tallyList.filter((s) => s.votes === cutVotes),
      inIds: new Set(tallyList.slice(0, seatsLeft).filter((s) => s.votes === cutVotes).map((s) => s.id)),
    };
  }
  const saved = myBallot;
  const current = db.prepare(`
    SELECT p.pick_date, s.title, u.name AS artist FROM dj_picks p
    JOIN songs s ON s.id = p.song_id JOIN users u ON u.id = s.artist_id
    WHERE p.pick_date = (SELECT MAX(pick_date) FROM dj_picks WHERE pick_date <= ?)
    ORDER BY p.id`).all(todayStr());
  const sel = (slot) => `
      <select name="pick${slot}" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        <option value="">— no pick —</option>
        ${songs.map((s) => `<option value="${s.id}" ${saved[slot - 1] === s.id ? "selected" : ""}>${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select>`;
  const body = `
  <h1>🎧 DJ's Hot Picks — panel</h1>
  <div class="panel">
    <h2 style="margin-top:0">🎧 Your DJ profile</h2>
    <p class="sub">The picks land on Saturdays — your <b style="color:#fff">DJ profile</b> is your face on the panel the rest of the week. Build it with the <b style="color:#fff">8-digit DJ profile code</b> (separate from this panel's password), and show it on the DJs page only if you flip it public.</p>
    <p style="margin:10px 0 0"><a class="btn btn-blue" href="/dj-profile">Open the DJ profile creator →</a></p>
  </div>
  <p class="sub">The Weekly Pick 3 is a <b style="color:#fff">panel vote</b>. Every DJ and A&amp;R with a profile casts a ballot of up to <b style="color:#fff">3 songs</b> — only songs whose artist has a profile and a record loaded in Top 20 can be voted on. When Saturday's chart lands at midnight — 12 AM Saturday — the <b style="color:#fff">top 3 vote-getters</b> step into the <b style="color:#fff">National Overall Top 20</b> wearing the gold 🎧 DJ Pick badge. From the next day the algorithm treats a pick like any other song. Ballots can be changed any time before that Saturday midnight.</p>
  ${req.query.msg ? `<div class="panel" style="border-left:3px solid var(--accent)"><p class="sub" style="margin:0">${esc(req.query.msg)}</p></div>` : ""}
  ${who ? `<div class="panel">
    <h2 style="margin-top:0">🗳️ Your ballot — for ${esc(prettyDate(target))}</h2>
    <p class="sub" style="margin-top:0">Voting as <b style="color:#fff">${esc(who.profile.name)}</b> — your ${who.role === "dj" ? "🎧 DJ" : "🤝 A&R"} profile is your pass. Pick up to 3 songs; your ballot joins the panel's tally below.</p>
    <form method="post" action="/dj/vote">
      <label class="sub">Vote 1<br>${sel(1)}</label>
      <label class="sub">Vote 2<br>${sel(2)}</label>
      <label class="sub">Vote 3<br>${sel(3)}</label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Save my ballot</button>
    </form>
  </div>` : isOwner ? `<div class="panel" style="border-left:3px solid var(--accent)">
    <h2 style="margin-top:0">🗳️ Ballots for ${esc(prettyDate(target))} — owner view</h2>
    <p class="sub">The panel votes with their profiles — there is no owner ballot on this page. The standings below are the live tally; the top 3 when Saturday's chart lands become the Hot Picks automatically. If you want a vote of your own, make yourself a DJ or A&amp;R profile from your Chart placements card and vote like a panel member.</p>
  </div>` : `<div class="panel" style="border-left:3px solid var(--accent)">
    <h2 style="margin-top:0">🔒 Voting for ${esc(prettyDate(target))} — profile required</h2>
    <p class="sub">The Weekly Pick 3 belongs to <b style="color:#fff">DJs and A&amp;Rs with a profile</b>. The panel password opens this page to look — but to vote, build your profile first (it can stay hidden; it just has to exist), then come back here.</p>
    <p style="margin:10px 0 0"><a class="btn btn-blue" href="/dj-profile">Build your DJ profile →</a> <a class="btn" href="/ar-profile">Build your A&amp;R profile →</a></p>
  </div>`}
  ${isOwner ? `<div class="panel" style="border:2px solid #f5c542">
    <h2 style="margin-top:0">👑 Owner's desk — set the Pick 3 yourself</h2>
    <p class="sub">Only you see this. The panel votes with their profiles — no DJ or A&amp;R can add, remove, or clear anything here. A pick you set <b style="color:#fff">stands on Saturday no matter how the votes fall</b>; whatever slots you leave open (3 total) fill from the panel's votes. <b style="color:#fff">Your choice when you set one: hold it for Saturday 12 AM, or go instant</b> — active today, badge on, seated in the Top 20 right now, and it still stands Saturday. Wrong or put in bad? Take it back out here, or strike a song out of the race below.</p>
    ${ownerPicks.length && !allInstant ? `<form method="post" action="/admin/dj-picks/activate-now" onsubmit="return confirm('Make your set picks active RIGHT NOW, today? They seat in the Top 20 with the DJ Pick badge today and still stand Saturday.')" style="margin:12px 0 0"><button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:#7dff9a;color:#111;font-weight:800;cursor:pointer">⚡ Make my set picks active NOW — today</button></form>` : ""}
    ${allInstant ? `<p class="sub" style="margin:12px 0 0"><b style="color:#7dff9a">⚡ Your set picks are ACTIVE today</b> — seated in the Top 20 with the badge right now, and they still stand Saturday.</p>` : ""}
    ${ownerPicks.length ? ownerPicks.map((p, i) => `<div class="sub" style="margin:8px 0 0;display:flex;justify-content:space-between;align-items:center;gap:10px"><span><b style="color:#fff">${i + 1}. ${esc(p.title)}</b> — ${esc(p.artist)} · <b style="color:#f5c542">SET BY YOU</b></span><form method="post" action="/admin/dj-picks/remove" onsubmit="return confirm('Take this song out of your set picks?')" style="margin:0"><input type="hidden" name="pick_row" value="${p.id}"><button type="submit" style="padding:5px 14px;border-radius:7px;border:1px solid #5b2b2b;background:#2a1113;color:#ff9d9d;font-weight:700;cursor:pointer">Remove</button></form></div>`).join("") : `<p class="sub" style="margin:0">You haven't set any picks yourself for this Saturday — right now the panel's votes decide all three.</p>`}
    ${ownerPicks.length < 3 ? `<form method="post" action="/admin/dj-picks/add" style="margin-top:14px">
      <label class="sub">Put a song straight into the Pick 3:<br>
      <select name="song_id" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.filter((s) => !ownerPicks.some((p) => p.song_id === s.id)).map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub" style="display:block;margin:0 0 6px"><input type="radio" name="when" value="saturday" checked> Hold for <b style="color:#fff">Saturday 12 AM</b></label>
      <label class="sub" style="display:block;margin:0 0 12px"><input type="radio" name="when" value="instant"> ⚡ Go <b style="color:#fff">instant</b> — active today, and it still stands Saturday</label>
      <button type="submit" style="padding:11px 20px;border-radius:10px;border:0;background:#f5c542;color:#111;font-weight:800;cursor:pointer">➕ Set this pick</button>
    </form>` : `<p class="sub" style="margin:10px 0 0">All 3 picks are set by you for this Saturday. Remove one above to open a slot back up to the panel's votes.</p>`}
  </div>` : ""}
  ${isOwner ? `<div class="panel" style="border:2px solid #b48cff">
    <h2 style="margin-top:0">🤫 Power Pick — quiet override</h2>
    <p class="sub">Only you know this exists. While the panel is small, if the votes smell like favoritism — or the streets and the clubs are telling you a record is hot that the panel is sleeping on — swap one in here. The song you knock out <b style="color:#fff">keeps its votes on the board</b>; it just can't take a seat Saturday. And all three picks wear the same 🎧 DJ Pick badge Saturday — nothing marks yours.</p>
    <p class="sub" style="margin:12px 0 0"><b style="color:#fff">Saturday's Pick 3 if the chart dealt right now:</b></p>
    ${projected.length ? projected.map((p, i) => `<p class="sub" style="margin:4px 0 0"><b style="color:#fff">${i + 1}. ${esc(p.title)}</b> — ${esc(p.artist)}${p.mine ? ` · <b style="color:#f5c542">SET BY YOU</b>` : ` · ${p.votes} vote${p.votes === 1 ? "" : "s"}`}</p>`).join("") : `<p class="sub" style="margin:4px 0 0">Nothing yet — no votes in, no picks set.</p>`}
    ${pickBlocks.length ? `<p class="sub" style="margin:12px 0 0"><b style="color:#fff">Quietly OUT this week:</b></p>${pickBlocks.map((b) => `<div class="sub" style="margin:6px 0 0;display:flex;justify-content:space-between;align-items:center;gap:10px"><span><b style="color:#fff">${esc(b.title)}</b> — ${esc(b.artist)}</span><form method="post" action="/admin/pick-blocks/remove" style="margin:0"><input type="hidden" name="block_row" value="${b.id}"><button type="submit" style="padding:5px 14px;border-radius:7px;border:1px solid #3a4a6b;background:transparent;color:#bcd;font-weight:700;cursor:pointer">Let back in</button></form></div>`).join("")}` : ""}
    ${ownerPicks.length < 3 && standings.length ? `<form method="post" action="/admin/dj-picks/swap" onsubmit="return confirm('Make this swap quietly? The panel will not be told.')" style="margin-top:14px">
      <label class="sub">Knock out — keeps its votes, loses its seat:<br>
      <select name="out_song_id" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${standings.filter((s) => !blockedIds.has(s.id) && !ownerPicks.some((p) => p.song_id === s.id)).map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${s.votes} vote${s.votes === 1 ? "" : "s"})</option>`).join("")}
      </select></label>
      <label class="sub">Put in — your ear, the streets, the clubs:<br>
      <select name="in_song_id" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.filter((s) => !ownerPicks.some((p) => p.song_id === s.id) && !blockedIds.has(s.id)).map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <button type="submit" style="padding:11px 20px;border-radius:10px;border:0;background:#b48cff;color:#111;font-weight:800;cursor:pointer">🔕 Make the swap — quietly</button>
    </form>` : ""}
  </div>` : ""}
  ${deadlock ? `<div class="panel" style="border:2px solid #ff9d5c">
    <h2 style="margin-top:0">⚖️ Deadlock at the line — owner's call</h2>
    <p class="sub">These songs are <b style="color:#fff">tied at ${deadlock.votes} vote${deadlock.votes === 1 ? "" : "s"}</b> right at the last seat. Left to the machine, the higher Craft Score takes it — but a record can be hot in a way a score can't hear. Listen with your own ear and put in the one you hear. Your pick stands Saturday at 12 AM, same as any pick you set.</p>
    ${deadlock.group.map((s) => `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #2a3550">
      <p class="sub" style="margin:0"><b style="color:#fff">${esc(s.title)}</b> — ${esc(s.artist)} · ${s.votes} vote${s.votes === 1 ? "" : "s"} · Craft ${Number(s.craft).toFixed(1)} · ${deadlock.inIds.has(s.id) ? `<b style="color:#7dff9a">IN on the score right now</b>` : `<b style="color:#ff9d9d">first one OUT on the score right now</b>`}</p>
      <audio controls preload="metadata" src="${esc(s.audio_path)}" style="width:100%;margin-top:8px"></audio>
      <form method="post" action="/admin/dj-picks/add" onsubmit="return confirm('Put this song in the Pick 3 with your own ear? It stands Saturday no matter the score.')" style="margin-top:8px"><input type="hidden" name="song_id" value="${s.id}"><button type="submit" style="padding:9px 18px;border-radius:8px;border:0;background:#ff9d5c;color:#111;font-weight:800;cursor:pointer">👂 Put this one in — my ear says so</button></form>
    </div>`).join("")}
  </div>` : ""}
  <div class="panel">
    <h2 style="margin-top:0">📊 The race so far — ${esc(prettyDate(target))}</h2>
    ${standings.length ? standings.map((s, i) => `<p class="sub" style="margin:6px 0 0">${i < 3 ? "🎧" : `<span style="display:inline-block;width:22px"></span>`} <b style="color:#fff">${i + 1}. ${esc(s.title)}</b> — ${esc(s.artist)} · <b style="color:#fff">${s.votes} vote${s.votes === 1 ? "" : "s"}</b>${i < 3 ? ` · <b style="color:#f5c542">IN THE PICKS — so far</b>` : ""}</p>${isOwner ? `<form method="post" action="/admin/pick-votes/strike" onsubmit="return confirm('Strike this song from the race? Every vote for it this week is wiped — it cannot win a pick this week unless the panel votes it back in.')" style="margin:2px 0 6px"><input type="hidden" name="song_id" value="${s.id}"><input type="hidden" name="pick_date" value="${esc(target)}"><button type="submit" style="padding:3px 12px;border-radius:6px;border:1px solid #5b2b2b;background:#2a1113;color:#ff9d9d;font-weight:700;cursor:pointer;font-size:12px">✕ Strike from race</button></form>` : ""}`).join("") : `<p class="sub" style="margin:0">No ballots in yet for this Saturday. The first votes start the race.</p>`}
    <p class="note" style="margin:10px 0 0">${ballotsCast} panel member${ballotsCast === 1 ? "" : "s"} voted so far. When Saturday's chart lands at midnight, the top 3 are the Hot Picks — no more, no less. Tied on votes? The higher Craft Score takes the spot — and if that's level too, the song that's been on Top 20 longer.</p>
    ${isOwner && ballotsCast ? `<form method="post" action="/admin/pick-votes/clear" onsubmit="return confirm('Clear ALL ballots for this Saturday? The race starts over from zero.')" style="margin-top:12px"><input type="hidden" name="pick_date" value="${esc(target)}"><button type="submit" style="padding:9px 18px;border-radius:8px;border:1px solid #5b2b2b;background:#2a1113;color:#ff9d9d;font-weight:700;cursor:pointer">🧹 Clear all ballots for this Saturday</button></form>` : ""}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">On the chart now</h2>
    ${current.length ? `<p class="sub" style="margin:0">The live picks (entered for ${esc(prettyDate(current[0].pick_date))}):</p>
    ${current.map((c, i) => `<p class="sub" style="margin:6px 0 0"><b style="color:#fff">${i + 1}. ${esc(c.title)}</b> — ${esc(c.artist)}</p>`).join("")}` : `<p class="sub" style="margin:0">No picks are live right now.</p>`}
  </div>
  <form method="post" action="/dj/logout">
    <button type="submit" style="padding:8px 16px;border-radius:8px;border:1px solid #3a4a6b;background:transparent;color:#bcd;font-weight:700;cursor:pointer">Log out</button>
  </form>`;
  res.send(layout("DJ's Hot Picks panel", "", body));
});

// THE WEEKLY PICK 3 BALLOT (owner, Nov 3, 2026): there is no direct
// pick-saving anymore. A panel member's profile is their voting pass:
// this saves THEIR ballot (up to 3 songs whose artist has a profile)
// for the coming Saturday, replacing whatever they had. When Saturday's
// chart is dealt, charts.js tallies every ballot and the top 3
// vote-getters become the picks. No profile, no ballot — and the
// panel password alone never reaches this route with an identity.
app.post("/dj/vote", (req, res) => {
  const who = panelIdentity(req);
  if (!who) {
    return res.redirect("/dj?msg=" + encodeURIComponent("Voting takes a DJ or A&R profile — the profile is your pass. Build yours first (DJ Login → DJ Profiles, or the A&R profile door on the A&R page), then come back and cast your ballot."));
  }
  const target = nextSaturdayStr();
  const ids = [];
  for (const k of ["pick1", "pick2", "pick3"]) {
    const n = Number(req.body[k]);
    if (n > 0 && !ids.includes(n)) ids.push(n);
  }
  // A song can only be voted on if it's live AND its artist has a
  // profile loaded in Top 20.
  const eligible = ids.filter((id) => db.prepare(`
    SELECT s.id FROM songs s JOIN users u ON u.id = s.artist_id
    WHERE s.id = ? AND s.status = 'live' AND u.name IS NOT NULL AND u.name <> '' AND u.city IS NOT NULL AND u.city <> ''`).get(id));
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM pick_votes WHERE pick_date = ? AND profile_id = ?").run(target, who.profile.id);
    const ins = db.prepare("INSERT INTO pick_votes (pick_date, profile_id, song_id) VALUES (?, ?, ?)");
    for (const id of eligible) ins.run(target, who.profile.id, id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  const msg = eligible.length
    ? `Ballot saved, ${who.profile.name} — your ${eligible.length} vote${eligible.length === 1 ? "" : "s"} for ${prettyDate(target)} are in the panel tally. The top 3 when Saturday's chart lands are the Hot Picks.`
    : `Ballot cleared for ${prettyDate(target)} — you have no votes in this week's tally.`;
  return res.redirect("/dj?msg=" + encodeURIComponent(msg));
});

// The owner creates/changes the DJ password from inside his admin area
// and hands it to his DJs. Changing it logs every DJ out.
app.post("/admin/dj-password", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const n1 = String(req.body.dj_password || ""), n2 = String(req.body.dj_password2 || "");
  if (n1.length < 6) return back("The DJ password needs at least 6 characters.");
  if (n1 !== n2) return back("The DJ password didn't match itself — type it the same way twice.");
  const salt = crypto.randomBytes(8).toString("hex");
  const rec = { salt, hash: hashAdminCode(salt, n1) };
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('dj_password', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(rec));
  return back("The DJ password is set. Give it to your DJs — they log in at the DJ Login link at the bottom of the site. Changing it logs every DJ out.");
});

/* ---------------- DJ & A&R PROFILES (owner, Nov 3, 2026) ----------------
   The DJ panel and the A&Rs each get a PROFILE CREATOR, like the
   artists have: behind their own group login code (one 8-digit number
   for DJs, one for A&Rs — the owner creates them, changes them, and
   kicks anybody out from his Chart placements desk), a panel member
   builds a profile — name, city, bio, socials, picture OPTIONAL —
   that stays HIDDEN until they flip it public themselves. Public DJ
   profiles show on the DJs page as the panel showing itself; public
   A&R profiles show on the A&R page. Same credential pattern as the
   owner code: only a salted SHA-256 fingerprint is stored, the
   session cookie is an HMAC keyed by the active fingerprint, so
   changing a code logs that whole group out. Five wrong tries lock
   the door for 15 minutes. The owner is admitted everywhere. */
const PANEL_ROLES = {
  dj: { key: "dj_profile_code", cookie: "t20_djp", hmac: "top20-djp-v1", label: "DJ", home: "/dj-profile",
        starter: { salt: "41bd90c27e58a310", hash: "eb6967237035c071861fe8c102fb683c88c9925504edfafb60721f464f2c7a70" } },
  ar: { key: "ar_profile_code", cookie: "t20_arp", hmac: "top20-arp-v1", label: "A&R", home: "/ar-profile",
        starter: { salt: "c83f15d90a4b6e27", hash: "0bfd04301007ca21108c9061cd98e2c2d3c8ce04819180efbbe56119a9e21b3c" } },
};
function panelRecord(role) {
  try {
    const row = db.prepare("SELECT value FROM admin_config WHERE key = ?").get(PANEL_ROLES[role].key);
    if (row && row.value) return JSON.parse(row.value);
  } catch (e) { /* table may not exist on a pre-update DB */ }
  return PANEL_ROLES[role].starter;
}
function verifyPanelCode(role, code) {
  if (!/^\d{8}$/.test(String(code || ""))) return false;
  const rec = panelRecord(role);
  const got = Buffer.from(hashAdminCode(rec.salt, String(code)));
  const want = Buffer.from(rec.hash);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function panelToken(role) {
  return crypto.createHmac("sha256", panelRecord(role).hash).update(PANEL_ROLES[role].hmac).digest("hex");
}
function hasPanelSession(req, role) {
  if (isAdmin(req)) return true; // the owner can always open these doors
  const want = Buffer.from(panelToken(role));
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === PANEL_ROLES[role].cookie) {
      const got = Buffer.from(v.join("="));
      return got.length === want.length && crypto.timingSafeEqual(got, want);
    }
  }
  return false;
}
const panelLoginFails = new Map();
function panelLoginLocked(role, ip) {
  const r = panelLoginFails.get(role + ":" + ip);
  return r && r.until && r.until > Date.now();
}
function notePanelLoginFail(role, ip) {
  const k = role + ":" + ip;
  const r = panelLoginFails.get(k) || { fails: 0, until: 0 };
  r.fails += 1;
  if (r.fails >= 5) { r.until = Date.now() + 15 * 60 * 1000; r.fails = 0; }
  panelLoginFails.set(k, r);
}
function panelShell(role, emailLc) {
  let p = db.prepare("SELECT * FROM panel_profiles WHERE role = ? AND LOWER(email) = ?").get(role, emailLc);
  if (!p) {
    db.prepare("INSERT INTO panel_profiles (role, email) VALUES (?, ?)").run(role, emailLc);
    p = db.prepare("SELECT * FROM panel_profiles WHERE role = ? AND LOWER(email) = ?").get(role, emailLc);
  }
  return p;
}
const panelComplete = (p) => !!(p && p.name && p.city);

function getCookieVal(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      const raw = v.join("=");
      try { return decodeURIComponent(raw); } catch { return raw; }
    }
  }
  return "";
}
// A panel member's identity cookie: which profile they loaded/built.
// Signed with that role's session token, so it can't be forged and it
// dies whenever the owner changes the group code.
function panelIdentitySig(role, id) {
  return crypto.createHmac("sha256", panelToken(role)).update("pid:" + role + ":" + id).digest("hex");
}
function setPanelIdentity(res, role, id) {
  // "-" separators: cookie-safe characters, so the value travels
  // un-encoded (a ":" gets %-encoded by the cookie layer and the
  // reader would never match it).
  res.cookie("t20_pid", role + "-" + id + "-" + panelIdentitySig(role, id), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
}
function panelIdentity(req) {
  const m = /^(dj|ar)-(\d+)-([0-9a-f]{64})$/.exec(getCookieVal(req, "t20_pid") || "");
  if (!m) return null;
  const [, role, idStr, sig] = m;
  const got = Buffer.from(sig);
  const want = Buffer.from(panelIdentitySig(role, idStr));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let p = null;
  try { p = db.prepare("SELECT * FROM panel_profiles WHERE id = ? AND role = ?").get(Number(idStr), role); } catch { p = null; }
  if (!p || !panelComplete(p)) return null; // kicked or never finished: no identity
  return { role, profile: p };
}
// THE WEEKLY PICK 3 GATE (owner's rule, Nov 3, 2026): only DJs and
// A&Rs can make the weekly picks, and only with a profile on file.
// The owner always can (executive). A group code or the old panel
// password by itself — no profile — cannot pick.
function canPick(req) {
  return isAdmin(req) || !!panelIdentity(req);
}

// The public roster for one role — only profiles their owners chose
// to show, and only once they carry a name and a city.
function panelRosterHtml(role) {
  let rows = [];
  try {
    rows = db.prepare("SELECT * FROM panel_profiles WHERE role = ? AND show_public = 1 AND name IS NOT NULL AND name <> '' AND city IS NOT NULL AND city <> '' ORDER BY name").all(role);
  } catch { rows = []; }
  if (!rows.length) return "";
  const isDj = role === "dj";
  return `\n  <div class="panel">
    <h2 style="margin-top:0">${isDj ? "🎧 On the DJ Panel" : "🤝 A&R Profiles"}</h2>
    <p class="sub">${isDj
      ? "The DJs behind the weekly Hot Picks — panel members showing themselves, by their own choice."
      : "The A&Rs watching this board — profiles shown by their own choice."}</p>
    ${rows.map((p) => `<div style="display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-bottom:1px solid #232429">${avatarHtml(p)}<span style="min-width:0"><b style="color:#fff;font-size:17px">${esc(p.name)}</b> <span class="chip" style="margin-left:4px">${isDj ? "🎧 DJ PANEL" : "🤝 A&R"}</span><br><span class="sub">${esc(p.city)}, ${esc(p.state || "")}${p.bio ? `<br>${esc(String(p.bio).slice(0, 220))}` : ""}</span></span></div>`).join("")}
  </div>`;
}

for (const role of ["dj", "ar"]) {
  const R = PANEL_ROLES[role];
  const isDj = role === "dj";

  app.get(`${R.home}/login`, (req, res) => {
    if (hasPanelSession(req, role)) return res.redirect(R.home);
    const ip = req.ip || "x";
    const body = `
  <h1>${isDj ? "🎧 DJ" : "🤝 A&R"} profile login</h1>
  <div class="panel">
    <form method="post" action="${R.home}/login">
      <p class="sub" style="margin-top:0">For ${isDj ? "DJs on the Top 20 panel" : "A&Rs on Top 20"}. This code opens <b style="color:#fff">only</b> the ${R.label} profile creator — build your profile, and show it publicly only if and when you want to. Enter the 8-digit ${R.label} code the owner gave you.</p>
      ${req.query.err ? `<p class="note" style="color:#ff9d9d">That code didn't match. Try again.</p>` : ""}
      ${panelLoginLocked(role, ip) ? `<p class="note" style="color:#ff9d9d">Too many wrong tries — the door is locked for a few minutes.</p>` : ""}
      <label class="sub">${R.label} code<br>
      <input type="password" name="code" inputmode="numeric" autocomplete="off" maxlength="8" required
        style="width:220px;padding:14px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;font-size:20px;text-align:center;letter-spacing:6px"></label><br>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Log in</button>
    </form>
  </div>`;
    res.send(layout(`${R.label} profile login`, "", body));
  });

  app.post(`${R.home}/login`, (req, res) => {
    const ip = req.ip || "x";
    if (panelLoginLocked(role, ip)) return res.redirect(`${R.home}/login?err=1`);
    if (!verifyPanelCode(role, req.body.code)) { notePanelLoginFail(role, ip); return res.redirect(`${R.home}/login?err=1`); }
    panelLoginFails.delete(role + ":" + ip);
    res.cookie(R.cookie, panelToken(role), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600 * 1000 });
    return res.redirect(R.home);
  });

  app.post(`${R.home}/logout`, (req, res) => {
    res.clearCookie(R.cookie, { path: "/" });
    res.clearCookie("t20_pid", { path: "/" });
    res.redirect("/");
  });

  app.get(R.home, (req, res) => {
    if (!hasPanelSession(req, role)) return res.redirect(`${R.home}/login`);
    const email = String(req.query.email || "").trim().toLowerCase();
    const intro = `
  <h1>Your ${R.label} profile</h1>
  <p class="sub">This is your face on Top 20 as ${isDj ? "a DJ on the panel" : "an A&R"}. It stays <b style="color:#fff">hidden until you say so</b> — flip it public only when you want ${isDj ? "artists to know you're on the DJ panel" : "artists to know you're watching the board"}. A picture is your choice, never required.</p>`;
    if (!email) {
      return res.send(layout(`${R.label} profile`, "", `${intro}
    <div class="panel">
      <form method="get" action="${R.home}">
        <label>Your email<input name="email" type="email" required placeholder="you@example.com"></label>
        <button class="btn btn-blue btn-block" type="submit">Load / create my ${R.label} profile</button>
      </form>
    </div>`));
    }
    const p = panelShell(role, email);
    if (panelComplete(p)) setPanelIdentity(res, role, p.id);
    const body = `${intro}
  ${req.query.err ? `<div class="panel" style="border-left:3px solid #ff9d9d"><p class="sub" style="margin:0;color:#ffb3b3">${esc(req.query.err)}</p></div>` : ""}
  ${req.query.saved ? `<div class="panel" style="border-left:3px solid #7dff9a"><p class="sub" style="margin:0;color:#c9ffd6">✓ <b style="color:#fff">${R.label} profile saved.</b> ${p.show_public ? `It's showing publicly now${isDj ? " on the DJs page" : " on the A&R page"}.` : "It's hidden — nobody sees it until you flip it public."}</p></div>` : ""}
  <div class="panel">
    <p class="sub" style="margin:0">Profile for <b style="color:#fff">${esc(email)}</b> — ${panelComplete(p) ? "live-ready (name + city on file)" : "add your name and home city to complete it"}${p.show_public ? ` · <b style="color:#9fe8a9">SHOWING PUBLICLY</b>` : " · hidden"}.</p>
  </div>
  ${panelComplete(p) ? `<div class="panel" style="border-left:3px solid var(--accent)">
    <h2 style="margin-top:0">🎧 The Weekly Pick 3</h2>
    <p class="sub">The weekly Hot Picks are <b style="color:#fff">voted in</b> by DJs and A&amp;Rs with a profile — yours is on file, so you hold a ballot. The top 3 vote-getters are the picks.</p>
    <p style="margin:10px 0 0"><a class="btn btn-blue" href="/dj">Cast your ballot →</a></p>
  </div>` : ""}
  <div class="panel">
    <form method="post" action="${R.home}" enctype="multipart/form-data">
      <input type="hidden" name="email" value="${esc(email)}">
      <label>${isDj ? "DJ name" : "Your name"}<input name="name" required maxlength="80" value="${esc(p.name || "")}"></label>
      <label>Home city<input name="city" required maxlength="60" value="${esc(p.city || "")}"></label>
      <label>Home state (2 letters)<input name="state" required maxlength="2" style="text-transform:uppercase" value="${esc(p.state || "")}"></label>
      <label>Profile photo (optional — leave blank and you get a styled initial avatar)<input name="photo" type="file" accept="image/*"></label>
      ${p.photo_path ? `<p class="note">Current photo: ${esc(p.photo_path)}</p>` : ""}
      <label>Bio — who you are, what you spin / what you look for<textarea name="bio" rows="3" maxlength="600">${esc(p.bio || "")}</textarea></label>
      <label>Facebook<input name="facebook" maxlength="160" placeholder="facebook.com/yourname or your page link" value="${esc(p.facebook || "")}"></label>
      <label>Instagram<input name="instagram" maxlength="160" placeholder="@yourhandle or instagram.com/yourhandle" value="${esc(p.instagram || "")}"></label>
      <label>TikTok<input name="tiktok" maxlength="160" placeholder="@yourhandle or tiktok.com/@yourhandle" value="${esc(p.tiktok || "")}"></label>
      <label>YouTube (optional)<input name="youtube" maxlength="160" placeholder="youtube.com/@yourchannel" value="${esc(p.youtube || "")}"></label>
      <label style="display:flex;gap:9px;align-items:flex-start;font-weight:600;margin-top:10px">
        <input type="checkbox" name="show_public" value="1" ${p.show_public ? "checked" : ""} style="width:20px;height:20px;margin-top:2px;flex:none">
        <span><b style="color:#fff">Show my profile publicly.</b> ${isDj ? "Your name, city and bio appear on the DJs page as a member of the DJ panel." : "Your name, city and bio appear on the A&R page."} Leave it unchecked and your profile stays hidden — it won't show anywhere.</span>
      </label>
      <button class="btn btn-blue btn-block" type="submit" style="margin-top:12px">Save my ${R.label} profile</button>
    </form>
    <form method="post" action="${R.home}/logout" style="margin-top:10px"><button class="btn btn-block" type="submit">Log out</button></form>
  </div>`;
    res.send(layout(`${R.label} profile`, "", body));
  });

  app.post(R.home, photoUpload.single("photo"), (req, res) => {
    if (!hasPanelSession(req, role)) return res.redirect(`${R.home}/login`);
    const emailLc = String(req.body.email || "").trim().toLowerCase();
    if (!emailLc) return res.redirect(R.home);
    const p = panelShell(role, emailLc);
    const state = String(req.body.state || "").trim().toUpperCase().slice(0, 2);
    const photoPath = req.file ? `/uploads/photos/${req.file.filename}` : p.photo_path;
    db.prepare(
      `UPDATE panel_profiles SET name = ?, city = ?, state = ?, region = ?, bio = ?,
         photo_path = ?, facebook = ?, instagram = ?, tiktok = ?, youtube = ?, show_public = ? WHERE id = ?`
    ).run(
      String(req.body.name || "").trim().slice(0, 80) || null,
      String(req.body.city || "").trim().slice(0, 60) || null,
      state || null,
      regionForState(state),
      String(req.body.bio || "").trim().slice(0, 600) || null,
      photoPath || null,
      String(req.body.facebook || "").trim().slice(0, 160) || null,
      String(req.body.instagram || "").trim().slice(0, 160) || null,
      String(req.body.tiktok || "").trim().slice(0, 160) || null,
      String(req.body.youtube || "").trim().slice(0, 160) || null,
      req.body.show_public ? 1 : 0,
      p.id
    );
    const p2 = db.prepare("SELECT * FROM panel_profiles WHERE id = ?").get(p.id);
    if (p2 && panelComplete(p2)) setPanelIdentity(res, role, p.id);
    snapshotDbSoon();
    return res.redirect(`${R.home}?email=${encodeURIComponent(emailLc)}&saved=1`);
  });
}

// The owner changes either profile code from his desk — same storage
// pattern as his own code; saving a new fingerprint logs that whole
// group's profile sessions out on the spot.
app.post("/admin/panel-code", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const role = String(req.body.role || "");
  if (!PANEL_ROLES[role]) return back("Unknown profile door.");
  const n1 = String(req.body.code || ""), n2 = String(req.body.code2 || "");
  if (!/^\d{8}$/.test(n1)) return back(`The ${PANEL_ROLES[role].label} profile code must be exactly 8 digits.`);
  if (n1 !== n2) return back("The code didn't match itself — type it the same way twice.");
  const salt = crypto.randomBytes(8).toString("hex");
  const rec = { salt, hash: hashAdminCode(salt, n1) };
  db.prepare("INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(PANEL_ROLES[role].key, JSON.stringify(rec));
  return back(`The ${PANEL_ROLES[role].label} profile code is set. Hand it to your ${PANEL_ROLES[role].label}s — changing it logged every one of their profile sessions out.`);
});

// The owner's kick: a DJ or A&R profile is deleted for good from his
// desk. The charts and picks are untouched — this is only the profile.
app.post("/admin/panel-profiles/:id/delete", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const p = db.prepare("SELECT * FROM panel_profiles WHERE id = ?").get(req.params.id);
  if (!p) return back("That profile is already gone.");
  db.prepare("DELETE FROM panel_profiles WHERE id = ?").run(p.id);
  snapshotDbSoon();
  return back(`${PANEL_ROLES[p.role].label} profile deleted: ${p.name || p.email} is out.`);
});

// The owner's 🎙️ Re-record button (on every song page, owner-only):
// one tap flags the song, and the automatic tripwire re-records its
// DJ announcement — no message to Vesper needed. The flag stores the
// current build and stops counting the moment a new build ships.
app.post("/admin/songs/:id/announce-redo", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === 20 || id === 33) return res.redirect(`/song/${id}`);
  const song = db.prepare("SELECT id FROM songs WHERE id = ? AND status = 'live'").get(id);
  if (!song) return res.redirect("/");
  const flags = announceRedoFlags().filter((f) => f.id !== id);
  flags.push({ id, build: BUILD, at: new Date().toISOString() });
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('announce_redo', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(flags));
  return res.redirect(`/song/${id}`);
});

// Owner removes ONE song (Dec 16, 2026 — Da Shephard's upload landed
// twice, songs 53+54, filling his two-live slots so his second song
// couldn't go up). Same soft remove as the artist dashboard: status
// 'removed', leaves judging/charts, frees the slot. Owner-only.
app.post("/admin/songs/:id/remove", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const song = db.prepare(
    "SELECT s.id, s.title, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ? AND s.status = 'live'"
  ).get(id);
  if (!song) return res.redirect("/admin/placements?msg=" + encodeURIComponent("That song isn't live — nothing removed."));
  db.prepare("UPDATE songs SET status = 'removed' WHERE id = ?").run(id);
  snapshotDbSoon();
  return res.redirect("/admin/placements?msg=" + encodeURIComponent(
    `Removed "${song.title}" by ${song.artist} (song ${id}) — that live slot is free now.`));
});

// SPOTLIGHT OF THE WEEK — the owner names the artist the 16th Law says
// is worth recognizing. Stored in admin_config; recognition only.
app.post("/admin/new-releases", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  let ids = req.body.song_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = ids.map(Number).filter(Boolean).slice(0, 8);
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('new_releases', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(ids));
  return back(ids.length ? "New Releases set — " + ids.length + " song(s) live on the home page now." : "New Releases cleared.");
});
app.post("/admin/view-counter", requireAdmin, (req, res) => {
  const v = viewCountGet(); v.show = req.body.show === "1";
  db.prepare("INSERT INTO admin_config (key,value) VALUES ('view_count',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(v));
  return res.redirect("/admin/placements?msg=" + encodeURIComponent(v.show ? "View counter ON display at top." : "View counter private — only you see it here."));
});
app.post("/admin/top-risers", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  let ids = req.body.song_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = ids.map(Number).filter(Boolean).slice(0, 4);
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('top_risers', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(ids));
  return back(ids.length ? "Top Risers set — " + ids.length + " rising song(s) live on the home page." : "Top Risers back to automatic.");
});
app.post("/admin/spotlight", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const songId = Number(req.body.song_id);
  if (!songId) {
    db.prepare("DELETE FROM admin_config WHERE key = 'spotlight'").run();
    return back("Spotlight cleared — the panel is hidden until you name the next artist.");
  }
  const song = db.prepare("SELECT id FROM songs WHERE id = ? AND status = 'live'").get(songId);
  if (!song) return back("That song isn't live — the spotlight needs a song that's uploaded and live.");
  const note = String(req.body.note || "").trim().slice(0, 280);
  const rec = { song_id: songId, note, set_on: todayStr() };
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('spotlight', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(rec));
  return back("Spotlight set — it's live on the home page now. Name the next one whenever the 16th Law moves you.");
});

// DJ BOOTH — HOT SPOT desk controls (owner, Nov 13, 2026): place or
// clear a Hot Spot deck, and tune the booth's settings. Showcase only —
// nothing here touches a score, a rank, or the chart. Immediate, like
// chart placements: the booth on the home page runs it the same visit.
app.post("/admin/hotspots/place", requireAdmin, async (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const slot = Number(req.body.slot);
  if (slot !== 1 && slot !== 2) return back("That Hot Spot slot doesn't exist.");
  const key = "hotspot_slot" + slot;
  const songId = Number(req.body.song_id);
  if (!songId) {
    db.prepare("DELETE FROM admin_config WHERE key = ?").run(key);
    return back("Hot Spot " + slot + " cleared — the buzz deal runs that deck again.");
  }
  const song = db.prepare("SELECT id FROM songs WHERE id = ? AND status = 'live'").get(songId);
  if (!song) return back("That song isn't live — a Hot Spot needs a song that's uploaded and live.");
  db.prepare("INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify({ song_id: songId, set_on: todayStr() }));
  const mail = await emailHotSpotSlot(slot).catch(() => ({ status: "error" }));
  const note = mail.status === "sent" ? " \u2709 Emailed " + (mail.artist || "the artist") + " the good news."
    : mail.status === "queued" ? " \u2709 The artist's email is ready \u2014 it sends the moment mail is switched on."
    : mail.status === "no-email" ? " (No email on file for that artist, so no email went out.)"
    : mail.status === "already" ? " (That artist already got the Hot Spot email for this run.)" : "";
  return back("Hot Spot " + slot + " set \u2014 it's in the DJ booth on the home page right now." + note);
});
app.post("/admin/hotspots/send", requireAdmin, async (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const slot = Number(req.body.slot);
  if (slot !== 1 && slot !== 2) return back("That Hot Spot slot doesn't exist.");
  const mail = await emailHotSpotSlot(slot, true).catch(() => ({ status: "error" }));
  if (mail.status === "sent") return back("\u2709\uFE0F Sent the Hot Spot email to " + (mail.artist || "the artist") + " (" + (mail.email || "") + ") just now, by hand.");
  if (mail.status === "queued") return back("\u2709\uFE0F The email for that deck did not go through just now — it is saved as ready-to-send and the desk line under the deck shows it.");
  if (mail.status === "no-email") return back("No email on file for that artist, so there is nothing to send to. Get their email onto their account first.");
  if (mail.status === "empty") return back("That deck is empty right now — set a Hot Spot first, then send.");
  return back("The send did not go through — try again in a moment.");
});
app.post("/admin/hotspots/settings", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const cur = hotspotSettings();
  const spd = parseInt(req.body.spots_per_day, 10);
  if (spd >= 2 && spd <= 24) cur.spotsPerDay = spd;
  const sh = parseFloat(req.body.slot_hours);
  if (sh >= 1 && sh <= 24) cur.slotHours = sh;
  const ps = parseInt(req.body.play_seconds, 10);
  if (!Number.isNaN(ps) && ps >= 0 && ps <= 3600) cur.playSeconds = ps;
  if (["top", "below", "lower"].includes(req.body.position)) cur.position = req.body.position;
  hotspotSaveSettings(cur);
  return back("DJ Booth settings saved — the booth on the home page runs them now.");
});

// ENGINEER'S SCORE CORRECTION (owner, Nov 2, 2026) — the owner's ear over
// the machine for the one case the analyzer can't hear: a record whose
// style doesn't fit the template a point is measured against (the first
// case: a modern dance mix whose low-end design reads "off the curve"
// against the Dance template band — the owner, 30 years mastering,
// judged the mix by ear at 8.6 where the template said 4). This corrects
// ONE of the 15 points; the total and craft score recompute with the
// judge's own formula, the criterion's note is replaced with the
// correction note, and the change is written to score_corrections with
// its reason — on record, never silent. Chart standing follows at the
// next midnight recalculation, like every score.
app.post("/admin/score-fix", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const songId = Number(req.body.song_id);
  const key = String(req.body.criterion || "");
  const cat = CATEGORIES.find((c) => c.key === key);
  const val = Number(req.body.score);
  const reason = String(req.body.reason || "").trim().slice(0, 400);
  if (!cat) return back("Pick one of the 15 points to correct.");
  if (!(val >= 0 && val <= 10)) return back("The corrected score has to be between 0 and 10.");
  const row = db.prepare("SELECT * FROM judge_scores WHERE song_id = ?").get(songId);
  const song = db.prepare("SELECT s.title, u.name AS artist FROM songs s JOIN users u ON u.id = s.artist_id WHERE s.id = ?").get(songId);
  if (!row || !song) return back("That song has no evaluation on file to correct.");
  const old = row[key];
  if (old === val) return back(`"${song.title}" already sits at ${val} on ${cat.label} — nothing changed.`);
  let notes = {};
  try { notes = JSON.parse(row.notes || "{}"); } catch { notes = {}; }
  notes[key] = `Corrected by the owner-engineer (30 years mastering): ${reason || "the measurement template doesn't fit this record's style — judged by ear against the record itself."}`;
  const total = CATEGORIES.reduce((sum, c) => sum + (c.key === key ? val : Number(row[c.key]) || 0), 0);
  const totalScore = Math.round(total * 10) / 10;
  const craftScore = Math.round((totalScore / 150) * 1000) / 10;
  db.prepare(`UPDATE judge_scores SET ${key} = ?, total_score = ?, craft_score = ?, notes = ? WHERE song_id = ?`)
    .run(val, totalScore, craftScore, JSON.stringify(notes), songId);
  db.prepare("INSERT INTO score_corrections (song_id, criterion, old_score, new_score, reason) VALUES (?, ?, ?, ?, ?)")
    .run(songId, key, old, val, reason);
  snapshotDb("score-fix");
  return back(`Corrected: "${song.title}" by ${song.artist} — ${cat.label} ${old} → ${val}. Craft score is now ${craftScore}/100 (total ${totalScore}/150). The new standing lands at the next midnight chart change, and the correction is on record with your reason.`);
});

// RE-MEASURE (Nov 2, 2026): fills a song's Quick Specs numbers WITHOUT
// touching a single score — for songs judged before the numbers were
// kept. Reads the song's real audio (the container's disk, or the
// bucket copy when the disk file is gone), runs the same analyzer the
// judge uses, and stores only the display numbers. Scores, notes and
// corrections are never touched here.
app.post("/admin/remeasure", requireAdmin, async (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const songId = Number(req.body.song_id);
  const song = db.prepare("SELECT * FROM songs WHERE id = ?").get(songId);
  if (!song) return back("Pick a song to re-measure.");
  let abs = path.join(PUBLIC_DIR, String(song.audio_path).replace(/^\//, ""));
  let tmp = null;
  if (!fs.existsSync(abs)) {
    try {
      const bytes = await storage.getObject(String(song.audio_path).replace(/^\//, ""));
      if (!bytes) return back("That song's audio file couldn't be found on disk or in the bucket.");
      tmp = path.join(require("node:os").tmpdir(), `remeasure-${songId}${path.extname(String(song.audio_path)) || ".mp3"}`);
      fs.writeFileSync(tmp, bytes);
      abs = tmp;
    } catch { return back("That song's audio file couldn't be pulled from storage."); }
  }
  const m = await withAnalyzerLock(() => analyzeAudio(abs));
  if (tmp) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  if (!m || m.lufs == null) return back(`"${song.title}" couldn't be measured — the analyzer got no reading from the file.`);
  const specs = quickSpecs(m);
  db.prepare("UPDATE judge_scores SET metrics = ? WHERE song_id = ?").run(JSON.stringify(specs), songId);
  snapshotDb("remeasure");
  const bits = [`${specs.lufs} LUFS`, `true peak ${specs.truePeak} dBTP`, `hook at ${specs.hookStartSec}s`];
  if (specs.bpm) bits.push(`${specs.bpm} BPM`);
  return back(`Re-measured "${song.title}" — Quick Specs are on its scorecard now: ${bits.join(" · ")}. No score was touched.`);
});

// QUICK LOAD (owner, Nov 2, 2026): Dale's test lane — "just load
// audio without filling out a whole profile." Staff-only: pick an
// audio file (title, genre, cover and lyrics all optional) and the
// record runs the SAME analyzer, the SAME 15-Point Scale and the
// SAME Theater as a real upload. Nothing is inserted into songs,
// nothing charts, no profile is created or needed, no email is
// sent, and the file is never mirrored to the bucket — the result
// page is the only copy of the read.
app.get("/admin/quickload", requireAdmin, (req, res) => {
  res.send(layout("Quick Load", "", `
  <h1>⚡ Quick Load</h1>
  <p class="sub">Your private test lane. Load a record and watch it run the full analyzer and the 15-Point Scale — <b style="color:#fff">no profile, no chart, nothing public</b>. The read is the real one, from the same machine that judges uploads.</p>
  <form class="panel" method="post" action="/admin/quickload" enctype="multipart/form-data">
    <label>Audio file — required, radio quality (WAV or FLAC, or MP3 / M4A at 192 kbps or better)<input name="audio" type="file" accept="audio/*" required onchange="t20Picked(this,'qlPicked')"></label>
    <p class="note" id="qlPicked" style="font-size:15px"></p>
    <label>Song title — optional (blank = the file's name)<input name="title" maxlength="120" placeholder="Optional"></label>
    <label>Genre — the reference chart the record is measured against<select name="genre">${GENRES.map((g) => `<option value="${esc(g)}"${g === "R&B" ? " selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
    <label>Cover art — optional (blank = the cover point reads as no cover)<input name="cover" type="file" accept="image/*"></label>
    <label>Lyrics — optional (paste them and the Lyrical Quality point reads your words)<textarea name="lyrics" rows="5" placeholder="Optional"></textarea></label>
    <p style="margin-top:14px"><button class="btn btn-blue btn-block" type="submit" style="font-size:16px;padding:13px" onclick="return t20Go(this,'qlStatus','qlPicked')">▶ Load it — run the analyzer</button></p>
    <p class="note" id="qlStatus" style="display:none;color:#9fe8b6;font-size:15px">⏳ Your record is uploading, then the analyzer reads it — a full song can take a minute or two. Keep this page open; your read appears right here.</p>
    <div id="qlProg" style="display:none;margin-top:10px"><div style="height:16px;border:1px solid rgba(120,190,255,.5);border-radius:8px;overflow:hidden;background:rgba(255,255,255,.08)"><div id="qlBar" style="height:100%;width:0%;background:linear-gradient(90deg,#2f7bff,#57c7ff)"></div></div><p class="note" id="qlProgTxt" style="font-size:15px;color:#cfe8ff;margin-top:6px"></p></div>
  </form>
  <p class="note">Private to this desk: the song is not saved to the charts and nobody can find it. Load as many as you want. A full-length record can take a minute or two to read — keep this page open while it works.</p>
  <style>@keyframes t20slide{0%{transform:translateX(-110%)}100%{transform:translateX(310%)}}</style>
  <script>
  function t20Picked(inp,outId){var s=document.getElementById(outId);if(!s)return;if(inp.files&&inp.files.length){var f=inp.files[0];s.textContent="✔ Picked: "+f.name+" ("+(f.size/1048576).toFixed(1)+" MB) — now tap the button below.";s.style.color="#9fe8b6";}}
  function t20Go(btn,statusId,pickedId){
    var form=btn.form;if(!form)return true;
    if(window.__t20sent)return false;
    var inp=form.querySelector('input[type=file][name=audio]');
    if(inp&&(!inp.files||!inp.files.length)){var s=document.getElementById(pickedId);if(s){s.textContent="⚠ Pick your audio file first — tap the Audio file box and choose your record, then tap the button again.";s.style.color="#ffd98a";}if(inp.scrollIntoView)inp.scrollIntoView({block:"center"});return false;}
    if(!form.checkValidity()){form.reportValidity();return false;}
    window.__t20sent=true;btn.style.opacity=".65";btn.textContent="⏳ Loading your record — keep this page open…";
    var st=document.getElementById(statusId);if(st)st.style.display="block";
    t20Send(form,pickedId.replace("Picked",""));
    return false;
  }
  function t20Send(form,pre){
    var prog=document.getElementById(pre+"Prog"),bar=document.getElementById(pre+"Bar"),txt=document.getElementById(pre+"ProgTxt");
    if(!window.XMLHttpRequest||!window.FormData){form.submit();return;}
    if(prog)prog.style.display="block";
    if(txt)txt.textContent="⬆ Uploading your record — 0%. Keep this page open.";
    var xhr=new XMLHttpRequest();
    xhr.open("POST",form.action,true);
    xhr.upload.onprogress=function(e){if(e.lengthComputable){var pct=Math.round(e.loaded*100/e.total);if(bar){bar.style.animation="none";bar.style.transform="none";bar.style.width=pct+"%";}if(txt)txt.textContent="⬆ Uploading your record — "+pct+"% ("+(e.loaded/1048576).toFixed(1)+" of "+(e.total/1048576).toFixed(1)+" MB). Keep this page open.";}};
    xhr.upload.onload=function(){if(bar){bar.style.width="35%";bar.style.animation="t20slide 1.1s ease-in-out infinite alternate";}if(txt)txt.textContent="✔ Your record is up — the analyzer is reading it now. A full song can take a minute or two; your read appears right here.";};
    xhr.onload=function(){document.open();document.write(xhr.responseText);document.close();};
    xhr.onerror=function(){if(txt)txt.textContent="The connection stumbled — sending the regular way…";form.submit();};
    try{xhr.send(new FormData(form));}catch(err){form.submit();}
  }
  </script>`));
});

// If the file can't even get through the door (over the size cap,
// or not audio at all), answer with a plain page in Dale's words —
// never the framework's raw error (owner, Nov 2, 2026).
const qlFields = (req, res, next) => {
  upload.fields([{ name: "audio", maxCount: 1 }, { name: "cover", maxCount: 1 }])(req, res, (err) => {
    if (!err) return next();
    const big = err && err.code === "LIMIT_FILE_SIZE";
    return res.status(400).send(layout("Quick Load", "", `
    <div class="panel err"><h2 style="margin-top:0">Quick Load stopped</h2>
    <p class="sub" style="color:#fff;font-size:16px">${big ? "That file is bigger than the test lane takes (40 MB). A full-length master WAV can run bigger than that — load the radio MP3 copy instead (a 320 kbps MP3 reads the same to the analyzer and loads in seconds), or trim the file and try again." : "That file couldn't be read as audio. Load a WAV, FLAC, MP3 or M4A and try again."}</p>
    <p><a class="btn" href="/admin/quickload">Back to Quick Load</a></p></div>`));
  });
};

app.post("/admin/quickload", requireAdmin, qlFields, async (req, res) => {
  const audioFile = req.files?.audio?.[0];
  const coverFile = req.files?.cover?.[0];
  const fail = (msg) => {
    for (const f of [audioFile, coverFile]) if (f) fs.unlink(f.path, () => {});
    return res.status(400).send(layout("Quick Load", "", `
    <div class="panel err"><h2 style="margin-top:0">Quick Load stopped</h2>
    <p class="sub" style="color:#fff;font-size:16px">${esc(msg)}</p>
    <p><a class="btn" href="/admin/quickload">Back to Quick Load</a></p></div>`));
  };
  if (!audioFile) return fail("An audio file is required — pick the record you want to run.");
  if (!isRadioQuality(probeAudioQuality(audioFile.path))) {
    return fail("That file isn't radio quality. Quick Load reads WAV or FLAC, or MP3 / M4A at 192 kbps or better — the same files the charts take.");
  }
  const genre = GENRES.includes(req.body.genre) ? req.body.genre : "R&B";
  const title = String(req.body.title || "").trim() || String(audioFile.originalname || "Untitled").replace(/\.[^.]*$/, "");
  const lyrics = req.body.lyrics ? String(req.body.lyrics) : null;
  let judged = null;
  try { judged = await withAnalyzerLock(() => judgeMeasuredFile(audioFile.path, genre, coverFile ? coverFile.path : null, lyrics, title)); } catch { judged = null; }
  if (!judged) judged = judgeAudioFile(audioFile.path, coverFile ? coverFile.path : null);
  const specs = judged.measurements ? quickSpecs(judged.measurements) : null;
  const judgeRow = { ...judged.scores, total_score: judged.totalScore, craft_score: judged.craftScore, notes: JSON.stringify(judged.notes), metrics: judged.measurements ? JSON.stringify(quickSpecs(judged.measurements)) : null };
  const readParts = [];
  if (specs) {
    if (specs.bpm) readParts.push(`Tempo <b style="color:#fff">${specs.bpm} BPM</b>`);
    if (specs.keyRoot) readParts.push(`Key <b style="color:#fff">${esc(specs.keyRoot)} ${esc(specs.keyMode || "")}</b>`);
    if (specs.lufs != null) readParts.push(`Loudness <b style="color:#fff">${specs.lufs} LUFS</b>`);
    if (specs.truePeak != null) readParts.push(`True peak <b style="color:#fff">${specs.truePeak} dBTP</b>`);
    if (specs.hookStartSec != null) readParts.push(`Hook lands <b style="color:#fff">${Math.floor(specs.hookStartSec / 60)}:${String(Math.round(specs.hookStartSec % 60)).padStart(2, "0")}</b>`);
  }
  const readStrip = readParts.length ? `<div class="panel" style="border-left:3px solid #ffc44d"><p class="sub" style="margin:0">🎧 <b style="color:#fff">What the analyzer read on your record:</b> ${readParts.join(" · ")}</p></div>` : "";
  const body = `
  <h1>Quick Load — the read</h1>
  <p class="sub">"${esc(title)}" was measured and judged on all 15 points by the same machine that judges chart uploads. <b style="color:#fff">Private test only</b> — nothing charted, no profile created, nothing public.</p>
  ${readStrip}
  <div class="panel">
    <div class="sub" style="letter-spacing:2px;text-transform:uppercase;font-size:11px">Craft score</div>
    <div style="display:flex;align-items:baseline;gap:10px;margin-top:4px">
      <span class="craftbig">${judgeRow.craft_score}</span><span class="sub">/ 100 · total ${judgeRow.total_score} / 150</span>
    </div>
    ${quickSpecsHtml(judgeRow)}
    ${scoreBars(judgeRow)}
  </div>
  <p style="display:flex;gap:10px;flex-wrap:wrap"><a class="btn btn-blue" href="/admin/quickload">Load another record</a><a class="btn" href="/admin/placements">Back to the desk</a></p>`;
  const theater = theaterHtml(title, genre, `/uploads/audio/${audioFile.filename}`, specs);
  res.send(layout("Quick Load result", "", theater + `
  <div id="revealContent" style="display:none">${body}</div>`));
});

// PRE-FLIGHT desk (Nov 2, 2026): price + payment link settings, and the
// release button that unlocks a report when its payment lands. The
// report page is the artist's only key; releasing flips paid on the
// row and the same link opens the full scorecard.
app.post("/admin/preflight-settings", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const price = String(req.body.price || "").trim().replace(/[^0-9.]/g, "");
  const payUrl = String(req.body.pay_url || "").trim().slice(0, 400);
  const parked = String(req.body.parked || "1") !== "0";
  if (price) db.prepare("INSERT INTO admin_config (key, value) VALUES ('preflight_price', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(price));
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('preflight_pay_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(payUrl));
  db.prepare("INSERT INTO admin_config (key, value) VALUES ('preflight_parked', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(parked));
  return back(`Pre-Flight settings saved — price $${price || preflightPrice()}${payUrl ? ", payment link on" : ", no payment link set"}; the lane is ${parked ? "PARKED (Coming Soon)" : "LIVE"}.`);
});

app.post("/admin/preflight/:id/release", requireAdmin, (req, res) => {
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  const row = db.prepare("SELECT * FROM preflight_reports WHERE id = ?").get(Number(req.params.id));
  if (!row) return back("That report isn't on file.");
  if (row.paid) return back(`"${row.title}" is already released.`);
  db.prepare("UPDATE preflight_reports SET paid = 1, released_at = datetime('now') WHERE id = ?").run(row.id);
  snapshotDb("preflight-release");
  return back(`Released: "${row.title}" (${row.email}) — the full report is open at its link now.`);
});

// The placement tool: pick any song already uploaded and live, pick a
// chart and a position, and the song is pinned there on every chart
// from today until the placement ends or is removed. Scores are never
// touched — this moves chart order only (charts.js applyAdminPlacements).
app.post("/admin/mail/test", requireAdmin, async (req, res) => {
  const to = String((req.body && req.body.email) || "").trim();
  const back = (m) => res.redirect("/admin/placements?msg=" + encodeURIComponent(m));
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return back("Type a real email address for the test.");
  const r = await sendEmail(to, "\u2705 HOT TOP 20 email test", "Hi Dale \u2014 this is your HOT TOP 20 app proving it can send.\n\nIf you\u2019re reading this in your inbox, artist emails are LIVE: Hot Spot, Top 20 chart entry and DJ Pick emails will reach your artists the moment they earn them.\n\n\u2014 HOT TOP 20");
  if (r.sent) return back("\u2705 TEST EMAIL SENT to " + to + " \u2014 Resend accepted it. Check that inbox (and its spam folder). Artist email is LIVE.");
  if (r.reason === "unconfigured") return back("\u274C Mail is NOT switched on: the app cannot see a key named RESEND_API_KEY. In Render \u2192 top20 \u2192 Environment, the row\u2019s name must be exactly RESEND_API_KEY \u2014 check for a typo or a trailing space, then Save, rebuild, and deploy.");
  if (r.reason === "http-401" || r.reason === "http-403") return back("\u274C Resend REFUSED the key (" + r.reason.replace("http-", "HTTP ") + "). The app found a key, but it is not a live one \u2014 the usual cause is the deleted key still sitting in the box, or a half-paste. In Resend \u2192 API Keys, copy the live key again; in Render, clear the VALUE box fully and paste it in one go; then Save, rebuild, and deploy.");
  if (r.reason && r.reason.indexOf("http-") === 0) return back("\u274C Resend answered " + r.reason.replace("http-", "HTTP ") + " \u2014 the key was seen but the send was refused. Tell Buddy the number and he\u2019ll read Resend\u2019s rule for it.");
  return back("\u274C The test could not reach Resend at all (network error). Try once more in a minute; if it repeats, tell Buddy.");
});

app.get("/admin/placements", requireAdmin, async (req, res) => {
  const songs = db.prepare(`
    SELECT s.id, s.title, s.genre, u.name AS artist, u.email AS email FROM songs s
    JOIN users u ON u.id = s.artist_id WHERE s.status = 'live' ORDER BY s.title`).all();
  const latest = latestChartDate(db);
  const chartRows = latest ? db.prepare(`
    SELECT DISTINCT level, genre, region_key FROM chart_entries WHERE chart_date = ?
    ORDER BY CASE level WHEN 'national' THEN 0 WHEN 'regional' THEN 1 ELSE 2 END, genre, region_key`).all(latest) : [];
  const chartLabel = (c) => c.level === "national" ? `National · ${c.genre}`
    : c.level === "regional" ? `Regional · ${c.genre} · ${c.region_key}` : `Local · ${c.genre} · ${c.region_key}`;
  const active = db.prepare(`
    SELECT p.*, s.title, u.name AS artist FROM admin_placements p
    JOIN songs s ON s.id = p.song_id JOIN users u ON u.id = s.artist_id
    WHERE p.removed_at IS NULL ORDER BY p.id DESC`).all();
  const chartName = (p) => p.level === "national" ? `National ${p.genre}`
    : p.level === "regional" ? `Regional ${p.genre} (${p.region_key})` : `Local ${p.genre} (${p.region_key})`;
  const statusOf = (p) => p.ends_on && latest && p.ends_on < latest ? "ended"
    : latest && p.starts_on > latest ? "starts " + p.starts_on : "on the chart now";
  const adsList = db.prepare("SELECT * FROM ads ORDER BY id DESC").all();
  let panelProfiles = [];
  try { panelProfiles = db.prepare("SELECT * FROM panel_profiles ORDER BY role, name, email").all(); } catch { panelProfiles = []; }
  const corrections = db.prepare(`
    SELECT c.*, s.title, u.name AS artist FROM score_corrections c
    JOIN songs s ON s.id = c.song_id JOIN users u ON u.id = s.artist_id
    ORDER BY c.id DESC LIMIT 20`).all();
  const critLabel = (k) => (CATEGORIES.find((c) => c.key === k) || {}).label || k;
  const pfRows = db.prepare("SELECT * FROM preflight_reports ORDER BY id DESC LIMIT 20").all();
  const pfPrice = preflightPrice();
  const pfPayUrl = preflightPayUrl();
  const pfParked = preflightParked();
  // Cloudflare storage (R2): connection state + what's in the bucket, for
  // the owner's media panel. Degrades to "not set up" when storage is off.
  let mediaState = { configured: false, ok: false, error: null, objects: [], hero: null };
  try {
    const hrow = db.prepare("SELECT value FROM admin_config WHERE key = 'hero_r2'").get();
    if (hrow) mediaState.hero = JSON.parse(hrow.value);
  } catch { /* no hero override yet */ }
  if (storage.configured()) {
    mediaState.configured = true;
    const t = await storage.testConnection();
    mediaState.ok = t.ok; mediaState.error = t.error;
    if (t.ok) { try { mediaState.objects = await storage.listObjects("", 100); } catch { /* list is a bonus */ } }
  }
  const body = `
  <h1>Chart placements</h1>
  <div class="panel" style="border:2px solid #f5c542">
    <h2 style="margin-top:0">🎧 DJ Pick of the Week — Top 3</h2>
    <p class="sub">Change the Pick 3 yourself, any time. Your Owner's desk is on the DJ panel page — set each pick, choose <b style="color:#fff">⚡ instant</b> to make it active today, and it still stands Saturday.</p>
    <p class="sub" style="margin:12px 0 0"><a href="/dj" style="display:inline-block;padding:14px 24px;border-radius:10px;background:#f5c542;color:#111;font-weight:900;font-size:18px;text-decoration:none">🎧 Open my DJ Pick 3 desk →</a></p>
  </div>
  ${req.query.admsg ? `<p class="note" style="color:#ffd98a">${esc(req.query.admsg)}</p>` : ""}
  <p class="sub">Owner tool. Place any song that's already uploaded and live into a chart at the position you choose. You can enter a placement any time — it goes onto the chart IMMEDIATELY, the second you place it, and holds through each midnight recalculation until it ends or you remove it (removals also take effect right away). A song's evaluation scores are never changed — this sets chart position only.</p>
  ${req.query.msg ? `<div class="panel" style="border-left:3px solid var(--accent)"><p class="sub" style="margin:0">${esc(req.query.msg)}</p></div>` : ""}
  ${mailDeskCard()}
  ${plaqueOrdersCard()}
  ${hotspotAdminHtml(songs)}
  <div class="panel">
    <h2 style="margin-top:0">🎙️ Viewcast Studio</h2>
    <p class="sub">Film an episode — you on camera, or an artist in front of you — inside a studio set, and post it to the Viewcast page.</p>
    <p class="sub" style="margin:12px 0 0"><a href="/admin/viewcast" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open the Viewcast studio →</a></p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎤 Interview Mode</h2>
    <p class="sub">Sit a guest down in the Panel Room set — invite by link (no profile needed), record the show, go live, and play their song or a brand-new premiere file in a media break.</p>
    <p class="sub" style="margin:12px 0 0"><a href="/admin/interview" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open Interview Mode →</a></p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎙️ DJ Drop Studio</h2>
    <p class="sub">The artists' free drop maker — preset DJ-voice drops and own-voice drops, with our effects. As staff you are let straight in with no profile, so you can test it end to end.</p>
    <p class="sub" style="margin:12px 0 0"><a href="/drops" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open the DJ Drop Studio →</a></p>
  </div>
  <div class="panel" style="border:2px solid #d4af37">
    <h2 style="margin-top:0">🌍 OVERALL — EVERYWHERE</h2>
    <p class="sub">One push puts the song at your number in <b style="color:#fff">Local Overall, Regional Overall AND National Overall</b> at the same time — right away, no waiting. Push it again at a different number and it moves there.</p>
    <form method="post" action="/admin/placements/overall">
      <label class="sub">Song<br>
      <select name="song_id" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub">Position (1 = #1)<br>
      <input type="number" name="rank" min="1" max="100" value="20" required
        style="width:120px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <label class="sub">How long<br>
      <select name="duration" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        <option value="open">Until I remove it</option>
        <option value="7">7 days</option>
        <option value="30">30 days</option>
      </select></label>
      <button type="submit" style="padding:14px 24px;border-radius:10px;border:0;background:linear-gradient(180deg,#e8c65a,#b8912c);color:#14100a;font-weight:900;font-size:16px;cursor:pointer;width:100%">🌍 PLACE IN OVERALL — EVERYWHERE</button>
    </form>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Place a song — one chart only</h2>
    <form method="post" action="/admin/placements">
      <label class="sub">Song<br>
      <select name="song_id" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub">Chart<br>
      <select name="chart" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${chartRows.map((c) => `<option value="${esc(c.level)}|${esc(c.genre)}|${esc(c.region_key)}">${esc(chartLabel(c))}</option>`).join("")}
      </select></label>
      <label class="sub">Position (1 = #1)<br>
      <input type="number" name="rank" min="1" max="100" value="20" required
        style="width:120px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <label class="sub">How long<br>
      <select name="duration" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        <option value="open">Until I remove it</option>
        <option value="7">7 days</option>
        <option value="30">30 days</option>
      </select></label>
      <label class="sub">Private note (who / why — only you see this)<br>
      <input type="text" name="note" maxlength="200" placeholder="e.g. Pushed the site at his show in Dallas"
        style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Place it</button>
    </form>
  </div>
  <div class="panel">
    <details>
    <summary style="cursor:pointer;font-size:20px;font-weight:800;color:#fff">📌 Placements on record (${active.length}) — tap to open the list ▾</summary>
    <p class="sub">The list lives in this dropdown now so a long record doesn't push the whole page down. Tap the line above to open it; every placement keeps its own Remove button inside.</p>
    ${active.length ? active.map((p) => `
    <div style="border-bottom:1px solid #22304f;padding:10px 0">
      <p class="sub" style="margin:0"><b style="color:#fff">${esc(p.title)}</b> — ${esc(p.artist)}<br>
      ${esc(chartName(p))} at <b style="color:#fff">#${p.rank}</b> · ${p.starts_on} → ${p.ends_on || "until removed"} · <b style="color:#fff">${statusOf(p)}</b>
      ${p.note ? `<br>Note: ${esc(p.note)}` : ""}</p>
      <form method="post" action="/admin/placements/${p.id}/remove" style="margin-top:8px">
        <button type="submit" style="padding:8px 16px;border-radius:8px;border:1px solid #5b2b2b;background:#2a1113;color:#ff9d9d;font-weight:700;cursor:pointer">Remove placement</button>
      </form>
    </div>`).join("") : `<p class="sub">No placements yet.</p>`}
    </details>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">📈 Real-artist boost — plays &amp; likes</h2>
    <p class="sub">Add plays and likes to a real artist's counters so their profile and song page look alive while the artist base is still growing. The new totals show right away, everywhere the counts appear.</p>
    <form method="post" action="/admin/boost">
      <label class="sub">Song<br>
      <select name="song_id" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub">Plays to add<br>
      <input type="number" name="plays" min="0" max="100000" value="0"
        style="width:140px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <label class="sub">Likes to add<br>
      <input type="number" name="likes" min="0" max="100000" value="0"
        style="width:140px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Add them</button>
    </form>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">👁 VIEW COUNTER — your traffic</h2>
    ${(() => { const v = viewCountGet(); return `<p class="sub" style="font-size:16px;color:#fff"><b>${Number(v.total || 0).toLocaleString("en-US")}</b> total views · <b>${Number(v.today || 0).toLocaleString("en-US")}</b> today</p><p class="sub">Counting home page visits since Dec 28, 2026. ${v.show ? "On display at top for everybody." : "Private — only you see it here."}</p><form method="post" action="/admin/view-counter"><input type="hidden" name="show" value="${v.show ? "0" : "1"}"><button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">${v.show ? "Take it OFF display (private)" : "Put it ON display at top"}</button></form>`; })()}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🆕 NEW RELEASES — you pick them</h2>
    <p class="sub">Check the fresh uploads you want in the NEW RELEASES box on the home page. You pick real songs yourself — no random dummy songs. Pick 3, 4, as many as you want.</p>
    <form method="post" action="/admin/new-releases">
      ${[1,2,3,4].map((n) => `<label class="sub">NEW RELEASE ${n}<br><select name="song_ids" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"><option value="">— none —</option>${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}</select></label>`).join("")}
      <button type="submit" style="margin-top:14px;padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Put them in NEW RELEASES</button>
    </form>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">📈 TOP RISERS — you pick them</h2>
    <p class="sub">Songs rising fast, knocking on the door. Pick them yourself so artists see they're not overlooked. Leave all none and it goes back to automatic.</p>
    <form method="post" action="/admin/top-risers">
      ${[1,2,3,4].map((n) => `<label class="sub">TOP RISER ${n}<br><select name="song_ids" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"><option value="">— none —</option>${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}</select></label>`).join("")}
      <button type="submit" style="margin-top:14px;padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Put them in TOP RISERS</button>
    </form>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">⭐ Spotlight of the Week</h2>
    <p class="sub">The 16th Law, in public: name the one artist you feel is <b style="color:#fff">worth recognizing</b> this week — the gift, the value they bring. Their song headlines a gold panel on the home page with your words under it. Recognition only — it never touches a score or a chart spot. Change it any week; clear it and the panel hides.</p>
    <form method="post" action="/admin/spotlight">
      <label class="sub">Artist's song<br>
      <select name="song_id" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        <option value="">— clear the spotlight —</option>
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub">Your words — why this artist (shows on the home page)<br>
      <input type="text" name="note" maxlength="280" placeholder="e.g. Raw gift. You hear it once and you know — this is the one to watch."
        style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Set the spotlight</button>
    </form>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎚️ Engineer's score correction</h2>
    <p class="sub">Your ear over the machine — for the one case the analyzer can't hear: a record whose <b style="color:#fff">style doesn't fit the template</b> a point is measured against. A modern dance mix reads "off the curve" to the machine and gets a 4 for a mix your ear knows is an 8. Correct that <b style="color:#fff">one point</b> here: the total and craft score recompute on the spot, the new standing lands at the next midnight chart change, the point's note is replaced with your correction note, and the change goes <b style="color:#fff">on record below with your reason</b> — never silent.</p>
    <form method="post" action="/admin/score-fix">
      <label class="sub">Song<br>
      <select name="song_id" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <label class="sub">The one point to correct<br>
      <select name="criterion" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${CATEGORIES.map((c) => `<option value="${c.key}">${esc(c.label)}</option>`).join("")}
      </select></label>
      <label class="sub">Corrected score (0–10)<br>
      <input type="number" name="score" min="0" max="10" step="0.1" required
        style="width:120px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <label class="sub">Your reason (goes on record and into the point's note)<br>
      <input type="text" name="reason" maxlength="400" placeholder="e.g. A modern dance mix — the low-end design is the record's style, not a balance error"
        style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <button type="submit" style="padding:12px 22px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Correct the score</button>
    </form>
    <form method="post" action="/admin/remeasure" style="margin-top:16px;border-top:1px solid #22304f;padding-top:14px">
      <p class="sub" style="margin:0 0 6px"><b style="color:#fff">⚡ Quick Specs re-measure</b> — songs judged before the numbers were kept show no Quick Specs strip on their scorecard. Re-measure runs the analyzer over the song's real file and fills the numbers in. <b style="color:#fff">No score is touched.</b></p>
      <label class="sub">Song<br>
      <select name="song_id" required style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        ${songs.map((s) => `<option value="${s.id}">${esc(s.title)} — ${esc(s.artist)} (${esc(s.genre)})</option>`).join("")}
      </select></label>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;font-weight:800;cursor:pointer">Re-measure this song</button>
    </form>
    ${corrections.length ? `<h3 style="margin:18px 0 4px">Corrections on record</h3>${corrections.map((c) => `
    <div style="border-bottom:1px solid #22304f;padding:8px 0">
      <p class="sub" style="margin:0"><b style="color:#fff">${esc(c.title)}</b> — ${esc(c.artist)} · ${esc(critLabel(c.criterion))}: <b style="color:#fff">${c.old_score} → ${c.new_score}</b> · ${esc(String(c.created_at).slice(0, 10))}
      ${c.reason ? `<br>Reason: ${esc(c.reason)}` : ""}</p>
    </div>`).join("")}` : `<p class="sub" style="margin:12px 0 0">No corrections yet — the machine's word has stood on every record so far.</p>`}
  </div>
  <div class="panel" style="border-color:rgba(46,230,168,.55)">
    <h2 style="margin-top:0">⚡ Audio Tester — load a record right here</h2>
    <p class="sub">Your private tester, right on this panel — it isn't anywhere else on the site. Pick a record, tap the button, and it runs straight into the analyzer: <b style="color:#fff">no profile, no chart, nothing public</b>, and it isn't saved anywhere. The read shows up on this same screen.</p>
    <form method="post" action="/admin/quickload" enctype="multipart/form-data">
      <label>Audio file — radio quality (WAV or FLAC, or MP3 / M4A at 192 kbps or better)<input name="audio" type="file" accept="audio/*" required onchange="t20Picked(this,'apPicked')"></label>
      <p class="note" id="apPicked" style="font-size:15px"></p>
      <label>Genre — the chart the record is measured against<select name="genre">${GENRES.map((g) => `<option value="${esc(g)}"${g === "R&B" ? " selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
      <p style="margin-top:14px"><button class="btn btn-blue btn-block" type="submit" style="font-size:16px;padding:13px" onclick="return t20Go(this,'apStatus','apPicked')">▶ Test it in the analyzer</button></p>
      <p class="note" id="apStatus" style="display:none;color:#9fe8b6;font-size:15px">⏳ Your record is uploading, then the analyzer reads it — a full song can take a minute or two. Keep this page open; your read appears right here.</p>
      <div id="apProg" style="display:none;margin-top:10px"><div style="height:16px;border:1px solid rgba(120,190,255,.5);border-radius:8px;overflow:hidden;background:rgba(255,255,255,.08)"><div id="apBar" style="height:100%;width:0%;background:linear-gradient(90deg,#2f7bff,#57c7ff)"></div></div><p class="note" id="apProgTxt" style="font-size:15px;color:#cfe8ff;margin-top:6px"></p></div>
    </form>
    <p class="note">Need the cover art or the lyrics read too? The <a href="/admin/quickload" style="color:var(--accent);font-weight:700">full Quick Load page</a> has those extra boxes — same analyzer, same read.</p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🛫 Pre-Flight reports</h2>
    <p class="sub">The paid private lane: an artist pays once, gets the full 15-point scorecard as a private report — <b style="color:#fff">never charted, never public</b>. When a payment lands, release the report here and the artist's link opens the whole scorecard. Set the price, and paste a Stripe payment link when you have one (until then, artists see that the studio releases reports personally).</p>
    <form method="post" action="/admin/preflight-settings">
      <label class="sub">Lane status<br>
      <select name="parked" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff">
        <option value="1" ${pfParked ? "selected" : ""}>⏸ Parked — Coming Soon (price shown, no reports taken)</option>
        <option value="0" ${pfParked ? "" : "selected"}>▶ LIVE — taking reports</option>
      </select></label>
      <label class="sub">Price (USD)<br>
      <input type="text" name="price" value="${esc(pfPrice)}" style="width:120px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <label class="sub">Stripe payment link (optional — the Pay button points here)<br>
      <input type="text" name="pay_url" value="${esc(pfPayUrl)}" placeholder="https://buy.stripe.com/…" style="width:100%;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Save Pre-Flight settings</button>
    </form>
    ${pfRows.length ? pfRows.map((r) => `
    <div style="border-bottom:1px solid #22304f;padding:10px 0">
      <p class="sub" style="margin:0"><b style="color:#fff">${esc(r.title)}</b> — ${esc(r.artist_name || "")} · ${esc(r.email)}<br>
      Craft <b style="color:#fff">${r.craft_score}</b> · ${esc(r.genre)} · ${r.paid ? `<b style="color:#9fe8b6">RELEASED</b>${r.released_at ? ` ${esc(String(r.released_at).slice(0, 10))}` : ""}` : `<b style="color:#ffd98a">HELD — awaiting payment</b>`} · <a href="/preflight/report/${esc(r.token)}" style="color:var(--accent);font-weight:700;text-decoration:none">Open report →</a></p>
      ${r.paid ? "" : `<form method="post" action="/admin/preflight/${r.id}/release" style="margin-top:8px"><button type="submit" style="padding:8px 16px;border-radius:8px;border:0;background:var(--accent);color:#fff;font-weight:700;cursor:pointer">Release — payment received</button></form>`}
    </div>`).join("") : `<p class="sub" style="margin:12px 0 0">No Pre-Flight reports yet. The lane is at hottop20.com/preflight.</p>`}
  </div>
  ${(() => { const pend = adsList.filter((a) => a.status === 'pending'); return pend.length ? `<div class="panel" style="border-color:rgba(255,190,60,.7)"><h2>📥 Ad submissions waiting on you (${pend.length})</h2><p class="sub" style="margin-top:0">Sent from the Advertise page. Watch each one — nothing runs until you approve it.</p>${pend.map((a) => `
    <div style="padding:10px 0;border-bottom:1px solid var(--line)">
      ${a.kind === 'video' ? `<video src="${esc(a.file_path)}" controls preload="metadata" style="width:100%;max-height:220px;border-radius:10px;background:#000"></video>` : `<img src="${esc(a.file_path)}" alt="Submitted ad" style="width:100%;max-height:220px;object-fit:contain;border-radius:10px;background:#000">`}
      <p style="margin:8px 0 2px"><b style="color:#fff">${esc(a.submitter || a.title)}</b> <span class="note">${esc(a.contact || '')} · 🎯 ${!a.genre || a.genre === 'All' ? 'All channels' : esc(a.genre)} · ${a.kind === 'video' ? 'video' : 'image · ' + a.seconds + 's'}${a.link_url ? ` · links to ${esc(a.link_url)}` : ''}</span></p>
      ${a.note ? `<p class="note" style="margin:2px 0">“${esc(a.note)}”</p>` : ''}
      <div style="display:flex;gap:8px;margin-top:8px">
        <form method="post" action="/admin/ads/${a.id}/approve"><button class="btn primary" style="padding:9px 16px">✔ Approve — put it in rotation</button></form>
        <form method="post" action="/admin/ads/${a.id}/delete" onsubmit="return confirm('Decline and delete this ad?')"><button class="mini" style="padding:9px 14px">✖ Decline</button></form>
      </div>
    </div>`).join('')}</div>` : ''; })()}
  <form class="panel" method="post" action="/admin/ads" enctype="multipart/form-data" style="border-color:rgba(255,120,190,.55)">
    <h2>📣 Stage ads — upload your own</h2>
    <p class="sub" style="margin-top:0">Ads play <b style="color:#fff">inside the Stage rotation, between songs</b> — one ad after every 5 songs, <b style="color:#fff">on the channel you pick</b>: a Pop ad runs on the Pop stage, a Hip-Hop ad on the Hip-Hop stage. "All channels" runs everywhere, and the Main Stage rotates every ad. Upload an <b style="color:#fff">image</b> or a <b style="color:#fff">video no longer than 30 seconds</b>. When the ad ends, the rotation picks right back up and the next song's countdown keeps running. Ads never touch scores or ranks.</p>
    <div class="field"><label for="adfile">Ad file — image or video (max 30 seconds)</label><input id="adfile" type="file" name="adfile" accept="image/*,video/mp4,video/webm,video/quicktime" required></div>
    <div class="grid">
      <div class="field"><label for="adtitle">Title (your label for it)</label><input id="adtitle" name="title" maxlength="80" placeholder="e.g. Mesquite BBQ Weekend"></div>
      <div class="field"><label for="adseconds">Image ads: seconds on screen</label><select id="adseconds" name="seconds"><option value="5">5 seconds</option><option value="8" selected>8 seconds</option><option value="10">10 seconds</option><option value="15">15 seconds</option><option value="20">20 seconds</option><option value="30">30 seconds</option></select></div>
      <div class="field"><label for="adgenre">Run this ad on</label><select id="adgenre" name="genre"><option value="All">All channels (incl. Main Stage)</option>${GENRES.map((g) => `<option value="${esc(g)}">${esc(g)} only</option>`).join("")}</select></div>
    </div>
    <div class="field"><label for="adlink">Tap/click takes people here (optional)</label><input id="adlink" name="link_url" maxlength="300" placeholder="https://..."></div>
    <button class="btn primary">Upload ad</button>
  </form>
  ${adsList.filter((a) => a.status !== 'pending').length ? `<div class="panel"><h2>Ads on file (${adsList.filter((a) => a.status !== 'pending').length})</h2>${adsList.filter((a) => a.status !== 'pending').map((a) => `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)">
      <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${a.kind === 'video' ? '🎬' : '🖼️'} <b style="color:#fff">${esc(a.title || a.file_path.split('/').pop())}</b> <span class="note">${a.kind === 'video' ? 'video' : 'image · ' + a.seconds + 's'} · 🎯 ${!a.genre || a.genre === 'All' ? 'All channels' : a.genre} · ${a.active ? '<b style="color:#9fe8b6">IN ROTATION</b>' : 'off'}</span></span>
      <span style="display:flex;gap:6px;flex:none">
        <form method="post" action="/admin/ads/${a.id}/toggle"><button class="mini">${a.active ? 'Pause' : 'Run it'}</button></form>
        <form method="post" action="/admin/ads/${a.id}/delete" onsubmit="return confirm('Delete this ad for good?')"><button class="mini">Delete</button></form>
      </span>
    </div>`).join('')}</div>` : `<div class="panel"><p class="note" style="margin:0">No ads yet — upload the first one above and it joins the rotation.</p></div>`}
  <div class="panel">
    <h2 style="margin-top:0">🎧 DJ panel access</h2>
    <p class="sub">Your DJs get their OWN login that opens <b style="color:#fff">only</b> the weekly DJ's Hot Picks panel — they vote the Pick 3 there — it lands Saturday at 12 AM. They never see placements or anything else in the admin. Set the DJ password here and hand it to your DJs; they log in with the <b style="color:#fff">DJ Login</b> link at the bottom of any page. Changing the password logs every DJ out. <b style="color:#fff">The weekly Pick 3 is a panel vote:</b> DJs and A&amp;Rs with a profile (next card) each cast a ballot, the top 3 vote-getters are Saturday's picks — the password alone opens the panel to look.</p>
    <form method="post" action="/admin/dj-password">
      <label class="sub">New DJ password (6+ characters)<br>
      <input type="password" name="dj_password" required style="width:240px;padding:12px;margin:6px 0 10px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <label class="sub">New DJ password again<br>
      <input type="password" name="dj_password2" required style="width:240px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Set the DJ password</button>
    </form>
    <p class="sub" style="margin:12px 0 0"><a href="/dj" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open the DJ panel →</a></p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎧🤝 DJ &amp; A&amp;R profiles — your executive controls</h2>
    <p class="sub">DJs and A&amp;Rs each have their <b style="color:#fff">own profile creator</b> and their <b style="color:#fff">own 8-digit code</b> — one number for the DJs, one for the A&amp;Rs. They log in, build a profile (picture optional), and it stays <b style="color:#fff">hidden until they flip it public</b>: public DJs show on the DJs page as panel members; public A&amp;Rs show on the A&amp;R page. You hold the executive rights here: <b style="color:#fff">change either code</b> (that logs that whole group out) or <b style="color:#fff">delete any profile</b> to kick somebody out.</p>
    <p class="sub" style="margin:10px 0 0"><a href="/dj-profile" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open the DJ profile creator →</a> · <a href="/ar-profile" class="btn btn-blue" style="font-size:18px;padding:13px 22px">Open the A&amp;R profile creator →</a> <span class="note">(you're the owner — these doors open straight for you, no code needed)</span></p>
    <form method="post" action="/admin/panel-code" style="margin-top:12px">
      <input type="hidden" name="role" value="dj">
      <label class="sub">DJ profile code — new 8-digit number<br>
      <input type="password" name="code" inputmode="numeric" maxlength="8" required style="width:200px;padding:12px;margin:6px 0 8px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <label class="sub">Same number again<br>
      <input type="password" name="code2" inputmode="numeric" maxlength="8" required style="width:200px;padding:12px;margin:6px 0 10px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Set the DJ profile code</button>
      <span class="note" style="margin-left:8px">DJs enter it at DJ Login → DJ Profiles.</span>
    </form>
    <hr style="border:0;border-top:1px solid #26355a;margin:18px 0">
    <form method="post" action="/admin/panel-code">
      <input type="hidden" name="role" value="ar">
      <label class="sub">A&amp;R profile code — new 8-digit number<br>
      <input type="password" name="code" inputmode="numeric" maxlength="8" required style="width:200px;padding:12px;margin:6px 0 8px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <label class="sub">Same number again<br>
      <input type="password" name="code2" inputmode="numeric" maxlength="8" required style="width:200px;padding:12px;margin:6px 0 10px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Set the A&amp;R profile code</button>
      <span class="note" style="margin-left:8px">A&amp;Rs enter it from the A&amp;R page.</span>
    </form>
    <hr style="border:0;border-top:1px solid #26355a;margin:18px 0">
    ${["dj", "ar"].map((r) => {
      const list = panelProfiles.filter((p) => p.role === r);
      return `<p class="sub" style="margin:0 0 6px"><b style="color:#fff">${r === "dj" ? "🎧 DJ" : "🤝 A&R"} profiles (${list.length})</b></p>` + (list.length ? list.map((p) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)">
        <span style="min-width:0"><b style="color:#fff">${esc(p.name || "(no name yet)")}</b> <span class="note">${esc(p.email)}${p.city ? ` · ${esc(p.city)}, ${esc(p.state || "")}` : ""} · ${p.show_public ? '<b style="color:#9fe8b6">PUBLIC</b>' : 'hidden'}</span></span>
        <form method="post" action="/admin/panel-profiles/${p.id}/delete" onsubmit="return confirm('Delete this ${r === "dj" ? "DJ" : "A&R"} profile for good?')"><button class="mini">Kick out</button></form>
      </div>`).join("") : `<p class="note" style="margin:0 0 8px">None yet — hand the ${r === "dj" ? "DJ" : "A&R"} profile code out and they'll build their own.</p>`);
    }).join("")}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎬 Site media — Cloudflare storage</h2>
    ${!mediaState.configured ? `<p class="sub">Storage is not connected yet — the four R2 settings still need to go into the site's Render environment. Until then the site runs on its built-in copies, same as always.</p>`
    : !mediaState.ok ? `<p class="sub" style="color:#ff9d9d">Storage is set up but the connection check failed: ${esc(mediaState.error || "unknown error")}. The site keeps running on its built-in copies. Tell Vesper what this line says and she'll sort it.</p>`
    : `<p class="sub" style="color:#9fe8a9">✅ Connected to your bucket <b style="color:#fff">top20-media</b>. Files uploaded here travel whole — no more pieces.</p>
    <p class="sub"><b style="color:#fff">Welcome video (hero):</b> ${mediaState.hero ? `your uploaded copy is LIVE on the home page — uploaded ${esc(new Date(mediaState.hero.at).toLocaleString("en-US", { timeZone: "America/Chicago" }))}, ${(mediaState.hero.size / 1048576).toFixed(1)} MB${mediaState.hero.name ? ` (${esc(mediaState.hero.name)})` : ""}.` : `the built-in copy is playing. Upload your own below and it takes over the home page.`}</p>
    <form method="post" action="/admin/media/hero" enctype="multipart/form-data">
      <label class="sub">${mediaState.hero ? "Replace the welcome video" : "Upload the welcome video"} (mp4)<br>
      <input type="file" name="file" accept="video/mp4,video/*" required style="margin:6px 0 10px;color:#fff"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">${mediaState.hero ? "Replace welcome video" : "Put it on the home page"}</button>
    </form>
    ${mediaState.hero ? `<form method="post" action="/admin/media/hero/reset" style="margin-top:10px"><button type="submit" style="padding:8px 16px;border-radius:8px;border:1px solid #3a4a6b;background:transparent;color:#bcd;font-weight:700;cursor:pointer">Go back to the built-in welcome video</button></form>` : ""}
    <hr style="border:0;border-top:1px solid #26355a;margin:18px 0">
    <form method="post" action="/admin/media/upload" enctype="multipart/form-data">
      <label class="sub">Upload another file to your storage (video, audio, image)<br>
      <input type="file" name="file" required style="margin:6px 0 10px;color:#fff"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:#22355e;color:#fff;font-weight:800;cursor:pointer">Upload file</button>
    </form>
    ${mediaState.objects.length ? `<details style="margin-top:16px"><summary style="cursor:pointer;font-size:16px;font-weight:800;color:#fff">🗂️ In your bucket now (${mediaState.objects.length}) — tap to open the list ▾</summary>
    <p class="sub" style="margin:8px 0 2px">The stored files live in this dropdown so the list can't push the page down as it grows. Tap the line above to open it; every file keeps its Open link, and files you uploaded here keep their Delete button.</p>
    ${mediaState.objects.map((o) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid #1d2a47"><span class="sub" style="margin:0;word-break:break-all">${esc(o.key)} · ${(o.size / 1048576).toFixed(2)} MB</span><span style="white-space:nowrap"><a href="${esc(storage.presignGet(o.key, 3600) || "#")}" target="_blank" rel="noopener" style="color:var(--accent);font-weight:700;text-decoration:none">Open</a>${o.key.startsWith("media/") ? ` <form method="post" action="/admin/media/delete" style="display:inline"><input type="hidden" name="key" value="${esc(o.key)}"><button type="submit" style="margin-left:8px;padding:4px 10px;border-radius:6px;border:1px solid #5a2630;background:transparent;color:#ff9d9d;font-weight:700;cursor:pointer">Delete</button></form>` : ""}</span></div>`).join("")}</details>` : `<p class="sub" style="margin-top:14px">Your bucket is empty — the first upload lands here.</p>`}`}
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Your admin code</h2>
    <p class="sub">Change the 8-digit code you log in with. You'll type your current code once, then the new code twice. If the site ever gets a big rebuild, the code can reset to the starter code you were given — change it again here any time.</p>
    <form method="post" action="/admin/code">
      <label class="sub">Current code<br>
      <input type="password" name="current_code" inputmode="numeric" maxlength="8" required style="width:180px;padding:12px;margin:6px 0 10px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <label class="sub">New code (8 digits)<br>
      <input type="password" name="new_code" inputmode="numeric" maxlength="8" required style="width:180px;padding:12px;margin:6px 0 10px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <label class="sub">New code again<br>
      <input type="password" name="new_code2" inputmode="numeric" maxlength="8" required style="width:180px;padding:12px;margin:6px 0 12px;border-radius:10px;border:1px solid #3a4a6b;background:#0a1122;color:#fff;letter-spacing:4px"></label><br>
      <button type="submit" style="padding:10px 20px;border-radius:10px;border:0;background:var(--accent);color:#fff;font-weight:800;cursor:pointer">Change my code</button>
    </form>
    <form method="post" action="/admin/logout" style="margin-top:14px">
      <button type="submit" style="padding:8px 16px;border-radius:8px;border:1px solid #3a4a6b;background:transparent;color:#bcd;font-weight:700;cursor:pointer">Log out</button>
    </form>
  </div>
  <style>@keyframes t20slide{0%{transform:translateX(-110%)}100%{transform:translateX(310%)}}</style>
  <script>
  function t20Picked(inp,outId){var s=document.getElementById(outId);if(!s)return;if(inp.files&&inp.files.length){var f=inp.files[0];s.textContent="✔ Picked: "+f.name+" ("+(f.size/1048576).toFixed(1)+" MB) — now tap the button below.";s.style.color="#9fe8b6";}}
  function t20Go(btn,statusId,pickedId){
    var form=btn.form;if(!form)return true;
    if(window.__t20sent)return false;
    var inp=form.querySelector('input[type=file][name=audio]');
    if(inp&&(!inp.files||!inp.files.length)){var s=document.getElementById(pickedId);if(s){s.textContent="⚠ Pick your audio file first — tap the Audio file box and choose your record, then tap the button again.";s.style.color="#ffd98a";}if(inp.scrollIntoView)inp.scrollIntoView({block:"center"});return false;}
    if(!form.checkValidity()){form.reportValidity();return false;}
    window.__t20sent=true;btn.style.opacity=".65";btn.textContent="⏳ Loading your record — keep this page open…";
    var st=document.getElementById(statusId);if(st)st.style.display="block";
    t20Send(form,pickedId.replace("Picked",""));
    return false;
  }
  function t20Send(form,pre){
    var prog=document.getElementById(pre+"Prog"),bar=document.getElementById(pre+"Bar"),txt=document.getElementById(pre+"ProgTxt");
    if(!window.XMLHttpRequest||!window.FormData){form.submit();return;}
    if(prog)prog.style.display="block";
    if(txt)txt.textContent="⬆ Uploading your record — 0%. Keep this page open.";
    var xhr=new XMLHttpRequest();
    xhr.open("POST",form.action,true);
    xhr.upload.onprogress=function(e){if(e.lengthComputable){var pct=Math.round(e.loaded*100/e.total);if(bar){bar.style.animation="none";bar.style.transform="none";bar.style.width=pct+"%";}if(txt)txt.textContent="⬆ Uploading your record — "+pct+"% ("+(e.loaded/1048576).toFixed(1)+" of "+(e.total/1048576).toFixed(1)+" MB). Keep this page open.";}};
    xhr.upload.onload=function(){if(bar){bar.style.width="35%";bar.style.animation="t20slide 1.1s ease-in-out infinite alternate";}if(txt)txt.textContent="✔ Your record is up — the analyzer is reading it now. A full song can take a minute or two; your read appears right here.";};
    xhr.onload=function(){document.open();document.write(xhr.responseText);document.close();};
    xhr.onerror=function(){if(txt)txt.textContent="The connection stumbled — sending the regular way…";form.submit();};
    try{xhr.send(new FormData(form));}catch(err){form.submit();}
  }
  </script>`;
  res.send(layout("Chart placements", "", body));
});

// ---- Owner site media on Cloudflare R2 storage -------------------------
// Files travel WHOLE from this panel into the owner's bucket — this is the
// permanent cure for media ever shipping through git in base64 pieces.
const mediaUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, AD_UP),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".bin";
      cb(null, `media-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 150 * 1024 * 1024 },
});
const mediaMsg = (res, text) => res.redirect("/admin/placements?msg=" + encodeURIComponent(text));

app.post("/admin/media/hero", requireAdmin, (req, res) => {
  if (!storage.configured()) return mediaMsg(res, "Storage is not connected yet — the R2 settings still need to go into Render.");
  mediaUpload.single("file")(req, res, async (err) => {
    if (err || !req.file) return mediaMsg(res, "That upload didn't come through — try the file again.");
    try {
      const r = await storage.putFile("site/hero.mp4", req.file.path, req.file.mimetype || "video/mp4");
      db.prepare("INSERT INTO admin_config (key, value) VALUES ('hero_r2', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify({ key: r.key, size: r.size, at: new Date().toISOString(), name: req.file.originalname }));
      mediaMsg(res, "✅ Your welcome video is in storage and now plays on the home page.");
    } catch (e) {
      mediaMsg(res, "Upload failed: " + String(e.message || e).slice(0, 160));
    } finally {
      try { fs.unlinkSync(req.file.path); } catch { /* temp file gone either way */ }
    }
  });
});

app.post("/admin/media/hero/reset", requireAdmin, (req, res) => {
  db.prepare("DELETE FROM admin_config WHERE key = 'hero_r2'").run();
  mediaMsg(res, "The built-in welcome video is back on the home page. Your uploaded copy is still in your bucket if you want it again.");
});

app.post("/admin/media/upload", requireAdmin, (req, res) => {
  if (!storage.configured()) return mediaMsg(res, "Storage is not connected yet — the R2 settings still need to go into Render.");
  mediaUpload.single("file")(req, res, async (err) => {
    if (err || !req.file) return mediaMsg(res, "That upload didn't come through — try the file again.");
    try {
      const safe = String(req.file.originalname || "file").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80) || "file";
      const r = await storage.putFile(`media/${Date.now()}-${safe}`, req.file.path, req.file.mimetype || "application/octet-stream");
      mediaMsg(res, `✅ "${req.file.originalname}" is in your bucket (${(r.size / 1048576).toFixed(2)} MB).`);
    } catch (e) {
      mediaMsg(res, "Upload failed: " + String(e.message || e).slice(0, 160));
    } finally {
      try { fs.unlinkSync(req.file.path); } catch { /* temp file gone either way */ }
    }
  });
});

app.post("/admin/media/delete", requireAdmin, async (req, res) => {
  const key = String(req.body.key || "");
  if (!key.startsWith("media/")) return mediaMsg(res, "That file is managed by its own controls — it can't be deleted from the list.");
  try {
    await storage.deleteObject(key);
    mediaMsg(res, "Deleted from your bucket: " + key);
  } catch (e) {
    mediaMsg(res, "Delete failed: " + String(e.message || e).slice(0, 160));
  }
});

app.post("/admin/placements", requireAdmin, (req, res) => {
  const songId = Number(req.body.song_id);
  const [level, genre, region_key] = String(req.body.chart || "").split("|");
  const rank = Math.max(1, Math.min(100, Number(req.body.rank) || 20));
  const song = db.prepare("SELECT id, title FROM songs WHERE id = ? AND status = 'live'").get(songId);
  const chartOk = latestChartDate(db) && db.prepare(
    "SELECT id FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ? LIMIT 1"
  ).get(latestChartDate(db), level, genre, region_key);
  if (!song || !chartOk) return res.redirect("/admin/placements?msg=" + encodeURIComponent("That song or chart isn't available — the song has to be uploaded and live first."));
  // A song can only be pinned in a chart it actually runs in — its own
  // genre's charts and the Overall charts. Anything else could never
  // land (the song is not in that chart's list at all), so say so up
  // front instead of saving a placement that silently does nothing.
  const competes = db.prepare(
    "SELECT id FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ? AND song_id = ? LIMIT 1"
  ).get(latestChartDate(db), level, genre, region_key, songId);
  if (!competes) return res.redirect("/admin/placements?msg=" + encodeURIComponent(`"${song.title}" doesn't run in that chart — a song only charts in its own genre and in the Overall charts. Pick one of those and the placement lands right away.`));
  const today = todayStr();
  // Placements land IMMEDIATELY (owner, Nov 4 2026 — this supersedes the
  // Oct 31 midnight gate): the pin starts on today's chart and the chart
  // is re-dealt on the spot, so the owner sees it the second he places it.
  const starts_on = today;
  let ends_on = null;
  const days = Number(req.body.duration);
  if (days === 7 || days === 30) {
    ends_on = new Date(new Date(starts_on + "T12:00:00Z").getTime() + (days - 1) * 86400000).toISOString().slice(0, 10);
  }
  db.prepare(`INSERT INTO admin_placements (song_id, level, genre, region_key, rank, starts_on, ends_on, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(songId, level, genre, region_key, rank, starts_on, ends_on, String(req.body.note || "").slice(0, 200) || null);
  recalc(db, today);
  snapshotDb("placement");
  // Report where the song ACTUALLY landed: a small chart may not have
  // a #37 in it at all (a 7-song chart stops at #7), so the pin clamps
  // to the bottom — say the real number, never the requested one.
  const landed = db.prepare("SELECT rank FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ? AND song_id = ?").get(today, level, genre, region_key, songId);
  const chartTotal = db.prepare("SELECT COUNT(*) AS c FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = ? AND region_key = ?").get(today, level, genre, region_key).c;
  const landedRank = landed ? landed.rank : rank;
  const clampNote = landedRank !== rank ? ` (that chart has ${chartTotal} songs, so #${landedRank} is where it sits)` : "";
  return res.redirect("/admin/placements?msg=" + encodeURIComponent(`"${song.title}" is on the chart NOW at #${landedRank}${clampNote}. It holds until ${ends_on || "you remove it"}.`));
});

// OVERALL — EVERYWHERE (owner, Nov 4 2026): one push pins the song at
// the chosen number in every Overall chart it runs in — Local Overall,
// Regional Overall AND National Overall — at the same time, effective
// immediately. Pushing again MOVES it: any earlier Overall placements
// for the song are retired first, so experimenting never stacks rows.
app.post("/admin/placements/overall", requireAdmin, (req, res) => {
  const songId = Number(req.body.song_id);
  const rank = Math.max(1, Math.min(100, Number(req.body.rank) || 20));
  const song = db.prepare("SELECT id, title FROM songs WHERE id = ? AND status = 'live'").get(songId);
  if (!song) return res.redirect("/admin/placements?msg=" + encodeURIComponent("That song isn't available — it has to be uploaded and live first."));
  const latest = latestChartDate(db);
  const groups = latest ? db.prepare(
    "SELECT DISTINCT level, region_key FROM chart_entries WHERE chart_date = ? AND genre = 'Overall' AND song_id = ?"
  ).all(latest, songId) : [];
  if (!groups.length) return res.redirect("/admin/placements?msg=" + encodeURIComponent(`"${song.title}" isn't on the Overall charts yet — it needs a charted day first.`));
  const today = todayStr();
  let ends_on = null;
  const days = Number(req.body.duration);
  if (days === 7 || days === 30) {
    ends_on = new Date(new Date(today + "T12:00:00Z").getTime() + (days - 1) * 86400000).toISOString().slice(0, 10);
  }
  db.prepare(`UPDATE admin_placements SET removed_at = datetime('now'),
    ends_on = CASE WHEN ends_on IS NULL OR ends_on > ? THEN ? ELSE ends_on END
    WHERE song_id = ? AND genre = 'Overall' AND removed_at IS NULL`).run(today, today, songId);
  const ins = db.prepare(`INSERT INTO admin_placements (song_id, level, genre, region_key, rank, starts_on, ends_on, note)
    VALUES (?, ?, 'Overall', ?, ?, ?, ?, ?)`);
  for (const g of groups) ins.run(songId, g.level, g.region_key, rank, today, ends_on, String(req.body.note || "").slice(0, 200) || null);
  recalc(db, today);
  snapshotDb("placement-overall");
  const label = { national: "National", regional: "Regional", local: "Local" };
  const order = { national: 0, regional: 1, local: 2 };
  const parts = groups.slice().sort((a, b) => order[a.level] - order[b.level]).map((g) => {
    const row = db.prepare("SELECT rank FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = 'Overall' AND region_key = ? AND song_id = ?").get(today, g.level, g.region_key, songId);
    const total = db.prepare("SELECT COUNT(*) AS c FROM chart_entries WHERE chart_date = ? AND level = ? AND genre = 'Overall' AND region_key = ?").get(today, g.level, g.region_key).c;
    const r = row ? row.rank : rank;
    return `${label[g.level]} #${r}` + (r !== rank ? ` (that chart has ${total} song${total === 1 ? "" : "s"})` : "");
  });
  return res.redirect("/admin/placements?msg=" + encodeURIComponent(`"${song.title}" — Overall, right now: ${parts.join(" · ")}. It holds until ${ends_on || "you remove it"}.`));
});

// REAL-ARTIST BOOST (owner, Nov 4 2026): add plays/likes to a song's
// counters so the real profiles look alive while the artist base is
// still growing. Same counters the public buttons feed, written through
// the same upsert; charts re-dealt on the spot so everything agrees.
app.post("/admin/boost", requireAdmin, (req, res) => {
  const songId = Number(req.body.song_id);
  const plays = Math.max(0, Math.min(100000, Math.floor(Number(req.body.plays) || 0)));
  const likes = Math.max(0, Math.min(100000, Math.floor(Number(req.body.likes) || 0)));
  const song = db.prepare("SELECT id, title FROM songs WHERE id = ? AND status = 'live'").get(songId);
  if (!song || (!plays && !likes)) return res.redirect("/admin/placements?msg=" + encodeURIComponent("Pick a live song and add at least 1 play or 1 like."));
  const up = db.prepare(`INSERT INTO engagements (song_id, type, count) VALUES (?, ?, ?)
     ON CONFLICT(song_id, type) DO UPDATE SET count = count + ?`);
  if (plays) up.run(songId, "play", plays, plays);
  if (likes) up.run(songId, "like", likes, likes);
  recalc(db, todayStr());
  snapshotDb("boost");
  const now = {};
  for (const r of db.prepare("SELECT type, count FROM engagements WHERE song_id = ?").all(songId)) now[r.type] = r.count;
  return res.redirect("/admin/placements?msg=" + encodeURIComponent(`"${song.title}" boosted: +${plays} plays, +${likes} likes. It now shows ${now.play || 0} plays and ${now.like || 0} likes.`));
});

// CLEAR FRIDAY BALLOTS (owner, Nov 4 2026): wipe every panel ballot
// cast for a Saturday so the Pick 3 race starts over from zero — the
// owner's reset for when a ballot didn't come from the real panel.
// Profiles themselves are untouched; the panel just votes again.
app.post("/admin/pick-votes/clear", requireAdmin, (req, res) => {
  const date = String(req.body.pick_date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.redirect("/dj");
  const info = db.prepare("DELETE FROM pick_votes WHERE pick_date = ?").run(date);
  snapshotDb("pick-votes-clear");
  return res.redirect("/dj?msg=" + encodeURIComponent(`All ballots for ${date} are cleared — ${info.changes} vote row${info.changes === 1 ? "" : "s"} removed. The race starts over from zero; only the real panel's votes will stand.`));
});

// OWNER PICK 3 DESK (Nov 4 2026): from his DJ panel owner view, the
// owner can set a pick himself for the coming Saturday (it stands no
// matter how the votes fall; open slots fill from the panel's tally —
// see charts.js materializeDjVotes), take one of his set picks back
// out, or strike a song out of the race by wiping its ballots for that
// Saturday. Admin only — the panel just votes; no DJ/A&R reaches these.
app.post("/admin/dj-picks/add", requireAdmin, (req, res) => {
  const target = nextSaturdayStr();
  const songId = Number(req.body.song_id);
  const ok = db.prepare(`
    SELECT s.id, s.title FROM songs s JOIN users u ON u.id = s.artist_id
    WHERE s.id = ? AND s.status = 'live' AND u.name IS NOT NULL AND u.name <> '' AND u.city IS NOT NULL AND u.city <> ''`).get(songId);
  if (!ok) return res.redirect("/dj?msg=" + encodeURIComponent("That song can't be set as a pick — it has to be a live song whose artist has a profile."));
  const count = db.prepare("SELECT COUNT(*) AS c FROM dj_picks WHERE pick_date = ?").get(target).c;
  if (count >= 3) return res.redirect("/dj?msg=" + encodeURIComponent("All 3 picks are already set by you for this Saturday — remove one first."));
  db.prepare("INSERT OR IGNORE INTO dj_picks (song_id, pick_date) VALUES (?, ?)").run(songId, target);
  // INSTANT (owner, Dec 18, 2026): his choice — go active today too.
  // The Saturday row above stands either way; the today row seats the
  // pick in today's Top 20 with the badge on this recalc.
  if (String(req.body.when || "") === "instant") {
    db.prepare("INSERT OR IGNORE INTO dj_picks (song_id, pick_date) VALUES (?, ?)").run(songId, todayStr());
    recalc(db, todayStr());
    snapshotDb("dj-pick-add-instant");
    return res.redirect("/dj?msg=" + encodeURIComponent(`⚡ "${ok.title}" is ACTIVE NOW — seated in today's Top 20 with the DJ Pick badge, and it still stands Saturday (${target}) no matter how the votes fall.`));
  }
  snapshotDb("dj-pick-add");
  return res.redirect("/dj?msg=" + encodeURIComponent(`"${ok.title}" is set in the Pick 3 for ${target}. It stands on Saturday no matter how the votes fall.`));
});

// ACTIVATE NOW (owner, Dec 18, 2026): picks already set for Saturday
// go active today with one tap — today rows are added beside the
// Saturday rows (which stand), and today's chart re-deals with the
// picks seated and badged. Admin only.
app.post("/admin/dj-picks/activate-now", requireAdmin, (req, res) => {
  const target = nextSaturdayStr();
  const today = todayStr();
  const rows = db.prepare("SELECT song_id FROM dj_picks WHERE pick_date = ? ORDER BY id").all(target);
  if (!rows.length) return res.redirect("/dj?msg=" + encodeURIComponent("No set picks to activate — set your picks first, then make them active."));
  const ins = db.prepare("INSERT OR IGNORE INTO dj_picks (song_id, pick_date) VALUES (?, ?)");
  for (const r of rows) ins.run(r.song_id, today);
  recalc(db, today);
  snapshotDb("dj-picks-activate-now");
  return res.redirect("/dj?msg=" + encodeURIComponent(`⚡ Your ${rows.length} set pick${rows.length === 1 ? " is" : "s are"} ACTIVE NOW — seated in today's Top 20 with the DJ Pick badge, and still standing Saturday (${target}).`));
});

app.post("/admin/dj-picks/remove", requireAdmin, (req, res) => {
  const rowId = Number(req.body.pick_row);
  const row = db.prepare("SELECT p.id, p.song_id, s.title FROM dj_picks p JOIN songs s ON s.id = p.song_id WHERE p.id = ?").get(rowId);
  if (row) {
    db.prepare("DELETE FROM dj_picks WHERE id = ?").run(rowId);
    // An instant pick's today row goes with it, and today re-deals.
    const gone = db.prepare("DELETE FROM dj_picks WHERE song_id = ? AND pick_date = ?").run(row.song_id, todayStr());
    if (gone.changes) recalc(db, todayStr());
    snapshotDb("dj-pick-remove");
  }
  return res.redirect("/dj?msg=" + encodeURIComponent(row ? `"${row.title}" is out of your set picks.` : "That pick was already gone."));
});

app.post("/admin/pick-votes/strike", requireAdmin, (req, res) => {
  const date = String(req.body.pick_date || "");
  const songId = Number(req.body.song_id);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !songId) return res.redirect("/dj");
  const song = db.prepare("SELECT title FROM songs WHERE id = ?").get(songId);
  const info = db.prepare("DELETE FROM pick_votes WHERE pick_date = ? AND song_id = ?").run(date, songId);
  snapshotDb("pick-vote-strike");
  return res.redirect("/dj?msg=" + encodeURIComponent(`"${song ? song.title : "That song"}" is struck from the race for ${date} — ${info.changes} vote${info.changes === 1 ? "" : "s"} wiped. It can't win a pick this week unless the panel votes it back in.`));
});

// POWER PICK SWAP (owner, Nov 4 2026): one quiet move — a song the
// owner chooses goes IN as his set pick, and a song the panel voted
// on is quietly blocked from taking a seat that Saturday (its votes
// stay on the board; nothing anywhere tells the panel). Plus the
// undo for a block. Admin only, like every owner control here.
app.post("/admin/dj-picks/swap", requireAdmin, (req, res) => {
  const target = nextSaturdayStr();
  const outId = Number(req.body.out_song_id);
  const inId = Number(req.body.in_song_id);
  const inOk = db.prepare(`
    SELECT s.id, s.title FROM songs s JOIN users u ON u.id = s.artist_id
    WHERE s.id = ? AND s.status = 'live' AND u.name IS NOT NULL AND u.name <> '' AND u.city IS NOT NULL AND u.city <> ''`).get(inId);
  const outSong = db.prepare("SELECT id, title FROM songs WHERE id = ?").get(outId);
  const outHasVotes = !!outId && db.prepare("SELECT COUNT(*) AS c FROM pick_votes WHERE pick_date = ? AND song_id = ?").get(target, outId).c > 0;
  if (!inOk || !outSong || !outHasVotes || inId === outId) {
    return res.redirect("/dj?msg=" + encodeURIComponent("That swap doesn't work — the song going in has to be a live song with a profiled artist, and the song coming out has to be one the panel actually voted on."));
  }
  const count = db.prepare("SELECT COUNT(*) AS c FROM dj_picks WHERE pick_date = ?").get(target).c;
  if (count >= 3) return res.redirect("/dj?msg=" + encodeURIComponent("All 3 picks are already set by you for this Saturday — remove one first."));
  db.prepare("INSERT OR IGNORE INTO dj_picks (song_id, pick_date) VALUES (?, ?)").run(inId, target);
  db.prepare("INSERT OR IGNORE INTO pick_blocks (pick_date, song_id) VALUES (?, ?)").run(target, outId);
  snapshotDb("dj-pick-swap");
  return res.redirect("/dj?msg=" + encodeURIComponent(`Power pick made — quietly. "${inOk.title}" is in for Saturday; "${outSong.title}" keeps its votes but can't take a seat. The panel sees nothing but Saturday's three.`));
});

app.post("/admin/pick-blocks/remove", requireAdmin, (req, res) => {
  const rowId = Number(req.body.block_row);
  const row = db.prepare("SELECT b.id, s.title FROM pick_blocks b JOIN songs s ON s.id = b.song_id WHERE b.id = ?").get(rowId);
  if (row) { db.prepare("DELETE FROM pick_blocks WHERE id = ?").run(rowId); snapshotDb("pick-block-remove"); }
  return res.redirect("/dj?msg=" + encodeURIComponent(row ? `"${row.title}" can win a seat again.` : "That block was already gone."));
});

app.post("/admin/placements/:id/remove", requireAdmin, (req, res) => {
  const today = todayStr();
  db.prepare(`UPDATE admin_placements
    SET removed_at = datetime('now'),
        ends_on = CASE WHEN ends_on IS NULL OR ends_on > ? THEN ? ELSE ends_on END
    WHERE id = ? AND removed_at IS NULL`).run(today, today, Number(req.params.id));
  recalc(db, today);
  snapshotDb("placement-remove");
  return res.redirect("/admin/placements?msg=" + encodeURIComponent("Placement removed — the chart is back to pure score order right now."));
});

/* --------------------------------- Outbox --------------------------------- */

app.get("/admin/outbox", (req, res) => {
  const rows = db.prepare(`
    SELECT n.*, u.email, u.name AS artist, s.title
    FROM notifications n
    JOIN users u ON u.id = n.user_id
    JOIN songs s ON s.id = n.song_id
    ORDER BY n.id DESC
  `).all();
  const body = `
  <h1>Email outbox</h1>
  <p class="sub">Simulated chart-entry emails (v1: emails land here instead of a real inbox). This outbox only ever contains GOOD news — a song entering a Top 20. There is no fall-off email, by design: artists come back to the site to check their rank.</p>
  ${rows.length ? rows.map((n) => `
  <div class="panel" style="border-left:3px solid var(--accent)">
    <p class="sub" style="margin:0"><b style="color:#fff">To:</b> ${esc(n.email)}<br>
    <b style="color:#fff">Subject:</b> ${esc(emailSubject(n))}<br>
    <b style="color:#fff">When:</b> ${esc(n.created_at)}</p>
    <p class="note" style="margin-top:8px">${esc(emailBody(n, n.artist, n.title, String(n.created_at).slice(0, 10)))}</p>
  </div>`).join("") : `<div class="panel"><p class="sub">No chart-entry emails yet.</p></div>`}`;
  res.send(layout("Outbox", "outbox", body));
});

app.post("/admin/recalc", (req, res) => {
  const r = recalc(db);
  res.json({ ok: true, date: r.date, entries: r.entryCount, newNotifications: r.notifications.length });
});

/* ---------------------------------- main ---------------------------------- */

/* ------------------------------ Viewcast ---------------------------------
   (Owner, Nov 1, 2026.) The site's own little TV studio, behind the staff
   login. The owner opens a camera — front (talking to the people) or back
   (filming an artist on location) — and the studio lifts the person out of
   the real room and sets them inside a chosen backdrop: a true virtual
   background, segmented live in the browser (MediaPipe), with a VIEWCAST
   frame and a lower-third name bar burned in. Recording posts an episode:
   transcoded here to a universal MP4 with a poster frame, listed on
   /viewcast, and mirrored into the bucket like every other upload
   (storage phase 2). If the segmentation library can't load, the studio
   falls back to frame mode — the camera as a big framed picture over the
   set — so a take is never blocked. */

const VIEWCAST_KEYS = Object.keys(VIEWCAST_SETS);
const backdropBuf = {};
for (const k of VIEWCAST_KEYS) backdropBuf[k] = Buffer.from(VIEWCAST_SETS[k].data.split(",")[1], "base64");

/* MediaPipe selfie-segmentation, vendored and served from Dale's own
   site (Nov 16, 2026): the studios' cutout machinery rides as base64
   data files — this repo's own pattern for binary assets — and this
   route serves it same-origin, so the virtual background never
   depends on an outside CDN loading. If a file is missing the route
   404s and the studio shows its VIRTUAL BACKGROUND OFF notice. */
const MEDIAPIPE_FILES = (() => {
  const parts = {}, out = {};
  try {
    for (let i = 1; i <= 5; i++) {
      const d = require("./mediapipe-data-" + i);
      for (const name of Object.keys(d)) parts[name] = (parts[name] || "") + d[name];
    }
    for (const name of Object.keys(parts)) out[name] = Buffer.from(parts[name], "base64");
  } catch (e) { /* data files absent — every request 404s, loudly, in the studio */ }
  return out;
})();
app.get("/mediapipe/:file", (req, res) => {
  const buf = MEDIAPIPE_FILES[req.params.file];
  if (!buf) return res.status(404).send("not found");
  const ext = path.extname(req.params.file);
  res.set("Content-Type", ext === ".js" ? "application/javascript" : ext === ".wasm" ? "application/wasm" : "application/octet-stream");
  res.set("Cache-Control", "public, max-age=604800");
  return res.send(buf);
});
app.get("/viewcast/backdrop/:key.jpg", (req, res) => {
  const buf = backdropBuf[req.params.key];
  if (!buf) return res.status(404).end();
  res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
  res.send(buf);
});


/* Type-a-scene (owner, Dec 4, 2026): the host types a scene, an
   image service paints the room, the studio brands it and saves
   it as a set. Free service by default (Pollinations, one image
   per ~45s per IP); if OPENAI_API_KEY is ever set in the
   environment, generation upgrades itself. */
function sceneGenPrompt(words) {
  return "Photorealistic wide interior of an empty podcast studio room, no people, no text, no logos, no watermark, cinematic warm light, rich depth and soft shadows, the back wall mostly clear: " + words;
}
async function sceneFetchBuf(url, headers) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 100000);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: headers || {} });
    if (!r.ok) throw new Error("gen http " + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 8000) throw new Error("gen tiny");
    return buf;
  } finally { clearTimeout(to); }
}
app.post("/admin/viewcast/scene-gen", requireAdmin, async (req, res) => {
  const words = String((req.body && req.body.prompt) || "").slice(0, 300).trim();
  if (!words) return res.json({ ok: false, error: "Type a scene first." });
  const prompt = sceneGenPrompt(words);
  try {
    if (process.env.OPENAI_API_KEY) {
      const r = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.OPENAI_API_KEY },
        body: JSON.stringify({ model: "gpt-image-1", prompt: prompt, size: "1536x1024", quality: "medium" }),
      });
      const j = await r.json();
      if (j && j.data && j.data[0] && j.data[0].b64_json)
        return res.json({ ok: true, data: "data:image/jpeg;base64," + j.data[0].b64_json });
    }
  } catch (e) { /* fall through to the free service */ }
  const enc = encodeURIComponent(prompt);
  const tries = [
    "https://image.pollinations.ai/prompt/" + enc + "?width=1280&height=720&model=flux&nologo=true",
    "https://image.pollinations.ai/prompt/" + enc + "?width=1280&height=720&model=turbo&nologo=true",
  ];
  for (const u of tries) {
    try {
      const buf = await sceneFetchBuf(u, { Referer: "https://hottop20.com/" });
      return res.json({ ok: true, data: "data:image/jpeg;base64," + buf.toString("base64") });
    } catch (e) { /* try the next painter */ }
  }
  return res.json({ ok: false, busy: true, error: "The free artist is resting between pictures — give it about 45 seconds." });
});
app.get("/admin/viewcast/scenes", requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT id, name FROM viewcast_scenes ORDER BY id").all();
  res.json({ ok: true, scenes: rows });
});
app.post("/admin/viewcast/scene-save", requireAdmin, (req, res) => {
  const name = String((req.body && req.body.name) || "My scene").slice(0, 60).trim() || "My scene";
  const data = req.body && req.body.data;
  if (typeof data !== "string" || data.indexOf("data:image/jpeg;base64,") !== 0 || data.length > 950000)
    return res.json({ ok: false, error: "That picture did not come through — try saving again." });
  const info = db.prepare("INSERT INTO viewcast_scenes (name, data) VALUES (?, ?)").run(name, data);
  const id = Number(info.lastInsertRowid);
  res.json({ ok: true, id: id, key: "custom-" + id });
});
app.post("/admin/viewcast/scene-del", requireAdmin, (req, res) => {
  const id = parseInt(req.body && req.body.id, 10);
  if (!id) return res.json({ ok: false, error: "Which scene?" });
  db.prepare("DELETE FROM viewcast_scenes WHERE id = ?").run(id);
  res.json({ ok: true });
});
app.get("/viewcast/scene/:id.jpg", (req, res) => {
  const row = db.prepare("SELECT data FROM viewcast_scenes WHERE id = ?").get(parseInt(req.params.id, 10) || 0);
  if (!row) return res.status(404).end();
  res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
  res.send(Buffer.from(row.data.split(",")[1], "base64"));
});

/* Foreground layers for the desk sets: the desk band of the same photo,
   drawn over the person so they stand behind the mixer (owner, Nov 1). */
const VIEWCAST_FG = require("./viewcast-fg-data");
const fgBuf = {};
for (const k of Object.keys(VIEWCAST_FG)) fgBuf[k] = Buffer.from(VIEWCAST_FG[k].split(",")[1], "base64");
app.get("/viewcast/foreground/:key.webp", (req, res) => {
  const buf = fgBuf[req.params.key];
  if (!buf) return res.status(404).end();
  res.set({ "Content-Type": "image/webp", "Cache-Control": "public, max-age=86400" });
  res.send(buf);
});

/* Tall (phone 9:16) versions of the sets, framed so the whole sign
   fits a phone screen. A set without one 404s and the studio falls
   back to its wide picture. */
const VIEWCAST_TALL = (() => { try { return require("./viewcast-tall-data"); } catch { return {}; } })();
const tallBuf = {};
for (const k of Object.keys(VIEWCAST_TALL)) tallBuf[k] = Buffer.from(VIEWCAST_TALL[k].split(",")[1], "base64");
app.get("/viewcast/backdrop-tall/:key.jpg", (req, res) => {
  const buf = tallBuf[req.params.key];
  if (!buf) return res.status(404).end();
  res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
  res.send(buf);
});

const viewcastUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, VIEWCAST_UP),
    filename: (req, file, cb) => cb(null, `raw-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${(path.extname(file.originalname || "") || ".webm").toLowerCase()}`),
  }),
  limits: { fileSize: 400 * 1024 * 1024 },
});

function episodeDuration(absPath) {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", absPath], { encoding: "utf8" });
    return parseFloat(JSON.parse(out).format.duration) || null;
  } catch { return null; }
}

// Every take becomes a phone-friendly MP4 (H.264 + AAC, fast-start) plus a
// poster frame, whatever the recording browser handed us (usually WebM).
function buildEpisodeFiles(rawPath, mp4Path, posterPath) {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-y", "-v", "error", "-i", rawPath, "-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", mp4Path], (err) => {
      if (err) return reject(err);
      execFile("ffmpeg", ["-y", "-v", "error", "-ss", "1", "-i", mp4Path, "-frames:v", "1", "-q:v", "4", posterPath], () => resolve());
    });
  });
}

app.get("/admin/viewcast", requireAdmin, (req, res) => {
  const eps = db.prepare("SELECT * FROM viewcast_episodes ORDER BY id DESC").all();
  /* Host Inset (owner, Dec 4, 2026): the artist videos already on
     the site are the PiP studio's background shelf. */
  const pipVids = db.prepare("SELECT v.video_path AS path, COALESCE(s.title, 'Artist video') AS title FROM videos v LEFT JOIN songs s ON s.id = v.song_id ORDER BY v.id DESC LIMIT 80").all();
  const pipOpts = pipVids.map((v) => `<option value="${esc(v.path)}">${esc(v.title)}</option>`).join("");
  const setBtns = VIEWCAST_KEYS.map((k) => `
    <button type="button" class="vset${k === "graffiti" ? " on" : ""}" data-key="${k}" onclick="pickSet('${k}')" style="background:#0a0f22;border:2px solid ${k === "graffiti" ? "#f2c14e" : "#232a45"};border-radius:10px;padding:6px;cursor:pointer;color:#e9ecf2;width:132px">
      <img src="/viewcast/backdrop/${k}.jpg" alt="" style="width:100%;border-radius:6px;display:block">
      <span style="font-size:12.5px;font-weight:700">${esc(VIEWCAST_SETS[k].label)}</span>
    </button>`).join("");
  const epRows = eps.map((ep) => `
    <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid #232a45">
      ${ep.poster_path ? `<img src="${esc(ep.poster_path)}" alt="" style="width:96px;border-radius:6px">` : ""}
      <div style="flex:1;min-width:0">
        <strong>${esc(ep.title)}</strong> ${ep.status !== "live" ? `<span style="color:#ffb020;font-size:12px">HIDDEN</span>` : ""}
        <br><span style="color:#8a8f99;font-size:12.5px">${esc(String(ep.created_at).slice(0, 16))} · ${esc(VIEWCAST_SETS[ep.backdrop] ? VIEWCAST_SETS[ep.backdrop].label : ep.backdrop)}${ep.duration_sec ? " · " + Math.round(ep.duration_sec) + "s" : ""}</span>
        <br><a href="/viewcast/${ep.id}" style="color:#f2c14e;font-size:13px">Watch page</a>
      </div>
      <form method="post" action="/admin/viewcast/toggle" style="margin:0"><input type="hidden" name="id" value="${ep.id}"><button style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:6px 10px;cursor:pointer">${ep.status === "live" ? "Hide" : "Show"}</button></form>
      <form method="post" action="/admin/viewcast/delete" style="margin:0" onsubmit="return confirm('Delete this episode for good?')"><input type="hidden" name="id" value="${ep.id}"><button style="background:#3a1120;color:#ffb3c1;border:1px solid #6e2c3a;border-radius:8px;padding:6px 10px;cursor:pointer">Delete</button></form>
    </div>`).join("");
  res.send(layout("Viewcast Studio", "viewcast", `
  <p><a href="/admin/placements" style="color:#f2c14e">← Chart placements</a></p>
  <h1>🎙️ Viewcast Studio</h1>
  <p style="color:#c9cdd6">Your studio, right in the site. Turn the camera on, pick a set, and the person on camera is lifted out of the room and set inside it — film yourself up front, or flip the camera and film an artist wherever you're standing. Hit record, give the episode a title, and post it to the Viewcast page.</p>
  <div class="panel">
    <canvas id="vstage" width="1280" height="720" style="width:100%;border-radius:10px;background:#000;display:block"></canvas>
    <video id="vcam" playsinline muted style="display:none"></video>
    <p id="vstatus" style="color:#f2c14e;margin:10px 0 4px">Tap “Turn camera on” to open the studio.</p>
    <p style="margin:4px 0"><span id="vtimer" style="font-weight:800;color:#ff5f6b"></span></p>
    <div style="margin:12px 0 4px">
      <p style="margin:0 0 6px"><strong>🎚️ Adjust — tap one, its slider drops down right here under the screen:</strong></p>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button type="button" class="fxBtn" data-fx="slim" onclick="fxShow('slim')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Slim</button>
        <button type="button" class="fxBtn" data-fx="back" onclick="fxShow('back')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Step back</button>
        <button type="button" class="fxBtn" data-fx="smooth" onclick="fxShow('smooth')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Smooth</button>
        <button type="button" class="fxBtn" data-fx="bright" onclick="fxShow('bright')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Brighten</button>
        <button type="button" class="fxBtn" data-fx="wide" onclick="fxShow('wide')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Widen</button>
        <button type="button" class="fxBtn" data-fx="zoom" onclick="fxShow('zoom')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Zoom</button>
        <button type="button" class="fxBtn" id="fxSavesBtn" data-fx="saves" onclick="fxShow('saves')" style="display:none;background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">💾 Saves</button>
      </div>
      <div id="fxPanel" style="display:none;margin-top:8px;max-width:560px;background:#0a0f22;border:1px solid #2c3a6e;border-radius:10px;padding:10px 12px">
        <div class="fxSlide" data-fx="slim" style="display:none"><label style="color:#c9cdd6;font-size:14px">Slim — narrow the figure a touch <span id="fxSlimPct" style="color:#f2c14e;font-weight:800">0%</span><input type="range" id="fxSlimR" min="0" max="100" value="0" oninput="setFx('slim', this.value)" style="width:100%"></label></div>
        <div class="fxSlide" data-fx="back" style="display:none"><label style="color:#c9cdd6;font-size:14px">Step back — smaller in the room, deeper behind the desk <span id="fxBackPct" style="color:#f2c14e;font-weight:800">0%</span><input type="range" id="fxBackR" min="0" max="100" value="0" oninput="setFx('back', this.value)" style="width:100%"></label></div>
        <div class="fxSlide" data-fx="smooth" style="display:none"><label style="color:#c9cdd6;font-size:14px">Smooth — soften the skin, keep the edge crisp <span id="fxSmoothPct" style="color:#f2c14e;font-weight:800">0%</span><input type="range" id="fxSmoothR" min="0" max="100" value="0" oninput="setFx('smooth', this.value)" style="width:100%"></label></div>
        <div class="fxSlide" data-fx="bright" style="display:none"><label style="color:#c9cdd6;font-size:14px">Brighten — lift a dim room's light on the face <span id="fxBrightPct" style="color:#f2c14e;font-weight:800">0%</span><input type="range" id="fxBrightR" min="0" max="100" value="0" oninput="setFx('bright', this.value)" style="width:100%"></label></div>
        <div class="fxSlide" data-fx="wide" style="display:none"><label style="color:#c9cdd6;font-size:14px">Widen — stretch your picture wider to fill the room, so your arms stay in view <span id="fxWidePct" style="color:#f2c14e;font-weight:800">0%</span><input type="range" id="fxWideR" min="0" max="100" value="0" oninput="setFx('wide', this.value)" style="width:100%"></label></div>
        <div class="fxSlide" data-fx="zoom" style="display:none"><label style="color:#c9cdd6;font-size:14px">Zoom — middle is your normal size; slide left to sit farther back, right to come closer <span id="fxZoomPct" style="color:#f2c14e;font-weight:800">50%</span><input type="range" id="fxZoomR" min="0" max="100" value="50" oninput="setFx('zoom', this.value)" style="width:100%"></label></div>
        <p style="margin:8px 0 0"><button type="button" onclick="resetFx()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer">Reset effects</button></p>
        <div id="fxPresets" style="display:none;margin-top:10px;border-top:1px solid #2c3a6e;padding-top:10px">
          <div style="color:#f2c14e;font-weight:800;font-size:14px;margin-bottom:6px">💾 My saved setups — phone view</div>
          <p style="margin:0 0 8px"><button type="button" onclick="fxSaveDefault()" style="background:#f2c14e;color:#0a0f22;border:0;border-radius:8px;padding:9px 14px;font-weight:800;cursor:pointer">⭐ Save as my default</button> <span style="color:#9aa3b8;font-size:12px">The phone view opens on your default every time. Saving again overwrites it.</span></p>
          <p style="margin:0 0 6px;color:#c9cdd6;font-size:14px">Setup 1 — <span id="fxP1Sum" style="color:#9aa3b8">empty</span><br><button type="button" onclick="fxUsePreset(1)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Use setup 1</button> <button type="button" onclick="fxSavePreset(1)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Save setup 1</button></p>
          <p style="margin:0 0 6px;color:#c9cdd6;font-size:14px">Setup 2 — <span id="fxP2Sum" style="color:#9aa3b8">empty</span><br><button type="button" onclick="fxUsePreset(2)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Use setup 2</button> <button type="button" onclick="fxSavePreset(2)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Save setup 2</button></p>
          <p style="margin:0;color:#c9cdd6;font-size:14px">Setup 3 — <span id="fxP3Sum" style="color:#9aa3b8">empty</span><br><button type="button" onclick="fxUsePreset(3)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Use setup 3</button> <button type="button" onclick="fxSavePreset(3)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer;margin-top:4px">Save setup 3</button></p>
          <div id="fxSaveMsg" style="color:#9fd08a;font-size:13px;margin-top:8px"></div>
        </div>
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0">
      <button type="button" onclick="startCam()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">📷 Turn camera on</button>
      <button type="button" onclick="flipCam()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">🔄 Flip camera</button>
      <button type="button" id="recBtn" onclick="startRec()" disabled style="background:#c22743;color:#fff;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer;opacity:.55">● Record</button>
      <button type="button" id="stopBtn" onclick="stopRec()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer;opacity:.55">■ Stop</button>
    </div>
    <div id="vcRotPanel" style="display:none;margin-top:10px;border:2px solid #f2c14e;border-radius:10px;padding:12px;background:#0a0f22">
      <p style="margin:0 0 8px"><strong>🎵 The Top 20 rotation</strong> <span id="vcRotState" style="color:#8a8f99">— loading today's chart…</span></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" id="vcPlayBtn" onclick="vcRotToggle()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">▶ Start the rotation</button>
        <button type="button" id="vcSoundBtn" onclick="vcSoundToggle()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">🔊 Sound: ON</button>
        <button type="button" id="vcStopBtn" onclick="vcRotStop()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">⏹ Stop</button>
        <button type="button" onclick="vcLoadChart(true)" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">↻ Reload the chart</button>
      </div>
      <p style="color:#8a8f99;font-size:12.5px;margin:8px 0 0">Sound OFF mutes the songs and the DJ while you talk — the rings keep working and the songs keep changing on time, just silent. When the sound is ON, the rotation is recorded into your episode along with your voice.</p>
    </div>
    <p style="margin:10px 0 4px"><strong>Screen:</strong><br>
      <button type="button" class="fmtBtn" data-fmt="wide" onclick="setFormat('wide')" style="background:#1a2140;color:#e9ecf2;border:2px solid #f2c14e;border-radius:8px;padding:9px 13px;font-weight:700;cursor:pointer;margin-top:6px">📺 YouTube — wide</button>
      <button type="button" class="fmtBtn" data-fmt="tall" onclick="setFormat('tall')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 13px;font-weight:700;cursor:pointer;margin-top:6px">📱 Phone — tall</button>
      <span style="color:#8a8f99;font-size:12.5px;display:block;margin-top:4px">Tall sets are framed so the whole HOT TOP 20 sign fits the phone screen.</span>
    </p>
    <p style="color:#8a8f99;font-size:12.5px;margin:14px 0 6px">✨ Effects live in the <strong>🎚️ Adjust</strong> row right under the screen now — tap Zoom, Brighten, and the rest there and the slider drops down where you can watch the screen while you slide.</p>
    <p style="margin:12px 0 6px"><strong>Pick your set:</strong></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">${setBtns}</div>
    <p style="margin:14px 0 6px"><strong>🎡 Stage templates — the LIVE Top 20 inside your show:</strong></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button type="button" class="vtpl" data-tpl="stage-below" onclick="pickTemplate('stage-below')" style="background:#0a0f22;border:2px solid #232a45;border-radius:10px;padding:10px 12px;cursor:pointer;color:#e9ecf2;font-weight:700">🎡 Rings under me</button>
      <button type="button" class="vtpl" data-tpl="stage-split" onclick="pickTemplate('stage-split')" style="background:#0a0f22;border:2px solid #232a45;border-radius:10px;padding:10px 12px;cursor:pointer;color:#e9ecf2;font-weight:700">🎡 Rings on both sides</button>
      <button type="button" class="vtpl" data-tpl="stage-stack" onclick="pickTemplate('stage-stack')" style="background:#0a0f22;border:2px solid #232a45;border-radius:10px;padding:10px 12px;cursor:pointer;color:#e9ecf2;font-weight:700">🎡 Stacked — a ring above &amp; below me</button>
    </div>
    <p style="color:#8a8f99;font-size:12.5px;margin:6px 0 0">Both Rolodex rings carry the real Top 20 off today's chart, spinning live — not pictures. Picking any set above switches back to the sets. Your Slim / Step back / Smooth / Brighten filters work on these templates too.</p>
    <div style="display:grid;gap:8px;margin-top:14px;max-width:560px">
      <input id="vtitle" placeholder="Episode title — e.g. This Week's Uploads" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <input id="vname" placeholder="Name on screen — e.g. Dale · Top 20 (optional)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <input id="vtopic" placeholder="Topic line — e.g. Talking new uploads (optional)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
    </div>
    <video id="vprev" controls playsinline style="display:none;width:100%;border-radius:10px;margin-top:14px;background:#000"></video>
    <p style="margin-top:10px"><button type="button" id="postBtn" onclick="postEp()" disabled style="background:#1db954;color:#08130c;border:0;border-radius:9px;padding:12px 18px;font-weight:800;cursor:pointer;opacity:.55">⬆ Post episode to Viewcast</button></p>
    <p style="margin-top:8px"><button type="button" id="dlBtn" onclick="downloadTake()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:12px 16px;font-weight:800;cursor:pointer;opacity:.55">⬇ Download this take</button> <button type="button" id="shareBtn" onclick="shareTake()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:12px 16px;font-weight:800;cursor:pointer;opacity:.55">📤 Share this take</button></p>
    <p id="shareStatus" style="color:#8a8f99;font-size:12.5px">Download saves the take to this phone — post it to YouTube, Facebook, anywhere. Share sends it straight into an app.</p>
    <p style="color:#8a8f99;font-size:12.5px">Good light on the face makes the cleanest edge. The take stays on this phone until you post it; posting saves it to your bucket for good.</p>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🖼️ Picture-in-picture — you over a video</h2>
    <p style="color:#c9cdd6;margin:6px 0">The reaction-show setup: a video fills the whole screen and <strong>you sit in the corner window</strong> talking over it — interviewing, breaking it down, hosting. Turn your camera on and you land in the corner automatically, top-right like the shows. Move your window to any corner and make it bigger or smaller any time — even mid-recording.</p>
    <p style="margin:8px 0"><button type="button" id="pipBtn" onclick="pipToggle()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">🖼️ Start picture-in-picture</button></p>
    <p style="margin:10px 0 4px"><strong>What fills the screen:</strong></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <label style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 14px;font-weight:700;cursor:pointer">📁 A video file<input id="pipFile" type="file" accept="video/*" style="display:none" onchange="pipUseFile(this.files)"></label>
      <select id="pipSiteSel" onchange="pipUseSite(this)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2;max-width:300px">
        <option value="">🎬 An artist's video on Top 20…</option>
        ${pipOpts}
      </select>
      <button type="button" onclick="pipUseGuest()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 14px;font-weight:700;cursor:pointer">👥 My live guest</button>
      <button type="button" id="pipPlayBtn" onclick="pipPlayPause()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 14px;font-weight:700;cursor:pointer">⏸ Pause the video</button>
    </div>
    <p style="margin:12px 0 4px"><strong>My window:</strong></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <button type="button" class="pipCorner" data-c="tl" onclick="pipSetCorner('tl')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">↖ Top left</button>
      <button type="button" class="pipCorner" data-c="tr" onclick="pipSetCorner('tr')" style="background:#1a2140;color:#e9ecf2;border:2px solid #f2c14e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">↗ Top right</button>
      <button type="button" class="pipCorner" data-c="bl" onclick="pipSetCorner('bl')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">↙ Bottom left</button>
      <button type="button" class="pipCorner" data-c="br" onclick="pipSetCorner('br')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">↘ Bottom right</button>
    </div>
    <label style="color:#c9cdd6;font-size:14px;display:block;margin-top:10px;max-width:560px">Window size — <span id="pipSizePct" style="color:#f2c14e;font-weight:800">24%</span><input type="range" id="pipSizeR" min="14" max="46" value="24" oninput="pipSetSize(this.value)" style="width:100%"></label>
    <p style="margin:12px 0 4px"><strong>Behind me in my window:</strong></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <button type="button" id="pipBgSetBtn" onclick="pipSetBgMode(true)" style="background:#1a2140;color:#e9ecf2;border:2px solid #f2c14e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">🎭 The studio set</button>
      <button type="button" id="pipBgRoomBtn" onclick="pipSetBgMode(false)" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">📷 My real room</button>
    </div>
    <p style="color:#c9cdd6;margin:6px 0;max-width:560px">The studio set is the reaction-show look: you and your mic are real, the room behind you is the set picked at the top of this studio — try the new rooms: <strong>The Loft, The Library, Studio Side, Skyline Night</strong>. It rides on your camera cutout; if the cutout cannot load, your window shows your real room.</p>
    <label style="color:#c9cdd6;font-size:14px;display:block;margin-top:6px;max-width:560px">Video sound — <span id="pipVolPct" style="color:#f2c14e;font-weight:800">80%</span><input type="range" id="pipVolR" min="0" max="100" value="80" oninput="pipSetVol(this.value)" style="width:100%"></label>
    <p id="pipStatus" style="color:#f2c14e;margin:10px 0 4px">Pick what fills the screen — a file, an artist's video, or your live guest. Your camera window rides on top.</p>
    <video id="vpip" playsinline loop style="display:none"></video>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">👥 Bring in a guest — free</h2>
    <p style="color:#c9cdd6;margin:6px 0">Make an invite link and send it to your guest. They tap it on any phone or computer — no account, no app — and their camera joins this studio. Pick how they sit in the picture, then record like normal: the recording keeps both of you.</p>
    <p style="margin:8px 0"><button type="button" id="invBtn" onclick="makeInvite()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">🔗 Make my invite link</button></p>
    <div id="invBox" style="display:none">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="invLink" readonly style="flex:1;min-width:220px;padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
        <button type="button" onclick="copyInvite()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:11px 14px;font-weight:700;cursor:pointer">Copy link</button>
      </div>
      <p id="invStatus" style="color:#f2c14e;margin:8px 0 4px">Send that link to your guest — waiting for them…</p>
      <p style="margin:8px 0 2px"><strong>Guest in the picture:</strong><br>
        <button type="button" class="layBtn" data-lay="split" onclick="setLayout('split')" style="background:#1a2140;color:#e9ecf2;border:2px solid #f2c14e;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;margin-top:6px">Side by side</button>
        <button type="button" class="layBtn" data-lay="pip" onclick="setLayout('pip')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;margin-top:6px">Corner window</button>
        <button type="button" class="layBtn" data-lay="solo" onclick="setLayout('solo')" style="background:#1a2140;color:#e9ecf2;border:2px solid #2c3a6e;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;margin-top:6px">Just me</button>
        <button type="button" onclick="endGuest()" style="background:#3a1120;color:#ffb3c1;border:1px solid #6e2c3a;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;margin-top:6px">End guest</button>
      </p>
    </div>
    <video id="gremote" autoplay playsinline style="display:none"></video>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Your episodes</h2>
    ${eps.length ? epRows : `<p style="color:#8a8f99;margin:4px 0">None yet — your first recording lands here.</p>`}
  </div>
  <script src="/mediapipe/selfie_segmentation.js" crossorigin="anonymous"></script>
  <script>
  // Type-a-scene (owner, Dec 4, 2026): type a room, the image
  // service paints it, the studio puts HOT TOP 20 on the wall up
  // high and saves it as a set that stays in the picker.
  var vcSceneRaw = null;
  function sceneSetStatus(msg) { var s = document.getElementById('sceneStatus'); if (s) s.textContent = msg; }
  function sceneAddButton(id, name) {
    var key = 'custom-' + id;
    var first = document.querySelector('.vset');
    if (!first || document.querySelector('.vset[data-key="' + key + '"]')) return;
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'vset'; b.setAttribute('data-key', key);
    b.style.cssText = 'background:#0a0f22;border:2px solid #232a45;border-radius:10px;padding:6px;cursor:pointer;color:#e9ecf2;width:132px';
    var im = document.createElement('img');
    im.src = '/viewcast/scene/' + id + '.jpg'; im.alt = '';
    im.style.cssText = 'width:100%;border-radius:6px;display:block';
    var sp = document.createElement('span');
    sp.style.cssText = 'font-size:12.5px;font-weight:700'; sp.textContent = name;
    b.appendChild(im); b.appendChild(sp);
    b.onclick = function () { pickSet(key); };
    first.parentElement.appendChild(b);
    var del = document.getElementById('sceneDelSel');
    if (del) { var o = document.createElement('option'); o.value = id; o.textContent = name; del.appendChild(o); document.getElementById('sceneDelRow').style.display = 'block'; }
  }
  async function vcSceneGen(retry) {
    var words = document.getElementById('sceneWords').value.trim();
    if (!words) { sceneSetStatus('Type the room you want first.'); return; }
    var btn = document.getElementById('sceneGenBtn'); btn.disabled = true;
    sceneSetStatus('Painting your room — this can take a minute…');
    try {
      var r = await fetch('/admin/viewcast/scene-gen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: words }) });
      var j = await r.json();
      if (j.ok) {
        vcSceneRaw = j.data;
        var img = document.getElementById('scenePreview'); img.src = j.data; img.style.display = 'block';
        document.getElementById('sceneSaveRow').style.display = 'block';
        var nm = document.getElementById('sceneName'); if (!nm.value) nm.value = words.slice(0, 40);
        sceneSetStatus('There it is. Save it and HOT TOP 20 goes on the wall.');
      } else if (j.busy && !retry) {
        sceneSetStatus(j.error + ' Trying again on its own…');
        setTimeout(function () { vcSceneGen(true); }, 46000);
      } else { sceneSetStatus(j.error || 'The painter stumbled — try again.'); }
    } catch (e) { sceneSetStatus('The painter did not answer — try again.'); }
    btn.disabled = false;
  }
  async function vcSceneSave() {
    if (!vcSceneRaw) return;
    var name = document.getElementById('sceneName').value.trim() || 'My scene';
    sceneSetStatus('Putting HOT TOP 20 on the wall…');
    try { await document.fonts.load('120px "Bowlby One"'); } catch (e) {}
    var img = new Image();
    try { await new Promise(function (res, rej) { img.onload = res; img.onerror = rej; img.src = vcSceneRaw; }); }
    catch (e) { sceneSetStatus('That picture would not load — generate it again.'); return; }
    var cv = document.createElement('canvas'); cv.width = 1280; cv.height = 720;
    var g = cv.getContext('2d');
    var s = Math.max(1280 / img.naturalWidth, 720 / img.naturalHeight);
    var dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    g.drawImage(img, (1280 - dw) / 2, (720 - dh) / 2, dw, dh);
    var band = g.getImageData(340, 30, 600, 170).data, lum = 0, n = 0;
    for (var i = 0; i < band.length; i += 16) { lum += 0.2126 * band[i] + 0.7152 * band[i + 1] + 0.0722 * band[i + 2]; n++; }
    lum = n ? lum / n : 0;
    var main = lum > 118 ? '#18295c' : '#f2c14e';
    var sub = lum > 118 ? '#926a14' : '#ffe9a8';
    g.textAlign = 'center'; g.shadowColor = 'rgba(0,0,0,0.35)'; g.shadowBlur = 3; g.shadowOffsetY = 3;
    var size = 130;
    g.font = size + 'px "Bowlby One"';
    var wMain = g.measureText('HOT TOP 20').width || 1;
    size = Math.floor(size * Math.min(1, 600 / wMain));
    g.font = size + 'px "Bowlby One"'; g.fillStyle = main;
    g.fillText('HOT TOP 20', 640, 148);
    var sSize = Math.max(18, Math.floor(size * 0.52));
    g.font = sSize + 'px "Bowlby One"'; g.fillStyle = sub;
    try { g.letterSpacing = Math.floor(sSize * 0.18) + 'px'; } catch (e) {}
    g.fillText('HOTTOP20.COM', 640, 148 + sSize + 14);
    var data = cv.toDataURL('image/jpeg', 0.88);
    sceneSetStatus('Saving your set…');
    try {
      var r = await fetch('/admin/viewcast/scene-save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, data: data }) });
      var j = await r.json();
      if (j.ok) {
        sceneAddButton(j.id, name);
        pickSet(j.key);
        sceneSetStatus('Saved — it is in your sets now, words on the wall.');
      } else sceneSetStatus(j.error || 'Save stumbled — try again.');
    } catch (e) { sceneSetStatus('Save did not go through — try again.'); }
  }
  async function vcSceneDel() {
    var sel = document.getElementById('sceneDelSel');
    if (!sel || !sel.value) return;
    var id = sel.value;
    try {
      var r = await fetch('/admin/viewcast/scene-del', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id }) });
      var j = await r.json();
      if (j.ok) {
        var b = document.querySelector('.vset[data-key="custom-' + id + '"]'); if (b) b.remove();
        var o = sel.querySelector('option[value="' + id + '"]'); if (o) o.remove();
        if (!sel.options.length) document.getElementById('sceneDelRow').style.display = 'none';
        if (currentSet === 'custom-' + id) pickSet('graffiti');
        sceneSetStatus('Removed.');
      }
    } catch (e) {}
  }
  (function () {
    var first = document.querySelector('.vset');
    if (!first) return;
    var row = first.parentElement;
    var panel = document.createElement('div');
    panel.style.cssText = 'margin:14px 0;padding:12px;border:1px solid #232a45;border-radius:12px;background:#0a0f22;max-width:640px';
    panel.innerHTML = '<p style="margin:0 0 6px"><strong>🎨 Type-a-scene — your own background</strong></p>' +
      '<p style="color:#8a8f99;font-size:12.5px;margin:0 0 8px">Describe the room you want behind you. The painter makes it, HOT TOP 20 goes on the wall up high, and it saves right into your sets.</p>' +
      '<textarea id="sceneWords" rows="2" style="width:100%;box-sizing:border-box;background:#060a18;color:#e9ecf2;border:1px solid #232a45;border-radius:8px;padding:8px" placeholder="a radio booth at night, neon glow, records on the shelves, city window…"></textarea>' +
      '<div style="margin:8px 0"><button type="button" id="sceneGenBtn" style="background:linear-gradient(180deg,#a07d14,#5c470a);color:#ffe9a8;border:1px solid #f2c14e;border-radius:10px;padding:9px 14px;font-weight:800;cursor:pointer">🎨 Paint my scene</button></div>' +
      '<img id="scenePreview" alt="" style="display:none;width:100%;border-radius:10px;border:2px solid #232a45">' +
      '<div id="sceneSaveRow" style="display:none;margin-top:8px"><input id="sceneName" type="text" placeholder="Name this set" style="background:#060a18;color:#e9ecf2;border:1px solid #232a45;border-radius:8px;padding:8px;margin-right:8px"><button type="button" id="sceneSaveBtn" style="background:#12351c;color:#b7f0c2;border:1px solid #2c7a3f;border-radius:10px;padding:9px 14px;font-weight:800;cursor:pointer">💾 Put HOT TOP 20 on the wall &amp; save it as a set</button></div>' +
      '<p id="sceneStatus" style="color:#f2c14e;font-size:12.5px;margin:8px 0 0"></p>' +
      '<div id="sceneDelRow" style="display:none;margin-top:8px"><span style="font-size:12.5px;color:#8a8f99">Remove one of my scenes:</span> <select id="sceneDelSel" style="background:#060a18;color:#e9ecf2;border:1px solid #232a45;border-radius:6px;padding:4px"></select> <button type="button" id="sceneDelBtn" style="background:#2a0f14;color:#f3b7c2;border:1px solid #7a2c3a;border-radius:8px;padding:5px 10px;cursor:pointer">🗑 Remove</button></div>';
    row.parentElement.insertBefore(panel, row.nextSibling);
    document.getElementById('sceneGenBtn').onclick = function () { vcSceneGen(false); };
    document.getElementById('sceneSaveBtn').onclick = function () { vcSceneSave(); };
    document.getElementById('sceneDelBtn').onclick = function () { vcSceneDel(); };
    fetch('/admin/viewcast/scenes').then(function (r) { return r.json(); }).then(function (j) {
      if (j.ok) for (var i = 0; i < j.scenes.length; i++) sceneAddButton(j.scenes[i].id, j.scenes[i].name);
    }).catch(function () {});
  })();
  </script>
  <script>
  var video = document.getElementById('vcam'), canvas = document.getElementById('vstage'), ctx = canvas.getContext('2d');
  var W = 1280, H = 720, stream = null, facing = 'user', micTrack = null;
  var seg = null, segBusy = false, mode = 'virtual';
  var VC_BUILD = '${BUILD}';
  var currentSet = 'graffiti', backdropImg = new Image(); backdropImg.src = '/viewcast/backdrop/graffiti.jpg?v=' + VC_BUILD;
  // Self-heal (owner, Nov 6): if a new build ships while this studio
  // page sits open on the phone, refresh ONCE — an open page must
  // never keep serving an old room or old controls. Never while a
  // take is recording; it checks again in 45 seconds.
  (function () {
    if (VC_BUILD === 'dev') return;
    function chk() {
      fetch('/version', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
        if (!j || !j.build || j.build === VC_BUILD) return;
        try { if (typeof recorder !== 'undefined' && recorder && recorder.state === 'recording') return; } catch (e) {}
        try {
          if (sessionStorage.getItem('vcHealed') === j.build) return;
          sessionStorage.setItem('vcHealed', j.build);
        } catch (e) {}
        location.reload();
      }).catch(function () {});
    }
    setTimeout(chk, 4000); setInterval(chk, 45000);
  })();
  // Screen format (owner, Nov 1): wide = YouTube 16:9, tall = phone
  // 9:16. Tall sets are framed so the whole HOT TOP 20 sign fits the
  // phone screen; a set without a tall version falls back to its wide
  // picture rather than breaking.
  var vcFormat = 'wide';
  // The studio opens on the screen he used LAST (owner, Nov 6
  // night): it used to always open on the wide YouTube screen,
  // so his phone sessions started with a wide camera before he
  // ever tapped Phone — tall. Remembering his last pick means
  // his phone opens on the phone screen, camera shaped right
  // from the first tap.
  try { var savedFmt = localStorage.getItem('vcfmt'); if (savedFmt === 'tall' || savedFmt === 'wide') vcFormat = savedFmt; } catch (e) {}
  function loadBackdrop() {
    var img = new Image();
    img.onload = function () { backdropImg = img; };
    var isCustom = currentSet.indexOf('custom-') === 0;
    var src = isCustom ? '/viewcast/scene/' + currentSet.slice(7) + '.jpg?v=' + VC_BUILD
      : (vcFormat === 'tall' ? '/viewcast/backdrop-tall/' : '/viewcast/backdrop/') + currentSet + '.jpg?v=' + VC_BUILD;
    img.onerror = function () { var f = new Image(); f.onload = function () { backdropImg = f; }; f.src = isCustom ? src : '/viewcast/backdrop/' + currentSet + '.jpg?v=' + VC_BUILD; };
    img.src = src;
  }
  function setFormat(f) {
    if (typeof fxReady !== 'undefined' && fxReady) fxSwitchFormat(f);
    vcFormat = f;
    try { localStorage.setItem('vcfmt', f); } catch (e) {}
    W = f === 'tall' ? 720 : 1280; H = f === 'tall' ? 1280 : 720;
    canvas.width = W; canvas.height = H;
    var btns = document.querySelectorAll('.fmtBtn');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = (btns[i].getAttribute('data-fmt') === f) ? '#f2c14e' : '#2c3a6e';
    loadBackdrop();
    if (typeof fxReady !== 'undefined' && fxReady) fxPresetPaint(null);
    vcMuteRadio();
  }
  // Open on his remembered screen right away — canvas size,
  // button highlight, and the right room picture from the start.
  if (vcFormat === 'tall') setFormat('tall');
  // ✨ Effects (owner, Nov 1): the host shapes their own picture to fit
  // the room — slim, step back, smooth, brighten. Saved on this phone.
  // Per-screen effect defaults (owner, Nov 6 night; SEPARATION
  // RULE: the two screens never share settings). Both sets are
  // Dale's own numbers, read off the percentage readouts and
  // baked here at his word: PHONE view — Zoom 49, Step back 47,
  // Slim 58; YOUTUBE view — Zoom 27, Step back 38, Slim 68. Each
  // screen OPENS on its default every time; sliding is for the
  // session, and on the phone view his ⭐ Save as my default can
  // overwrite the phone default on his phone any time.
  var FX_DEF = { tall: { slim: 58, back: 47, smooth: 0, bright: 0, wide: 0, zoom: 49 }, wide: { slim: 68, back: 38, smooth: 0, bright: 0, wide: 0, zoom: 27 } };
  var fxSlim = 0, fxBack = 0, fxSmooth = 0, fxBright = 0, fxWide = 0, fxZoom = 0.5;
  var fxReady = false, fxStash = {};
  function fxGet(key) { try { var s = JSON.parse(localStorage.getItem(key) || 'null'); return (s && typeof s === 'object') ? s : null; } catch (e) { return null; } }
  function fxCurrentPct() { return { slim: Math.round(fxSlim * 100), back: Math.round(fxBack * 100), smooth: Math.round(fxSmooth * 100), bright: Math.round(fxBright * 100), wide: Math.round(fxWide * 100), zoom: Math.round(fxZoom * 100) }; }
  function fxSetVars(s, dflt) { s = s || dflt; fxSlim = (s.slim || 0) / 100; fxBack = (s.back || 0) / 100; fxSmooth = (s.smooth || 0) / 100; fxBright = (s.bright || 0) / 100; fxWide = (s.wide || 0) / 100; fxZoom = (s.zoom == null ? dflt.zoom : s.zoom) / 100; }
  function fxSyncSliders() { var pairs = [['fxSlimR', fxSlim], ['fxBackR', fxBack], ['fxSmoothR', fxSmooth], ['fxBrightR', fxBright], ['fxWideR', fxWide], ['fxZoomR', fxZoom]]; for (var i = 0; i < pairs.length; i++) { var el = document.getElementById(pairs[i][0]); if (el) el.value = Math.round(pairs[i][1] * 100); } paintFxPcts(); fxPresetPaint(''); }
  function fxLoadForFormat() {
    if (vcFormat === 'tall') fxSetVars(fxGet('vcfx_def'), FX_DEF.tall);
    else fxSetVars(null, FX_DEF.wide);
    fxSyncSliders();
  }
  function fxSwitchFormat(f) {
    if (f === vcFormat) return;
    fxStash[vcFormat] = fxCurrentPct();
    if (fxStash[f]) { fxSetVars(fxStash[f], FX_DEF[f]); fxSyncSliders(); }
    else if (f === 'tall') { fxSetVars(fxGet('vcfx_def'), FX_DEF.tall); fxSyncSliders(); }
    else { fxSetVars(null, FX_DEF.wide); fxSyncSliders(); }
  }
  // Sliding never auto-saves on either screen now — each screen
  // opens on its baked default every time, and the phone view's
  // deliberate saves (⭐ default + setups) are the only writes.
  function saveFx() {}
  // 💾 Saved setups — PHONE VIEW ONLY (owner, Nov 6 night): a
  // default the phone view opens on (every save overwrites it),
  // plus three setups for different filming distances.
  function fxSummary(s) { if (!s) return 'empty'; var p = ['Zoom ' + s.zoom + '%', 'Step back ' + s.back + '%', 'Slim ' + s.slim + '%']; if (s.smooth) p.push('Smooth ' + s.smooth + '%'); if (s.bright) p.push('Brighten ' + s.bright + '%'); if (s.wide) p.push('Widen ' + s.wide + '%'); return p.join(' · '); }
  function fxPresetPaint(msg) { for (var n = 1; n <= 3; n++) { var el = document.getElementById('fxP' + n + 'Sum'); if (el) el.textContent = fxSummary(fxGet('vcfx_p' + n)); } var m = document.getElementById('fxSaveMsg'); if (m && msg != null) m.textContent = msg; var pr = document.getElementById('fxPresets'); if (pr) pr.style.display = (vcFormat === 'tall' && fxOpen) ? 'block' : 'none'; var sb = document.getElementById('fxSavesBtn'); if (sb) sb.style.visibility = (vcFormat === 'tall') ? 'visible' : 'hidden'; }
  function fxSaveDefault() { try { localStorage.setItem('vcfx_def', JSON.stringify(fxCurrentPct())); } catch (e) {} fxPresetPaint('⭐ Saved — the phone view opens on these settings every time now.'); }
  function fxSavePreset(n) { try { localStorage.setItem('vcfx_p' + n, JSON.stringify(fxCurrentPct())); } catch (e) {} fxPresetPaint('💾 Setup ' + n + ' saved — ' + fxSummary(fxCurrentPct())); }
  function fxUsePreset(n) { var s = fxGet('vcfx_p' + n); if (!s) { fxPresetPaint('Setup ' + n + ' is empty — dial in your settings, then tap Save setup ' + n + '.'); return; } fxSetVars(s, FX_DEF.tall); fxSyncSliders(); fxPresetPaint('Setup ' + n + ' is on the screen — ' + fxSummary(s)); }
  // 🎚️ Adjust row (owner, Nov 6 night): the effect sliders live
  // right under the screen now, one button per effect — tap a
  // button and ONLY that slider drops down, so he can watch the
  // screen while he slides instead of scrolling away and
  // accidentally dragging the other levels. Tap the open one
  // again to close it.
  var fxOpen = '';
  function fxShow(which) {
    fxOpen = (fxOpen === which) ? '' : which;
    var panel = document.getElementById('fxPanel');
    if (panel) panel.style.display = fxOpen ? 'block' : 'none';
    var slides = document.querySelectorAll('.fxSlide');
    for (var i = 0; i < slides.length; i++) slides[i].style.display = (slides[i].getAttribute('data-fx') === fxOpen) ? 'block' : 'none';
    var btns = document.querySelectorAll('.fxBtn');
    for (var j = 0; j < btns.length; j++) btns[j].style.borderColor = (btns[j].getAttribute('data-fx') === fxOpen) ? '#f2c14e' : '#2c3a6e';
    fxPresetPaint(null);
  }
  function paintFxPcts() {
    // Percentage readouts (owner, Nov 6 night): every slider shows
    // its number in gold, live as he slides, so he can read the
    // settings back and have them made the open-every-time
    // defaults. The number is the slider's own position.
    var m = [['fxSlimPct', fxSlim], ['fxBackPct', fxBack], ['fxSmoothPct', fxSmooth], ['fxBrightPct', fxBright], ['fxWidePct', fxWide], ['fxZoomPct', fxZoom]];
    for (var i = 0; i < m.length; i++) { var el = document.getElementById(m[i][0]); if (el) el.textContent = Math.round(m[i][1] * 100) + '%'; }
  }
  function setFx(which, v) {
    var f = Math.max(0, Math.min(100, +v || 0)) / 100;
    if (which === 'slim') fxSlim = f; else if (which === 'back') fxBack = f;
    else if (which === 'smooth') fxSmooth = f; else if (which === 'bright') fxBright = f;
    else if (which === 'wide') fxWide = f; else if (which === 'zoom') fxZoom = f;
    saveFx(); paintFxPcts();
  }
  function resetFx() {
    // Back to THIS screen's default: on the phone view, the
    // default he saved (or his baked numbers); on YouTube, plain.
    if (vcFormat === 'tall') fxSetVars(fxGet('vcfx_def'), FX_DEF.tall);
    else { try { localStorage.removeItem('vcfx_wide'); } catch (e) {} fxSetVars(null, FX_DEF.wide); }
    fxSyncSliders();
  }
  fxLoadForFormat();
  fxReady = true;
  var recorder = null, chunks = [], recTimer = null, recStart = 0, lastBlob = null;
  function setStatus(t) { document.getElementById('vstatus').textContent = t; }
  // Radio Booth is MUTED on the phone view (owner, Nov 6 night):
  // in the tall room its console covers his head. The button hides
  // in tall, a radio pick falls back to Purple Hip-Hop, and the
  // YouTube view keeps Radio Booth untouched (Separation Rule).
  function vcMuteRadio() {
    var rb = document.querySelector('.vset[data-key="radio"]');
    if (rb) rb.style.display = (vcFormat === 'tall') ? 'none' : '';
    if (vcFormat === 'tall' && currentSet === 'radio') pickSet('graffiti');
    if (typeof window.vcStageOff === 'function') window.vcStageOff();
  }
  function pickSet(key) {
    if (key === 'radio' && vcFormat === 'tall') key = 'graffiti';
    currentSet = key; loadBackdrop();
    var btns = document.querySelectorAll('.vset');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = (btns[i].getAttribute('data-key') === key) ? '#f2c14e' : '#232a45';
  }
  function drawCoverInto(img, x, y, w, h) {
    var iw = img.videoWidth || img.naturalWidth || img.width, ih = img.videoHeight || img.naturalHeight || img.height;
    if (!iw || !ih) return;
    var s = Math.max(w / iw, h / ih), dw = iw * s, dh = ih * s;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  }
  // Backdrop draw (owner, Nov 6): the WHOLE room picture is squeezed
  // to fit the screen edge to edge — never cropped — so the full
  // HOT TOP 20 sign and the mics in the top corners always show,
  // on the phone screen and the YouTube screen alike.
  function drawFitInto(img, x, y, w, h) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih) return;
    ctx.drawImage(img, x, y, w, h);
  }
  function roundRectPath(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  function drawChrome() {
    ctx.save();
    ctx.lineWidth = Math.max(6, H * 0.012); ctx.strokeStyle = '#c9a227'; ctx.strokeRect(6, 6, W - 12, H - 12);
    ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(233,236,242,.85)'; ctx.strokeRect(18, 18, W - 36, H - 36);
    /* Owner's call (Nov 6, 2026): NO "VIEWCAST" word inside the picture.
       The studio screen must be exactly what viewers get on YouTube /
       Facebook — the word lives on the page, never in the frame. */
    var name = (document.getElementById('vname').value || '').trim();
    var topic = (document.getElementById('vtopic').value || '').trim();
    if (name || topic) {
      var bh = H * 0.135, by = H - bh - 30, bw = Math.min(W * 0.66, W - 60);
      ctx.fillStyle = 'rgba(2,6,18,.78)'; roundRectPath(ctx, 30, by, bw, bh, 10); ctx.fill();
      ctx.fillStyle = '#f2c14e'; ctx.fillRect(30, by, 7, bh);
      if (name) { ctx.fillStyle = '#ffffff'; ctx.font = '800 ' + Math.round(H * 0.04) + 'px Arial'; ctx.fillText(name, 54, by + bh * (topic ? 0.33 : 0.5)); }
      if (topic) { ctx.fillStyle = '#c9cdd6'; ctx.font = Math.round(H * 0.03) + 'px Arial'; ctx.fillText(topic, 54, by + bh * (name ? 0.72 : 0.5)); }
    }
    ctx.restore();
  }
  function drawFrameMode() {
    drawFitInto(backdropImg, 0, 0, W, H);
    var ar = (video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 16 / 9;
    var ch = H * 0.84, cw = ch * ar;
    if (cw > W * 0.88) { cw = W * 0.88; ch = cw / ar; }
    var cx = (W - cw) / 2, cy = (H - ch) / 2;
    ctx.save(); ctx.beginPath(); ctx.rect(cx, cy, cw, ch); ctx.clip(); drawCoverInto(video, cx, cy, cw, ch); ctx.restore();
    ctx.lineWidth = 6; ctx.strokeStyle = '#c9a227'; ctx.strokeRect(cx, cy, cw, ch);
    drawChrome();
  }
  var msk1 = null, msx1 = null;
  function onSeg(results) {
    ctx.save();
    ctx.clearRect(0, 0, W, H);
    // Person shape from BOTH mask channels (Nov 16 phone fix), same
    // rule as the other studios: lesser of red and alpha per pixel.
    if (!msk1) { msk1 = document.createElement('canvas'); msk1.width = 640; msk1.height = Math.max(2, Math.round(640 * H / W)); msx1 = msk1.getContext('2d', { willReadFrequently: true }); }
    msx1.save(); msx1.clearRect(0, 0, msk1.width, msk1.height);
    msx1.drawImage(results.segmentationMask, 0, 0, msk1.width, msk1.height);
    msx1.restore();
    try {
      var mid1 = msx1.getImageData(0, 0, msk1.width, msk1.height), mdp1 = mid1.data;
      for (var mi1 = 0; mi1 < mdp1.length; mi1 += 4) {
        var mshape1 = mdp1[mi1] < mdp1[mi1 + 3] ? mdp1[mi1] : mdp1[mi1 + 3];
        mdp1[mi1] = 255; mdp1[mi1 + 1] = 255; mdp1[mi1 + 2] = 255; mdp1[mi1 + 3] = mshape1 < 30 ? 0 : mshape1;
      }
      msx1.putImageData(mid1, 0, 0);
    } catch (e) {}
    ctx.drawImage(msk1, 0, 0, W, H);
    ctx.globalCompositeOperation = 'source-in';
    ctx.drawImage(results.image, 0, 0, W, H);
    ctx.globalCompositeOperation = 'destination-over';
    drawFitInto(backdropImg, 0, 0, W, H);
    ctx.restore();
    drawChrome();
  }
  function initSeg() {
    if (seg || mode === 'frame') return;
    try {
      if (typeof SelfieSegmentation === 'undefined') { mode = 'frame'; return; }
      seg = new SelfieSegmentation({ locateFile: function (f) { return '/mediapipe/' + f; } });
      // Recipe: the segmentation model follows the screen shape —
      // the landscape model (1) for wide scenes, the general
      // model (0) for tall ones, as the reference projects ship it.
      seg.setOptions({ modelSelection: vcFormat === 'tall' ? 0 : 1 });
      seg.onResults(onSeg);
    } catch (e) { seg = null; mode = 'frame'; }
  }
  async function pump() {
    if (!stream) return;
    if (seg && !segBusy && video.readyState >= 2) {
      segBusy = true;
      try { await seg.send({ image: video }); } catch (e) { mode = 'frame'; }
      segBusy = false;
    }
    if (!seg || mode === 'frame') drawFrameMode();
    requestAnimationFrame(pump);
  }
  async function startCam() {
    try {
      if (stream) { var tr = stream.getTracks(); for (var i = 0; i < tr.length; i++) tr[i].stop(); }
      // Ask for the picked screen's shape as an IDEAL, the way the
      // reference projects request capture — phones hand back their
      // sensor's shape regardless, and the recipe fit in onResults
      // reads the stream's real size and fits THAT. (An exact demand
      // from earlier tonight is gone: it changed nothing the fit
      // didn't already have to handle.)
      var wantW = vcFormat === 'tall' ? 720 : 1280, wantH = vcFormat === 'tall' ? 1280 : 720;
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: wantW }, height: { ideal: wantH } }, audio: true });
      video.srcObject = stream;
      await video.play();
      // SHAPE CHECK (owner's diagnosis, Nov 6 night — "you still
      // got the YouTube view on the phone camera, you mixing it
      // up"): a polite IDEAL ask can still hand back the wrong
      // shape — the studio page opens on the wide screen, so a
      // camera started there stayed wide on the phone screen and
      // every framing fix fought the wrong picture. Now the
      // studio checks the shape it actually GOT against the
      // screen he picked, and if they fight, it asks ONE more
      // time with the shape as an exact demand. If the phone
      // still refuses, the fit in onResults handles what arrived
      // — but the mix-up never sails through unchecked again.
      if (video.videoWidth && ((video.videoWidth < video.videoHeight) !== (vcFormat === 'tall'))) {
        try {
          var oldTr = stream.getTracks(); for (var oi = 0; oi < oldTr.length; oi++) oldTr[oi].stop();
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { exact: wantW }, height: { exact: wantH } }, audio: true });
          video.srcObject = stream;
          await video.play();
        } catch (e2) {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: wantW }, height: { ideal: wantH } }, audio: true });
            video.srcObject = stream;
            await video.play();
          } catch (e3) {}
        }
      }
      // The picked format OWNS the screen size (owner, Nov 6, 2026):
      // the canvas stays YouTube-wide or phone-tall no matter what
      // size the camera hands back. The old reset to the camera's own
      // size silently wrecked the tall screen — the backdrop stopped
      // matching it and the HOT TOP 20 sign got cropped off.
      micTrack = stream.getAudioTracks()[0] || null;
      initSeg(); pump();
      var rb = document.getElementById('recBtn'); rb.disabled = false; rb.style.opacity = 1;
      setStatus(mode === 'frame' ? 'Camera on (framed-picture mode). Pick a set, then hit Record.' : 'Camera on — the virtual set is live. Pick a set, then hit Record.');
    } catch (e) { setStatus('The camera did not open — allow camera access for this site in your browser, then tap again.'); }
  }
  function flipCam() { facing = (facing === 'user') ? 'environment' : 'user'; if (stream) startCam(); }
  function fmtT(s) { var m = Math.floor(s / 60), r = s % 60; return m + ':' + (r < 10 ? '0' : '') + r; }
  function startRec() {
    if (!stream) { setStatus('Turn the camera on first.'); return; }
    chunks = [];
    var cs = canvas.captureStream(30);
    if (micTrack) cs.addTrack(micTrack);
    var mt = '';
    if (window.MediaRecorder) {
      if (MediaRecorder.isTypeSupported('video/mp4')) mt = 'video/mp4';
      else if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')) mt = 'video/webm;codecs=vp9,opus';
      else if (MediaRecorder.isTypeSupported('video/webm')) mt = 'video/webm';
    }
    try { recorder = new MediaRecorder(cs, mt ? { mimeType: mt } : undefined); }
    catch (e) { setStatus('This browser cannot record — try Chrome.'); return; }
    recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    recorder.onstop = onRecStop;
    recorder.start(500);
    recStart = Date.now();
    var tv = document.getElementById('vtimer');
    tv.textContent = '● REC 0:00';
    recTimer = setInterval(function () { tv.textContent = '● REC ' + fmtT(Math.floor((Date.now() - recStart) / 1000)); }, 500);
    document.getElementById('recBtn').disabled = true;
    var sb = document.getElementById('stopBtn'); sb.disabled = false; sb.style.opacity = 1;
    setStatus('Recording… talk away.');
  }
  function stopRec() {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    clearInterval(recTimer); document.getElementById('vtimer').textContent = '';
    document.getElementById('recBtn').disabled = false;
    var sb = document.getElementById('stopBtn'); sb.disabled = true; sb.style.opacity = .55;
  }
  function onRecStop() {
    lastBlob = new Blob(chunks, { type: (recorder && recorder.mimeType) || 'video/webm' });
    var prev = document.getElementById('vprev');
    prev.src = URL.createObjectURL(lastBlob); prev.style.display = 'block';
    var pb = document.getElementById('postBtn'); pb.disabled = false; pb.style.opacity = 1;
    setStatus('Take saved on this phone — watch it back above, then post it.');
  }
  async function postEp() {
    var title = (document.getElementById('vtitle').value || '').trim();
    if (!title) { setStatus('Give the episode a title first.'); return; }
    if (!lastBlob) { setStatus('Record a take first.'); return; }
    var fd = new FormData();
    fd.append('video', lastBlob, 'viewcast' + (lastBlob.type.indexOf('mp4') >= 0 ? '.mp4' : '.webm'));
    fd.append('title', title); fd.append('backdrop', currentSet);
    var pb = document.getElementById('postBtn'); pb.disabled = true; pb.style.opacity = .55;
    setStatus('Posting your episode — this can take a moment for a long take…');
    try {
      var r = await fetch('/admin/viewcast/upload', { method: 'POST', body: fd });
      var j = await r.json();
      if (j.ok) { setStatus('Posted! Refreshing your episode list…'); setTimeout(function () { location.reload(); }, 900); }
      else { setStatus(j.error || 'Posting failed — try again.'); pb.disabled = false; pb.style.opacity = 1; }
    } catch (e) { setStatus('Posting failed — check your connection and try again.'); pb.disabled = false; pb.style.opacity = 1; }
  }
  </script>
  <script>
  // ---- Viewcast guest interviews (host side) + compositing v2 ----
  // The segmentation composite is painted onto an offscreen canvas so the
  // main canvas can place the host (full frame, or left in side-by-side),
  // lay the guest's camera in as a studio window, and keep the VIEWCAST
  // chrome on top. Recording picks up the mixed host+guest audio.
  var hostC = document.createElement('canvas'), hctx = hostC.getContext('2d');
  // The fitted camera region inside hostC (set by onResults each
  // frame from the open-source recipe fit). The template windows
  // fit this fixed region into their window; nothing about the
  // person's body is measured or tracked for placement — that is
  // the whole point of the recipe.
  var vcPfX = 0, vcPfY = 0, vcPfW = 0, vcPfH = 0;
  var roomCode = null, pc = null, guestStream = null, guestOn = false, layoutMode = 'split', offerOut = false, hostPollTimer = null;
  var mixCtx = null, mixDest = null;
  function sizeHostC() { if (hostC.width !== W || hostC.height !== H) { hostC.width = W; hostC.height = H; } }
  function drawCoverCtx(c, el, x, y, w, h) {
    var iw = el.videoWidth || el.naturalWidth || el.width, ih = el.videoHeight || el.naturalHeight || el.height;
    if (!iw || !ih) return;
    var sa = iw / ih, da = w / h, sw, sh, sx, sy;
    if (sa > da) { sh = ih; sw = ih * da; sx = (iw - sw) / 2; sy = 0; } else { sw = iw; sh = iw / da; sx = 0; sy = (ih - sh) / 2; }
    c.drawImage(el, sx, sy, sw, sh, x, y, w, h);
  }
  // Backdrop onto any studio canvas: whole picture, squeezed to fit,
  // never cropped (see drawFitInto in the solo script).
  function drawBackdropCtx(c, img) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih) return;
    c.drawImage(img, 0, 0, W, H);
  }
  function paintHostFrame() {
    sizeHostC();
    hctx.save(); hctx.clearRect(0, 0, W, H);
    drawBackdropCtx(hctx, backdropImg);
    var ar = (video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 16 / 9;
    var ch = H * 0.84, cw = ch * ar;
    if (cw > W * 0.88) { cw = W * 0.88; ch = cw / ar; }
    var cx = (W - cw) / 2, cy = (H - ch) / 2;
    hctx.beginPath(); hctx.rect(cx, cy, cw, ch); hctx.clip();
    drawCoverCtx(hctx, video, cx, cy, cw, ch);
    hctx.restore();
    hctx.lineWidth = 6; hctx.strokeStyle = '#c9a227'; hctx.strokeRect(cx, cy, cw, ch);
  }
  function drawGuestWin() {
    if (!guestOn || layoutMode === 'solo') return;
    var gv = document.getElementById('gremote');
    if (!gv || gv.readyState < 2) return;
    var x, y, w, h;
    if (layoutMode === 'pip') { w = W * 0.30; h = w * 9 / 16; x = W - w - 36; y = H - h - 36; }
    else { w = W * 0.40; h = H * 0.60; x = W - w - 42; y = H * 0.15; }
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    drawCoverCtx(ctx, gv, x, y, w, h);
    ctx.restore();
    ctx.lineWidth = 5; ctx.strokeStyle = '#c9a227'; ctx.strokeRect(x, y, w, h);
    var bw = W * 0.085, bh = H * 0.045;
    ctx.fillStyle = 'rgba(2,6,18,.78)'; ctx.fillRect(x, y, bw, bh);
    ctx.fillStyle = '#f2c14e'; ctx.font = '800 ' + Math.round(H * 0.024) + 'px Arial'; ctx.textBaseline = 'middle';
    ctx.fillText('GUEST', x + 10, y + bh / 2 + 1);
  }
  // Scene depth (owner, Nov 1, REVISED same evening): Dale's phone test
  // killed the desk-in-front idea — a frozen desk in front of a moving
  // person reads fake. NOTHING sits in front of the person now; the
  // room is all behind them, and only a soft shadow at their feet
  // seats them into it.
  function drawFeetShadow() {
    var gy = H * 0.985, R = W * 0.26;
    var grd = ctx.createRadialGradient(W / 2, gy, 8, W / 2, gy, R);
    grd.addColorStop(0, 'rgba(0,0,0,.35)');
    grd.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save();
    ctx.translate(W / 2, gy); ctx.scale(1, 0.12); ctx.translate(-W / 2, -gy);
    ctx.fillStyle = grd;
    ctx.fillRect(W / 2 - R, gy - R, R * 2, R * 2);
    ctx.restore();
  }
  function drawHostInto(x, y, w, h) {
    // THE OPEN-SOURCE RECIPE (owner-directed research, Nov 6): the
    // person layer (hostC) already holds the camera frame fitted
    // into the canvas by the fixed recipe math in onResults — mask
    // and image sharing one rect, nothing ever measured off his
    // body. Drawing the layer is therefore ONE fixed draw: the full
    // layer into the frame (or, for a stage template, the fixed
    // camera region contained in its window), shaped only by Dale's
    // own Step back / Slim settings. A layer drawn at a fixed size
    // cannot swim when he moves, cannot draw a box around him, and
    // cannot slice him at a line when he leans.
    var s = 1 - fxBack * 0.28;
    var iw = hostC.width, ih = hostC.height;
    if (!iw || !ih) return;
    if (typeof vcTemplate !== 'undefined' && vcTemplate !== 'set') {
      var sxT = vcPfW > 0 ? vcPfX : 0, syT = vcPfW > 0 ? vcPfY : 0;
      var swT = vcPfW > 0 ? vcPfW : iw, shT = vcPfW > 0 ? vcPfH : ih;
      var csT = Math.min(w / swT, h / shT) * s;
      var dwT = swT * csT * (1 - fxSlim * 0.14), dhT = shT * csT;
      ctx.drawImage(hostC, sxT, syT, swT, shT, x + (w - dwT) / 2, y + (h - dhT) / 2, dwT, dhT);
      return;
    }
    var dw = w * s * (1 - fxSlim * 0.14), dh = h * s;
    ctx.drawImage(hostC, 0, 0, iw, ih, x + (w - dw) / 2, y + (h - dh), dw, dh);
  }
  function composeFrame() {
    ctx.save(); ctx.clearRect(0, 0, W, H);
    if (mode === 'frame') {
      ctx.drawImage(hostC, 0, 0, W, H);
    } else {
      drawBackdropCtx(ctx, backdropImg);
      if (guestOn && layoutMode === 'split') drawCoverCtx(ctx, hostC, 30, 30, W * 0.52, H - 60);
      else { drawFeetShadow(); drawHostInto(0, 0, W, H); }
    }
    ctx.restore();
    if (vcFgReady) ctx.drawImage(vcFgImg, 0, 0, W, H);
    drawGuestWin();
    drawChrome();
  }
  // Foreground layer — the DESK sets (owner, Nov 6, 2026): the desk
  // or console band from the same photograph, drawn OVER the host
  // so he sits BEHIND it, chest-up, in front of the wall and under
  // the mics. Radio Booth (wide + tall) and the two hip-hop desk
  // sets, Purple Hip-Hop and Hip-Hop Neon (wide). Sets without a
  // desk keep the rule: nothing in front of the person.
  var vcFgImg = new Image(), vcFgReady = false, vcFgSrc = '';
  function vcFgKey() {
    if (currentSet === 'radio') return vcFormat === 'tall' ? 'radio-tall' : 'radio';
    if (vcFormat !== 'tall' && (currentSet === 'graffiti' || currentSet === 'neon')) return currentSet;
    return '';
  }
  function vcLoadFg() {
    var k = vcFgKey();
    var want = k ? ('/viewcast/foreground/' + k + '.webp?v=' + VC_BUILD) : '';
    if (want === vcFgSrc) return;
    vcFgSrc = want; vcFgReady = false;
    if (!want) return;
    var im = new Image();
    im.onload = function () { if (vcFgSrc === want) { vcFgImg = im; vcFgReady = true; } };
    im.src = want;
  }
  var pickSetVcFg = pickSet;
  pickSet = function (k) { pickSetVcFg(k); vcLoadFg(); };
  var setFormatVcFg = setFormat;
  setFormat = function (f) {
    setFormatVcFg(f); vcLoadFg();
    // Recipe: the segmentation model follows the screen shape —
    // landscape model on wide screens, general model tall.
    if (seg && seg.setOptions) { try { seg.setOptions({ modelSelection: f === 'tall' ? 0 : 1 }); } catch (e) {} }
    // CAMERA FOLLOWS THE SCREEN (owner, Nov 6 night): a camera
    // started on the wide screen hands back a WIDE picture, and it
    // used to stay wide after he switched to the phone screen —
    // every fit then had to squeeze a wide picture into a tall
    // room (band at the bottom, wall over his head, or a giant
    // fill). Facebook never hits this: it starts its camera tall.
    // Now switching screens restarts the camera, which asks for
    // the newly picked screen's shape.
    if (stream && typeof startCam === 'function') { try { startCam(); } catch (e) {} }
  };
  vcLoadFg();
  var VC_TINT = {
    graffiti: 'brightness(.97) saturate(1.06)', neon: 'brightness(.97) saturate(1.05)',
    led: 'brightness(.96) saturate(1.02)', rnb: 'brightness(.98) saturate(1.05)',
    radio: 'brightness(.97) sepia(.12)', teal: 'brightness(.98)',
    blue: 'brightness(.96) saturate(1.03)', leather: 'brightness(.97) sepia(.10)',
    soul: 'brightness(.97) sepia(.14)'
  };
  var maskC = document.createElement('canvas'), maskX = maskC.getContext('2d');
  var prevC = document.createElement('canvas'), prevX = prevC.getContext('2d');
  initSeg = function () {
    if (seg || mode === 'frame') return;
    try {
      if (typeof SelfieSegmentation === 'undefined') { mode = 'frame'; return; }
      seg = new SelfieSegmentation({ locateFile: function (f) { return '/mediapipe/' + f; } });
      // Recipe: the segmentation model follows the screen shape —
      // the landscape model (1) for wide scenes, the general
      // model (0) for tall ones, as the reference projects ship it.
      seg.setOptions({ modelSelection: vcFormat === 'tall' ? 0 : 1 });
      seg.onResults(function (results) {
        sizeHostC();
        if (maskC.width !== W || maskC.height !== H) { maskC.width = W; maskC.height = H; prevC.width = W; prevC.height = H; }
        // THE OPEN-SOURCE RECIPE (owner-directed research, Nov 6):
        // every established project that composites a segmented
        // person (MediaPipe's own demo, Twilio, Jitsi, OBS) fits the
        // CAMERA FRAME into the scene with fixed math and NEVER
        // measures the person — mask-derived sizing is what made his
        // size swim and drew the box around him. The fit: cover,
        // EXCEPT when the frame's orientation fights the scene's (a
        // tall phone picture in the wide room), where it fits by
        // HEIGHT instead — fitting a tall picture by width is the
        // giant-face blow-up. Anchored top-biased (0.25) so the face
        // keeps and the bottom crops first. Mask and image share
        // this one rect, exactly as the reference code draws them.
        var camW = results.image.width, camH = results.image.height;
        // FIT THE WHOLE PICTURE (owner's call, Nov 6 night — his
        // Facebook Live shot is the reference): the camera picture
        // shows ENTIRE, at its natural size, never zoomed or cropped
        // by the fit. This is the exact fit the phone build he
        // called perfect used. The open-source cover default fills
        // the screen, which zoomed him ~a third bigger than life on
        // the phone screen, because his camera's picture is not the
        // screen's exact shape — cover only behaves when it is.
        var fitContain = Math.min(W / camW, H / camH);
        var fitS = fitContain;
        if ((camW < camH) !== (W < H)) {
          var fitCover = Math.max(W / camW, H / camH);
          if (W < H) {
            // PHONE screen, WIDE camera picture: the WHOLE picture
            // at its natural size — Dale's ruling (Nov 6, 21:30):
            // "I liked it smaller than the Facebook… a little
            // smaller, not right up on the camera." The fill/cover
            // version blew his face up to fill the screen and he
            // sent the side-by-side to prove it. This mismatch now
            // only happens if the camera started while the wide
            // screen was picked — switching screens restarts the
            // camera in the new screen's shape (see setFormat), so
            // the phone screen gets its tall picture back.
            fitS = fitContain;
          } else {
            // Wide screen, tall phone picture (where the whole-
            // picture fit IS the height fit): Dale's WIDEN slider
            // walks the fit from whole-picture toward full cover
            // under HIS hand, so his arms stay in view. At 0, pure
            // whole-picture fit.
            var fxWideNeed = (fitCover > fitContain) ? (((W / camW) - fitContain) / (fitCover - fitContain)) : 0;
            var fxWideEff = Math.max(fxWide, Math.min(1, Math.max(0, fxWideNeed)));
            fitS = fitContain;
            // PICTURE-WIDTH RULE - WIDE SCREEN ONLY (owner, Nov 6
            // night, 22:11; the mirror of the phone fix, under his
            // SEPARATION RULE: this branch runs only when the wide
            // screen holds a TALL camera picture - the tall branch
            // above is not touched). His words: the phone view is
            // sitting inside of the YouTube view, it is thin, it is
            // not wide out - it should be sitting wide like the
            // YouTube, same way you fixed the phone. On the wide
            // screen his camera hands back a TALL picture; at the
            // natural whole-picture fit it lands as a thin column
            // (405px of 1280) with room showing on both sides.
            // fxWideEff above walks the Widen amount up to full
            // WIDTH on its own (his slider can still push past it
            // toward cover): the tall picture stretches sideways
            // until its sides reach the screen sides, at its
            // NATURAL HEIGHT - nothing is cut off the top or the
            // bottom, and the picture height never moves a pixel.
            // For his usual 720x1280 stream that is exactly
            // 1280x720: the picture fills the whole YouTube screen.
          }
        }
        var pfW0 = Math.round(camW * fitS), pfH0 = Math.round(camH * fitS);
        // ANISOTROPIC WIDTH (wide screen only): the fit above is uniform;
        // on the wide screen the tall picture then stretches SIDEWAYS to
        // the full screen width while its height stays pfH0 - the mirror
        // of the phone height rule, gated by (W > H) so the tall screen
        // can never take this path. fxWideEff is defined only inside the
        // wide mismatch branch; elsewhere the stretch rests at natural.
        var wideStretch = 1;
        if (W > H && typeof fxWideEff !== 'undefined' && pfW0 > 0) wideStretch = 1 + fxWideEff * ((W / pfW0) - 1);
        // Centered while the whole picture shows; once Widen walks
        // past the screen, anchor top-biased so his face keeps and
        // the bottom gives up the space.
        var pfX0 = Math.round((W - pfW0) / 2), pfY0 = Math.round(pfH0 > H ? (H - pfH0) * 0.25 : (H - pfH0) / 2);
        // PICTURE-HEIGHT RULE (owner, Nov 6 night, 21:49–22:02 —
        // his words: "you still got the YouTube view on the phone
        // camera", "we ain't never had this issue — how did you do
        // that?"). The original phone build never placed a WIDE
        // picture on the tall screen at all — the camera arrived
        // tall and the picture filled the screen, so there was no
        // short picture, no edge across his forehead, and no band
        // under his chest. Every one of tonight's anchors (band at
        // the bottom, centered float, stand-at-86%) was still
        // PLACING A SHORT WIDE PICTURE and so kept printing that
        // edge. The cure is height, not position: on the phone
        // screen a wide picture now stretches its HEIGHT to the
        // full screen (top edge at 0, bottom edge at H) while its
        // WIDTH stays at the natural size he approved. His head
        // can never meet a picture edge again — the edge is the
        // screen's own top — and no band can open under him. The
        // width he sees is the Facebook width; only the empty
        // vertical room-margin goes away.
        if (W < H && camW > camH) { pfH0 = H; pfY0 = 0; }
        // ZOOM (owner, Nov 6): his slider in Effects, both screens —
        // the middle (50) is exactly the fit above, untouched; left
        // halves the picture (0.5x), right doubles it (2x), scaled
        // about the picture's own center and clamped so it can
        // never slide off the screen or open a void at an edge.
        var zz = Math.pow(2, fxZoom * 2 - 1);
        var pfW = Math.round(pfW0 * zz), pfH = Math.round(pfH0 * zz);
        if (wideStretch !== 1) { pfW = Math.round(pfW0 * zz * wideStretch); pfX = Math.round(pfX0 + (pfW0 * zz - pfW) / 2); }
        var pfX = Math.round(pfX0 + (pfW0 - pfW) / 2), pfY = Math.round(pfY0 + (pfH0 - pfH) / 2);
        pfX = pfW >= W ? Math.max(W - pfW, Math.min(0, pfX)) : Math.max(0, Math.min(W - pfW, pfX));
        pfY = pfH >= H ? Math.max(H - pfH, Math.min(0, pfY)) : Math.max(0, Math.min(H - pfH, pfY));
        vcPfX = pfX; vcPfY = pfY; vcPfW = pfW; vcPfH = pfH;
        // Edge cleanup (owner, Nov 1): the raw mask leaves flaky scraps
        // around hair and shoulders. Blend in the previous frame's mask
        // behind this one (kills flicker and stray specks), then stamp it
        // through a soft blur so the cut edge feathers onto the set
        // instead of ending in a hard, scrapy line.
        maskX.save();
        maskX.globalCompositeOperation = 'copy';
        maskX.clearRect(0, 0, W, H);
        maskX.drawImage(results.segmentationMask, pfX, pfY, pfW, pfH);
        maskX.globalCompositeOperation = 'destination-over';
        maskX.globalAlpha = 0.6;
        maskX.drawImage(prevC, 0, 0, W, H);
        maskX.restore();
        prevX.save();
        prevX.globalCompositeOperation = 'copy';
        prevX.drawImage(maskC, 0, 0, W, H);
        prevX.restore();
        // Ghost gate (owner, Nov 6): the raw mask leaks a faint copy
        // of the real room around the person. At full-frame size that
        // leak covered the whole screen evenly and stayed invisible;
        // at seated size it stops at the smaller picture's edge and
        // outlines a visible BOX around him, with his arms fading at
        // its sides. Anything under the gate is background — cut it
        // to zero so only his solid body carries into the room.
        try {
          var md = maskX.getImageData(0, 0, W, H), mp = md.data;
          // Gate height: the gentle denoise floor only, both
          // screens. The proven projects keep the mask's SOFT alpha
          // (hysteresis at most) — a hard cut-off is what can print
          // an edge, so the wide screen's high gate from earlier
          // tonight is gone; this is the floor the tall screen was
          // perfect on.
          var gateT = 30;
          // Person shape from BOTH mask channels first (Nov 16 phone
          // fix): phones can deliver the mask opaque, its shape only
          // in the red channel — the lesser of red and alpha is the
          // shape on every browser, and the gate judges that shape.
          for (var mi = 3; mi < mp.length; mi += 4) { var mshape2 = mp[mi - 3] < mp[mi] ? mp[mi - 3] : mp[mi]; mp[mi] = mshape2 < gateT ? 0 : mshape2; }
          maskX.putImageData(md, 0, 0);
        } catch (e) {}
        hctx.save(); hctx.clearRect(0, 0, W, H);
        try { hctx.filter = 'blur(4px)'; } catch (e) {}
        hctx.drawImage(maskC, 0, 0, W, H);
        try { hctx.filter = 'none'; } catch (e) {}
        hctx.globalCompositeOperation = 'source-in';
        // Light match + effects: grade the person with the room's own
        // light so they read as lit BY the set, not pasted onto it.
        // Smooth lays a soft blurred copy under the sharp one — the
        // mask keeps the cut edge crisp while skin softens. Brighten
        // lifts a dim room.
        var tintStr = VC_TINT[currentSet] || '';
        if (fxSmooth > 0) {
          try { hctx.filter = (tintStr + ' blur(3px) brightness(1.04)').trim() || 'none'; } catch (e) {}
          hctx.globalAlpha = 1;
          hctx.drawImage(results.image, pfX, pfY, pfW, pfH);
        }
        try { hctx.filter = (tintStr + (fxBright > 0 ? ' brightness(' + (1 + fxBright * 0.18).toFixed(3) + ')' : '')).trim() || 'none'; } catch (e) {}
        hctx.globalAlpha = fxSmooth > 0 ? 1 - 0.45 * fxSmooth : 1;
        hctx.drawImage(results.image, pfX, pfY, pfW, pfH);
        hctx.globalAlpha = 1;
        try { hctx.filter = 'none'; } catch (e) {}
        hctx.restore();
      });
    } catch (e) { seg = null; mode = 'frame'; }
  };
  pump = async function () {
    if (!stream) return;
    if (seg && !segBusy && video.readyState >= 2) {
      segBusy = true;
      try { await seg.send({ image: video }); } catch (e) { mode = 'frame'; }
      segBusy = false;
    }
    if (!seg || mode === 'frame') paintHostFrame();
    composeFrame();
    requestAnimationFrame(pump);
  };
  function recAudioTrack() {
    if (guestOn && guestStream && guestStream.getAudioTracks().length) {
      try {
        if (!mixCtx) {
          mixCtx = new (window.AudioContext || window.webkitAudioContext)();
          mixDest = mixCtx.createMediaStreamDestination();
          mixCtx.createMediaStreamSource(stream).connect(mixDest);
        }
        if (mixDest._wiredFor !== guestStream.id) {
          mixCtx.createMediaStreamSource(guestStream).connect(mixDest);
          mixDest._wiredFor = guestStream.id;
        }
        if (mixCtx.state === 'suspended') mixCtx.resume();
        return mixDest.stream.getAudioTracks()[0];
      } catch (e) {}
    }
    return micTrack;
  }
  startRec = function () {
    if (!stream) { setStatus('Turn the camera on first.'); return; }
    chunks = [];
    var cs = canvas.captureStream(30);
    var at = recAudioTrack();
    if (at) cs.addTrack(at);
    var mt = '';
    if (window.MediaRecorder) {
      if (MediaRecorder.isTypeSupported('video/mp4')) mt = 'video/mp4';
      else if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')) mt = 'video/webm;codecs=vp9,opus';
      else if (MediaRecorder.isTypeSupported('video/webm')) mt = 'video/webm';
    }
    try { recorder = new MediaRecorder(cs, mt ? { mimeType: mt } : undefined); }
    catch (e) { setStatus('This browser cannot record — try Chrome.'); return; }
    recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    recorder.onstop = onRecStop;
    recorder.start(500);
    recStart = Date.now();
    var tv = document.getElementById('vtimer');
    tv.textContent = '● REC 0:00';
    recTimer = setInterval(function () { tv.textContent = '● REC ' + fmtT(Math.floor((Date.now() - recStart) / 1000)); }, 500);
    document.getElementById('recBtn').disabled = true;
    var sb = document.getElementById('stopBtn'); sb.disabled = false; sb.style.opacity = 1;
    setStatus(guestOn ? 'Recording — you and your guest are both in this take.' : 'Recording… talk away.');
  };
  function invSet(t) { document.getElementById('invStatus').textContent = t; }
  async function makeInvite() {
    try {
      var r = await fetch('/admin/viewcast/room', { method: 'POST' });
      var j = await r.json();
      if (!j.ok) { invSet('The invite could not be made — try again.'); return; }
      roomCode = j.code;
      document.getElementById('invLink').value = location.origin + j.url;
      document.getElementById('invBox').style.display = 'block';
      document.getElementById('invBtn').textContent = '🔗 Make a fresh invite link';
      invSet(stream ? 'Send that link to your guest — waiting for them…' : 'Link ready — now turn your camera on above, then send the link.');
      if (hostPollTimer) clearInterval(hostPollTimer);
      hostPollTimer = setInterval(hostPoll, 900);
      hostPoll();
    } catch (e) { setStatus('The invite could not be made — check your connection.'); }
  }
  function copyInvite() {
    var inp = document.getElementById('invLink');
    inp.select(); inp.setSelectionRange(0, 9999);
    if (navigator.clipboard) navigator.clipboard.writeText(inp.value).then(function () { invSet('Link copied — send it to your guest.'); }, function () { document.execCommand('copy'); });
    else document.execCommand('copy');
  }
  async function hsend(msg) {
    if (!roomCode) return;
    try { await fetch('/api/viewcast/signal/' + roomCode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'host', msg: msg }) }); } catch (e) {}
  }
  async function hostPoll() {
    if (!roomCode) return;
    try {
      var r = await fetch('/api/viewcast/poll/' + roomCode + '/host');
      if (!r.ok) { invSet('This invite link expired — make a fresh one.'); clearInterval(hostPollTimer); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await handleHostMsg(j.msgs[i]);
      if (j.peerJoined && !offerOut && !guestOn) startCall();
    } catch (e) {}
  }
  async function handleHostMsg(msg) {
    if (msg.type === 'hello') { if (!offerOut && !guestOn) startCall(); return; }
    if (!pc) return;
    try {
      if (msg.type === 'answer') await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
      else if (msg.type === 'ice') { if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data)); }
      else if (msg.type === 'bye') guestGone('Your guest left the interview. The link still works if they come back.');
    } catch (e) {}
  }
  function startCall() {
    if (offerOut || guestOn) return;
    if (!stream) { invSet('Your guest is here — turn your camera on above and they come in.'); return; }
    offerOut = true;
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    var sendFeed = canvas.captureStream(30);
    sendFeed.getVideoTracks().forEach(function (t) { pc.addTrack(t, sendFeed); });
    if (micTrack) pc.addTrack(micTrack, stream);
    pc.ontrack = function (ev) {
      guestStream = ev.streams[0];
      document.getElementById('gremote').srcObject = guestStream;
    };
    pc.onicecandidate = function (ev) { if (ev.candidate) hsend({ type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (!pc) return;
      if (pc.connectionState === 'connected') { guestOn = true; invSet('● Your guest is ON — pick how they sit in the picture, then record like normal.'); }
      else if (pc.connectionState === 'failed') { guestGone('The connection could not get through your guest\u2019s network. They can try different Wi-Fi or mobile data and tap the link again.'); }
      else if (pc.connectionState === 'disconnected' && guestOn) { guestGone('Your guest\u2019s connection dropped. The link still works if they come back.'); }
    };
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () { hsend({ type: 'offer', data: pc.localDescription }); }).catch(function () {});
    invSet('Your guest is here — bringing them in…');
  }
  function guestGone(note) {
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    guestStream = null; guestOn = false; offerOut = false;
    document.getElementById('gremote').srcObject = null;
    invSet(note);
  }
  function endGuest() { hsend({ type: 'bye' }); guestGone('Guest ended. Make a fresh link any time.'); }
  function setLayout(l) {
    layoutMode = l;
    var btns = document.querySelectorAll('.layBtn');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = (btns[i].getAttribute('data-lay') === l) ? '#f2c14e' : '#2c3a6e';
  }
  </script>
  <script>
  // ---- Viewcast Stage templates + the live Top 20 rotation ----
  // (owner, Nov 6, 2026): TikTok-live style templates — the host in
  // the middle, HOT TOP 20 across the top, and BOTH Rolodex rings
  // from the home Stage working live inside the picture: the real
  // songs off today's chart, spinning, front card on the song up
  // front, changing on time. The host starts / pauses the rotation
  // and can mute its sound to talk over it while the songs keep
  // changing, exactly like the site. The Slim / Step back / Smooth /
  // Brighten filters ride the normal host pipeline (hostC +
  // drawHostInto), so they work on every template, these included.
  var ANN_KEYS = ${JSON.stringify(Object.keys(ANN))};
  var ANN_V = 38; // FIFTH copy of the DJ-voice cache-bust — bump it with the other four
  var vcTemplate = 'set';
  var vcLogo = new Image(); vcLogo.src = '/logo.png';
  var vcChart = [], vcCovers = {}, vcChartDate = '';
  var vcAudio = new Audio(); vcAudio.preload = 'auto';
  var vcElSrc = null, vcMonGain = null, vcRecGain = null;
  var vcRot = { started: false, idx: 0, seq: 0, inSong: false, announcing: false, paused: false, wasInSong: false, soundOn: true, wired: false, stepFn: null };
  var vcRingA = { ang: 0, dir: 1 }, vcRingB = { ang: 0, dir: -1 };
  function vcSetState(t) { var el = document.getElementById('vcRotState'); if (el) el.textContent = t; }
  function vcSongAt(i) { return vcChart.length ? vcChart[((i % vcChart.length) + vcChart.length) % vcChart.length] : null; }
  function vcLoadChart(manual) {
    fetch('/admin/viewcast/stage.json').then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok) { vcSetState('— the chart did not load; tap Reload'); return; }
      vcChart = j.list || []; vcChartDate = j.date || '';
      for (var i = 0; i < vcChart.length; i++) {
        var t = vcChart[i];
        if (!vcCovers[t.id]) { var im = new Image(); im.src = t.cover; vcCovers[t.id] = im; }
      }
      vcSetState('— ' + vcChart.length + ' songs loaded off the ' + vcChartDate + ' chart' + (vcRot.started ? ' (a reload applies next time you start)' : ''));
      if (manual) setStatus('Top 20 chart loaded into the studio — ' + vcChart.length + ' songs.');
    }).catch(function () { vcSetState('— the chart did not load; tap Reload'); });
  }
  function pickTemplate(t) {
    vcTemplate = t;
    var btns = document.querySelectorAll('.vtpl');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = (btns[i].getAttribute('data-tpl') === t) ? '#f2c14e' : '#232a45';
    var sets = document.querySelectorAll('.vset');
    for (var j = 0; j < sets.length; j++) sets[j].style.borderColor = '#232a45';
    document.getElementById('vcRotPanel').style.display = 'block';
    // The rotation buttons live up by the screen with the camera
    // buttons (owner's order, Nov 6) — picking a template brings the
    // host straight back up to the screen so nothing needs scrolling
    // mid-show.
    try { document.getElementById('vstage').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {}
    if (!vcChart.length) vcLoadChart(false);
    setStatus('Stage template on — the rings carry today\u2019s real Top 20. Start the rotation when you\u2019re ready.');
  }
  var pickSetVc = pickSet;
  pickSet = function (key) {
    var wasTemplate = vcTemplate !== 'set';
    vcTemplate = 'set';
    var btns = document.querySelectorAll('.vtpl');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = '#232a45';
    document.getElementById('vcRotPanel').style.display = 'none';
    pickSetVc(key);
    // Coming off a template, the line under the screen used to keep
    // saying "Stage template on" while a set was showing (owner's
    // screenshot, Nov 6) — say what's actually on.
    if (wasTemplate) setStatus('Set on — you\u2019re in the room. Turn the camera on and record when you\u2019re ready.');
  };
  // The rotation runs through the studio's own audio mix (the same
  // mixCtx the guest interviews built): the host hears it on the
  // phone speaker, and a recording picks it up clean next to the
  // host's voice whenever its sound is on.
  function vcWireAudio() {
    try {
      if (!mixCtx) {
        mixCtx = new (window.AudioContext || window.webkitAudioContext)();
        mixDest = mixCtx.createMediaStreamDestination();
        if (stream) mixCtx.createMediaStreamSource(stream).connect(mixDest);
      }
      if (!vcElSrc) {
        vcElSrc = mixCtx.createMediaElementSource(vcAudio);
        vcMonGain = mixCtx.createGain(); vcRecGain = mixCtx.createGain();
        vcElSrc.connect(vcMonGain); vcMonGain.connect(mixCtx.destination);
        vcElSrc.connect(vcRecGain); vcRecGain.connect(mixDest);
        vcRot.wired = true;
        vcApplySound();
      }
      if (mixCtx.state === 'suspended') mixCtx.resume();
    } catch (e) {}
  }
  function vcApplySound() {
    var g = vcRot.soundOn ? 1 : 0;
    if (vcMonGain) vcMonGain.gain.value = g;
    if (vcRecGain) vcRecGain.gain.value = g;
    var b = document.getElementById('vcSoundBtn');
    if (b) b.textContent = vcRot.soundOn ? '🔊 Sound: ON' : '🔇 Sound: OFF — I\u2019m talking';
  }
  function vcSoundToggle() { vcRot.soundOn = !vcRot.soundOn; vcApplySound(); if (mixCtx && mixCtx.state === 'suspended') mixCtx.resume(); vcSyncState(); }
  var recAudioTrackVc = recAudioTrack;
  recAudioTrack = function () {
    if (!vcRot.wired || !mixCtx || !mixDest) return recAudioTrackVc();
    try {
      if (guestOn && guestStream && guestStream.getAudioTracks().length && mixDest._wiredFor !== guestStream.id) {
        mixCtx.createMediaStreamSource(guestStream).connect(mixDest);
        mixDest._wiredFor = guestStream.id;
      }
      if (mixCtx.state === 'suspended') mixCtx.resume();
      return mixDest.stream.getAudioTracks()[0];
    } catch (e) { return recAudioTrackVc(); }
  };
  // The rotation engine mirrors the home Stage exactly: the recorded
  // DJ calls the song (rank + title + days + closer, one narrator,
  // a missing middle clip drops out, a missing call means the song
  // plays bare), a beat of quiet, then the song — demos turned down.
  // Muting never touches the engine: gains go to zero and the songs
  // keep changing on time, silent, while the host talks.
  function vcRotToggle() {
    if (!vcRot.started) {
      if (!vcChart.length) { vcSetState('— still loading the chart; one second…'); vcLoadChart(false); return; }
      vcWireAudio();
      vcRot.started = true; vcRot.paused = false; vcRot.idx = 0;
      vcAnnounceThenPlay(vcSongAt(0));
    } else if (!vcRot.paused) {
      vcRot.seq++; vcRot.paused = true; vcRot.wasInSong = vcRot.inSong;
      vcRot.announcing = false; vcRot.stepFn = null;
      try { vcAudio.pause(); } catch (e) {}
    } else {
      vcWireAudio();
      vcRot.paused = false;
      if (vcRot.wasInSong && vcRot.inSong) { var p = vcAudio.play(); if (p && p.catch) p.catch(function () {}); }
      else vcAnnounceThenPlay(vcSongAt(vcRot.idx));
    }
    vcSyncPlayBtn(); vcSyncState();
  }
  function vcRotStop() {
    vcRot.seq++; vcRot.started = false; vcRot.paused = false; vcRot.inSong = false; vcRot.announcing = false; vcRot.stepFn = null;
    try { vcAudio.pause(); vcAudio.removeAttribute('src'); vcAudio.load(); } catch (e) {}
    vcSetState('— stopped. The rings are free-spinning.');
    vcSyncPlayBtn();
  }
  function vcSyncPlayBtn() {
    var b = document.getElementById('vcPlayBtn'); if (!b) return;
    b.textContent = !vcRot.started ? '▶ Start the rotation' : (vcRot.paused ? '▶ Keep it rolling' : '⏸ Pause the rotation');
  }
  function vcNextSong() {
    if (!vcRot.started || !vcChart.length) return;
    vcRot.idx = (vcRot.idx + 1) % vcChart.length;
    vcAnnounceThenPlay(vcSongAt(vcRot.idx));
  }
  function vcAnnounceThenPlay(t) {
    if (!t) return;
    var my = ++vcRot.seq;
    vcRot.inSong = false; vcRot.announcing = true;
    var daysKey = t.fresh ? 'days-fresh' : (t.days === 1 ? 'days-one' : (t.days >= 2 && t.days <= 100 ? 'days-' + t.days : null));
    var keys = daysKey ? ['rank-' + t.rank, 'title-' + t.id, daysKey, 'closer'] : ['rank-' + t.rank, 'title-' + t.id, 'closer'];
    keys = keys.filter(function (k) { return k.indexOf('title-') !== 0 || ANN_KEYS.indexOf(k) !== -1; });
    if (keys.some(function (k) { return ANN_KEYS.indexOf(k) === -1; })) keys = [];
    var i = 0, fired = false;
    var hard = setTimeout(function () { if (my === vcRot.seq) finish(); }, 12000);
    function finish() {
      if (fired) return; fired = true; clearTimeout(hard);
      if (my !== vcRot.seq) return;
      setTimeout(function () {
        if (my !== vcRot.seq) return;
        vcRot.announcing = false; vcRot.stepFn = null;
        vcAudio.ontimeupdate = null;
        vcAudio.volume = t.demo ? 0.3 : 1;
        vcAudio.src = t.audio;
        vcRot.inSong = true;
        var p = vcAudio.play();
        if (p && p.catch) p.catch(function () {
          if (my === vcRot.seq) { vcRot.paused = true; vcRot.wasInSong = true; vcSyncPlayBtn(); vcSetState('— your phone held the sound back; tap ▶ Keep it rolling'); }
        });
        vcSyncState();
      }, 450);
    }
    function step() {
      if (fired || my !== vcRot.seq) return;
      if (i >= keys.length) { finish(); return; }
      vcAudio.ontimeupdate = null; vcAudio.volume = 1;
      var key = keys[i]; i++;
      if (i >= keys.length) {
        vcAudio.ontimeupdate = function () {
          var d = vcAudio.duration || 0, c = vcAudio.currentTime || 0;
          if (d > 0 && d - c < 0.35) vcAudio.volume = Math.max(0, (d - c) / 0.35);
        };
      }
      vcAudio.src = '/ann/' + key + '.mp3?v=' + ANN_V;
      var p = vcAudio.play(); if (p && p.catch) p.catch(function () { step(); });
    }
    vcRot.stepFn = step;
    step();
    vcSyncState();
  }
  vcAudio.onended = function () {
    if (vcRot.announcing && vcRot.stepFn) vcRot.stepFn();
    else if (vcRot.inSong && vcRot.started && !vcRot.paused) vcNextSong();
  };
  vcAudio.onerror = function () {
    if (vcRot.announcing && vcRot.stepFn) vcRot.stepFn();
    else if (vcRot.inSong && vcRot.started && !vcRot.paused) vcNextSong();
  };
  function vcSyncState() {
    if (!vcRot.started) return;
    var t = vcSongAt(vcRot.idx); if (!t) return;
    if (vcRot.paused) vcSetState('— ⏸ paused on #' + t.rank + ' ' + t.title);
    else if (vcRot.announcing) vcSetState('— 🎙 the DJ is calling #' + t.rank + ' ' + t.title + ' · ' + t.artist);
    else vcSetState('— ▶ playing #' + t.rank + ' ' + t.title + ' · ' + t.artist + (vcRot.soundOn ? '' : ' · 🔇 sound off'));
  }
  // ---- the Rolodex rings, drawn live on the canvas ----
  function vcEllip(s, maxw) {
    s = String(s);
    if (ctx.measureText(s).width <= maxw) return s;
    while (s.length > 3 && ctx.measureText(s + '…').width > maxw) s = s.slice(0, -1);
    return s + '…';
  }
  function vcText(s, x, y, size, color, weight, align, maxw) {
    ctx.save();
    ctx.font = (weight || 700) + ' ' + Math.round(size) + 'px Arial';
    ctx.fillStyle = color; ctx.textAlign = align || 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(maxw ? vcEllip(s, maxw) : String(s), x, y);
    ctx.restore();
  }
  function vcFocusLocal(from) {
    if (!vcChart.length || !vcRot.started || vcRot.paused) return -1;
    var cur = vcRot.idx, nxt = (vcRot.idx + 1) % vcChart.length;
    if (cur >= from && cur < from + 10) return cur - from;
    if (vcRot.inSong && nxt >= from && nxt < from + 10) {
      var d = vcAudio.duration || 0, c = vcAudio.currentTime || 0;
      if (d > 0 && d - c < 6) return nxt - from;
    }
    return -1;
  }
  function vcUpNext(from) {
    if (!vcChart.length || !vcRot.started || vcRot.paused) return false;
    var cur = vcRot.idx, nxt = (vcRot.idx + 1) % vcChart.length;
    if (vcRot.announcing) return cur >= from && cur < from + 10;
    if (vcRot.inSong) { var d = vcAudio.duration || 0, c = vcAudio.currentTime || 0; return d > 0 && d - c < 6 && nxt >= from && nxt < from + 10; }
    return false;
  }
  function vcDrawRing(cx, cy, rw, cardW, songs, ring, from, label) {
    var n = songs.length; if (!n) return;
    var stepA = Math.PI * 2 / n;
    var focus = vcFocusLocal(from);
    if (focus >= 0) {
      var want = -focus * stepA;
      var dA = ((want - ring.ang) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI;
      ring.ang += dA * 0.055;
    } else {
      ring.ang += ring.dir * 0.0016;
    }
    ctx.save();
    ctx.font = '800 ' + Math.round(cardW * 0.30) + 'px Arial';
    var lw = ctx.measureText(label).width + 30;
    var lx = cx - rw, ly = cy - cardW * 0.92;
    ctx.fillStyle = '#2b5cff'; roundRectPath(ctx, lx, ly - cardW * 0.20, lw, cardW * 0.40, cardW * 0.20); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + 15, ly + 1);
    ctx.restore();
    if (vcUpNext(from)) {
      ctx.save();
      ctx.font = '800 ' + Math.round(cardW * 0.24) + 'px Arial';
      var uw = ctx.measureText('UP NEXT').width + 24;
      var ux = cx + rw - uw, uy = ly;
      if (ux < lx + lw + 6) { ux = lx; uy = ly + cardW * 0.50; }
      ctx.fillStyle = '#f2c14e'; roundRectPath(ctx, ux, uy - cardW * 0.20, uw, cardW * 0.40, cardW * 0.20); ctx.fill();
      ctx.fillStyle = '#131313'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('UP NEXT', ux + uw / 2, uy + 1);
      ctx.restore();
    }
    var order = [];
    for (var i = 0; i < n; i++) order.push(i);
    order.sort(function (a, b) { return Math.cos(ring.ang + a * stepA) - Math.cos(ring.ang + b * stepA); });
    var frontI = 0, frontAbs = 1e9;
    for (var oi = 0; oi < n; oi++) {
      var i2 = order[oi];
      var a = ring.ang + i2 * stepA;
      var z = Math.cos(a);
      var wrapped = Math.atan2(Math.sin(a), Math.cos(a));
      if (Math.abs(wrapped) < frontAbs) { frontAbs = Math.abs(wrapped); frontI = i2; }
      var sc = 0.45 + 0.55 * ((z + 1) / 2);
      var cw = cardW * sc, chh = cw * 1.18;
      var x = cx + Math.sin(a) * rw, y = cy;
      var al = 0.30 + 0.70 * ((z + 1) / 2);
      var t = songs[i2];
      var img = vcCovers[t.id];
      ctx.save();
      ctx.globalAlpha = al;
      roundRectPath(ctx, x - cw / 2, y - chh / 2, cw, chh, Math.max(4, cw * 0.07)); ctx.clip();
      if (img && img.complete && img.naturalWidth) {
        var iw = img.naturalWidth, ih = img.naturalHeight, s2 = Math.max(cw / iw, chh / ih);
        ctx.drawImage(img, x - iw * s2 / 2, y - ih * s2 / 2, iw * s2, ih * s2);
      } else { ctx.fillStyle = '#1a2140'; ctx.fillRect(x - cw / 2, y - chh / 2, cw, chh); }
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = al;
      ctx.lineWidth = Math.max(1.5, cw * 0.03);
      ctx.strokeStyle = 'rgba(233,236,242,.35)';
      roundRectPath(ctx, x - cw / 2, y - chh / 2, cw, chh, Math.max(4, cw * 0.07)); ctx.stroke();
      ctx.restore();
      if (sc > 0.55) vcText('#' + t.rank, x, y + chh / 2 + cardW * 0.14, cardW * 0.16, 'rgba(233,236,242,' + (0.35 + 0.65 * ((z + 1) / 2)).toFixed(2) + ')', 800, 'center');
    }
    var ft = songs[frontI];
    var fa = ring.ang + frontI * stepA;
    var fsc = 0.45 + 0.55 * ((Math.cos(fa) + 1) / 2);
    var fcw = cardW * fsc, fch = fcw * 1.18;
    var fx = cx + Math.sin(fa) * rw;
    ctx.save();
    ctx.lineWidth = Math.max(2.5, fcw * 0.035); ctx.strokeStyle = '#f2c14e';
    roundRectPath(ctx, fx - fcw / 2, cy - fch / 2, fcw, fch, Math.max(4, fcw * 0.07)); ctx.stroke();
    ctx.restore();
    var playing = vcRot.started && vcSongAt(vcRot.idx) === ft;
    var capY = cy + fch / 2 + cardW * 0.36;
    vcText((playing ? '▶ #' : '#') + ft.rank + ' ' + ft.title, cx, capY, cardW * 0.235, playing ? '#f2c14e' : '#ffffff', 800, 'center', rw * 2.1);
    vcText(ft.artist, cx, capY + cardW * 0.28, cardW * 0.185, '#a7abb5', 600, 'center', rw * 2.1);
  }
  function vcDrawHostWindow(x, y, w, h) {
    ctx.save();
    var g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, '#101736'); g.addColorStop(1, '#060a20');
    roundRectPath(ctx, x, y, w, h, 14); ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    if (mode === 'frame') {
      ctx.save(); roundRectPath(ctx, x, y, w, h, 14); ctx.clip();
      drawCoverCtx(ctx, video, x, y, w, h);
      ctx.restore();
    } else {
      ctx.save();
      var gy = y + h * 0.97, R = w * 0.30;
      var grd = ctx.createRadialGradient(x + w / 2, gy, 6, x + w / 2, gy, R);
      grd.addColorStop(0, 'rgba(0,0,0,.4)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.translate(x + w / 2, gy); ctx.scale(1, 0.12); ctx.translate(-(x + w / 2), -gy);
      ctx.fillStyle = grd; ctx.fillRect(x + w / 2 - R, gy - R, R * 2, R * 2);
      ctx.restore();
      drawHostInto(x, y, w, h);
    }
    ctx.save();
    ctx.lineWidth = 4; ctx.strokeStyle = '#c9a227';
    roundRectPath(ctx, x, y, w, h, 14); ctx.stroke();
    ctx.restore();
    var name = (document.getElementById('vname').value || '').trim();
    var topic = (document.getElementById('vtopic').value || '').trim();
    if (name || topic) {
      var bh = h * 0.17, by = y + h - bh - 10, bw = Math.min(w * 0.72, w - 20);
      ctx.save();
      ctx.fillStyle = 'rgba(2,6,18,.78)'; roundRectPath(ctx, x + 10, by, bw, bh, 8); ctx.fill();
      ctx.fillStyle = '#f2c14e'; ctx.fillRect(x + 10, by, 6, bh);
      ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      if (name) { ctx.fillStyle = '#fff'; ctx.font = '800 ' + Math.round(bh * 0.34) + 'px Arial'; ctx.fillText(vcEllip(name, bw - 30), x + 26, by + bh * (topic ? 0.32 : 0.5)); }
      if (topic) { ctx.fillStyle = '#c9cdd6'; ctx.font = Math.round(bh * 0.26) + 'px Arial'; ctx.fillText(vcEllip(topic, bw - 30), x + 26, by + bh * (name ? 0.72 : 0.5)); }
      ctx.restore();
    }
  }
  function vcDrawLogoHeader(maxH) {
    if (vcLogo.complete && vcLogo.naturalWidth) {
      var lw = Math.min(W * 0.66, maxH * (vcLogo.naturalWidth / vcLogo.naturalHeight));
      var lh = lw * (vcLogo.naturalHeight / vcLogo.naturalWidth);
      ctx.drawImage(vcLogo, (W - lw) / 2, Math.max(8, (maxH - lh) / 2 + 4), lw, lh);
    } else {
      vcText('HOT TOP 20', W / 2, maxH / 2, maxH * 0.5, '#f2c14e', 900, 'center');
    }
  }
  function vcDrawNowPlaying(y) {
    var t = vcSongAt(vcRot.idx);
    if (vcRot.started && t) {
      var label = vcRot.announcing ? '🎙 DJ ANNOUNCING: #' + t.rank + ' — ' + t.title + ' · ' + t.artist
        : '🎵 NOW PLAYING: #' + t.rank + ' — ' + t.title + ' · ' + t.artist;
      vcText(label, W / 2, y, Math.min(W, H) * 0.030, '#f2c14e', 800, 'center', W * 0.94);
      if (vcRot.inSong) {
        var d = vcAudio.duration || 0, c = vcAudio.currentTime || 0;
        if (d > 0) {
          var bw = W * 0.5, bx = (W - bw) / 2, byy = y + Math.min(W, H) * 0.028;
          ctx.save();
          ctx.fillStyle = 'rgba(233,236,242,.18)'; roundRectPath(ctx, bx, byy, bw, 5, 3); ctx.fill();
          ctx.fillStyle = '#f2c14e'; roundRectPath(ctx, bx, byy, bw * Math.min(1, c / d), 5, 3); ctx.fill();
          ctx.restore();
        }
      }
    } else {
      vcText(vcChart.length ? '🎵 The rotation is loaded — hit ▶ Start the rotation when you\u2019re ready' : '🎵 Loading today\u2019s Top 20…', W / 2, y, Math.min(W, H) * 0.028, '#a7abb5', 700, 'center', W * 0.94);
    }
  }
  var vcTickN = 0;
  function vcDrawTemplate() {
    ctx.save(); ctx.clearRect(0, 0, W, H);
    var g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0a1030'); g.addColorStop(0.55, '#060b24'); g.addColorStop(1, '#04061a');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.restore();
    var A = vcChart.slice(0, 10), B = vcChart.slice(10, 20);
    var tall = H > W;
    if (vcTemplate === 'stage-stack') {
      vcDrawLogoHeader(H * 0.075);
      if (A.length) vcDrawRing(W / 2, H * 0.225, W * 0.335, Math.min(W * 0.165, H * 0.145), A, vcRingA, 0, 'TOP 10');
      vcDrawHostWindow(W * (tall ? 0.20 : 0.33), H * (tall ? 0.375 : 0.415), W * (tall ? 0.60 : 0.34), H * (tall ? 0.27 : 0.235));
      if (B.length) vcDrawRing(W / 2, H * 0.775, W * 0.335, Math.min(W * 0.165, H * 0.145), B, vcRingB, 10, '11 – 20');
      vcDrawNowPlaying(H * 0.955);
    } else if (vcTemplate === 'stage-split' && !tall) {
      vcDrawLogoHeader(H * 0.11);
      if (A.length) vcDrawRing(W * 0.165, H * 0.54, W * 0.105, W * 0.09, A, vcRingA, 0, 'TOP 10');
      if (B.length) vcDrawRing(W * 0.835, H * 0.54, W * 0.105, W * 0.09, B, vcRingB, 10, '11 – 20');
      vcDrawHostWindow(W * 0.315, H * 0.17, W * 0.37, H * 0.66);
      vcDrawNowPlaying(H * 0.925);
    } else if (tall) {
      // Phone screens (owner, Nov 6): the two rings sit ABOVE EACH
      // OTHER down the screen — TOP 10 over 11–20, each full width,
      // the same stack as the home Stage — never squeezed side by
      // side into one little strip.
      vcDrawLogoHeader(H * 0.085);
      vcDrawHostWindow(W * 0.13, H * 0.09, W * 0.74, H * 0.31);
      if (A.length) vcDrawRing(W / 2, H * 0.51, W * 0.335, W * 0.172, A, vcRingA, 0, 'TOP 10');
      if (B.length) vcDrawRing(W / 2, H * 0.76, W * 0.335, W * 0.172, B, vcRingB, 10, '11 – 20');
      vcDrawNowPlaying(H * 0.945);
    } else {
      vcDrawLogoHeader(H * 0.105);
      vcDrawHostWindow(W * 0.30, H * 0.125, W * 0.40, H * 0.40);
      if (A.length) vcDrawRing(W * 0.255, H * 0.70, W * 0.225, W * 0.098, A, vcRingA, 0, 'TOP 10');
      if (B.length) vcDrawRing(W * 0.745, H * 0.70, W * 0.225, W * 0.098, B, vcRingB, 10, '11 – 20');
      vcDrawNowPlaying(H * 0.945);
    }
    ctx.save();
    ctx.lineWidth = Math.max(5, H * 0.010); ctx.strokeStyle = '#c9a227'; ctx.strokeRect(5, 5, W - 10, H - 10);
    ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(233,236,242,.85)'; ctx.strokeRect(16, 16, W - 32, H - 32);
    ctx.restore();
    if (!vcChart.length) vcText('The Top 20 chart is loading…', W / 2, H * 0.55, Math.min(W, H) * 0.032, '#f2c14e', 800, 'center', W * 0.9);
    vcTickN++; if (vcTickN % 30 === 0) vcSyncState();
  }
  var composeFrameVc = composeFrame;
  composeFrame = function () {
    if (vcTemplate === 'set' || (guestOn && layoutMode === 'split')) { composeFrameVc(); return; }
    vcDrawTemplate();
    drawGuestWin();
  };
  </script>
  <script>
  // ---- Viewcast HOST INSET — picture-in-picture over a video ----
  // (Owner, Dec 4, 2026, from his screenshot of a reaction show: the
  // video fills the screen and the host sits in a small window at
  // the top-right, talking over it.) The background is any video —
  // a file off this phone, an artist's video already on Top 20, or
  // the live guest's camera. The host's own camera is the inset:
  // it lands top-right the moment PiP is on and the camera is
  // running, and he can move it to any corner and size it with a
  // slider, even mid-recording. The composite rides the same
  // canvas the recorder already captures, and the background
  // video's sound is mixed into the take next to his voice.
  var pipOn = false, pipKind = 'file', pipCornerPos = 'tr', pipSize = 0.24, pipSrcNode = null;
  var pipBgSet = true;
  var pipVid = document.getElementById('vpip');
  if (pipVid) pipVid.volume = 0.8;
  function pipSetBgMode(on) {
    pipBgSet = !!on;
    var b1 = document.getElementById('pipBgSetBtn'), b2 = document.getElementById('pipBgRoomBtn');
    if (b1) b1.style.borderColor = pipBgSet ? '#f2c14e' : '#2c3a6e';
    if (b2) b2.style.borderColor = pipBgSet ? '#2c3a6e' : '#f2c14e';
    pipSetStatus(pipBgSet ? 'Studio set behind you in your window — pick a set at the top (The Loft, The Library, Studio Side, Skyline Night).' : 'Your real room shows behind you in your window.');
  }
  var onRecStopPip2 = onRecStop;
  onRecStop = function () { onRecStopPip2(); var d = document.getElementById('dlBtn'), s = document.getElementById('shareBtn'); if (d) { d.disabled = !lastBlob; d.style.opacity = lastBlob ? 1 : .55; } if (s) { s.disabled = !lastBlob; s.style.opacity = lastBlob ? 1 : .55; } };
  function takeName() { var t = (document.getElementById('vtitle').value || 'viewcast').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); var ext = (lastBlob && lastBlob.type.indexOf('mp4') >= 0) ? 'mp4' : 'webm'; return (t || 'viewcast') + '.' + ext; }
  function downloadTake() { if (!lastBlob) return; var a = document.createElement('a'); a.href = URL.createObjectURL(lastBlob); a.download = takeName(); document.body.appendChild(a); a.click(); a.remove(); var s = document.getElementById('shareStatus'); if (s) s.textContent = 'Saved ' + a.download + ' to this phone — post it to YouTube, Facebook, anywhere.'; setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000); }
  async function shareTake() { var s = document.getElementById('shareStatus'); if (!lastBlob) return; var f = new File([lastBlob], takeName(), { type: lastBlob.type || 'video/webm' }); if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f], title: document.getElementById('vtitle').value || 'Viewcast' }); if (s) s.textContent = 'Shared.'; } catch (e) { if (s) s.textContent = 'Share closed — the take is still here, and Download works too.'; } } else if (s) s.textContent = 'This browser cannot share files straight to an app — use Download, then post the saved video.'; }
  function pipSetStatus(t) { var e = document.getElementById('pipStatus'); if (e) e.textContent = t; }
  function pipBgEl() { return pipKind === 'guest' ? document.getElementById('gremote') : pipVid; }
  function pipSyncBtn() {
    var b = document.getElementById('pipBtn');
    if (b) b.textContent = pipOn ? '🖼️ Picture-in-picture: ON — tap to turn off' : '🖼️ Start picture-in-picture';
  }
  function paintPipFrame() {
    ctx.save(); ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    var bg = pipBgEl();
    if (bg && bg.readyState >= 2) drawCoverCtx(ctx, bg, 0, 0, W, H);
    else {
      ctx.fillStyle = '#f2c14e'; ctx.font = '800 ' + Math.round(H * 0.034) + 'px Arial'; ctx.textAlign = 'center';
      ctx.fillText(pipKind === 'guest' ? 'Waiting for your guest — they fill this screen when they join' : 'Pick a video below — it fills this screen', W / 2, H / 2);
      ctx.textAlign = 'left';
    }
    var ar = (video.videoWidth && video.videoHeight) ? video.videoWidth / video.videoHeight : 16 / 9;
    var w = Math.round(W * pipSize), h = Math.round(w / ar);
    if (h > H * 0.62) { h = Math.round(H * 0.62); w = Math.round(h * ar); }
    var m = Math.round(W * 0.02), x, y;
    if (pipCornerPos === 'tr') { x = W - w - m; y = m; }
    else if (pipCornerPos === 'tl') { x = m; y = m; }
    else if (pipCornerPos === 'br') { x = W - w - m; y = H - h - m; }
    else { x = m; y = H - h - m; }
    if (stream && video.readyState >= 2) {
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
      if (pipBgSet && typeof mode !== 'undefined' && mode !== 'frame' && typeof vcPfW !== 'undefined' && vcPfW > 0 && backdropImg && backdropImg.naturalWidth) {
        drawCoverCtx(ctx, backdropImg, x, y, w, h);
        var sc2 = Math.min(w / vcPfW, h / vcPfH), dw2 = Math.round(vcPfW * sc2), dh2 = Math.round(vcPfH * sc2);
        try { ctx.drawImage(hostC, vcPfX, vcPfY, vcPfW, vcPfH, x + Math.round((w - dw2) / 2), y + h - dh2, dw2, dh2); } catch (e) { drawCoverCtx(ctx, video, x, y, w, h); }
      } else drawCoverCtx(ctx, video, x, y, w, h);
      ctx.restore();
      ctx.lineWidth = 5; ctx.strokeStyle = '#c9a227'; ctx.strokeRect(x, y, w, h);
      var nm = (document.getElementById('vname').value || 'DRL').trim() || 'DRL';
      ctx.font = '800 ' + Math.round(h * 0.11) + 'px Arial';
      var tw = ctx.measureText(nm).width + 18, th = Math.round(h * 0.17);
      ctx.fillStyle = 'rgba(2,6,18,.78)'; ctx.fillRect(x, y, tw, th);
      ctx.fillStyle = '#f2c14e'; ctx.textBaseline = 'middle'; ctx.fillText(nm, x + 9, y + th / 2 + 1); ctx.textBaseline = 'alphabetic';
    } else {
      ctx.save();
      ctx.setLineDash([10, 8]); ctx.lineWidth = 4; ctx.strokeStyle = '#c9a227'; ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
      ctx.fillStyle = '#f2c14e'; ctx.font = '800 ' + Math.round(h * 0.10) + 'px Arial'; ctx.textAlign = 'center';
      ctx.fillText('YOU — turn your camera on', x + w / 2, y + h / 2);
      ctx.textAlign = 'left'; ctx.restore();
    }
    ctx.restore();
    drawChrome();
  }
  var composeFramePip = composeFrame;
  composeFrame = function () { if (pipOn) { paintPipFrame(); return; } composeFramePip(); };
  var recAudioTrackPip = recAudioTrack;
  recAudioTrack = function () {
    if (pipOn && pipKind !== 'guest' && pipVid) {
      try {
        if (!mixCtx) {
          mixCtx = new (window.AudioContext || window.webkitAudioContext)();
          mixDest = mixCtx.createMediaStreamDestination();
          if (stream) mixCtx.createMediaStreamSource(stream).connect(mixDest);
        }
        if (!pipSrcNode) {
          pipSrcNode = mixCtx.createMediaElementSource(pipVid);
          pipSrcNode.connect(mixCtx.destination);
          pipSrcNode.connect(mixDest);
        }
        if (mixCtx.state === 'suspended') mixCtx.resume();
        var t0 = recAudioTrackPip();
        if (t0 && t0 !== micTrack) return t0;
        return mixDest.stream.getAudioTracks()[0];
      } catch (e) {}
    }
    return recAudioTrackPip();
  };
  function pipToggle() {
    pipOn = !pipOn;
    pipSyncBtn();
    if (pipOn) {
      var bg = pipBgEl();
      if (bg && pipKind !== 'guest' && bg.src) { try { bg.play(); } catch (e) {} }
      pipSetStatus(stream ? 'Picture-in-picture is ON — you are in the corner. Record when you are ready.' : 'Picture-in-picture is ON — turn your camera on and you land in the corner automatically.');
    } else {
      if (pipVid) { try { pipVid.pause(); } catch (e) {} }
      pipSetStatus('Picture-in-picture off — the studio sets are back. Pick a video any time to run it again.');
    }
  }
  function pipUseFile(files) {
    if (!files || !files[0]) return;
    pipKind = 'file';
    pipVid.src = URL.createObjectURL(files[0]);
    pipVid.play();
    pipOn = true; pipSyncBtn();
    pipSetStatus('Your video fills the screen and loops behind you. You are the corner window — record when ready.');
    setStatus('Picture-in-picture on — your video is the big picture, you are in the corner.');
  }
  function pipUseSite(sel) {
    if (!sel.value) return;
    pipKind = 'site';
    pipVid.src = sel.value;
    pipVid.play();
    pipOn = true; pipSyncBtn();
    pipSetStatus('That artist\u2019s video fills the screen and loops behind you. You are the corner window — record when ready.');
    setStatus('Picture-in-picture on — the artist\u2019s video is the big picture, you are in the corner.');
  }
  function pipUseGuest() {
    pipKind = 'guest';
    pipOn = true; pipSyncBtn();
    pipSetStatus(guestOn ? 'Your guest fills the screen — you are in the corner, talking to them.' : 'Your guest fills this screen the moment they join on your invite link (panel below). You stay in your corner.');
    setStatus('Picture-in-picture on — your guest is the big picture, you are in the corner.');
  }
  function pipPlayPause() {
    if (pipKind === 'guest') { pipSetStatus('The guest picture is live — there is nothing to pause.'); return; }
    var b = document.getElementById('pipPlayBtn');
    if (pipVid.paused) { pipVid.play(); if (b) b.textContent = '⏸ Pause the video'; }
    else { pipVid.pause(); if (b) b.textContent = '▶ Play the video'; }
  }
  function pipSetCorner(c) {
    pipCornerPos = c;
    var btns = document.querySelectorAll('.pipCorner');
    for (var i = 0; i < btns.length; i++) btns[i].style.borderColor = (btns[i].getAttribute('data-c') === c) ? '#f2c14e' : '#2c3a6e';
  }
  function pipSetSize(v) {
    pipSize = Math.max(0.10, Math.min(0.5, (parseInt(v, 10) || 24) / 100));
    document.getElementById('pipSizePct').textContent = v + '%';
  }
  function pipSetVol(v) {
    if (pipVid) pipVid.volume = (parseInt(v, 10) || 0) / 100;
    document.getElementById('pipVolPct').textContent = v + '%';
  }
  </script>`));
});

app.post("/admin/viewcast/upload", requireAdmin, viewcastUpload.single("video"), async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: "No video came through — record a take and try again." });
  const title = String(req.body.title || "").trim().slice(0, 120) || "Viewcast episode";
  const backdrop = VIEWCAST_KEYS.includes(req.body.backdrop) ? req.body.backdrop : "graffiti";
  const stamp = Date.now();
  const mp4Name = `episode-${stamp}.mp4`;
  const posterName = `episode-${stamp}.jpg`;
  const mp4Path = path.join(VIEWCAST_UP, mp4Name);
  const posterPath = path.join(VIEWCAST_UP, posterName);
  try {
    await buildEpisodeFiles(req.file.path, mp4Path, posterPath);
  } catch {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(500).json({ ok: false, error: "That take couldn't be processed — try a shorter one." });
  }
  try { fs.unlinkSync(req.file.path); } catch {}
  const info = db.prepare("INSERT INTO viewcast_episodes (title, backdrop, file_path, poster_path, duration_sec) VALUES (?, ?, ?, ?, ?)")
    .run(title, backdrop, `/uploads/viewcast/${mp4Name}`, `/uploads/viewcast/${posterName}`, episodeDuration(mp4Path));
  mirrorUpload(mp4Path);
  mirrorUpload(posterPath);
  snapshotDbSoon();
  res.json({ ok: true, id: info.lastInsertRowid });
});

app.post("/admin/viewcast/toggle", requireAdmin, (req, res) => {
  const ep = db.prepare("SELECT * FROM viewcast_episodes WHERE id = ?").get(req.body.id);
  if (ep) db.prepare("UPDATE viewcast_episodes SET status = ? WHERE id = ?").run(ep.status === "live" ? "hidden" : "live", ep.id);
  res.redirect("/admin/viewcast");
});

app.post("/admin/viewcast/delete", requireAdmin, (req, res) => {
  const ep = db.prepare("SELECT * FROM viewcast_episodes WHERE id = ?").get(req.body.id);
  if (ep) {
    db.prepare("DELETE FROM viewcast_episodes WHERE id = ?").run(ep.id);
    for (const p of [ep.file_path, ep.poster_path]) {
      if (p) { try { fs.unlinkSync(path.join(PUBLIC_DIR, p)); } catch {} }
    }
    snapshotDbSoon();
  }
  res.redirect("/admin/viewcast");
});

/* ----- Viewcast Stage templates: the LIVE Top 20 inside the studio -----
   The Stage templates run the real National Overall Top 20 — the same
   list the home Stage plays (stagePlaylist). Song audio and cover art
   are proxied through these routes so the studio canvas and its
   WebAudio recording mix stay same-origin clean: a bucket redirect
   would taint the canvas (killing captureStream) and silence the
   audio graph for any song whose file lives only in the bucket. */
app.get("/admin/viewcast/stage.json", requireAdmin, (req, res) => {
  const date = latestChartDate(db);
  const list = date ? stagePlaylist(OVERALL, date) : [];
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true, date,
    list: list.map((t) => ({
      id: t.id, rank: t.rank, title: t.title, artist: t.artist, craft: t.craft,
      days: t.days, fresh: t.fresh, pick: t.pick, demo: t.demo,
      cover: "/admin/viewcast/cover/" + t.id,
      audio: "/admin/viewcast/track/" + t.id,
    })),
  });
});
async function viewcastMedia(req, res, field) {
  const row = db.prepare("SELECT audio_path, cover_path FROM songs WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).end();
  const stored = String((field === "audio" ? row.audio_path : row.cover_path) || "");
  const rel = stored.replace(/^\/+/, "");
  if (!rel || rel.includes("..")) return res.status(404).end();
  const local = path.join(PUBLIC_DIR, rel);
  if (fs.existsSync(local)) return res.sendFile(local);
  if (rel.startsWith("uploads/") && storage.configured()) {
    try {
      const buf = await storage.getObject(rel);
      if (buf) {
        const ext = (rel.split(".").pop() || "").toLowerCase();
        const types = { mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", flac: "audio/flac", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
        res.set("Cache-Control", "no-store");
        return res.type(types[ext] || "application/octet-stream").send(buf);
      }
    } catch (e) { /* fall through to 404 */ }
  }
  return res.status(404).end();
}
app.get("/admin/viewcast/track/:id", requireAdmin, (req, res) => viewcastMedia(req, res, "audio"));
app.get("/admin/viewcast/cover/:id", requireAdmin, (req, res) => viewcastMedia(req, res, "cover"));

let _tbHtml=null;
app.get("/throwback", (req, res) => {
  if(!_tbHtml){ let b64=""; for(let i=1;i<=9;i++) b64+=require("./throwback-data-"+i+".js");
    _tbHtml=Buffer.from(b64,"base64").toString("utf8"); }
  res.type("html").send(_tbHtml);
});
app.get("/viewcast", (req, res) => {
  const eps = db.prepare("SELECT * FROM viewcast_episodes WHERE status = 'live' ORDER BY id DESC").all();
  const cards = eps.map((ep) => `
    <a class="panel" href="/viewcast/${ep.id}" style="display:block;text-decoration:none;color:inherit;padding:0;overflow:hidden">
      ${ep.poster_path ? `<img src="${esc(ep.poster_path)}" alt="" style="width:100%;display:block;aspect-ratio:16/9;object-fit:cover">` : ""}
      <div style="padding:12px 14px"><strong>${esc(ep.title)}</strong><br>
      <span style="color:#8a8f99;font-size:12.5px">${esc(String(ep.created_at).slice(0, 10))}${ep.duration_sec ? " · " + Math.round(ep.duration_sec) + "s" : ""} · the ${esc(VIEWCAST_SETS[ep.backdrop] ? VIEWCAST_SETS[ep.backdrop].label : "Podcast Studio")} set</span></div>
    </a>`).join("");
  res.send(layout("Viewcast", "viewcast", `
  <h1>🎙️ Viewcast</h1>
  <p style="color:#c9cdd6">The talk of Top 20 — the uploads, the artists, and what's hot this week, filmed right here in the Viewcast studio.</p>
  ${eps.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px">${cards}</div>` : `<div class="panel"><p style="margin:4px 0">The first episode is on its way — check back soon.</p></div>`}`));
});

app.get("/viewcast/:id", (req, res) => {
  const ep = db.prepare("SELECT * FROM viewcast_episodes WHERE id = ? AND status = 'live'").get(req.params.id);
  if (!ep) return res.status(404).send(layout("Not found", "viewcast", `<div class="panel"><h2>That episode isn't up.</h2><p><a href="/viewcast" style="color:#f2c14e">Back to Viewcast</a></p></div>`));
  res.send(layout(ep.title, "viewcast", `
  <p><a href="/viewcast" style="color:#f2c14e">← All episodes</a></p>
  <h1 style="font-size:24px">${esc(ep.title)}</h1>
  <video controls playsinline preload="metadata" ${ep.poster_path ? `poster="${esc(ep.poster_path)}"` : ""} src="${esc(ep.file_path)}" style="width:100%;border-radius:12px;background:#000"></video>
  <p style="color:#8a8f99;font-size:13px">Filmed ${esc(String(ep.created_at).slice(0, 10))} in the ${esc(VIEWCAST_SETS[ep.backdrop] ? VIEWCAST_SETS[ep.backdrop].label : "Podcast Studio")} set on Viewcast.</p>`,
    { meta: { title: `${ep.title} — Viewcast`, description: "Watch this Viewcast episode on Top 20.", type: "video.other" } }));
});

/* ------------------- Viewcast guest interviews ---------------------------
   (Owner, Nov 1, 2026.) The free one-guest interview. The owner presses
   "Invite a guest" in the studio and gets a link; the guest opens it on
   any phone or computer — no account, no app — taps Join, and their
   camera connects straight to the studio, phone-to-phone (WebRTC). This
   server only introduces the two sides: a tiny in-memory signal relay
   (rooms live in RAM and expire after 2 hours; the video itself never
   passes through the site, so it costs nothing to run). Public STUN helps
   the phones find each other; a home network that blocks direct links
   entirely will show the guest a plain "couldn't connect" — the fix for
   those is a relay service, deliberately not wired in at $0 scope. */

const vcRooms = new Map();
function vcRoom(code) {
  const r = vcRooms.get(code);
  if (!r) return null;
  if (Date.now() - r.created > 2 * 3600 * 1000) { vcRooms.delete(code); return null; }
  return r;
}
setInterval(() => { for (const code of [...vcRooms.keys()]) vcRoom(code); }, 10 * 60 * 1000).unref();

app.post("/admin/viewcast/room", requireAdmin, (req, res) => {
  const code = crypto.randomBytes(4).toString("hex");
  vcRooms.set(code, { created: Date.now(), hostQ: [], guestQ: [], hostSeen: 0, guestSeen: 0, guestJoined: false });
  res.json({ ok: true, code, url: `/viewcast/join/${code}` });
});

app.post("/api/viewcast/signal/:code", (req, res) => {
  const room = vcRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false });
  const from = req.body && req.body.from === "host" ? "host" : "guest";
  const msg = req.body && req.body.msg;
  if (!msg || !msg.type) return res.status(400).json({ ok: false });
  if (from === "guest" && msg.type === "hello") room.guestJoined = true;
  (from === "host" ? room.guestQ : room.hostQ).push(msg);
  res.json({ ok: true });
});

app.get("/api/viewcast/poll/:code/:role", (req, res) => {
  const room = vcRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false });
  const role = req.params.role === "host" ? "host" : "guest";
  const now = Date.now();
  if (role === "host") room.hostSeen = now; else room.guestSeen = now;
  const q = role === "host" ? room.hostQ : room.guestQ;
  const msgs = q.splice(0, q.length);
  res.json({
    ok: true,
    msgs,
    peerSeen: (role === "host" ? room.guestSeen : room.hostSeen) > now - 6000,
    peerJoined: role === "host" ? room.guestJoined : true,
  });
});

app.get("/viewcast/join/:code", (req, res) => {
  const room = vcRoom(req.params.code);
  if (!room) {
    return res.status(404).send(layout("Link expired", "viewcast", `
    <div class="panel" style="text-align:center">
      <h2 style="margin-top:0">This interview link has expired</h2>
      <p style="color:#c9cdd6">Links last two hours. Ask the host to open the Viewcast studio and send you a fresh one.</p>
    </div>`));
  }
  res.send(layout("Join the interview", "viewcast", `
  <div style="text-align:center">
    <h1>🎙️ You're invited to Viewcast</h1>
    <p style="color:#c9cdd6">You've been invited to a live interview on Top 20. No account, no app — just tap Join, let your browser use your camera, and you're on.</p>
  </div>
  <div class="panel">
    <div style="position:relative">
      <video id="gfeed" autoplay playsinline style="width:100%;border-radius:10px;background:#000;display:block"></video>
      <video id="gself" autoplay playsinline muted style="position:absolute;right:10px;bottom:10px;width:26%;border-radius:8px;border:2px solid #c9a227;background:#000"></video>
    </div>
    <p id="gstatus" style="color:#f2c14e;margin:10px 0 4px">Tap Join when you're ready.</p>
    <p style="text-align:center;margin:10px 0 2px">
      <button type="button" id="gjoin" onclick="joinCall()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:13px 22px;font-weight:800;font-size:16px;cursor:pointer">🎥 Join the interview</button>
      <button type="button" id="gleave" onclick="leaveCall()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:13px 18px;font-weight:700;cursor:pointer;opacity:.55">Leave</button>
    </p>
    <p style="color:#8a8f99;font-size:12.5px;text-align:center">Good light on your face and a quiet spot make you look and sound your best. Your camera connects straight to the studio — nothing is recorded unless the host records it.</p>
  </div>
  <script>
  var CODE = ${JSON.stringify(req.params.code)};
  var pc = null, myStream = null, pollTimer = null, joined = false;
  function gset(t) { document.getElementById('gstatus').textContent = t; }
  async function gsend(msg) {
    try { await fetch('/api/viewcast/signal/' + CODE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'guest', msg: msg }) }); } catch (e) {}
  }
  async function gpoll() {
    try {
      var r = await fetch('/api/viewcast/poll/' + CODE + '/guest');
      if (!r.ok) { gset('This link has expired — ask the host for a fresh one.'); clearInterval(pollTimer); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await ghandle(j.msgs[i]);
    } catch (e) {}
  }
  async function ghandle(msg) {
    if (!pc) return;
    try {
      if (msg.type === 'offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
        var ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        gsend({ type: 'answer', data: ans });
        gset('Connecting…');
      } else if (msg.type === 'ice') {
        if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data));
      } else if (msg.type === 'bye') {
        gset('The host ended the interview. Thanks for coming on!');
      }
    } catch (e) {}
  }
  async function joinCall() {
    if (joined) return;
    try {
      myStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
    } catch (e) { gset('The camera did not open — allow camera access for this site, then tap Join again.'); return; }
    document.getElementById('gself').srcObject = myStream;
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    myStream.getTracks().forEach(function (t) { pc.addTrack(t, myStream); });
    pc.ontrack = function (ev) { document.getElementById('gfeed').srcObject = ev.streams[0]; };
    pc.onicecandidate = function (ev) { if (ev.candidate) gsend({ type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') gset('You are ON — the studio sees and hears you. Say hello!');
      else if (pc.connectionState === 'failed') gset('The connection could not get through your network. Try a different Wi-Fi or mobile data, then rejoin.');
      else if (pc.connectionState === 'disconnected') gset('Connection dropped — tap Leave, then Join again.');
    };
    joined = true;
    await gsend({ type: 'hello' });
    pollTimer = setInterval(gpoll, 900);
    gpoll();
    document.getElementById('gjoin').disabled = true;
    var lv = document.getElementById('gleave'); lv.disabled = false; lv.style.opacity = 1;
    gset('Waiting for the host to bring you in…');
  }
  function leaveCall() {
    gsend({ type: 'bye' });
    if (pollTimer) clearInterval(pollTimer);
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    if (myStream) { myStream.getTracks().forEach(function (t) { t.stop(); }); myStream = null; }
    joined = false;
    document.getElementById('gjoin').disabled = false;
    var lv = document.getElementById('gleave'); lv.disabled = true; lv.style.opacity = .55;
    gset('You left the interview. Tap Join to come back in.');
  }
  </script>`));
});


/* ------------------- TOP 20 INTERVIEW MODE ------------------------------
   (Owner, Nov 16, 2026.) A sibling of the Viewcast studio, built on the
   same machinery: the same canvas compositing + segmentation cutout, the
   same guest-room signal relay (vcRooms above — the guest seat needs NO
   Top 20 profile, account, or artist record, ever), the same episode
   upload/post door, the same WebAudio mix idea. What is different is the
   shape of the show, and it is Dale's shape:
   - ONE dedicated backdrop (Panel Room) — never the Viewcast roster —
     framed once so it looks perfect no matter who sits in the host seat.
   - The guest rides in a picture-in-picture window over the host frame.
   - RECORD first: the composed show (host + guest + media breaks, one
     mixed audio) records exactly like a Viewcast take and posts through
     the same episode door.
   - A LIVE button: the host browser publishes that same composed stream
     to a public watch page over the same kind of in-memory signal relay
     (one peer connection per viewer, straight from the host's browser —
     $0 to run; the honest limit is the host's own upload speed, so it
     suits a roomful of viewers, not a stadium).
   - MEDIA BREAK: the host plays the guest artist's song or profile
     video off their Top 20 profile (optional picker — never a gate), OR
     premieres a fresh file loaded right in the studio that is NOT on
     Top 20 yet. A song fills the screen with its cover and a music-
     video-style lower-third (title + artist at the bottom). A video
     fades in full-screen; while any break plays, host and guest mics
     are OUT of the show mix (the audience hears the media only) while
     host and guest still hear each other off-air. A song hands the show
     back when it ends; a video HOLDS at its end until the host presses
     BACK TO SET. A studio-loaded file plays in the show ONLY — it never
     enters the chart/upload pipeline; chart uploads still go through
     the artist upload door. */

/* ----- live watch rooms (in-memory signal relay, same pattern as the
   guest rooms: RAM only, expire after 2 hours, media never touches the
   server) ----- */
const ivLiveRooms = new Map();
function ivLiveRoom(code) {
  const r = ivLiveRooms.get(code);
  if (!r) return null;
  if (Date.now() - r.created > 2 * 3600 * 1000) { ivLiveRooms.delete(code); return null; }
  return r;
}
setInterval(() => { for (const code of [...ivLiveRooms.keys()]) ivLiveRoom(code); }, 10 * 60 * 1000).unref();

app.post("/admin/interview/live", requireAdmin, (req, res) => {
  const code = crypto.randomBytes(4).toString("hex");
  ivLiveRooms.set(code, { created: Date.now(), hostQ: [], viewers: new Map(), hostSeen: 0 });
  res.json({ ok: true, code, url: `/interview/watch/${code}` });
});

app.post("/api/interview/live/signal/:code", (req, res) => {
  const room = ivLiveRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false });
  const from = req.body && req.body.from === "host" ? "host" : "viewer";
  const viewer = String((req.body && req.body.viewer) || "").replace(/[^a-z0-9]/gi, "").slice(0, 16);
  const msg = req.body && req.body.msg;
  if (!msg || !msg.type || !viewer) return res.status(400).json({ ok: false });
  if (from === "viewer") {
    if (!room.viewers.has(viewer)) room.viewers.set(viewer, { q: [], seen: 0 });
    room.viewers.get(viewer).seen = Date.now();
    room.hostQ.push({ viewer, msg });
  } else {
    const v = room.viewers.get(viewer);
    if (v) v.q.push(msg);
  }
  res.json({ ok: true });
});

app.get("/api/interview/live/poll/:code/host", (req, res) => {
  const room = ivLiveRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false });
  room.hostSeen = Date.now();
  const msgs = room.hostQ.splice(0, room.hostQ.length);
  const now = Date.now();
  const viewers = [...room.viewers.entries()].filter(([, v]) => v.seen > now - 15000).map(([id]) => id);
  res.json({ ok: true, msgs, viewers });
});

app.get("/api/interview/live/poll/:code/viewer", (req, res) => {
  const room = ivLiveRoom(req.params.code);
  if (!room) return res.status(404).json({ ok: false });
  const viewer = String(req.query.viewer || "").replace(/[^a-z0-9]/gi, "").slice(0, 16);
  if (!viewer) return res.status(400).json({ ok: false });
  if (!room.viewers.has(viewer)) room.viewers.set(viewer, { q: [], seen: 0 });
  const v = room.viewers.get(viewer);
  v.seen = Date.now();
  const msgs = v.q.splice(0, v.q.length);
  res.json({ ok: true, msgs, hostSeen: room.hostSeen > Date.now() - 8000 });
});

/* ----- media-break picker: the artist's own Top 20 media (optional —
   the studio also premieres fresh files with no profile at all) ----- */
app.get("/admin/interview/artists", requireAdmin, (req, res) => {
  const q = String(req.query.q || "").trim();
  const rows = db.prepare(
    `SELECT u.id, u.name, u.city, u.state,
       (SELECT COUNT(*) FROM songs s WHERE s.artist_id = u.id AND s.status = 'live') AS songs,
       (SELECT COUNT(*) FROM videos v WHERE v.artist_id = u.id) AS has_video
     FROM users u
     WHERE u.id IN (SELECT artist_id FROM songs WHERE status = 'live')
       AND (? = '' OR u.name LIKE ?)
     ORDER BY u.name LIMIT 30`
  ).all(q, "%" + q + "%");
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, artists: rows });
});

app.get("/admin/interview/artist/:id/media", requireAdmin, (req, res) => {
  const artist = db.prepare("SELECT id, name FROM users WHERE id = ?").get(req.params.id);
  if (!artist) return res.status(404).json({ ok: false });
  const songs = db.prepare("SELECT id, title, genre FROM songs WHERE artist_id = ? AND status = 'live' ORDER BY id").all(artist.id)
    .map((s) => ({ id: s.id, title: s.title, genre: s.genre, audio: `/admin/interview/track/${s.id}`, cover: `/admin/interview/cover/${s.id}` }));
  const v = db.prepare(
    `SELECT v.id, v.kind, s.title AS song_title FROM videos v JOIN songs s ON s.id = v.song_id
     WHERE v.artist_id = ? ORDER BY v.id DESC LIMIT 1`
  ).get(artist.id);
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true, artist: { id: artist.id, name: artist.name }, songs,
    video: v ? { id: v.id, kind: v.kind, title: v.song_title, url: `/admin/interview/video/${v.id}` } : null,
  });
});

app.get("/admin/interview/track/:id", requireAdmin, (req, res) => viewcastMedia(req, res, "audio"));
app.get("/admin/interview/cover/:id", requireAdmin, (req, res) => viewcastMedia(req, res, "cover"));

async function interviewVideoFile(req, res) {
  const row = db.prepare("SELECT video_path FROM videos WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).end();
  const rel = String(row.video_path || "").replace(/^\/+/, "");
  if (!rel || rel.includes("..")) return res.status(404).end();
  const local = path.join(PUBLIC_DIR, rel);
  if (fs.existsSync(local)) return res.sendFile(local);
  /* Dec 16, 2026 (Render memory kill): stream from the bucket via
     signed redirect — never load a whole video into RAM. */
  if (rel.startsWith("uploads/") && storage.configured()) {
    const url = storage.presignGet(rel, 3600);
    if (url) { res.set("Cache-Control", "no-store"); return res.redirect(url); }
  }
  return res.status(404).end();
}
app.get("/admin/interview/video/:id", requireAdmin, interviewVideoFile);

/* ----- the guest seat: same vcRooms relay as Viewcast, interview dress.
   No profile, no account, no artist record — the link is the whole key. */
app.get("/interview/join/:code", (req, res) => {
  const room = vcRoom(req.params.code);
  if (!room) {
    return res.status(404).send(layout("Link expired", "viewcast", `
    <div class="panel" style="text-align:center">
      <h2 style="margin-top:0">This interview link has expired</h2>
      <p style="color:#c9cdd6">Links last two hours. Ask the host to open Interview Mode in Top 20 and send you a fresh one.</p>
    </div>`));
  }
  res.send(layout("Join your Top 20 interview", "viewcast", `
  <div style="text-align:center">
    <h1>🎙️ You are invited — Top 20 Interview</h1>
    <p style="color:#c9cdd6">You are about to sit down for a live interview on Top 20. No account, no app, nothing to download — just tap Join, let your browser use your camera, and you are on. The host may play your song or a video during the interview; when that happens it takes the full screen, just like a music video channel.</p>
  </div>
  <div class="panel">
    <div style="position:relative">
      <video id="gfeed" autoplay playsinline style="width:100%;border-radius:10px;background:#000;display:block"></video>
      <video id="gself" autoplay playsinline muted style="position:absolute;right:10px;bottom:10px;width:26%;border-radius:8px;border:2px solid #c9a227;background:#000"></video>
    </div>
    <p id="gstatus" style="color:#f2c14e;margin:10px 0 4px">Tap Join when you are ready.</p>
    <p style="text-align:center;margin:10px 0 2px">
      <button type="button" id="gjoin" onclick="joinCall()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:13px 22px;font-weight:800;font-size:16px;cursor:pointer">🎥 Join the interview</button>
      <button type="button" id="gleave" onclick="leaveCall()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:13px 18px;font-weight:700;cursor:pointer;opacity:.55">Leave</button>
    </p>
    <p style="color:#8a8f99;font-size:12.5px;text-align:center">Good light on your face and a quiet spot make you look and sound your best. Your camera connects straight to the studio — nothing is recorded unless the host records it.</p>
  </div>
  <script>
  var CODE = ${JSON.stringify(req.params.code)};
  var pc = null, myStream = null, pollTimer = null, joined = false;
  function gset(t) { document.getElementById('gstatus').textContent = t; }
  async function gsend(msg) {
    try { await fetch('/api/viewcast/signal/' + CODE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'guest', msg: msg }) }); } catch (e) {}
  }
  async function gpoll() {
    try {
      var r = await fetch('/api/viewcast/poll/' + CODE + '/guest');
      if (!r.ok) { gset('This link has expired — ask the host for a fresh one.'); clearInterval(pollTimer); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await ghandle(j.msgs[i]);
    } catch (e) {}
  }
  async function ghandle(msg) {
    if (!pc) return;
    try {
      if (msg.type === 'offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
        var ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        gsend({ type: 'answer', data: ans });
        gset('Connecting…');
      } else if (msg.type === 'ice') {
        if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data));
      } else if (msg.type === 'bye') {
        gset('The host ended the interview. Thanks for coming on!');
      }
    } catch (e) {}
  }
  async function joinCall() {
    if (joined) return;
    try {
      myStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
    } catch (e) { gset('The camera did not open — allow camera access for this site, then tap Join again.'); return; }
    document.getElementById('gself').srcObject = myStream;
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    myStream.getTracks().forEach(function (t) { pc.addTrack(t, myStream); });
    pc.ontrack = function (ev) { document.getElementById('gfeed').srcObject = ev.streams[0]; };
    pc.onicecandidate = function (ev) { if (ev.candidate) gsend({ type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') gset('You are ON — the studio sees and hears you. Say hello!');
      else if (pc.connectionState === 'failed') gset('The connection could not get through your network. Try a different Wi-Fi or mobile data, then rejoin.');
      else if (pc.connectionState === 'disconnected') gset('Connection dropped — tap Leave, then Join again.');
    };
    joined = true;
    await gsend({ type: 'hello' });
    pollTimer = setInterval(gpoll, 900);
    gpoll();
    document.getElementById('gjoin').disabled = true;
    var lv = document.getElementById('gleave'); lv.disabled = false; lv.style.opacity = 1;
    gset('Waiting for the host to bring you in…');
  }
  function leaveCall() {
    gsend({ type: 'bye' });
    if (pollTimer) clearInterval(pollTimer);
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    if (myStream) { myStream.getTracks().forEach(function (t) { t.stop(); }); myStream = null; }
    joined = false;
    document.getElementById('gjoin').disabled = false;
    var lv = document.getElementById('gleave'); lv.disabled = true; lv.style.opacity = .55;
    gset('You left the interview. Tap Join to come back in.');
  }
  </script>`));
});

/* ----- the public watch page for the LIVE button ----- */
app.get("/interview/watch/:code", (req, res) => {
  const room = ivLiveRoom(req.params.code);
  if (!room) {
    return res.status(404).send(layout("Show not found", "viewcast", `
    <div class="panel" style="text-align:center">
      <h2 style="margin-top:0">This live link is not running</h2>
      <p style="color:#c9cdd6">The show may have ended, or the link has expired. Live interview links last two hours from when the host makes them.</p>
    </div>`));
  }
  res.send(layout("Top 20 Interview — LIVE", "viewcast", `
  <div style="text-align:center">
    <h1>🔴 Top 20 Interview — LIVE</h1>
    <p style="color:#c9cdd6">A live interview from the Top 20 studio. Press play if the picture does not start on its own.</p>
  </div>
  <div class="panel">
    <video id="wfeed" autoplay playsinline controls style="width:100%;border-radius:10px;background:#000;display:block"></video>
    <p id="wstatus" style="color:#f2c14e;margin:10px 0 4px">Connecting to the show…</p>
  </div>
  <script>
  var CODE = ${JSON.stringify(req.params.code)};
  var VID = Math.random().toString(16).slice(2, 10);
  var pc = null, pollTimer = null;
  function wset(t) { document.getElementById('wstatus').textContent = t; }
  async function wsend(msg) {
    try { await fetch('/api/interview/live/signal/' + CODE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'viewer', viewer: VID, msg: msg }) }); } catch (e) {}
  }
  async function wpoll() {
    try {
      var r = await fetch('/api/interview/live/poll/' + CODE + '/viewer?viewer=' + VID);
      if (!r.ok) { wset('This live link has expired.'); clearInterval(pollTimer); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await whandle(j.msgs[i]);
    } catch (e) {}
  }
  async function whandle(msg) {
    if (!pc) return;
    try {
      if (msg.type === 'offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
        var ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        wsend({ type: 'answer', data: ans });
      } else if (msg.type === 'ice') {
        if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data));
      } else if (msg.type === 'bye') {
        wset('The show has ended — thanks for watching!');
      }
    } catch (e) {}
  }
  function startWatch() {
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    pc.ontrack = function (ev) { var v = document.getElementById('wfeed'); if (v.srcObject !== ev.streams[0]) { v.srcObject = ev.streams[0]; } };
    pc.onicecandidate = function (ev) { if (ev.candidate) wsend({ type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'connected') wset('● LIVE — you are watching the interview as it happens.');
      else if (pc.connectionState === 'failed') wset('The connection could not get through your network. Try a different Wi-Fi or mobile data, then reload.');
      else if (pc.connectionState === 'disconnected') wset('Connection dropped — reload the page to come back in.');
    };
    wsend({ type: 'hello' });
    pollTimer = setInterval(wpoll, 900);
    wpoll();
  }
  startWatch();
  </script>`));
});

/* ----- the interview studio (admin) ----- */
app.get("/admin/interview", requireAdmin, (req, res) => {
  res.send(layout("Interview Studio", "viewcast", `
  <p><a href="/admin/placements" style="color:#f2c14e">← Chart placements</a> · <a href="/admin/viewcast" style="color:#f2c14e">Viewcast Studio</a></p>
  <h1>🎙️ Top 20 Interview Mode</h1>
  <p style="color:#c9cdd6">Your interview set is always the Panel Room — one backdrop, framed once, so it looks perfect every time no matter who sits in the host seat. Invite a guest by link (they need nothing but their phone — no Top 20 profile, no account), record the show, go live, and play their song or video in a media break, music-video-channel style.</p>
  <div class="panel">
    <canvas id="istage" width="1280" height="720" style="width:100%;border-radius:10px;background:#000;display:block"></canvas>
    <p id="ivSegWarn" style="display:none;background:#4a1215;border:1px solid #ff5d5d;color:#ffd7d7;border-radius:9px;padding:10px 14px;font-weight:700;margin:10px 0 0">⚠ VIRTUAL BACKGROUND OFF — the cutout could not start, so you are showing in a framed picture with your room behind you. Check your connection, then turn the camera off and on again.</p>
    <video id="icam" playsinline muted style="display:none"></video>
    <video id="iremote" autoplay playsinline style="display:none"></video>
    <audio id="isong" style="display:none"></audio>
    <video id="ivid" playsinline style="display:none"></video>
    <p id="istatus" style="color:#f2c14e;margin:10px 0 4px">Tap “Turn camera on” to open the set.</p>
    <p style="margin:4px 0"><span id="itimer" style="font-weight:800;color:#ff5f6b"></span></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0">
      <button type="button" onclick="ivStartCam()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">📷 Turn camera on</button>
      <button type="button" onclick="ivFlipCam()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">🔄 Flip camera</button>
      <button type="button" onclick="ivStopCam()" style="background:#4a1215;color:#ffd7d7;border:1px solid #ff5d5d;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">📷 Turn camera off</button>
      <button type="button" id="ivRecBtn" onclick="ivStartRec()" disabled style="background:#c22743;color:#fff;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer;opacity:.55">● Record</button>
      <button type="button" id="ivStopBtn" onclick="ivStopRec()" disabled style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer;opacity:.55">■ Stop</button>
      <button type="button" id="ivLiveBtn" onclick="ivGoLive()" style="background:#c22743;color:#fff;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">🔴 GO LIVE</button>
      <button type="button" id="ivLiveEndBtn" onclick="ivEndLive()" style="display:none;background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer">■ End live</button>
    </div>
    <div id="ivLiveBox" style="display:none;margin:8px 0">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="ivLiveLink" readonly style="flex:1;min-width:220px;padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
        <button type="button" onclick="ivCopyLive()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:11px 14px;font-weight:700;cursor:pointer">Copy watch link</button>
      </div>
      <p id="ivLiveStatus" style="color:#f2c14e;margin:8px 0 4px"></p>
      <p style="color:#8a8f99;font-size:12.5px;margin:4px 0">Anyone with the watch link sees this exact screen, live. The stream runs from this device, so it suits a roomful of viewers.</p>
    </div>
    <div style="margin:12px 0 4px;max-width:640px">
      <p style="margin:0 0 6px"><strong>🎚️ Adjust — your seat in the set</strong> <span style="color:#8a8f99;font-size:12.5px\">(opens on your Viewcast wide-screen settings)</span></p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px 14px">
        <label style="color:#c9cdd6;font-size:13px">Slim <span id="ivSlimPct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivSlimR" min="0" max="100" value="68" style="width:100%"></label>
        <label style="color:#c9cdd6;font-size:13px">Step back <span id="ivBackPct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivBackR" min="0" max="100" value="38" style="width:100%"></label>
        <label style="color:#c9cdd6;font-size:13px">Smooth <span id="ivSmoothPct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivSmoothR" min="0" max="100" value="0" style="width:100%"></label>
        <label style="color:#c9cdd6;font-size:13px">Brighten <span id="ivBrightPct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivBrightR" min="0" max="100" value="0" style="width:100%"></label>
        <label style="color:#c9cdd6;font-size:13px">Widen <span id="ivWidePct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivWideR" min="0" max="100" value="0" style="width:100%"></label>
        <label style="color:#c9cdd6;font-size:13px">Zoom <span id="ivZoomPct" style="color:#f2c14e;font-weight:800"></span><input type="range" id="ivZoomR" min="0" max="100" value="27" style="width:100%"></label>
      </div>
      <p style="margin:6px 0 0"><button type="button" onclick="ivResetFx()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:7px 12px;font-weight:700;cursor:pointer">Reset to my defaults</button></p>
    </div>
    <div style="display:grid;gap:8px;margin-top:12px;max-width:560px">
      <input id="ivname" placeholder="Name on screen — e.g. Dale · Top 20 (optional)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <input id="ivtopic" placeholder="Topic line — e.g. Interview (optional)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <input id="ivguestname" placeholder="Guest name — shows on their window (optional)" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
    </div>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">👥 Bring in your guest — free, no profile needed</h2>
    <p style="color:#c9cdd6;margin:6px 0">Make an invite link and send it to your guest. They tap it on any phone — no Top 20 profile, no account, no app — and their camera lands in the corner window of your set. The recording and the live show keep both of you.</p>
    <p style="margin:8px 0"><button type="button" id="ivInvBtn" onclick="ivMakeInvite()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">🔗 Make my invite link</button></p>
    <div id="ivInvBox" style="display:none">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="ivInvLink" readonly style="flex:1;min-width:220px;padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
        <button type="button" onclick="ivCopyInvite()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:11px 14px;font-weight:700;cursor:pointer">Copy link</button>
        <button type="button" onclick="ivEndGuest()" style="background:#3a1120;color:#ffb3c1;border:1px solid #6e2c3a;border-radius:8px;padding:11px 14px;font-weight:700;cursor:pointer">End guest</button>
      </div>
      <p id="ivInvStatus" style="color:#f2c14e;margin:8px 0 4px">Send that link to your guest — waiting for them…</p>
    </div>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">🎬 Media break — play their song or video</h2>
    <p style="color:#c9cdd6;margin:6px 0">Just like a music video channel: a song fills the screen with its cover and its title across the bottom; a video fades in full-screen. While the break plays, you and your guest drop to the background and your mics leave the show — the audience hears the media only, while you two can still hear each other off-air. A song hands the show back when it ends; a video holds at the end until you press BACK TO SET.</p>
    <p style="margin:10px 0"><button type="button" id="ivBackBtn" onclick="ivBackToSet()" style="display:none;background:#c22743;color:#fff;border:0;border-radius:9px;padding:13px 22px;font-weight:800;font-size:16px;cursor:pointer">⏮ BACK TO SET</button></p>
    <p id="ivBreakStatus" style="color:#f2c14e;margin:6px 0"></p>
    <p style="margin:12px 0 6px"><strong>From their Top 20 profile</strong> <span style="color:#8a8f99;font-size:12.5px">(if the artist is on the site — never required)</span></p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <input id="ivArtistQ" placeholder="Artist name — e.g. Amara Cole" style="flex:1;min-width:200px;padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <button type="button" onclick="ivSearchArtists()" style="background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:11px 14px;font-weight:700;cursor:pointer">Find artist</button>
    </div>
    <div id="ivArtistList" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"></div>
    <div id="ivMediaList" style="display:grid;gap:8px;margin-top:10px;max-width:640px"></div>
    <p style="margin:16px 0 6px"><strong>⭐ Premiere a file that is not on Top 20 yet</strong></p>
    <p style="color:#8a8f99;font-size:12.5px;margin:4px 0 8px">An artist just sent you something brand new? Load it right here and play it in the show — first heard here. This plays in the interview ONLY: it does <strong style="color:#e9ecf2">not</strong> upload the song to Top 20 and does <strong style="color:#e9ecf2">not</strong> put it on any chart. Chart uploads still go through the regular artist upload door.</p>
    <div style="display:grid;gap:8px;max-width:560px">
      <input type="file" id="ivFile" accept="audio/*,video/*" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <input id="ivFileTitle" placeholder="Title on screen — blank uses the file name" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <p style="margin:0"><button type="button" onclick="ivPlayFile()" style="background:#f2c14e;color:#131313;border:0;border-radius:9px;padding:11px 16px;font-weight:800;cursor:pointer">▶ Play it in the show</button></p>
    </div>
  </div>
  <div class="panel">
    <h2 style="margin-top:0">Post the interview</h2>
    <p style="color:#c9cdd6;margin:6px 0">After you stop a recording, watch it back, give it a title, and post it — it lands on the public Viewcast page as an episode, filmed in the Panel Room set. Manage or hide episodes any time in the Viewcast Studio.</p>
    <video id="ivprev" controls playsinline style="display:none;width:100%;border-radius:10px;margin-top:6px;background:#000"></video>
    <div style="display:grid;gap:8px;margin-top:10px;max-width:560px">
      <input id="ivtitle" placeholder="Episode title — e.g. Interview: Amara Cole" style="padding:11px;border-radius:8px;border:1px solid #2c3a6e;background:#0a0f22;color:#e9ecf2">
      <p style="margin:0"><button type="button" id="ivPostBtn" onclick="ivPostEp()" disabled style="background:#1db954;color:#08130c;border:0;border-radius:9px;padding:12px 18px;font-weight:800;cursor:pointer;opacity:.55">⬆ Post interview to Viewcast</button></p>
    </div>
  </div>
  <script src="/mediapipe/selfie_segmentation.js" crossorigin="anonymous"></script>
  <script>
  var W = 1280, H = 720;
  var cvs = document.getElementById('istage'), ctx = cvs.getContext('2d');
  var camV = document.getElementById('icam'), remV = document.getElementById('iremote');
  var songEl = document.getElementById('isong'), vidEl = document.getElementById('ivid');
  var stream = null, facing = 'user', micTrack = null;
  var seg = null, segBusy = false, mode = 'virtual';
  var segFails = 0;
  function segWarn(on) { var w = document.getElementById('ivSegWarn'); if (w) w.style.display = on ? 'block' : 'none'; }
  function segFail() { segFails++; if (segFails >= 3) { mode = 'frame'; segWarn(true); } else { seg = null; initSeg(); } }
  var IV_BUILD = '${BUILD}';
  var backdropImg = new Image(); backdropImg.src = '/viewcast/backdrop/panelroom.jpg?v=' + IV_BUILD;
  var personC = document.createElement('canvas'); personC.width = W; personC.height = H;
  var pctx = personC.getContext('2d');
  var maskC = document.createElement('canvas'); maskC.width = W; maskC.height = H;
  var maskX = maskC.getContext('2d');
  var mskS = document.createElement('canvas'); mskS.width = 480; mskS.height = 270;
  var msx = mskS.getContext('2d', { willReadFrequently: true });
  var setC = document.createElement('canvas'); setC.width = W; setC.height = H;
  var setX = setC.getContext('2d');
  var medC = document.createElement('canvas'); medC.width = W; medC.height = H;
  var medX = medC.getContext('2d');
  // Dale's own Viewcast wide-screen (YouTube) settings open the seat:
  // Slim 68, Step back 38, Zoom 27 (Nov 6) — the interview keeps them.
  var FX_DEF = { slim: 68, back: 38, smooth: 0, bright: 0, wide: 0, zoom: 27 };
  var fxSlim = .68, fxBack = .38, fxSmooth = 0, fxBright = 0, fxWide = 0, fxZoom = .27;
  function setStatus(t) { document.getElementById('istatus').textContent = t; }
  function invSet(t) { document.getElementById('ivInvStatus').textContent = t; }
  function breakSet(t) { document.getElementById('ivBreakStatus').textContent = t; }
  function liveSet(t) { document.getElementById('ivLiveStatus').textContent = t; }
  // Self-heal, same rule as the Viewcast studio: a page left open on an
  // old build refreshes itself once when a new build ships — never while
  // recording or live.
  (function () {
    if (IV_BUILD === 'dev') return;
    function chk() {
      fetch('/version', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
        if (!j || !j.build || j.build === IV_BUILD) return;
        try { if (typeof recorder !== 'undefined' && recorder && recorder.state === 'recording') return; } catch (e) {}
        try { if (typeof liveOn !== 'undefined' && liveOn) return; } catch (e) {}
        try {
          if (sessionStorage.getItem('ivHealed') === j.build) return;
          sessionStorage.setItem('ivHealed', j.build);
        } catch (e) {}
        location.reload();
      }).catch(function () {});
    }
    setTimeout(chk, 4000); setInterval(chk, 45000);
  })();

  function drawCover(c, el, x, y, w, h) {
    var iw = el.videoWidth || el.naturalWidth || el.width, ih = el.videoHeight || el.naturalHeight || el.height;
    if (!iw || !ih) return;
    var sa = iw / ih, da = w / h, sw, sh, sx, sy;
    if (sa > da) { sh = ih; sw = ih * da; sx = (iw - sw) / 2; sy = 0; } else { sw = iw; sh = iw / da; sx = 0; sy = (ih - sh) / 2; }
    c.drawImage(el, sx, sy, sw, sh, x, y, w, h);
  }
  function drawFit(c, img, x, y, w, h) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih) return;
    c.drawImage(img, x, y, w, h);
  }
  function roundRectPath(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  function guestName() { return (document.getElementById('ivguestname').value || '').trim(); }
  function drawChrome(c) {
    c.save();
    c.lineWidth = Math.max(6, H * 0.012); c.strokeStyle = '#c9a227'; c.strokeRect(6, 6, W - 12, H - 12);
    c.lineWidth = 2; c.strokeStyle = 'rgba(233,236,242,.85)'; c.strokeRect(18, 18, W - 36, H - 36);
    var name = (document.getElementById('ivname').value || '').trim();
    var topic = (document.getElementById('ivtopic').value || '').trim();
    if (name || topic) {
      var bh = H * 0.135, by = H - bh - 30, bw = Math.min(W * 0.66, W - 60);
      c.fillStyle = 'rgba(2,6,18,.78)'; roundRectPath(c, 30, by, bw, bh, 10); c.fill();
      c.fillStyle = '#f2c14e'; c.fillRect(30, by, 7, bh);
      if (name) { c.fillStyle = '#ffffff'; c.font = '800 ' + Math.round(H * 0.04) + 'px Arial'; c.fillText(name, 54, by + bh * (topic ? 0.33 : 0.5)); }
      if (topic) { c.fillStyle = '#c9cdd6'; c.font = Math.round(H * 0.03) + 'px Arial'; c.fillText(topic, 54, by + bh * (name ? 0.72 : 0.5)); }
    }
    c.restore();
  }
  function drawFeetShadow(c) {
    var gy = H * 0.985, R = W * 0.26;
    var grd = c.createRadialGradient(W / 2, gy, 8, W / 2, gy, R);
    grd.addColorStop(0, 'rgba(0,0,0,.35)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
    c.save();
    c.translate(W / 2, gy); c.scale(1, 0.12); c.translate(-W / 2, -gy);
    c.fillStyle = grd; c.fillRect(W / 2 - R, gy - R, R * 2, R * 2);
    c.restore();
  }
  function drawPerson(c) {
    var s = (0.72 + fxZoom * 0.55) * (1 - fxBack * 0.28);
    var dw = W * s * (1 - fxSlim * 0.14) * (1 + fxWide * 0.3), dh = H * s;
    c.drawImage(personC, 0, 0, W, H, (W - dw) / 2, H - dh, dw, dh);
  }
  function drawGuestWin(c) {
    if (!guestOn || remV.readyState < 2) return;
    var w = W * 0.30, h = w * 9 / 16, x = W - w - 36, y = H - h - 36;
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    drawCover(c, remV, x, y, w, h);
    c.restore();
    c.lineWidth = 5; c.strokeStyle = '#c9a227'; c.strokeRect(x, y, w, h);
    var label = (guestName() || 'GUEST').toUpperCase();
    c.font = '800 ' + Math.round(H * 0.024) + 'px Arial';
    var bw = c.measureText(label).width + 20, bh = H * 0.045;
    c.fillStyle = 'rgba(2,6,18,.78)'; c.fillRect(x, y, bw, bh);
    c.fillStyle = '#f2c14e'; c.textBaseline = 'middle';
    c.fillText(label, x + 10, y + bh / 2 + 1);
    c.textBaseline = 'alphabetic';
  }
  function drawSet(c) {
    c.save(); c.clearRect(0, 0, W, H);
    drawFit(c, backdropImg, 0, 0, W, H);
    if (stream) { drawFeetShadow(c); drawPerson(c); }
    else {
      c.fillStyle = 'rgba(2,6,18,.55)'; c.fillRect(0, 0, W, H);
      c.fillStyle = '#f2c14e'; c.font = '800 ' + Math.round(H * 0.045) + 'px Arial'; c.textAlign = 'center';
      c.fillText('📷 Turn the camera on to open the set', W / 2, H / 2);
      c.textAlign = 'left';
    }
    c.restore();
    drawGuestWin(c);
    drawChrome(c);
  }
  function drawSmallWin(c, el, x, y, w, h, label) {
    if (!el || (el.readyState !== undefined && el.readyState < 2 && el !== camV)) return;
    c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
    drawCover(c, el, x, y, w, h);
    c.restore();
    c.lineWidth = 3; c.strokeStyle = 'rgba(201,162,39,.9)'; c.strokeRect(x, y, w, h);
    c.font = '800 ' + Math.round(H * 0.02) + 'px Arial';
    var tw = c.measureText(label).width + 14;
    c.fillStyle = 'rgba(2,6,18,.78)'; c.fillRect(x, y, tw, H * 0.038);
    c.fillStyle = '#f2c14e'; c.textBaseline = 'middle'; c.fillText(label, x + 7, y + H * 0.019 + 1); c.textBaseline = 'alphabetic';
  }
  var breakKind = null, breakTitle = '', breakArtist = '', breakActive = false, breakHold = false;
  var breakT = 0, breakTarget = 0, lastTs = 0;
  var coverImg = new Image(), coverReady = false;
  function drawMedia(c) {
    c.save(); c.clearRect(0, 0, W, H);
    c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
    if (breakKind === 'video') {
      if (vidEl.readyState >= 2) drawCover(c, vidEl, 0, 0, W, H);
    } else if (breakKind === 'song') {
      if (coverReady) drawCover(c, coverImg, 0, 0, W, H);
      else {
        var grd0 = c.createLinearGradient(0, 0, 0, H);
        grd0.addColorStop(0, '#141c33'); grd0.addColorStop(1, '#05070f');
        c.fillStyle = grd0; c.fillRect(0, 0, W, H);
        c.fillStyle = '#f2c14e'; c.font = '800 ' + Math.round(H * 0.22) + 'px Arial'; c.textAlign = 'center';
        c.fillText('♪', W / 2, H * 0.52); c.textAlign = 'left';
      }
      c.fillStyle = 'rgba(0,0,0,.35)'; c.fillRect(0, 0, W, H);
      var grd = c.createLinearGradient(0, H * 0.45, 0, H);
      grd.addColorStop(0, 'rgba(0,0,0,0)'); grd.addColorStop(1, 'rgba(0,0,0,.88)');
      c.fillStyle = grd; c.fillRect(0, 0, W, H);
      // The lower-third, music-video style: title + artist at the bottom.
      var by = H * 0.795;
      c.fillStyle = '#f2c14e'; c.fillRect(54, by, 7, H * 0.115);
      c.fillStyle = '#ffffff'; c.font = '800 ' + Math.round(H * 0.05) + 'px Arial';
      c.fillText('♪ ' + breakTitle, 78, by + H * 0.052);
      if (breakArtist) { c.fillStyle = '#e9ecf2'; c.font = '600 ' + Math.round(H * 0.031) + 'px Arial'; c.fillText(breakArtist, 78, by + H * 0.102); }
    }
    // Host and guest fall to the background — small windows, low corners.
    if (stream) drawSmallWin(c, camV, 24, H - H * 0.185 - 24, W * 0.17, H * 0.185, (document.getElementById('ivname').value || 'HOST').toUpperCase().slice(0, 18));
    if (guestOn) drawSmallWin(c, remV, W - W * 0.17 - 24, H - H * 0.185 - 24, W * 0.17, H * 0.185, (guestName() || 'GUEST').toUpperCase());
    c.restore();
  }
  function compose(ts) {
    var dt = Math.min(60, ts - (lastTs || ts)); lastTs = ts;
    if (breakT !== breakTarget) {
      var step = dt / 650;
      breakT = breakTarget > breakT ? Math.min(breakTarget, breakT + step) : Math.max(breakTarget, breakT - step);
    }
    drawSet(setX);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(setC, 0, 0);
    if (breakT > 0) {
      drawMedia(medX);
      ctx.save(); ctx.globalAlpha = breakT;
      var sc = 1.05 - 0.05 * breakT;
      ctx.translate(W / 2, H / 2); ctx.scale(sc, sc); ctx.translate(-W / 2, -H / 2);
      ctx.drawImage(medC, 0, 0);
      ctx.restore();
    }
  }
  function onSegRes(results) {
    segFails = 0; segWarn(false);
    var camW = results.image.width, camH = results.image.height;
    if (!camW || !camH) return;
    var fitS = Math.min(W / camW, H / camH);
    var pfW = Math.round(camW * fitS), pfH = Math.round(camH * fitS);
    // Wide screen, tall phone picture: stretch sideways to the full
    // width at natural height — the wide-screen picture rule from the
    // Viewcast studio (Nov 6), so a phone camera never sits as a column.
    if (W > H && camW < camH) pfW = W;
    var pfX = Math.round((W - pfW) / 2), pfY = Math.round(pfH > H ? (H - pfH) * 0.25 : (H - pfH) / 2);
    // Person shape from BOTH mask channels (Nov 16 phone fix): a
    // desktop browser hands the mask back with the shape in its
    // transparency; a phone can hand it back opaque, the shape only
    // in its red channel. The lesser of red and alpha per pixel is
    // the true shape on every browser — build the cutout alpha
    // ourselves on a small mask canvas and never trust the
    // delivered transparency alone again.
    var mscX = mskS.width / W, mscY = mskS.height / H;
    msx.save(); msx.clearRect(0, 0, mskS.width, mskS.height);
    msx.drawImage(results.segmentationMask, pfX * mscX, pfY * mscY, pfW * mscX, pfH * mscY);
    msx.restore();
    try {
      var mid = msx.getImageData(0, 0, mskS.width, mskS.height), mdp = mid.data;
      for (var mi = 0; mi < mdp.length; mi += 4) {
        var mshape = mdp[mi] < mdp[mi + 3] ? mdp[mi] : mdp[mi + 3];
        mdp[mi] = 255; mdp[mi + 1] = 255; mdp[mi + 2] = 255; mdp[mi + 3] = mshape;
      }
      msx.putImageData(mid, 0, 0);
    } catch (e) {}
    pctx.save(); pctx.clearRect(0, 0, W, H);
    pctx.drawImage(mskS, 0, 0, W, H);
    try { pctx.filter = 'none'; } catch (e) {}
    pctx.globalCompositeOperation = 'source-in';
    var tint = 'brightness(.98) saturate(1.04)';
    if (fxSmooth > 0) {
      try { pctx.filter = tint + ' blur(3px) brightness(1.04)'; } catch (e) {}
      pctx.drawImage(results.image, pfX, pfY, pfW, pfH);
    }
    try { pctx.filter = (tint + (fxBright > 0 ? ' brightness(' + (1 + fxBright * 0.18).toFixed(3) + ')' : '')).trim(); } catch (e) {}
    pctx.globalAlpha = fxSmooth > 0 ? 1 - 0.45 * fxSmooth : 1;
    pctx.drawImage(results.image, pfX, pfY, pfW, pfH);
    pctx.globalAlpha = 1;
    try { pctx.filter = 'none'; } catch (e) {}
    pctx.restore();
  }
  function paintFramePerson() {
    pctx.save(); pctx.clearRect(0, 0, W, H);
    var ar = (camV.videoWidth && camV.videoHeight) ? camV.videoWidth / camV.videoHeight : 16 / 9;
    var ch = H * 0.84, cw = ch * ar;
    if (cw > W * 0.88) { cw = W * 0.88; ch = cw / ar; }
    var cx = (W - cw) / 2, cy = (H - ch) / 2;
    pctx.beginPath(); pctx.rect(cx, cy, cw, ch); pctx.clip();
    drawCover(pctx, camV, cx, cy, cw, ch);
    pctx.restore();
    pctx.lineWidth = 6; pctx.strokeStyle = '#c9a227'; pctx.strokeRect(cx, cy, cw, ch);
  }
  function initSeg() {
    if (seg || mode === 'frame') return;
    try {
      if (typeof SelfieSegmentation === 'undefined') { mode = 'frame'; segWarn(true); return; }
      seg = new SelfieSegmentation({ locateFile: function (f) { return '/mediapipe/' + f; } });
      seg.setOptions({ modelSelection: 1 });
      seg.onResults(onSegRes);
    } catch (e) { seg = null; mode = 'frame'; segWarn(true); }
  }
  function frameLoop(ts) {
    if (stream) {
      if (seg && !segBusy && camV.readyState >= 2) {
        segBusy = true;
        var p = null;
        try { p = seg.send({ image: camV }); } catch (e) { segBusy = false; segFail(); }
        if (p && p.then) p.then(function () { segBusy = false; }, function () { segBusy = false; segFail(); });
        else segBusy = false;
      }
      if (!seg || mode === 'frame') paintFramePerson();
    }
    compose(ts || 0);
    requestAnimationFrame(frameLoop);
  }
  requestAnimationFrame(frameLoop);

  /* ----- the show mix: one WebAudio graph, three listeners -----
     mixDest is THE SHOW (what records and what live viewers hear).
     guestDest is the guest's own feed (host voice + media, never the
     guest's own voice back). The host monitors guest + media on the
     device speakers. A media break only turns the two mic gains into
     the SHOW down — every talkback path stays open off-air. */
  var AC = null, mixDest = null, guestDest = null;
  var micMix = null, guestMix = null, micGuestG = null, guestMonG = null;
  var mediaMix = null, mediaMon = null, mediaGuestG = null;
  var micSrc = null, guestSrc = null, songSrc = null, vidSrc = null;
  function mkGain(v, dest) { var n = AC.createGain(); n.gain.value = v; if (dest) n.connect(dest); return n; }
  function ensureAudio() {
    if (AC) { if (AC.state === 'suspended') AC.resume(); wireMic(); return; }
    try {
      AC = new (window.AudioContext || window.webkitAudioContext)();
      mixDest = AC.createMediaStreamDestination();
      guestDest = AC.createMediaStreamDestination();
      micMix = mkGain(1, mixDest);
      micGuestG = mkGain(1, guestDest);
      guestMix = mkGain(1, mixDest);
      guestMonG = mkGain(0.9, AC.destination);
      mediaMix = mkGain(1, mixDest);
      mediaMon = mkGain(0.9, AC.destination);
      mediaGuestG = mkGain(1, guestDest);
      wireMic();
    } catch (e) {}
  }
  function wireMic() {
    if (!AC || !stream || micSrc) return;
    try {
      micSrc = AC.createMediaStreamSource(stream);
      micSrc.connect(micMix); micSrc.connect(micGuestG);
    } catch (e) {}
  }
  function wireGuestAudio() {
    if (!AC || !guestStream) return;
    try {
      if (guestSrc && guestSrc._for === guestStream.id) return;
      guestSrc = AC.createMediaStreamSource(guestStream);
      guestSrc._for = guestStream.id;
      guestSrc.connect(guestMix); guestSrc.connect(guestMonG);
    } catch (e) {}
  }
  function wireMediaAudio() {
    if (!AC) return;
    try {
      if (!songSrc) { songSrc = AC.createMediaElementSource(songEl); songSrc.connect(mediaMix); songSrc.connect(mediaMon); songSrc.connect(mediaGuestG); }
    } catch (e) {}
    try {
      if (!vidSrc) { vidSrc = AC.createMediaElementSource(vidEl); vidSrc.connect(mediaMix); vidSrc.connect(mediaMon); vidSrc.connect(mediaGuestG); }
    } catch (e) {}
  }
  var _showStream = null;
  function showStream() {
    if (_showStream) return _showStream;
    ensureAudio();
    var cs = cvs.captureStream(30);
    var ms = new MediaStream();
    cs.getVideoTracks().forEach(function (t) { ms.addTrack(t); });
    if (mixDest) mixDest.stream.getAudioTracks().forEach(function (t) { ms.addTrack(t); });
    _showStream = ms;
    return ms;
  }
  function setShowMics(on) {
    if (!AC) return;
    var t = AC.currentTime;
    micMix.gain.setTargetAtTime(on ? 1 : 0, t, 0.05);
    guestMix.gain.setTargetAtTime(on ? 1 : 0, t, 0.05);
  }
  /* ----- camera ----- */
  async function ivStartCam() {
    try {
      if (stream) { var tr = stream.getTracks(); for (var i = 0; i < tr.length; i++) tr[i].stop(); micSrc = null; }
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
      camV.srcObject = stream;
      await camV.play();
      micTrack = stream.getAudioTracks()[0] || null;
      ensureAudio();
      initSeg();
      var rb = document.getElementById('ivRecBtn'); rb.disabled = false; rb.style.opacity = 1;
      setStatus(mode === 'frame' ? 'Camera on (framed-picture mode — the cutout library did not load). You are on the set.' : 'Camera on — you are on the set. Invite your guest, then record or go live.');
    } catch (e) { setStatus('The camera did not open — allow camera access for this site in your browser, then tap again.'); }
  }
  function ivFlipCam() { facing = (facing === 'user') ? 'environment' : 'user'; if (stream) ivStartCam(); }
  function ivStopCam() {
    if (!stream) { setStatus('The camera is already off.'); return; }
    try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    stream = null; micTrack = null;
    if (micSrc) { try { micSrc.disconnect(); } catch (e) {} micSrc = null; }
    try { camV.srcObject = null; } catch (e) {}
    setStatus('Camera off — the set is holding on the backdrop. Tap "Turn camera on" when you are ready.');
  }
  /* ----- record + post (the Viewcast episode door) ----- */
  var recorder = null, chunks = [], recTimer = null, recStart = 0, lastBlob = null;
  function fmtT(s) { var m = Math.floor(s / 60), r = s % 60; return m + ':' + (r < 10 ? '0' : '') + r; }
  function ivStartRec() {
    if (!stream) { setStatus('Turn the camera on first.'); return; }
    chunks = [];
    var ss = showStream();
    var mt = '';
    if (window.MediaRecorder) {
      if (MediaRecorder.isTypeSupported('video/mp4')) mt = 'video/mp4';
      else if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')) mt = 'video/webm;codecs=vp9,opus';
      else if (MediaRecorder.isTypeSupported('video/webm')) mt = 'video/webm';
    }
    try { recorder = new MediaRecorder(ss, mt ? { mimeType: mt } : undefined); }
    catch (e) { setStatus('This browser cannot record — try Chrome.'); return; }
    recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    recorder.onstop = ivOnRecStop;
    recorder.start(500);
    recStart = Date.now();
    var tv = document.getElementById('itimer');
    tv.textContent = '● REC 0:00';
    recTimer = setInterval(function () { tv.textContent = '● REC ' + fmtT(Math.floor((Date.now() - recStart) / 1000)); }, 500);
    document.getElementById('ivRecBtn').disabled = true;
    var sb = document.getElementById('ivStopBtn'); sb.disabled = false; sb.style.opacity = 1;
    setStatus(guestOn ? 'Recording — you and your guest are both in this take.' : 'Recording… talk away.');
  }
  function ivStopRec() {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    clearInterval(recTimer); document.getElementById('itimer').textContent = '';
    document.getElementById('ivRecBtn').disabled = false;
    var sb = document.getElementById('ivStopBtn'); sb.disabled = true; sb.style.opacity = .55;
  }
  function ivOnRecStop() {
    lastBlob = new Blob(chunks, { type: (recorder && recorder.mimeType) || 'video/webm' });
    var prev = document.getElementById('ivprev');
    prev.src = URL.createObjectURL(lastBlob); prev.style.display = 'block';
    var pb = document.getElementById('ivPostBtn'); pb.disabled = false; pb.style.opacity = 1;
    setStatus('Take saved on this device — watch it back below, then post it.');
  }
  async function ivPostEp() {
    var title = (document.getElementById('ivtitle').value || '').trim();
    if (!title) { setStatus('Give the interview a title first.'); return; }
    if (!lastBlob) { setStatus('Record a take first.'); return; }
    var fd = new FormData();
    fd.append('video', lastBlob, 'viewcast' + (lastBlob.type.indexOf('mp4') >= 0 ? '.mp4' : '.webm'));
    fd.append('title', title); fd.append('backdrop', 'panelroom');
    var pb = document.getElementById('ivPostBtn'); pb.disabled = true; pb.style.opacity = .55;
    setStatus('Posting your interview — this can take a moment for a long take…');
    try {
      var r = await fetch('/admin/viewcast/upload', { method: 'POST', body: fd });
      var j = await r.json();
      if (j.ok) setStatus('Posted! It is on the Viewcast page now — manage it any time in the Viewcast Studio list.');
      else { setStatus(j.error || 'Posting failed — try again.'); pb.disabled = false; pb.style.opacity = 1; }
    } catch (e) { setStatus('Posting failed — check your connection and try again.'); pb.disabled = false; pb.style.opacity = 1; }
  }
  /* ----- the guest seat (same relay as Viewcast) ----- */
  var roomCode = null, pc = null, guestStream = null, guestOn = false, offerOut = false, hostPollTimer = null;
  async function ivMakeInvite() {
    try {
      var r = await fetch('/admin/viewcast/room', { method: 'POST' });
      var j = await r.json();
      if (!j.ok) { invSet('The invite could not be made — try again.'); return; }
      roomCode = j.code;
      document.getElementById('ivInvLink').value = location.origin + '/interview/join/' + roomCode;
      document.getElementById('ivInvBox').style.display = 'block';
      document.getElementById('ivInvBtn').textContent = '🔗 Make a fresh invite link';
      invSet(stream ? 'Send that link to your guest — waiting for them…' : 'Link ready — now turn your camera on above, then send the link.');
      if (hostPollTimer) clearInterval(hostPollTimer);
      hostPollTimer = setInterval(ivHostPoll, 900);
      ivHostPoll();
    } catch (e) { invSet('The invite could not be made — check your connection.'); }
  }
  function ivCopyInvite() {
    var inp = document.getElementById('ivInvLink');
    inp.select(); inp.setSelectionRange(0, 9999);
    if (navigator.clipboard) navigator.clipboard.writeText(inp.value).then(function () { invSet('Link copied — send it to your guest.'); }, function () { document.execCommand('copy'); });
    else document.execCommand('copy');
  }
  async function ivHsend(msg) {
    if (!roomCode) return;
    try { await fetch('/api/viewcast/signal/' + roomCode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'host', msg: msg }) }); } catch (e) {}
  }
  async function ivHostPoll() {
    if (!roomCode) return;
    try {
      var r = await fetch('/api/viewcast/poll/' + roomCode + '/host');
      if (!r.ok) { invSet('This invite link expired — make a fresh one.'); clearInterval(hostPollTimer); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await ivHandleHostMsg(j.msgs[i]);
      if (j.peerJoined && !offerOut && !guestOn) ivStartCall();
    } catch (e) {}
  }
  async function ivHandleHostMsg(msg) {
    if (msg.type === 'hello') { if (!offerOut && !guestOn) ivStartCall(); return; }
    if (!pc) return;
    try {
      if (msg.type === 'answer') await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
      else if (msg.type === 'ice') { if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data)); }
      else if (msg.type === 'bye') ivGuestGone('Your guest left the interview. The link still works if they come back.');
    } catch (e) {}
  }
  function ivStartCall() {
    if (offerOut || guestOn) return;
    if (!stream) { invSet('Your guest is here — turn your camera on above and they come in.'); return; }
    offerOut = true;
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    var ss = showStream();
    ss.getVideoTracks().forEach(function (t) { pc.addTrack(t, ss); });
    if (guestDest) guestDest.stream.getAudioTracks().forEach(function (t) { pc.addTrack(t, guestDest.stream); });
    pc.ontrack = function (ev) {
      guestStream = ev.streams[0];
      remV.srcObject = guestStream;
      wireGuestAudio();
    };
    pc.onicecandidate = function (ev) { if (ev.candidate) ivHsend({ type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (!pc) return;
      if (pc.connectionState === 'connected') { guestOn = true; wireGuestAudio(); invSet('● Your guest is ON — they are in the corner window. Record or go live when ready.'); }
      else if (pc.connectionState === 'failed') ivGuestGone('The connection could not get through your guest network. They can try different Wi-Fi or mobile data and tap the link again.');
      else if (pc.connectionState === 'disconnected' && guestOn) ivGuestGone('Your guest connection dropped. The link still works if they come back.');
    };
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () { ivHsend({ type: 'offer', data: pc.localDescription }); }).catch(function () {});
    invSet('Your guest is here — bringing them in…');
  }
  function ivGuestGone(note) {
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    guestStream = null; guestOn = false; offerOut = false;
    remV.srcObject = null;
    invSet(note);
  }
  function ivEndGuest() { ivHsend({ type: 'bye' }); ivGuestGone('Guest ended. Make a fresh link any time.'); }

  /* ----- media break ----- */
  function ivBeginBreak() {
    breakActive = true; breakHold = false; breakTarget = 1;
    setShowMics(false);
    document.getElementById('ivBackBtn').style.display = 'inline-block';
  }
  function ivBackToSet() {
    if (!breakActive) return;
    breakActive = false; breakHold = false; breakTarget = 0;
    try { songEl.pause(); } catch (e) {}
    try { vidEl.pause(); } catch (e) {}
    setShowMics(true);
    document.getElementById('ivBackBtn').style.display = 'none';
    breakSet('Back on the set — mics live.');
  }
  function ivPlaySong(o) {
    ensureAudio(); wireMediaAudio();
    breakKind = 'song'; breakTitle = o.title || ''; breakArtist = o.artist || '';
    coverReady = false;
    if (o.cover) { coverImg.onload = function () { coverReady = true; }; coverImg.src = o.cover; }
    try { vidEl.pause(); } catch (e) {}
    songEl.src = o.audio; songEl.currentTime = 0;
    var p = songEl.play(); if (p && p.catch) p.catch(function () {});
    ivBeginBreak();
    breakSet('🎵 On the break: ' + breakTitle + (breakArtist ? ' — ' + breakArtist : '') + '. It hands the show back when it ends — or press BACK TO SET.');
  }
  function ivPlayVideo(o) {
    ensureAudio(); wireMediaAudio();
    breakKind = 'video'; breakTitle = o.title || '';
    try { songEl.pause(); } catch (e) {}
    vidEl.src = o.url; vidEl.currentTime = 0;
    var p = vidEl.play(); if (p && p.catch) p.catch(function () {});
    ivBeginBreak();
    breakSet('🎬 On the break: ' + (breakTitle || 'video') + ' — full screen, mics out of the show. It holds at the end for BACK TO SET.');
  }
  songEl.addEventListener('ended', function () { if (breakActive && breakKind === 'song') ivBackToSet(); });
  vidEl.addEventListener('ended', function () {
    if (breakActive && breakKind === 'video') {
      breakHold = true;
      breakSet('The video ended — holding on the last frame. Press BACK TO SET when you are ready.');
    }
  });
  var fileObjUrl = null;
  function ivPlayFile() {
    var inp = document.getElementById('ivFile');
    var f = inp.files && inp.files[0];
    if (!f) { breakSet('Pick a file first — audio or video, right off this device.'); return; }
    if (fileObjUrl) URL.revokeObjectURL(fileObjUrl);
    fileObjUrl = URL.createObjectURL(f);
    var typed = (document.getElementById('ivFileTitle').value || '').trim();
    var title = typed || f.name.replace(/\.[^.]+$/, '');
    if ((f.type || '').indexOf('video') === 0) ivPlayVideo({ title: title, url: fileObjUrl });
    else ivPlaySong({ title: title, artist: '⭐ First heard here — Top 20 premiere', audio: fileObjUrl, cover: null });
  }
  function ivMkBtn(label, fn) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = label;
    b.style.cssText = 'background:#1a2140;color:#e9ecf2;border:1px solid #2c3a6e;border-radius:8px;padding:10px 13px;font-weight:700;cursor:pointer;text-align:left';
    b.addEventListener('click', fn);
    return b;
  }
  async function ivSearchArtists() {
    var q = document.getElementById('ivArtistQ').value || '';
    var box = document.getElementById('ivArtistList');
    box.innerHTML = '';
    document.getElementById('ivMediaList').innerHTML = '';
    try {
      var r = await fetch('/admin/interview/artists?q=' + encodeURIComponent(q));
      var j = await r.json();
      var list = j.artists || [];
      if (!list.length) {
        var p = document.createElement('p');
        p.style.color = '#8a8f99'; p.style.margin = '4px 0';
        p.textContent = 'No artists with live songs match. The premiere box below works with no profile at all.';
        box.appendChild(p);
        return;
      }
      list.forEach(function (a) {
        box.appendChild(ivMkBtn('👤 ' + a.name + ' — ' + a.city + ', ' + a.state, function () { ivLoadMedia(a); }));
      });
    } catch (e) { breakSet('The artist list did not load — check your connection.'); }
  }
  async function ivLoadMedia(a) {
    var box = document.getElementById('ivMediaList');
    box.innerHTML = '';
    try {
      var r = await fetch('/admin/interview/artist/' + a.id + '/media');
      var j = await r.json();
      if (!j.ok) return;
      var h = document.createElement('p');
      h.style.margin = '2px 0'; h.style.color = '#c9cdd6';
      var strong = document.createElement('strong'); strong.textContent = j.artist.name;
      h.appendChild(strong);
      h.appendChild(document.createTextNode(' — tap to play in the show:'));
      box.appendChild(h);
      j.songs.forEach(function (s) {
        box.appendChild(ivMkBtn('🎵 ' + s.title + ' (' + s.genre + ')', function () {
          ivPlaySong({ title: s.title, artist: j.artist.name, audio: s.audio, cover: s.cover });
        }));
      });
      if (j.video) {
        box.appendChild(ivMkBtn('🎬 Their profile video — ' + j.video.title, function () {
          ivPlayVideo({ title: j.video.title, url: j.video.url });
        }));
      }
      if (!j.songs.length && !j.video) {
        var p = document.createElement('p');
        p.style.color = '#8a8f99'; p.textContent = 'Nothing playable on their profile yet.';
        box.appendChild(p);
      }
    } catch (e) { breakSet('That artist media did not load — try again.'); }
  }
  /* ----- LIVE ----- */
  var liveCode = null, liveOn = false, livePCs = {}, livePollTimer = null;
  async function ivGoLive() {
    if (!stream) { setStatus('Turn the camera on first — the live show is this screen.'); return; }
    try {
      var r = await fetch('/admin/interview/live', { method: 'POST' });
      var j = await r.json();
      if (!j.ok) { setStatus('Live could not start — try again.'); return; }
      liveCode = j.code; liveOn = true;
      document.getElementById('ivLiveLink').value = location.origin + j.url;
      document.getElementById('ivLiveBox').style.display = 'block';
      document.getElementById('ivLiveBtn').style.display = 'none';
      document.getElementById('ivLiveEndBtn').style.display = 'inline-block';
      liveSet('🔴 LIVE — share the watch link. Viewers watching: 0');
      if (livePollTimer) clearInterval(livePollTimer);
      livePollTimer = setInterval(ivLivePoll, 1200);
      ivLivePoll();
    } catch (e) { setStatus('Live could not start — check your connection.'); }
  }
  function ivCopyLive() {
    var inp = document.getElementById('ivLiveLink');
    inp.select(); inp.setSelectionRange(0, 9999);
    if (navigator.clipboard) navigator.clipboard.writeText(inp.value).then(function () { liveSet('Watch link copied — send it out.'); }, function () { document.execCommand('copy'); });
    else document.execCommand('copy');
  }
  async function ivLivePoll() {
    if (!liveCode) return;
    try {
      var r = await fetch('/api/interview/live/poll/' + liveCode + '/host');
      if (!r.ok) { ivEndLive(); return; }
      var j = await r.json();
      for (var i = 0; i < j.msgs.length; i++) await ivLiveHandle(j.msgs[i].viewer, j.msgs[i].msg);
      if (liveOn) liveSet('🔴 LIVE — share the watch link. Viewers watching: ' + j.viewers.length);
    } catch (e) {}
  }
  async function ivLiveHandle(vid, msg) {
    if (msg.type === 'hello') { ivStartViewer(vid); return; }
    var pc = livePCs[vid]; if (!pc) return;
    try {
      if (msg.type === 'answer') await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
      else if (msg.type === 'ice') { if (msg.data) await pc.addIceCandidate(new RTCIceCandidate(msg.data)); }
      else if (msg.type === 'bye') ivCloseViewer(vid);
    } catch (e) {}
  }
  function ivLsend(vid, msg) {
    if (!liveCode) return;
    fetch('/api/interview/live/signal/' + liveCode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'host', viewer: vid, msg: msg }) }).catch(function () {});
  }
  function ivStartViewer(vid) {
    if (livePCs[vid]) return;
    var pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    livePCs[vid] = pc;
    var ss = showStream();
    ss.getTracks().forEach(function (t) { pc.addTrack(t, ss); });
    pc.onicecandidate = function (ev) { if (ev.candidate) ivLsend(vid, { type: 'ice', data: ev.candidate }); };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') ivCloseViewer(vid);
    };
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () { ivLsend(vid, { type: 'offer', data: pc.localDescription }); }).catch(function () {});
  }
  function ivCloseViewer(vid) {
    var pc = livePCs[vid];
    if (pc) { try { pc.close(); } catch (e) {} delete livePCs[vid]; }
  }
  function ivEndLive() {
    for (var vid in livePCs) { ivLsend(vid, { type: 'bye' }); ivCloseViewer(vid); }
    if (livePollTimer) clearInterval(livePollTimer);
    liveOn = false; liveCode = null;
    document.getElementById('ivLiveBox').style.display = 'none';
    document.getElementById('ivLiveBtn').style.display = 'inline-block';
    document.getElementById('ivLiveEndBtn').style.display = 'none';
  }
  /* ----- adjust sliders ----- */
  function paintFx() {
    var m = [['ivSlimPct', fxSlim], ['ivBackPct', fxBack], ['ivSmoothPct', fxSmooth], ['ivBrightPct', fxBright], ['ivWidePct', fxWide], ['ivZoomPct', fxZoom]];
    for (var i = 0; i < m.length; i++) { var el = document.getElementById(m[i][0]); if (el) el.textContent = Math.round(m[i][1] * 100) + '%'; }
  }
  function bindFx(id, key) {
    var el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', function () {
      var v = Math.max(0, Math.min(100, +el.value || 0)) / 100;
      if (key === 'slim') fxSlim = v; else if (key === 'back') fxBack = v;
      else if (key === 'smooth') fxSmooth = v; else if (key === 'bright') fxBright = v;
      else if (key === 'wide') fxWide = v; else if (key === 'zoom') fxZoom = v;
      paintFx();
    });
  }
  bindFx('ivSlimR', 'slim'); bindFx('ivBackR', 'back'); bindFx('ivSmoothR', 'smooth');
  bindFx('ivBrightR', 'bright'); bindFx('ivWideR', 'wide'); bindFx('ivZoomR', 'zoom');
  function ivResetFx() {
    fxSlim = FX_DEF.slim / 100; fxBack = FX_DEF.back / 100; fxSmooth = 0; fxBright = 0; fxWide = 0; fxZoom = FX_DEF.zoom / 100;
    var pairs = [['ivSlimR', fxSlim], ['ivBackR', fxBack], ['ivSmoothR', fxSmooth], ['ivBrightR', fxBright], ['ivWideR', fxWide], ['ivZoomR', fxZoom]];
    for (var i = 0; i < pairs.length; i++) { var el = document.getElementById(pairs[i][0]); if (el) el.value = Math.round(pairs[i][1] * 100); }
    paintFx();
  }
  paintFx();
  </script>`));
});

/* --------------------- Storage phase 2: permanence ----------------------
   (Owner, Nov 1, 2026.) Render's disk is wiped on every deploy, so the
   bucket is the real home of everything an artist entrusts to the site:
   - every uploaded file (song audio, covers, photos, videos, ads) is
     mirrored into the bucket, and any /uploads file missing locally is
     served from the bucket by signed redirect (see the /uploads mount);
   - the record book (the whole database) is snapshotted into the bucket
     shortly after boot, every few minutes after, after artist activity,
     and on shutdown — and restore-db.js pulls it back before the app
     opens it (see the top of this file).
   When storage is not configured, all of this is a no-op. */

const MIRROR_DIRS = [AUDIO_UP, COVER_UP, PHOTO_UP, VIDEO_UP, AD_UP, VIEWCAST_UP];
const MIRRORED = new Set();
const MIRROR_TYPES = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".flac": "audio/flac", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4", ".mov": "video/quicktime" };

function mirrorUpload(absPath) {
  if (!storage.configured() || !absPath) return;
  const key = path.relative(PUBLIC_DIR, absPath).split(path.sep).join("/");
  if (!key.startsWith("uploads/") || MIRRORED.has(key)) return;
  MIRRORED.add(key);
  const type = MIRROR_TYPES[path.extname(absPath).toLowerCase()] || "application/octet-stream";
  storage.putFile(key, absPath, type).catch((e) => { MIRRORED.delete(key); console.error("[storage] mirror failed:", key, e.message); });
}

function sweepUploads() {
  if (!storage.configured()) return;
  for (const dir of MIRROR_DIRS) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) mirrorUpload(path.join(dir, name));
  }
}

let snapBusy = false, snapSince = 0;
async function snapshotDb(reason) {
  // (Nov 1 late: probe-verified across deploys on the VACUUM lineage.)
  if (!storage.configured()) return;
  // Wedge guard: a snapshot stuck over 60s must not block every later
  // one — that failure mode silently froze the record book in the past.
  if (snapBusy && Date.now() - snapSince < 60000) return;
  snapBusy = true; snapSince = Date.now();
  const tmp = DB_PATH + ".snap";
  try {
    // Seal the book with VACUUM INTO — a consistent copy that includes
    // everything still sitting in the write-ahead log. (The old way —
    // checkpoint the file, then upload the file — could silently leave
    // the newest saves out of the upload; artists' profiles vanished
    // on the next deploy. Owner report, Nov 1.)
    try { fs.rmSync(tmp, { force: true }); } catch { /* first run */ }
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    // Never let a poorer book overwrite a richer one: if the bucket's
    // copy holds MORE artists/songs/episodes than this one, this
    // instance lost its restore — refuse to seal that loss in.
    try {
      const mine = db.prepare(
        "SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM songs) + (SELECT COUNT(*) FROM viewcast_episodes) AS n"
      ).get().n;
      const buf = await storage.getObject("db/top20.db");
      if (buf && buf.length > 4096) {
        const probePath = DB_PATH + ".probe";
        fs.writeFileSync(probePath, buf);
        try {
          const { DatabaseSync } = require("node:sqlite");
          const pdb = new DatabaseSync(probePath, { readOnly: true });
          const theirs = pdb.prepare(
            "SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM songs) + (SELECT COUNT(*) FROM viewcast_episodes) AS n"
          ).get().n;
          pdb.close();
          if (theirs > mine) {
            console.error(`[storage] snapshot REFUSED (${reason}): bucket book holds ${theirs} records, this one only ${mine}`);
            try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
            snapBusy = false;
            return;
          }
        } finally { try { fs.rmSync(probePath, { force: true }); } catch { /* ignore */ } }
      }
    } catch (e) { console.error("[storage] snapshot guard check skipped:", e.message); }
    await storage.putFile("db/top20.db", tmp, "application/octet-stream");
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    console.log(`[storage] record book snapshotted (${reason})`);
  } catch (e) { console.error("[storage] snapshot failed:", e.message); }
  snapBusy = false;
}
let snapTimer = null;
function snapshotDbSoon() {
  if (!storage.configured() || snapTimer) return;
  snapTimer = setTimeout(() => { snapTimer = null; snapshotDb("activity"); }, 15000);
}

if (storage.configured()) {
  setTimeout(() => { sweepUploads(); snapshotDb("boot"); }, 20000);
  setInterval(() => { sweepUploads(); snapshotDb("interval"); }, 5 * 60 * 1000);
  process.on("SIGTERM", () => {
    // Render gives a short grace window on deploy/stop — use it to seal
    // the record book into the bucket before the process goes. If a
    // snapshot is already in flight, WAIT for it instead of exiting
    // over the top of it (that lost artists' fresh saves, Nov 1).
    (async () => {
      const deadline = Date.now() + 6000;
      while (snapBusy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
      await Promise.race([snapshotDb("shutdown"), new Promise((r) => setTimeout(r, 8000))]);
    })().finally(() => process.exit(0));
  });
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`TOP 20 v1 listening on http://0.0.0.0:${PORT}`);
  // The chart takes effect at midnight: deal today's chart on boot if the
  // stored one is stale, then check hourly for the date rolling over.
  const deal = () => {
    try {
      const dealt = ensureCurrent(db);
      if (dealt > 0) console.log(`daily chart: dealt ${dealt} new day(s); current chart date ${todayStr()}`);
    } catch (e) {
      console.error("daily chart deal failed:", e.message);
    }
  };
  deal();
  setInterval(deal, 3600000);
});
