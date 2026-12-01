import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createAuth } from './auth.js';
import { openDb } from './db.js';
import { cleanContent, isBlank, renderArticle, renderHome, renderLogin, renderMarker } from './render.js';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TITLE_LENGTH = 200;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // Trix adds its own <style> element.
    "img-src 'self' data:", // Trix's toolbar icons are data: URLs.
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

async function readBody(req) {
  const chunks = [];
  let size = 0;
  // Reads oversized bodies to the end without storing them, so that the
  // browser gets the error message instead of a dropped connection.
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, 'This text is too long.');
  return Buffer.concat(chunks).toString('utf8');
}

function parsePost(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
  const { id, title, content } = data ?? {};
  if (typeof id !== 'string' || !UUID.test(id) || typeof title !== 'string' || typeof content !== 'string') {
    throw new HttpError(400, 'Invalid text.');
  }
  const post = { id, title: title.trim(), content: cleanContent(content) };
  if (post.title.length > MAX_TITLE_LENGTH) throw new HttpError(400, 'This title is too long.');
  if (isBlank(post.content)) throw new HttpError(400, 'Write something first.');
  return post;
}

export function createApp({ db, auth }) {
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
      const attempt = new URLSearchParams(await readBody(req)).get('password') ?? '';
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
      if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
        throw new HttpError(415, 'Expected JSON.');
      }
      const { status, post } = db.addPost(parsePost(await readBody(req)));
      const code = { created: 201, repeated: 200, conflict: 409 }[status];
      sendJson(res, code, { seq: post.seq, article: renderArticle(post), marker: renderMarker(post) });
    },
  };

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
      if (asset) sendAsset(req, res, asset);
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
  const server = createApp({ db, auth });
  server.listen(Number(PORT), () => console.log(`Listening on port ${PORT}`));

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
