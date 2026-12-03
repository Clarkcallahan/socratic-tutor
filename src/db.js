// Storage: a Cloudflare D1 database (SQLite). Deleting a course/reading/conversation
// removes everything beneath it (ON DELETE CASCADE; D1 always enforces foreign keys).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    voice_guide TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS readings (
    id INTEGER PRIMARY KEY,
    course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    assignment TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    is_open INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY,
    reading_id INTEGER NOT NULL REFERENCES readings(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    student_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'chat',
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id)`,
  `CREATE TABLE IF NOT EXISTS reports (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    model TEXT NOT NULL,
    generated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS class_summaries (
    reading_id INTEGER PRIMARY KEY REFERENCES readings(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    model TEXT NOT NULL,
    generated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
];

let d1 = null;
let ready = null;

// Called at the start of each request. Creates the tables once per Worker instance.
export function useDatabase(binding) {
  d1 = binding;
  ready ??= d1.batch(SCHEMA.map(s => d1.prepare(s))).catch(err => { ready = null; throw err; });
  return ready;
}

const stmt = (sql, p) => d1.prepare(sql).bind(...p);

export const q = {
  get: (sql, ...p) => stmt(sql, p).first(),
  all: async (sql, ...p) => (await stmt(sql, p).all()).results,
  run: async (sql, ...p) => {
    const r = await stmt(sql, p).run();
    return { lastInsertRowid: r.meta.last_row_id, changes: r.meta.changes };
  },
  // Runs several writes as one transaction: all succeed or none do.
  batch: list => d1.batch(list.map(([sql, ...p]) => stmt(sql, p))),
};
