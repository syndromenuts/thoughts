import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Deliberately exposes only "list" and "add". The triggers also block changes
// made through any other code that opens this database.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS posts (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    id         TEXT NOT NULL UNIQUE,
    title      TEXT NOT NULL,
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS posts_no_update BEFORE UPDATE ON posts
    BEGIN SELECT RAISE(ABORT, 'posts cannot be changed'); END;
  CREATE TRIGGER IF NOT EXISTS posts_no_delete BEFORE DELETE ON posts
    BEGIN SELECT RAISE(ABORT, 'posts cannot be deleted'); END;

  -- A voice recording that belongs to a post. The transcript is JSON:
  -- [{ text, start, end, words }], with times in seconds.
  CREATE TABLE IF NOT EXISTS recordings (
    post_seq   INTEGER PRIMARY KEY REFERENCES posts (seq),
    type       TEXT NOT NULL,
    duration   REAL NOT NULL,
    transcript TEXT NOT NULL,
    audio      BLOB NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS recordings_no_update BEFORE UPDATE ON recordings
    BEGIN SELECT RAISE(ABORT, 'recordings cannot be changed'); END;
  CREATE TRIGGER IF NOT EXISTS recordings_no_delete BEFORE DELETE ON recordings
    BEGIN SELECT RAISE(ABORT, 'recordings cannot be deleted'); END;
`;

// Everything about a post except the audio itself, which is fetched separately.
const POST_COLUMNS = `
  SELECT posts.*, recordings.type AS audio_type, recordings.duration, recordings.transcript
  FROM posts LEFT JOIN recordings ON recordings.post_seq = posts.seq`;

function fromRow(row) {
  if (!row) return row;
  const { audio_type, duration, transcript, ...post } = row;
  if (audio_type) post.recording = { type: audio_type, duration, transcript: JSON.parse(transcript) };
  return post;
}

export function openDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);

  const list = db.prepare(`${POST_COLUMNS} ORDER BY posts.seq DESC`);
  const find = db.prepare(`${POST_COLUMNS} WHERE posts.id = ?`);
  const findAudio = db.prepare(
    'SELECT recordings.type, recordings.audio FROM recordings JOIN posts ON posts.seq = recordings.post_seq WHERE posts.id = ?',
  );
  const insert = db.prepare('INSERT INTO posts (id, title, content, created_at) VALUES (?, ?, ?, ?)');
  const insertRecording = db.prepare(
    'INSERT INTO recordings (post_seq, type, duration, transcript, audio) VALUES (?, ?, ?, ?, ?)',
  );

  function sameRecording(existing, recording) {
    if (!existing.recording || !recording) return !existing.recording && !recording;
    const { type, audio } = findAudio.get(existing.id);
    return (
      type === recording.type &&
      existing.recording.duration === recording.duration &&
      JSON.stringify(existing.recording.transcript) === JSON.stringify(recording.transcript) &&
      Buffer.compare(audio, recording.audio) === 0
    );
  }

  return {
    listPosts: () => list.all().map(fromRow),

    /** Returns { type, audio } for the post with this id, or undefined. */
    getAudio: (id) => findAudio.get(id),

    // `id` identifies one draft, so retrying a request never adds a second copy.
    addPost({ id, title, content, recording = null }) {
      const existing = fromRow(find.get(id));
      if (existing) {
        const same = existing.title === title && existing.content === content && sameRecording(existing, recording);
        return { status: same ? 'repeated' : 'conflict', post: existing };
      }
      db.exec('BEGIN');
      try {
        const { lastInsertRowid } = insert.run(id, title, content, new Date().toISOString());
        if (recording) {
          const { type, duration, transcript, audio } = recording;
          insertRecording.run(lastInsertRowid, type, duration, JSON.stringify(transcript), audio);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { status: 'created', post: fromRow(find.get(id)) };
    },

    close: () => db.close(),
  };
}
