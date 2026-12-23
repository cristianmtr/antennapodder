import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { getDatabase, getUserByUsername, upsertPodcast, upsertEpisode, addSubscription } from '../src/db.js';
import { handleGpodderRoutes } from '../src/gpodder.js';
import { handleWebRoutes } from '../src/web-api.js';

const DATA_DIR = path.join(process.cwd(), 'data-test-queue-tags');
const FEED = 'https://feeds.example.com/show.xml';
const BASIC = 'Basic ' + Buffer.from('admin:admin').toString('base64');

test('Queue and tag sync between AntennaPod and the web UI', async (t) => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const db = getDatabase(DATA_DIR);
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: FEED, title: 'Show' });
  const ep1 = upsertEpisode(db, podcastId, { guid: 'g1', title: 'One', enclosureUrl: 'https://cdn.example.com/1.mp3', duration: 100 });
  const ep2 = upsertEpisode(db, podcastId, { guid: 'g2', title: 'Two', enclosureUrl: 'https://cdn.example.com/2.mp3', duration: 100 });
  const ep3 = upsertEpisode(db, podcastId, { guid: 'g3', title: 'Three', enclosureUrl: 'https://cdn.example.com/3.mp3', duration: 100 });
  addSubscription(db, user.id, FEED);

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
      let body = null;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      if (await handleGpodderRoutes(db, req, res, urlObj.pathname, urlObj.searchParams, body)) return;
      if (await handleWebRoutes(db, req, res, urlObj.pathname, urlObj.searchParams, body)) return;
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

  const client = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { Authorization: BASIC, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json() };
  };

  const loginRes = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin' })
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const web = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json() };
  };

  await t.test('client routes need authentication', async () => {
    const res = await fetch(base + '/api/antennapodder/queue.json');
    assert.equal(res.status, 401);
  });

  let queueTs;
  await t.test('empty queue, then the phone uploads its queue', async () => {
    const empty = await client('GET', '/api/antennapodder/queue.json');
    assert.deepEqual(empty.data, { timestamp: 0, items: [] });

    const up = await client('PUT', '/api/antennapodder/queue.json', {
      base_timestamp: 0,
      changed_at: 1,
      items: [
        { podcast: FEED, episode: 'https://cdn.example.com/2.mp3', guid: 'g2' },
        { podcast: FEED, episode: 'https://cdn.example.com/1.mp3', guid: 'g1' },
        { podcast: FEED, episode: 'https://cdn.example.com/1.mp3', guid: 'g1' },
        { podcast: FEED, episode: 'https://unknown.example.com/x.mp3', guid: null }
      ]
    });
    assert.equal(up.data.applied, true);
    assert.equal(up.data.items.length, 3, 'duplicates are removed');
    queueTs = up.data.timestamp;
    assert.ok(queueTs > 0);

    const shown = await web('GET', '/api/queue');
    assert.deepEqual(shown.data.episodes.map(e => e.id), [ep2, ep1]);
    assert.equal(shown.data.missing, 1, 'unknown episodes are counted, not shown');
  });

  await t.test('web edits change the queue and its timestamp', async () => {
    await web('POST', '/api/queue/add', { episodeId: ep3, where: 'front' });
    await web('POST', '/api/queue/move', { episodeId: ep1, toIndex: 0 });
    await web('POST', '/api/queue/remove', { episodeId: ep2 });
    const shown = await web('GET', '/api/queue');
    assert.deepEqual(shown.data.episodes.map(e => e.id), [ep1, ep3]);
    assert.ok(shown.data.timestamp > queueTs);
  });

  await t.test('an older phone edit loses against a newer web edit', async () => {
    const current = await client('GET', '/api/antennapodder/queue.json');
    const stale = await client('PUT', '/api/antennapodder/queue.json', {
      base_timestamp: queueTs,
      changed_at: queueTs,
      items: []
    });
    assert.equal(stale.data.applied, false);
    assert.equal(stale.data.timestamp, current.data.timestamp);
    assert.equal(stale.data.items.length, current.data.items.length);

    const newer = await client('PUT', '/api/antennapodder/queue.json', {
      base_timestamp: queueTs,
      changed_at: current.data.timestamp + 1000,
      items: [{ podcast: FEED, episode: 'https://cdn.example.com/3.mp3', guid: 'g3' }]
    });
    assert.equal(newer.data.applied, true);
    assert.equal(newer.data.items.length, 1);
  });

  await t.test('marking an episode played on the web removes it from the queue', async () => {
    await web('POST', `/api/episodes/${ep3}/state`, { position: 100, total: 100, is_played: 1 });
    const shown = await web('GET', '/api/queue');
    assert.deepEqual(shown.data.episodes, []);
  });

  await t.test('tags sync both ways and are refused on a stale base', async () => {
    const empty = await client('GET', '/api/antennapodder/tags.json');
    assert.deepEqual(empty.data, { timestamp: 0, tags: {} });

    const up = await client('PUT', '/api/antennapodder/tags.json', {
      base_timestamp: 0,
      tags: { [FEED]: ['News', '#root', ' Tech ', 'News'] }
    });
    assert.equal(up.data.applied, true);
    assert.deepEqual(up.data.tags, { [FEED]: ['News', 'Tech'] });

    const lib = await web('GET', '/api/library');
    assert.deepEqual(lib.data.subscriptions[0].tags, ['News', 'Tech']);

    await web('POST', `/api/podcasts/${podcastId}/tags`, { tags: ['Science'] });
    const stale = await client('PUT', '/api/antennapodder/tags.json', {
      base_timestamp: up.data.timestamp,
      tags: {}
    });
    assert.equal(stale.data.applied, false);
    assert.deepEqual(stale.data.tags, { [FEED]: ['Science'] });
  });
});
