import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getDatabase, getUserByUsername, upsertPodcast, upsertEpisode } from '../src/db.js';
import { getInbox, replaceInboxFromClient, dismissInboxEpisodes, getInboxEpisodes, replaceQueue } from '../src/companion-sync.js';

const FEED = 'https://feeds.example.com/show.xml';

test('Inbox comes from the phone, web removals go back to the phone', async (t) => {
  const dir = path.join(process.cwd(), 'data-test-inbox');
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = getDatabase(dir);
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: FEED, title: 'Show' });
  const ids = [1, 2, 3].map(n => upsertEpisode(db, podcastId, { guid: `g${n}`, title: `Ep ${n}`, enclosureUrl: `https://cdn.example.com/${n}.mp3`, duration: 100 }));
  const item = n => ({ podcast: FEED, episode: `https://cdn.example.com/${n}.mp3`, guid: `g${n}` });

  replaceInboxFromClient(db, user.id, [item(1), item(2), item(3)]);
  assert.deepEqual(getInboxEpisodes(db, user.id).episodes.map(e => e.id), ids);

  dismissInboxEpisodes(db, user.id, [ids[0]]);
  replaceQueue(db, user.id, [item(2)]);
  assert.deepEqual(getInboxEpisodes(db, user.id).episodes.map(e => e.id), [ids[2]], 'dismissed and queued episodes are hidden');
  assert.deepEqual(getInbox(db, user.id).dismissed, [{ episode: 'https://cdn.example.com/1.mp3', guid: 'g1' }]);

  const after = replaceInboxFromClient(db, user.id, [item(3)]);
  assert.deepEqual(after.dismissed, [], 'dismissals the phone applied are cleared');

  dismissInboxEpisodes(db, user.id, [ids[2]]);
  const stillPending = replaceInboxFromClient(db, user.id, [item(3)]);
  assert.equal(stillPending.dismissed.length, 1, 'a dismissal stays while the phone still has the episode');
});

test('Queue edits match episodes by URL when feeds reuse one guid', async () => {
  const { addEpisodeToQueue, removeEpisodeFromQueue, getQueue, replaceQueue } = await import('../src/companion-sync.js');
  const db = getDatabase(path.join(process.cwd(), 'data-test-inbox-2'));
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: 'https://feeds.example.com/shared.xml', title: 'Shared' });
  const a = upsertEpisode(db, podcastId, { guid: 'same', title: 'A', enclosureUrl: 'https://cdn.example.com/a.mp3' });
  const shared = { podcast: 'https://feeds.example.com/shared.xml', guid: 'same' };
  replaceQueue(db, user.id, [{ ...shared, episode: 'https://cdn.example.com/b.mp3' }, { ...shared, episode: 'https://cdn.example.com/a.mp3' }]);
  removeEpisodeFromQueue(db, user.id, a);
  assert.deepEqual(getQueue(db, user.id).items.map(i => i.episode), ['https://cdn.example.com/b.mp3']);
  addEpisodeToQueue(db, user.id, a);
  assert.equal(getQueue(db, user.id).items.length, 2);
  fs.rmSync(path.join(process.cwd(), 'data-test-inbox-2'), { recursive: true, force: true });
});

test('Web playback history lists web player plays, not mark-as-played', async () => {
  const { getWebPlaybackHistory, addEpisodeToQueue, getQueue, replaceQueue } = await import('../src/companion-sync.js');
  const { updateEpisodePlayback, toggleEpisodePlayed } = await import('../src/db.js');
  const dir = path.join(process.cwd(), 'data-test-inbox-3');
  const db = getDatabase(dir);
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: 'https://feeds.example.com/h.xml', title: 'H' });
  const listened = upsertEpisode(db, podcastId, { guid: 'h1', title: 'Listened', enclosureUrl: 'https://cdn.example.com/h1.mp3', duration: 100 });
  const marked = upsertEpisode(db, podcastId, { guid: 'h2', title: 'Marked', enclosureUrl: 'https://cdn.example.com/h2.mp3', duration: 100 });

  const before = Date.now() - 1000;
  updateEpisodePlayback(db, { userId: user.id, podcastUrl: 'https://feeds.example.com/h.xml', episodeUrl: 'https://cdn.example.com/h1.mp3', guid: 'h1', position: 30, total: 100, isPlayed: null, device: 'web-player', action: 'play' });
  toggleEpisodePlayed(db, user.id, marked);

  const history = getWebPlaybackHistory(db, user.id, before);
  assert.deepEqual(history.items.map(i => i.episode), ['https://cdn.example.com/h1.mp3']);
  assert.ok(history.items[0].played_at >= before);
  assert.deepEqual(getWebPlaybackHistory(db, user.id, history.timestamp + 2000).items, []);

  replaceQueue(db, user.id, [{ podcast: 'https://feeds.example.com/h.xml', episode: 'https://cdn.example.com/h2.mp3', guid: 'h2' }]);
  addEpisodeToQueue(db, user.id, listened, 'front', true);
  addEpisodeToQueue(db, user.id, marked, 'front', true);
  assert.deepEqual(getQueue(db, user.id).items.map(i => i.episode), ['https://cdn.example.com/h1.mp3', 'https://cdn.example.com/h2.mp3'], 'onlyIfAbsent does not move a queued episode');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Adding to the queue puts the episode at the top', async () => {
  const { addEpisodeToQueue, getQueue, replaceQueue } = await import('../src/companion-sync.js');
  const dir = path.join(process.cwd(), 'data-test-inbox-4');
  fs.rmSync(dir, { recursive: true, force: true });
  const db = getDatabase(dir);
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: FEED, title: 'Show' });
  const ids = [1, 2, 3].map(n => upsertEpisode(db, podcastId, { guid: `t${n}`, title: `T ${n}`, enclosureUrl: `https://cdn.example.com/t${n}.mp3` }));
  replaceQueue(db, user.id, [{ podcast: FEED, episode: 'https://cdn.example.com/t1.mp3', guid: 't1' }]);
  addEpisodeToQueue(db, user.id, ids[1]);
  addEpisodeToQueue(db, user.id, ids[2]);
  assert.deepEqual(getQueue(db, user.id).items.map(i => i.episode),
    ['https://cdn.example.com/t3.mp3', 'https://cdn.example.com/t2.mp3', 'https://cdn.example.com/t1.mp3']);
  fs.rmSync(dir, { recursive: true, force: true });
});
