import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto';

const COOKIE = 'thoughts_session';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 60_000;

export function createAuth({ password, secureCookie = true, now = Date.now }) {
  if (!password) throw new Error('THOUGHTS_PASSWORD must be set');

  // Derived from the password, so changing it invalidates every session.
  const key = scryptSync(password, 'thoughts-session-v1', 32);
  const hmac = (value) => createHmac('sha256', key).update(value).digest();
  const passwordDigest = hmac(`password:${password}`);
  const sign = (expiry) => hmac(`session:${expiry}`);

  // Global rather than per IP: behind a proxy, client IPs can't be trusted.
  let failures = [];

  const cookie = (value, maxAge) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;

  return {
    /** Returns 'ok', 'wrong' or 'limited'. */
    login(attempt) {
      failures = failures.filter((time) => now() - time < FAILURE_WINDOW_MS);
      if (failures.length >= MAX_FAILURES) return 'limited';
      if (timingSafeEqual(hmac(`password:${attempt}`), passwordDigest)) return 'ok';
      failures.push(now());
      return 'wrong';
    },

    sessionCookie() {
      const expiry = Math.floor(now() / 1000) + SESSION_SECONDS;
      return cookie(`${expiry}.${sign(expiry).toString('hex')}`, SESSION_SECONDS);
    },

    clearedCookie: () => cookie('', 0),

    isSignedIn(req) {
      const match = (req.headers.cookie ?? '').match(
        new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d{1,12})\\.([0-9a-f]{64})(?:;|$)`),
      );
      if (!match) return false;
      const [, expiry, signature] = match;
      return timingSafeEqual(Buffer.from(signature, 'hex'), sign(expiry)) && Number(expiry) * 1000 > now();
    },
  };
}
