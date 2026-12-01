import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';
import { createAuth } from '../auth.js';
import { openDb } from '../db.js';
import { createApp } from '../server.js';

const PASSWORD = 'correct horse & battery=staple';
let dir, dbPath, db, server, base, clock, cookie;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'thoughts-test-'));
  dbPath = join(dir, 'nested', 'test.db');
  db = openDb(dbPath);
  clock = Date.now();
  const auth = createAuth({ password: PASSWORD, now: () => clock });
  cookie = auth.sessionCookie().split(';')[0];
  server = createApp({ db, auth });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const home = async (headers = {}) => (await fetch(base, { headers })).text();
const logIn = (password) =>
  fetch(`${base}/login`, { method: 'POST', body: new URLSearchParams({ password }), redirect: 'manual' });
const post = (fields, headers = {}) =>
  fetch(`${base}/posts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: JSON.stringify({ id: randomUUID(), title: '', content: '<div>Hello</div>', ...fields }),
  });

test('visitors can read but cannot write', async () => {
  await post({ title: 'Public text' });
  const page = await home();
  assert.match(page, /Public text/);
  assert.doesNotMatch(page, /trix-editor|id="composer"/);
  assert.match(page, /<a [^>]*href="\/login">Log in<\/a>/);

  const ownerPage = await home({ Cookie: cookie });
  assert.match(ownerPage, /<trix-editor/);
  assert.doesNotMatch(ownerPage, /href="\/login"/);

  assert.equal((await post({}, { Cookie: '' })).status, 401);
  assert.equal(db.listPosts().length, 1);
});

test('logging in and out', async () => {
  assert.equal((await logIn('wrong')).status, 401);

  const response = await logIn(PASSWORD);
  assert.equal(response.status, 303);
  const setCookie = response.headers.get('set-cookie');
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure']) assert.ok(setCookie.includes(flag), flag);
  assert.match(await home({ Cookie: setCookie.split(';')[0] }), /<trix-editor/);

  const logout = (headers) => fetch(`${base}/logout`, { method: 'POST', headers, redirect: 'manual' });
  assert.match((await logout({ Cookie: cookie })).headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await logout({})).headers.get('set-cookie'), null);
});

test('rejects tampered, malformed, expired and old-password cookies', async () => {
  const [name, value] = cookie.split('=');
  const [expiry, signature] = value.split('.');
  const flipped = (signature[0] === '0' ? '1' : '0') + signature.slice(1);
  const otherAuth = createAuth({ password: 'another password', now: () => clock });
  const bad = [
    `${name}=${Number(expiry) + 1}.${signature}`,
    `${name}=${expiry}.${flipped}`,
    `${name}=${expiry}.abc`,
    `${name}=`,
    otherAuth.sessionCookie().split(';')[0],
  ];
  for (const value of bad) assert.equal((await post({}, { Cookie: value })).status, 401, value);

  assert.equal((await post({})).status, 201);
  clock += 31 * 24 * 60 * 60 * 1000;
  assert.equal((await post({})).status, 401);
});

test('limits failed logins without affecting existing sessions', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await logIn('wrong')).status, 401);
  assert.equal((await logIn(PASSWORD)).status, 429);
  assert.equal((await post({})).status, 201);
  clock += 60_001;
  assert.equal((await logIn(PASSWORD)).status, 303);
});

test('shows newest first, and titles are optional', async () => {
  await post({ title: 'First' });
  await post({ content: '<div>Just a phrase</div>' });
  const response = await post({ title: 'Third' });
  assert.equal(response.status, 201);
  const { article, marker } = await response.json();
  assert.match(article, /<h2>Third<\/h2>/);
  assert.match(marker, /Third/);

  const page = await home();
  const positions = ['<h2>Third', 'Just a phrase', '<h2>First'].map((text) => page.indexOf(text));
  assert.ok(positions.every((position) => position > 0));
  assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
  assert.equal(page.match(/<h2>/g).length, 2);
  assert.equal(page.match(/class="marker"/g).length, 3);
});

test('ignores a timestamp sent by the client', async () => {
  await post({ created_at: '1999-01-01T00:00:00.000Z' });
  assert.ok(Math.abs(Date.parse(db.listPosts()[0].created_at) - Date.now()) < 10_000);
});

test('rejects blank, invalid and oversized texts', async () => {
  const blank = ['', '<div><br></div>', '<div>&nbsp; ​</div>', '<script>alert(1)</script>', '<img src="x">'];
  for (const content of blank) assert.equal((await post({ content })).status, 400, content);

  assert.equal((await post({ id: 'not-a-uuid' })).status, 400);
  assert.equal((await post({ title: 5 })).status, 400);
  assert.equal((await post({ title: 'x'.repeat(201) })).status, 400);
  assert.equal((await post({ content: 'x'.repeat(300 * 1024) })).status, 413);
  assert.equal((await post({}, { 'Content-Type': 'text/plain' })).status, 415);
  for (const body of ['{', 'null']) {
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    assert.equal((await fetch(`${base}/posts`, { method: 'POST', headers, body })).status, 400, body);
  }
  assert.equal(db.listPosts().length, 0);
});

test('retrying a draft never adds or changes a text', async () => {
  const id = randomUUID();
  assert.equal((await post({ id, title: 'Original' })).status, 201);
  assert.equal((await post({ id, title: 'Original' })).status, 200);

  const edited = await post({ id, title: 'Edited' });
  assert.equal(edited.status, 409);
  assert.match((await edited.json()).article, /Original/);
  assert.deepEqual(db.listPosts().map((row) => row.title), ['Original']);
});

test('keeps formatting and removes anything unsafe', async () => {
  await post({
    title: '<img src=x onerror=alert(1)> & "quotes"',
    content: `<h1>Heading</h1><div onclick="alert(1)" style="color:red" id="anchor"><strong>bold</strong>
      <a href="https://example.com">ok</a> <a href="javascript:alert(1)">bad</a> <a href="#anchor">jump</a>
      <a href="//example.com">relative</a></div><ul><li>item</li></ul><script>alert(1)</script>
      <img src="https://example.com/x.png"><figure data-trix-attachment="{}">file</figure>`,
  });
  const [{ content }] = db.listPosts();
  assert.match(content, /<h3>Heading<\/h3>/);
  assert.match(content, /<strong>bold<\/strong>/);
  assert.match(content, /<li>item<\/li>/);
  assert.match(content, /<a href="https:\/\/example\.com" rel="noopener nofollow">ok<\/a>/);
  assert.equal(content.match(/href=/g).length, 1);
  assert.doesNotMatch(content, /script|onclick|style=|id=|<img|<figure|data-trix/);

  const page = await home();
  assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;quotes&quot;/);
  assert.doesNotMatch(page, /<img/);
});

test('has no way to edit, delete, search or open a single text', async () => {
  const id = randomUUID();
  await post({ id, title: 'Permanent' });
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/posts', '/posts/1', `/posts/${id}`]) {
      const response = await fetch(base + path, { method, headers: { Cookie: cookie } });
      assert.equal(response.status, 404, `${method} ${path}`);
    }
  }
  for (const path of ['/posts', '/posts/1', '/search', '/assets/../server.js', '/assets/%2e%2e/server.js']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }

  const direct = new DatabaseSync(dbPath);
  try {
    assert.throws(() => direct.exec("UPDATE posts SET title = 'Changed'"), /cannot be changed/);
    assert.throws(() => direct.exec('DELETE FROM posts'), /cannot be deleted/);
  } finally {
    direct.close();
  }
  assert.equal(db.listPosts()[0].title, 'Permanent');
});

test('texts survive reopening the database', async () => {
  await post({ title: 'Still here' });
  const reopened = openDb(dbPath);
  assert.equal(reopened.listPosts()[0].title, 'Still here');
  reopened.close();
});

test('sends security headers and serves assets', async () => {
  const response = await fetch(base);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self';/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('cache-control'), 'no-store');

  for (const file of ['app.js', 'style.css', 'trix.js', 'trix.css']) {
    const asset = await fetch(`${base}/assets/${file}`);
    assert.equal(asset.status, 200, file);
    const headers = { 'If-None-Match': asset.headers.get('etag') };
    assert.equal((await fetch(`${base}/assets/${file}`, { headers })).status, 304, file);
  }
});

test('will not start without a password', () => {
  const env = { ...process.env, THOUGHTS_PASSWORD: '', DB_PATH: join(dir, 'unused.db') };
  const result = spawnSync(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env,
    timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr.toString(), /THOUGHTS_PASSWORD must be set/);
});
