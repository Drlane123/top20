// SQLite (built-in node:sqlite) — schema auto-created on first open.
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const fs = require("node:fs");
const { CATEGORIES } = require("./config");

const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "top20.db");

function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  const categoryCols = CATEGORIES.map((c) => `${c.key} REAL NOT NULL`).join(",\n      ");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      region TEXT NOT NULL,
      buzz_score REAL NOT NULL DEFAULT 0,   -- seeded/measured social buzz, 0-100
      -- Artist profile page fields (Phase 2). A profile page + at least one
      -- uploaded song is how an artist gets recognized.
      photo_path TEXT,                      -- uploaded photo; NULL = initial avatar
      bio TEXT,
      age INTEGER,                          -- NULL = private / not shown
      history TEXT,                         -- long-form artist history
      years_in_game INTEGER,                -- NULL = not stated
      genre TEXT,                           -- artist's primary genre
      facebook TEXT,                        -- socials: the judging search locates the artist by these
      instagram TEXT,
      tiktok TEXT,
      youtube TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS songs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      genre TEXT NOT NULL,
      audio_path TEXT NOT NULL,             -- web path, e.g. /audio/song-1.mp3
      cover_path TEXT NOT NULL,             -- REQUIRED (spec 3.2)
      lyrics TEXT,
      status TEXT NOT NULL DEFAULT 'live',  -- 'live' | 'removed'; only live songs are judged/charted; max 2 live per artist
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS judge_scores (
      song_id INTEGER PRIMARY KEY REFERENCES songs(id),
      ${categoryCols},
      total_score REAL NOT NULL,            -- out of 150 (15 criteria x 10)
      craft_score REAL NOT NULL,            -- 0-100
      notes TEXT NOT NULL                   -- JSON: { categoryKey: "critique note" }
    );

    CREATE TABLE IF NOT EXISTS engagements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      type TEXT NOT NULL CHECK (type IN ('play','like','share','save')),
      count INTEGER NOT NULL DEFAULT 0,
      UNIQUE (song_id, type)
    );

    CREATE TABLE IF NOT EXISTS chart_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chart_date TEXT NOT NULL,             -- YYYY-MM-DD
      level TEXT NOT NULL CHECK (level IN ('local','regional','national')),
      genre TEXT NOT NULL,                  -- one of GENRES, or 'Overall'
      region_key TEXT NOT NULL,             -- 'City, ST' | region name | 'ALL'
      song_id INTEGER NOT NULL REFERENCES songs(id),
      rank INTEGER NOT NULL,
      chart_score REAL NOT NULL,
      dj_pick INTEGER NOT NULL DEFAULT 0,   -- 1 when this entry is a DJ's Hot Pick (charts.js)
      UNIQUE (chart_date, level, genre, region_key, song_id)
    );

    -- Simulated email outbox (spec 3.9). ONLY 'chart_entry' exists.
    -- There is intentionally NO fall-off notification type, ever.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      song_id INTEGER NOT NULL REFERENCES songs(id),
      type TEXT NOT NULL DEFAULT 'chart_entry' CHECK (type IN ('chart_entry')),
      level TEXT NOT NULL,
      genre TEXT NOT NULL,
      rank INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- ONE profile video per artist, attached to one of the artist's own
    -- songs: either the song's music video, or a video bio where the
    -- artist talks about that song. A new upload replaces the old one
    -- (the upload handler deletes the artist's previous row + file).
    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      artist_id INTEGER NOT NULL REFERENCES users(id),
      song_id INTEGER NOT NULL REFERENCES songs(id),
      video_path TEXT NOT NULL,             -- web path, e.g. /uploads/videos/video-....mp4
      kind TEXT NOT NULL CHECK (kind IN ('music_video', 'video_bio')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- DJ of the Month (owner feature). The DJs who support independent
    -- artists get submitted — by themselves, an artist, or a fan — and
    -- voted on per city, per month. The top DJ in each city for a month
    -- is that city's DJ of the Month (spotlight + archive). Recognition
    -- only: DJ votes never touch song scores or charts.
    CREATE TABLE IF NOT EXISTS dj_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dj_name TEXT NOT NULL,
      city TEXT NOT NULL,
      state TEXT,
      hood TEXT,                            -- neighborhood, if given
      support_text TEXT,                    -- how this DJ supports independent artists
      socials TEXT,                         -- links/handles, free text
      submitted_by TEXT,                    -- who sent this DJ in
      month TEXT NOT NULL,                  -- 'YYYY-MM' — the month this DJ is racing in
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- One vote per person per DJ per month, enforced by the UNIQUE
    -- constraint. A "person" is the long-lived t20_voter cookie.
    CREATE TABLE IF NOT EXISTS dj_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dj_id INTEGER NOT NULL REFERENCES dj_submissions(id),
      voter_key TEXT NOT NULL,
      month TEXT NOT NULL,                  -- 'YYYY-MM'
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (dj_id, voter_key, month)
    );

    -- DJ'S HOT PICKS (owner feature): every week a panel of DJs votes
    -- up to 3 songs that are already hot, and those picks step into the
    -- National Overall Top 20 for that Saturday's chart (the Pick 3 hits
    -- Saturday at 12 AM; moved from Friday by the owner, Nov 4, 2026) — the ONE stated
    -- exception to the strictly-algorithmic rule. Max 3 per pick_date is
    -- enforced where picks are entered. From the next day's recalc the
    -- algorithm treats a pick like any other song.
    CREATE TABLE IF NOT EXISTS dj_picks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      pick_date TEXT NOT NULL,              -- the Saturday, YYYY-MM-DD
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (song_id, pick_date)
    );

    -- STAGE ADS (owner feature, Oct 31 2026): advertisement slots inside
    -- the Stage rotation. The owner uploads image or video ads (video
    -- capped at 30 seconds); active ads rotate into the playlist between
    -- songs. Ads never touch scores, ranks or judging.
    CREATE TABLE IF NOT EXISTS ads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,                    -- 'image' | 'video'
      file_path TEXT NOT NULL,
      link_url TEXT,
      title TEXT,
      seconds INTEGER NOT NULL DEFAULT 8,    -- image ads: seconds on screen
      genre TEXT NOT NULL DEFAULT 'All',     -- channel targeting: a GENRES value, or 'All'
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- ADMIN PLACEMENTS (owner feature, Oct 31 2026): the owner can pin
    -- any song that is already uploaded and live into a chosen chart at
    -- a chosen rank, any time, for as long as the placement is active.
    -- Placements move chart ORDER only: the song's evaluation scores and
    -- chart_score are never altered. Every placement is written down
    -- here (including removals, via removed_at) so the owner always has
    -- a complete record of what was placed, where, and for how long.
    -- Owner admin code override: when the owner changes his 8-digit
    -- admin code from inside the site, the new salted hash lands here
    -- and wins over the starter code baked into server.js.
    CREATE TABLE IF NOT EXISTS admin_config (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS admin_placements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      level TEXT NOT NULL CHECK (level IN ('local','regional','national')),
      genre TEXT NOT NULL,
      region_key TEXT NOT NULL,
      rank INTEGER NOT NULL,                -- the pinned chart position
      starts_on TEXT NOT NULL,              -- first chart date it applies
      ends_on TEXT,                         -- last chart date (NULL = until removed)
      note TEXT,                            -- owner's private note (who/why)
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      removed_at TEXT                       -- set when the owner removes it
    );

    -- Engineer's score corrections (owner, Nov 2, 2026): when a record's
    -- style doesn't fit the template one of the 15 points is measured
    -- against, the owner-engineer corrects that ONE point by ear. Every
    -- correction is written here with its reason — the audit trail that
    -- keeps the desk honest: what changed, from what, to what, and why.
    CREATE TABLE IF NOT EXISTS score_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      criterion TEXT NOT NULL,              -- CATEGORIES key, e.g. 'mix'
      old_score REAL NOT NULL,
      new_score REAL NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Pre-Flight Check (Nov 2, 2026): the paid private lane. An artist
    -- pays for the full 15-point scorecard as a PRIVATE report — the
    -- track never enters the songs table, never charts, never shows
    -- publicly. The row holds everything the report page renders; the
    -- token is the only key to it. paid flips when the owner releases
    -- the report (payment confirmed in his desk).
    CREATE TABLE IF NOT EXISTS preflight_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      artist_name TEXT,
      title TEXT NOT NULL,
      genre TEXT NOT NULL,
      audio_path TEXT,
      cover_path TEXT,
      scores TEXT NOT NULL,                 -- JSON { categoryKey: score }
      notes TEXT NOT NULL,                  -- JSON { categoryKey: note }
      metrics TEXT,                         -- JSON quick specs (or NULL)
      total_score REAL NOT NULL,
      craft_score REAL NOT NULL,
      paid INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      released_at TEXT
    );

    CREATE TABLE IF NOT EXISTS viewcast_episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      backdrop TEXT NOT NULL DEFAULT 'podcast',  -- studio set key (viewcast-data.js)
      file_path TEXT NOT NULL,                   -- web path, /uploads/viewcast/episode-*.mp4
      poster_path TEXT,                          -- web path to a frame-grab poster
      duration_sec REAL,
      status TEXT NOT NULL DEFAULT 'live',       -- 'live' | 'hidden'; only live episodes show
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS viewcast_scenes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      data TEXT NOT NULL,   -- branded set image (data:image/jpeg;base64,...)
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- DJ & A&R profiles (owner, Nov 3, 2026): panel members get their
    -- own profile creator behind their own group login codes (one code
    -- for DJs, one for A&Rs, both changeable by the owner). A profile
    -- is HIDDEN until its owner flips show_public on — appearing on
    -- the public roster is always their choice. Photo is optional.
    CREATE TABLE IF NOT EXISTS panel_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK (role IN ('dj', 'ar')),
      email TEXT NOT NULL,
      name TEXT, city TEXT, state TEXT, region TEXT,
      bio TEXT, photo_path TEXT,
      facebook TEXT, instagram TEXT, tiktok TEXT, youtube TEXT,
      show_public INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (role, email)
    );

    -- Weekly Pick 3 ballots (owner, Nov 3, 2026): the Saturday picks
    -- are a PANEL VOTE. Each DJ/A&R with a profile casts a ballot of up
    -- to 3 songs for the coming Saturday (pick_date); when that
    -- Saturday's chart is dealt, the top 3 vote-getters are written
    -- into dj_picks and seat into the Top 20 like always. One row per
    -- (Saturday, voter, song) — a ballot is 3 distinct songs.
    CREATE TABLE IF NOT EXISTS pick_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pick_date TEXT NOT NULL,
      profile_id INTEGER NOT NULL,
      song_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (pick_date, profile_id, song_id)
    );

    -- POWER PICK blocks (owner, Nov 4, 2026): the owner's QUIET
    -- override while the panel is small. A blocked song keeps every
    -- vote on the public board — it simply cannot take a Pick 3 seat
    -- that Saturday. Paired with an owner-set pick in dj_picks, it
    -- replaces one of the panel's three without the panel ever
    -- seeing a control, a mark, or a message.
    CREATE TABLE IF NOT EXISTS pick_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pick_date TEXT NOT NULL,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (pick_date, song_id)
    );
  `);

  // Migrations for a DB created by an earlier build (seed rebuilds from
  // scratch, but a live DB should survive a code update too).
  const adCols = db.prepare("PRAGMA table_info(ads)").all().map((r) => r.name);
  if (adCols.length && !adCols.includes("genre")) {
    db.exec("ALTER TABLE ads ADD COLUMN genre TEXT NOT NULL DEFAULT 'All'");
  }
  // Public ad submissions (Oct 31 2026): advertisers send ads from the
  // /advertise page; they land as status='pending' and only go into the
  // rotation when the owner personally approves them (status='live').
  // Upload consent (Oct 31 2026): every uploaded song records when the
  // artist/label granted Hot Top 20 permission to add and play it, and
  // which account certified it. No consent on file, no upload.
  const songCols = db.prepare("PRAGMA table_info(songs)").all().map((r) => r.name);
  if (songCols.length && !songCols.includes("consent_at")) {
    db.exec("ALTER TABLE songs ADD COLUMN consent_at TEXT");
    db.exec("ALTER TABLE songs ADD COLUMN consent_by TEXT");
  }
  if (adCols.length && !adCols.includes("status")) {
    db.exec("ALTER TABLE ads ADD COLUMN status TEXT NOT NULL DEFAULT 'live'");
    db.exec("ALTER TABLE ads ADD COLUMN submitter TEXT");
    db.exec("ALTER TABLE ads ADD COLUMN contact TEXT");
    db.exec("ALTER TABLE ads ADD COLUMN note TEXT");
  }
  const userCols = db.prepare("PRAGMA table_info(users)").all().map((r) => r.name);
  const addUserCol = (name, ddl) => {
    if (!userCols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
  };
  addUserCol("photo_path", "photo_path TEXT");
  addUserCol("bio", "bio TEXT");
  addUserCol("age", "age INTEGER");
  addUserCol("history", "history TEXT");
  addUserCol("years_in_game", "years_in_game INTEGER");
  addUserCol("genre", "genre TEXT");
  addUserCol("genres", "genres TEXT");
  addUserCol("facebook", "facebook TEXT");
  addUserCol("instagram", "instagram TEXT");
  addUserCol("tiktok", "tiktok TEXT");
  addUserCol("youtube", "youtube TEXT");
  const scoreCols = db.prepare("PRAGMA table_info(judge_scores)").all().map((r) => r.name);
  if (!scoreCols.includes("cover_art")) {
    db.exec("ALTER TABLE judge_scores ADD COLUMN cover_art REAL NOT NULL DEFAULT 5");
  }
  if (!scoreCols.includes("metrics")) {
    // Quick Specs (Nov 2, 2026): the analyzer's display numbers as JSON
    // ({lufs, lra, truePeak, crestDb, bpm, hookStartSec, hookLiftDb,
    // durationSec}) — stored at judging time; older rows stay NULL until
    // the owner re-measures the song from his admin desk.
    db.exec("ALTER TABLE judge_scores ADD COLUMN metrics TEXT");
  }
  const ceCols = db.prepare("PRAGMA table_info(chart_entries)").all().map((r) => r.name);
  if (!ceCols.includes("dj_pick")) {
    db.exec("ALTER TABLE chart_entries ADD COLUMN dj_pick INTEGER NOT NULL DEFAULT 0");
  }
  if (!ceCols.includes("admin_pick")) {
    db.exec("ALTER TABLE chart_entries ADD COLUMN admin_pick INTEGER NOT NULL DEFAULT 0");
  }
  // Physical Top 10 award plaque orders (owner, Nov 7, 2026): an artist
  // whose song earned a Top 10 National Overall plaque can order the
  // real framed plaque from the song's order page. The owner sets the
  // price and the wait time (admin_config plaque_price / plaque_eta);
  // the customer pays the owner directly, off-site.
  db.exec(`
    CREATE TABLE IF NOT EXISTS plaque_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      song_id INTEGER NOT NULL REFERENCES songs(id),
      rank INTEGER NOT NULL,
      tier TEXT NOT NULL,
      buyer_name TEXT NOT NULL,
      email TEXT NOT NULL,
      ship_name TEXT NOT NULL,
      ship_street TEXT NOT NULL,
      ship_city TEXT NOT NULL,
      ship_state TEXT NOT NULL,
      ship_zip TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Status vocabulary moved from 'active' to 'live' (Phase 2).
  db.exec("UPDATE songs SET status = 'live' WHERE status = 'active'");

  return db;
}

module.exports = { openDb, DB_PATH };
