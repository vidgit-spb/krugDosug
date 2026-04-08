const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

function initDb(dataDir) {
  const dir = dataDir || path.join(process.cwd(), 'data');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'krugdosug.db');
  const db = new Database(dbPath);

  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      created_at INTEGER,
      blocked INTEGER DEFAULT 0,
      total_videos INTEGER DEFAULT 0,
      deleted_videos INTEGER DEFAULT 0,
      last_upload_hour TEXT,
      last_viewed_video_id INTEGER
    );

    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL,
      file_id TEXT NOT NULL,
      file_unique_id TEXT NOT NULL,
      local_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      deleted INTEGER DEFAULT 0,
      delete_reason TEXT,
      likes INTEGER DEFAULT 0,
      dislikes INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      reaction INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(video_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS served (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      video_id INTEGER NOT NULL,
      hour_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, video_id, hour_key)
    );

    CREATE TABLE IF NOT EXISTS message_map (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      video_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(chat_id, message_id)
    );
  `);

  return db;
}

module.exports = { initDb };
