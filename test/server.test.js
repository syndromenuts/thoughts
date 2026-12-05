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
import { toSentences } from '../transcribe.js';

const PASSWORD = 'correct horse & battery=staple';
let dir, dbPath, db, server, base, clock, cookie, transcriber;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'thoughts-test-'));
  dbPath = join(dir, 'nested', 'test.db');
  db = openDb(dbPath);
  clock = Date.now();
  const auth = createAuth({ password: PASSWORD, now: () => clock });
  cookie = auth.sessionCookie().split(';')[0];
  transcriber = { calls: [], result: [], transcribe: async (samples) => (transcriber.calls.push(samples), transcriber.result) };
  server = createApp({ db, auth, transcriber });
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

// The first bytes of a WebM file, which is what most browsers record.
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('fake opus audio data')]);
const recording = (fields = {}) => ({
  type: 'audio/webm;codecs=opus',
  audio: WEBM.toString('base64'),
  duration: 4.2,
  transcript: [
    { text: 'Hello there.', start: 0.1, end: 1.2, words: [[0.1, 0.5], [0.6, 1.2]] },
    { text: 'A second <b>sentence</b>', start: 1.5, end: 3, words: [[1.5, 2], [2, 2.5], [2.5, 3]] },
  ],
  ...fields,
});

test('publishes a voice recording with a timed, folded transcript', async () => {
  const id = randomUUID();
  const response = await post({ id, title: '', content: '', recording: recording() });
  assert.equal(response.status, 201);
  const { article, marker } = await response.json();
  assert.match(marker, /Voice recording/);
  assert.match(
    article,
    new RegExp(`<audio controls preload="metadata" src="/recordings/${id}" data-type="audio/webm;codecs=opus">`),
  );
  // Browsers that can't play the format get a download link instead.
  assert.match(article, new RegExp(`<a href="/recordings/${id}" download="recording.webm">`));
  assert.match(article, /0:04/);
  // The player comes before the transcript, which starts folded.
  assert.ok(article.indexOf('<audio') < article.indexOf('<details class="transcript">'));
  assert.doesNotMatch(article, /<details[^>]* open/);
  assert.match(article, /<span class="sentence" data-start="0.1" data-end="1.2"><span data-start="0.1" data-end="0.5">Hello<\/span>/);
  assert.match(article, /&lt;b&gt;sentence&lt;\/b&gt;/);

  const page = await home();
  assert.match(page, /data-transcript/);
  assert.match((await fetch(base)).headers.get('content-security-policy'), /media-src 'self' blob:/);

  const audio = await fetch(`${base}/recordings/${id}`);
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'audio/webm;codecs=opus');
  assert.equal(audio.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), WEBM);

  const partial = await fetch(`${base}/recordings/${id}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 0-3/${WEBM.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), WEBM.subarray(0, 4));
  const tail = await fetch(`${base}/recordings/${id}`, { headers: { Range: 'bytes=-5' } });
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), WEBM.subarray(-5));
  const outside = await fetch(`${base}/recordings/${id}`, { headers: { Range: 'bytes=999-' } });
  assert.equal(outside.status, 416);

  assert.equal((await fetch(`${base}/recordings/${randomUUID()}`)).status, 404);
  assert.equal((await fetch(`${base}/recordings/1`)).status, 404);
});

test('keeps word times only while they match the words', async () => {
  const transcript = [
    { text: 'Corrected  wordz here', start: 0, end: 1, words: [[0, 0.3], [0.3, 0.6], [0.6, 1]] },
    { text: 'One extra word added', start: 1, end: 2, words: [[1, 1.5], [1.5, 2]] },
    { text: '   ', start: 2, end: 3, words: null },
  ];
  await post({ recording: recording({ transcript }) });
  const [{ recording: saved, content }] = db.listPosts();
  assert.equal(content, '');
  assert.deepEqual(saved.transcript, [
    { text: 'Corrected wordz here', start: 0, end: 1, words: [[0, 0.3], [0.3, 0.6], [0.6, 1]] },
    { text: 'One extra word added', start: 1, end: 2, words: null },
  ]);
  assert.match(await home(), /<span class="sentence" data-start="1" data-end="2">One extra word added<\/span>/);
});

test('rejects invalid recordings', async () => {
  const bad = [
    { type: 'text/html' },
    { type: 'audio/ogg' }, // The bytes are WebM.
    { audio: Buffer.from('<html>not audio</html>').toString('base64') },
    { audio: 'not base64!' },
    { duration: -1 },
    { duration: 'long' },
    { transcript: 'text' },
    { transcript: [{ text: 'x', start: 2, end: 1 }] },
    { transcript: [{ text: 5, start: 0, end: 1 }] },
  ];
  for (const fields of bad) assert.equal((await post({ recording: recording(fields) })).status, 400, JSON.stringify(fields));
  const huge = Buffer.concat([WEBM, Buffer.alloc(13 * 1024 * 1024)]).toString('base64');
  assert.equal((await post({ recording: recording({ audio: huge }) })).status, 413);
  assert.equal(db.listPosts().length, 0);
});

test('retrying a voice draft never adds or changes a recording', async () => {
  const id = randomUUID();
  assert.equal((await post({ id, recording: recording() })).status, 201);
  assert.equal((await post({ id, recording: recording() })).status, 200);
  const transcript = [{ text: 'Different', start: 0, end: 1, words: null }];
  assert.equal((await post({ id, recording: recording({ transcript }) })).status, 409);
  assert.equal((await post({ id })).status, 409);
  assert.equal(db.listPosts().length, 1);

  const direct = new DatabaseSync(dbPath);
  try {
    assert.throws(() => direct.exec("UPDATE recordings SET type = 'audio/ogg'"), /cannot be changed/);
    assert.throws(() => direct.exec('DELETE FROM recordings'), /cannot be deleted/);
  } finally {
    direct.close();
  }
});

test('transcribes 16 kHz PCM for the owner only', async () => {
  const transcribe = (body, headers = {}) =>
    fetch(`${base}/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: cookie, ...headers },
      body,
    });
  const pcm = new Int16Array([0, 16384, -32768, 32767]);
  transcriber.result = [{ text: 'Hi.', start: 0, end: 0.5, words: [[0, 0.5]] }];

  const response = await transcribe(pcm);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { transcript: transcriber.result });
  assert.deepEqual([...transcriber.calls[0]], [0, 0.5, -1, 32767 / 32768]);

  assert.equal((await transcribe(pcm, { Cookie: '' })).status, 401);
  assert.equal((await transcribe(pcm, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await transcribe(new Uint8Array(3))).status, 400);
  assert.equal((await transcribe(new Uint8Array(21 * 1024 * 1024))).status, 413);

  transcriber.transcribe = async () => {
    throw new Error('model missing');
  };
  const failed = await transcribe(pcm);
  assert.equal(failed.status, 503);
  assert.match((await failed.json()).error, /Couldn’t transcribe/);
  assert.equal(transcriber.calls.length, 1);
});

test('groups word timestamps into sentences', () => {
  const words = [
    [' Hello', [0, 0.4]],
    [' there.', [0.4, 0.9]],
    [' Then', [1, 1.2]],
    [' a', [1.2, 1.3]],
    [' pause', [1.3, 1.6]],
    [' and', [4, 4.2]],
    ['', [4.2, 4.3]],
    [' on.', [4.3, 4.6]],
  ];
  assert.deepEqual(toSentences(words.map(([text, timestamp]) => ({ text, timestamp }))), [
    { text: 'Hello there.', start: 0, end: 0.9, words: [[0, 0.4], [0.4, 0.9]] },
    { text: 'Then a pause', start: 1, end: 1.6, words: [[1, 1.2], [1.2, 1.3], [1.3, 1.6]] },
    { text: 'and on.', start: 4, end: 4.6, words: [[4, 4.2], [4.3, 4.6]] },
  ]);
});
