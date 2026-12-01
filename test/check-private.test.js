import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../.github/scripts/check-private.sh', import.meta.url));
const IMAGE = 'owner/name';
const CI_LOGIN = `Basic ${Buffer.from('ci:secret').toString('base64')}`;

// Runs the script against a fake registry. Each option is an HTTP status, or
// 'hang' to never answer.
async function check({ ciToken = 200, ciManifest = 200, anonToken = 403, anonManifest = 401, tokenBody } = {}) {
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    let status = 500;
    let body = '{}';
    if (req.url === `/token?service=ghcr.io&scope=repository:${IMAGE}:pull`) {
      const isCi = auth === CI_LOGIN;
      if (isCi || !auth) {
        status = isCi ? ciToken : anonToken;
        body = tokenBody ?? JSON.stringify({ token: isCi ? 'ci-token' : 'anon-token' });
      }
    } else if (req.url === `/v2/${IMAGE}/manifests/bootstrap`) {
      if (auth === 'Bearer ci-token') status = ciManifest;
      if (auth === 'Bearer anon-token') status = anonManifest;
    }
    if (status === 'hang') return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    GHCR_USER: 'ci',
    GHCR_TOKEN: 'secret',
    REGISTRY_URL: `http://127.0.0.1:${server.address().port}`,
    CHECK_TIMEOUT: '1',
    no_proxy: '127.0.0.1',
  };
  try {
    return await new Promise((resolve) => {
      execFile('bash', [SCRIPT, IMAGE], { env }, (error, stdout) => resolve({ passed: !error, stdout }));
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

for (const [name, responses] of Object.entries({
  'anonymous token denied (403)': { anonToken: 403 },
  'anonymous token denied (401)': { anonToken: 401 },
  'anonymous manifest denied (401)': { anonToken: 200, anonManifest: 401 },
  'anonymous manifest denied (403)': { anonToken: 200, anonManifest: 403 },
})) {
  test(`privacy check passes: ${name}`, async () => {
    const { passed, stdout } = await check(responses);
    assert.ok(passed, stdout);
    assert.match(stdout, /exists and is private/);
  });
}

for (const [name, responses] of Object.entries({
  'package is public': { anonToken: 200, anonManifest: 200 },
  'package is missing, login denied': { ciToken: 403 },
  'package is missing, manifest not found': { ciManifest: 404 },
  'CI has no access': { ciManifest: 403 },
  'CI is rate limited': { ciManifest: 429 },
  'CI login has no token': { tokenBody: '{}' },
  'CI login returns invalid JSON': { tokenBody: 'oops' },
  'CI request times out': { ciToken: 'hang' },
  'anonymous tag not found': { anonToken: 200, anonManifest: 404 },
  'anonymous token is rate limited': { anonToken: 429 },
  'anonymous manifest is rate limited': { anonToken: 200, anonManifest: 429 },
  'anonymous token has a server error': { anonToken: 500 },
  'anonymous manifest has a server error': { anonToken: 200, anonManifest: 503 },
  'anonymous request is redirected': { anonToken: 302 },
  'anonymous token times out': { anonToken: 'hang' },
  'anonymous manifest times out': { anonToken: 200, anonManifest: 'hang' },
})) {
  test(`privacy check fails: ${name}`, async () => {
    const { passed, stdout } = await check(responses);
    assert.equal(passed, false);
    assert.match(stdout, /::error::/);
    assert.doesNotMatch(stdout, /exists and is private/);
  });
}
