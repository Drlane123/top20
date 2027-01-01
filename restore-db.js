"use strict";
// Pre-boot record-book restore (storage phase 2, owner Nov 1, 2026).
//
// server.js runs this synchronously BEFORE opening the database. Render's
// disk is wiped on every deploy, so on a fresh boot the local record book
// (data/top20.db) is missing — if cloud storage is configured and holds a
// snapshot, pull it down first and the site picks up exactly where it
// left off: profiles, songs, scores, charts, the owner's own settings.
//
// Rules:
//  - Local file present  -> do nothing (a plain restart keeps its disk,
//    and that copy is fresher than any snapshot).
//  - Storage not set up  -> do nothing (the site runs as it always has).
//  - No snapshot yet     -> do nothing (first boot seeds fresh, and the
//    running app takes the first snapshot shortly after it starts).
const fs = require("node:fs");
const path = require("node:path");
const storage = require("./storage");
const { DB_PATH } = require("./db");

(async () => {
  try {
    // Staging (write prefix set) is a mirror, never the source of truth:
    // always restore the LIVE book over whatever local copy exists. A
    // staging container that first booted before its secrets were set
    // seeds a demo book onto its disk, and the local-present rule below
    // would keep that demo book forever (Jan 1, 2027). Production has
    // no prefix and keeps the local-present rule untouched.
    const staging = !!storage.writePrefix();
    if (!staging && fs.existsSync(DB_PATH)) return;
    if (!storage.configured()) return;
    const buf = await storage.getObject("db/top20.db");
    if (buf && buf.length > 4096 && buf.subarray(0, 16).toString("latin1").startsWith("SQLite format 3")) {
      fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
      fs.writeFileSync(DB_PATH, buf);
      // A stale WAL beside the replaced book would replay the old
      // (seed) pages over the restored one on open.
      for (const suf of ["-wal", "-shm"]) { try { fs.unlinkSync(DB_PATH + suf); } catch {} }
      console.log(`[restore] record book restored from storage (${buf.length} bytes)`);
    } else if (buf) {
      console.error("[restore] snapshot failed its sanity check — starting from the local book instead");
    }
  } catch (e) {
    console.error("[restore] snapshot not restored:", e.message);
  }
})();
