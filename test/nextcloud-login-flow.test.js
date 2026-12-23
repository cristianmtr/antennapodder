import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { getDatabase } from '../src/db.js';
import { handleGpodderRoutes } from '../src/gpodder.js';

const DATA_DIR = path.join(process.cwd(), 'data-test-login-flow');

test('Nextcloud login flow needs the user to sign in', async (t) => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const db = getDatabase(DATA_DIR);
  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
      const body = raw ? Object.fromEntries(new URLSearchParams(raw)) : null;
      if (await handleGpodderRoutes(db, req, res, urlObj.pathname, urlObj.searchParams, body)) return;
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const start = await (await fetch(base + '/index.php/login/v2', { method: 'POST' })).json();
  const flowPath = new URL(start.login).pathname;
  const form = (fields) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString()
  });
  const poll = () => fetch(base + '/index.php/login/v2/poll', form({ token: start.poll.token }));

  const page = await (await fetch(base + flowPath)).text();
  assert.match(page, /name="password"/, 'the page asks for credentials');

  assert.equal((await fetch(base + flowPath, { method: 'POST' })).status, 200);
  assert.equal((await poll()).status, 404, 'a bare POST does not approve the flow');

  assert.equal((await fetch(base + flowPath, form({ username: 'admin', password: 'wrong' }))).status, 401);
  assert.equal((await poll()).status, 404);

  assert.equal((await fetch(base + flowPath, form({ username: 'admin', password: 'admin' }))).status, 200);
  const result = await (await poll()).json();
  assert.equal(result.loginName, 'admin');
  assert.ok(result.appPassword);
});
