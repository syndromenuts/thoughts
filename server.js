import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createAuth } from './auth.js';
import { openDb } from './db.js';
import { cleanContent, isBlank, renderArticle, renderHome, renderLogin, renderMarker } from './render.js';
import { SAMPLE_RATE, transcriberFromEnv } from './transcribe.js';

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_TITLE_LENGTH = 200;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Recordings. app.js stops recording at MAX_SECONDS; the rest is leeway.
export const MAX_SECONDS = 10 * 60;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_POST_BYTES = Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 2 * MAX_TEXT_BYTES; // Audio is sent as base64.
const MAX_PCM_BYTES = (MAX_SECONDS + 5) * SAMPLE_RATE * 2;
const MAX_SENTENCE_LENGTH = 5000;
// Only formats that browsers record, each checked by how the file starts.
const AUDIO_FORMATS = [
  { type: /^audio\/webm(;codecs=[\w.]+)?$/, starts: (b) => b.readUInt32BE(0) === 0x1a45dfa3 },
  { type: /^audio\/ogg(;codecs=[\w.]+)?$/, starts: (b) => b.toString('latin1', 0, 4) === 'OggS' },
  { type: /^audio\/mp4(;codecs=[\w.]+)?$/, starts: (b) => b.toString('latin1', 4, 8) === 'ftyp' },
];

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // Trix adds its own <style> element.
    "img-src 'self' data:", // Trix's toolbar icons are data: URLs.
    "media-src 'self' blob:", // blob: plays a recording before it's published.
    "connect-src 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function loadAsset(path, type) {
  const body = readFileSync(new URL(path, import.meta.url));
  return { body, type, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` };
}

// A fixed list, so request paths never reach the file system.
const ASSETS = new Map([
  ['/assets/app.js', loadAsset('./public/app.js', 'text/javascript; charset=utf-8')],
  ['/assets/style.css', loadAsset('./public/style.css', 'text/css; charset=utf-8')],
  ['/assets/trix.js', loadAsset('./node_modules/trix/dist/trix.umd.min.js', 'text/javascript; charset=utf-8')],
  ['/assets/trix.css', loadAsset('./node_modules/trix/dist/trix.css', 'text/css; charset=utf-8')],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req, { limit = MAX_TEXT_BYTES, tooLong = 'This text is too long.' } = {}) {
  const chunks = [];
  let size = 0;
  // Reads oversized bodies to the end without storing them, so that the
  // browser gets the error message instead of a dropped connection.
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (size > limit) throw new HttpError(413, tooLong);
  return Buffer.concat(chunks);
}

const requireType = (req, pattern, message) => {
  if (!pattern.test(req.headers['content-type'] ?? '')) throw new HttpError(415, message);
};

const round = (seconds) => Math.round(seconds * 100) / 100;
const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS + 5;
const invalidRecording = () => new HttpError(400, 'Invalid recording.');

function parseSentence(sentence) {
  const { text, start, end, words } = sentence ?? {};
  if (typeof text !== 'string' || !isTime(start) || !isTime(end) || end < start) throw invalidRecording();
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length > MAX_SENTENCE_LENGTH) throw invalidRecording();
  // Word times only make sense while there's one pair per word. Otherwise the
  // whole sentence is highlighted at once.
  const wordsMatch =
    Array.isArray(words) &&
    words.length === clean.split(' ').length &&
    words.every((pair) => Array.isArray(pair) && pair.length === 2 && isTime(pair[0]) && isTime(pair[1]));
  return {
    text: clean,
    start: round(start),
    end: round(end),
    words: wordsMatch ? words.map(([from, to]) => [round(from), round(Math.max(from, to))]) : null,
  };
}

function parseRecording(recording) {
  if (recording == null) return null;
  const { type, audio, duration, transcript } = recording;
  if (
    typeof type !== 'string' ||
    typeof audio !== 'string' ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(audio) ||
    !isTime(duration) ||
    duration <= 0 ||
    !Array.isArray(transcript) ||
    transcript.length > 10_000
  ) {
    throw invalidRecording();
  }
  const bytes = Buffer.from(audio, 'base64');
  if (bytes.length > MAX_AUDIO_BYTES) throw new HttpError(413, 'This recording is too large.');
  const cleanType = type.toLowerCase().replace(/[\s"]/g, '');
  const format = AUDIO_FORMATS.find((format) => format.type.test(cleanType));
  if (!format || bytes.length < 8 || !format.starts(bytes)) throw invalidRecording();
  return {
    type: cleanType,
    audio: bytes,
    duration: round(duration),
    transcript: transcript.map(parseSentence).filter(Boolean),
  };
}

function parsePost(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
  const { id, title, content, recording } = data ?? {};
  if (typeof id !== 'string' || !UUID.test(id) || typeof title !== 'string' || typeof content !== 'string') {
    throw new HttpError(400, 'Invalid text.');
  }
  const post = { id, title: title.trim(), content: cleanContent(content), recording: parseRecording(recording) };
  if (post.title.length > MAX_TITLE_LENGTH) throw new HttpError(400, 'This title is too long.');
  // A voice entry is its recording and transcript, without written text.
  if (post.recording) post.content = '';
  else if (Buffer.byteLength(post.content) > MAX_TEXT_BYTES) throw new HttpError(413, 'This text is too long.');
  else if (isBlank(post.content)) throw new HttpError(400, 'Write something first.');
  return post;
}

/** Reads 16-bit little-endian PCM into the floats that Whisper takes. */
function toSamples(pcm) {
  if (pcm.length % 2) throw new HttpError(400, 'Invalid audio.');
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return samples;
}

/** Parses a single-range header. Returns null to send the whole file, or 'invalid'. */
function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match) return null; // Multiple or unknown ranges: ignoring them is allowed.
  const [, from, to] = match;
  if (from === '' && to === '') return 'invalid';
  const start = from === '' ? Math.max(0, size - Number(to)) : Number(from);
  const end = from === '' || to === '' ? size - 1 : Math.min(Number(to), size - 1);
  return start > end || start >= size ? 'invalid' : { start, end };
}

export function createApp({ db, auth, transcriber = null }) {
  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    });
    res.end(body);
  }
  const sendHtml = (res, status, html) => send(res, status, html, { 'Content-Type': 'text/html; charset=utf-8' });
  const sendJson = (res, status, data) =>
    send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });
  const redirectHome = (res, headers = {}) => send(res, 303, '', { Location: '/', ...headers });

  const routes = {
    'GET /'(req, res) {
      sendHtml(res, 200, renderHome({ posts: db.listPosts(), signedIn: auth.isSignedIn(req) }));
    },

    'GET /login'(req, res) {
      if (auth.isSignedIn(req)) redirectHome(res);
      else sendHtml(res, 200, renderLogin());
    },

    async 'POST /login'(req, res) {
      const attempt = new URLSearchParams((await readBody(req)).toString('utf8')).get('password') ?? '';
      const result = auth.login(attempt);
      if (result === 'ok') redirectHome(res, { 'Set-Cookie': auth.sessionCookie() });
      else if (result === 'limited') {
        sendHtml(res, 429, renderLogin({ error: 'Too many attempts. Try again in a minute.' }));
      } else sendHtml(res, 401, renderLogin({ error: 'Wrong password.' }));
    },

    'POST /logout'(req, res) {
      // Other sites' requests don't include the SameSite cookie, so they can't
      // log the owner out.
      redirectHome(res, auth.isSignedIn(req) ? { 'Set-Cookie': auth.clearedCookie() } : {});
    },

    async 'POST /posts'(req, res) {
      if (!auth.isSignedIn(req)) throw new HttpError(401, 'You’re signed out.');
      requireType(req, /^application\/json\s*(;|$)/i, 'Expected JSON.');
      const body = await readBody(req, { limit: MAX_POST_BYTES, tooLong: 'This entry is too large.' });
      const { status, post } = db.addPost(parsePost(body.toString('utf8')));
      const code = { created: 201, repeated: 200, conflict: 409 }[status];
      sendJson(res, code, { seq: post.seq, article: renderArticle(post), marker: renderMarker(post) });
    },

    // Takes 16 kHz mono 16-bit PCM, which the browser decodes from its recording,
    // so the server needs no audio decoder.
    async 'POST /transcriptions'(req, res) {
      if (!auth.isSignedIn(req)) throw new HttpError(401, 'You’re signed out.');
      requireType(req, /^application\/octet-stream\s*(;|$)/i, 'Expected audio.');
      const pcm = await readBody(req, { limit: MAX_PCM_BYTES, tooLong: 'This recording is too long.' });
      const samples = toSamples(pcm);
      if (!transcriber) throw new HttpError(503, 'Transcription isn’t available on this server.');
      let transcript;
      try {
        transcript = await transcriber.transcribe(samples);
      } catch (error) {
        console.error(error);
        throw new HttpError(503, 'Couldn’t transcribe this recording.');
      }
      sendJson(res, 200, { transcript });
    },
  };

  // Published recordings never change, so browsers can keep them.
  function sendRecording(req, res, id) {
    const recording = db.getAudio(id);
    if (!recording) throw new HttpError(404, 'Not found.');
    const { type, audio } = recording;
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000, immutable',
    };
    const range = parseRange(req.headers.range, audio.length);
    if (range === 'invalid') {
      send(res, 416, '', { ...headers, 'Content-Range': `bytes */${audio.length}` });
    } else if (range) {
      const headersForRange = { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${audio.length}` };
      send(res, 206, audio.subarray(range.start, range.end + 1), headersForRange);
    } else send(res, 200, audio, headers);
  }

  function sendAsset(req, res, asset) {
    const headers = { 'Content-Type': asset.type, 'Cache-Control': 'no-cache', ETag: asset.etag };
    if (req.headers['if-none-match'] === asset.etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...headers });
      res.end();
    } else send(res, 200, asset.body, headers);
  }

  return createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    try {
      const asset = method === 'GET' && ASSETS.get(path);
      const route = `${method} ${path}`;
      const recordingId = method === 'GET' && /^\/recordings\/([0-9a-f-]{36})$/.exec(path)?.[1];
      if (asset) sendAsset(req, res, asset);
      else if (recordingId && UUID.test(recordingId)) sendRecording(req, res, recordingId);
      else if (Object.hasOwn(routes, route)) await routes[route](req, res);
      else throw new HttpError(404, 'Not found.');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      const known = error instanceof HttpError;
      sendJson(res, known ? error.status : 500, { error: known ? error.message : 'Something went wrong.' });
    }
  });
}

function main() {
  const { THOUGHTS_PASSWORD, PORT = '3000', DB_PATH = './data/thoughts.db', COOKIE_SECURE = 'true' } = process.env;
  if (!THOUGHTS_PASSWORD) {
    console.error('THOUGHTS_PASSWORD must be set.');
    process.exit(1);
  }

  const auth = createAuth({ password: THOUGHTS_PASSWORD, secureCookie: COOKIE_SECURE !== 'false' });
  const db = openDb(DB_PATH);
  const transcriber = transcriberFromEnv();
  const server = createApp({ db, auth, transcriber });
  server.listen(Number(PORT), () => console.log(`Listening on port ${PORT}`));
  // Loads the model now rather than on the first recording.
  transcriber.load().catch((error) => console.error('Couldn’t load the transcription model:', error.message));

  const stop = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => server.closeAllConnections(), 5000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) main();
