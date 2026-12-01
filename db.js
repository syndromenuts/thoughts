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
`;

export function openDb(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);

  const list = db.prepare('SELECT * FROM posts ORDER BY seq DESC');
  const find = db.prepare('SELECT * FROM posts WHERE id = ?');
  const insert = db.prepare('INSERT INTO posts (id, title, content, created_at) VALUES (?, ?, ?, ?)');

  return {
    listPosts: () => list.all(),

    // `id` identifies one draft, so retrying a request never adds a second copy.
    addPost({ id, title, content }) {
      const existing = find.get(id);
      if (existing) {
        const same = existing.title === title && existing.content === content;
        return { status: same ? 'repeated' : 'conflict', post: existing };
      }
      insert.run(id, title, content, new Date().toISOString());
      return { status: 'created', post: find.get(id) };
    },

    close: () => db.close(),
  };
}
