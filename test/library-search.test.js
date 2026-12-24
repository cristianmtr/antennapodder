import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getDatabase, getUserByUsername, upsertPodcast, upsertEpisode, addSubscription } from '../src/db.js';
import { parseSearchQuery, searchLibrary } from '../src/library-search.js';

const DATA_DIR = path.join(process.cwd(), 'data-test-search');

test('parseSearchQuery follows the AntennaPod rules', () => {
  assert.deepEqual(parseSearchQuery('  dark   ages '), ['dark', 'ages']);
  assert.deepEqual(parseSearchQuery('"dark ages"'), ['dark ages']);
  assert.deepEqual(parseSearchQuery('"dark ages" history'), ['"dark', 'ages"', 'history']);
  assert.deepEqual(parseSearchQuery('""'), ['""']);
  assert.deepEqual(parseSearchQuery('" "'), []);
  assert.deepEqual(parseSearchQuery(''), []);
});

test('searchLibrary searches all subscribed episodes', (t) => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));
  const db = getDatabase(DATA_DIR);
  const user = getUserByUsername(db, 'admin');

  const subscribed = upsertPodcast(db, { url: 'https://a.example.com/feed', title: 'History Hour', author: 'Ann' });
  addSubscription(db, user.id, 'https://a.example.com/feed');
  const other = upsertPodcast(db, { url: 'https://b.example.com/feed', title: 'Not Subscribed' });

  const e1 = upsertEpisode(db, subscribed, { guid: '1', title: 'The Dark Ages', description: 'Rome falls', enclosureUrl: 'https://a.example.com/1.mp3', pubDate: 100 });
  const e2 = upsertEpisode(db, subscribed, { guid: '2', title: 'Ages of darkness', description: 'A 100% true story', enclosureUrl: 'https://a.example.com/2.mp3', pubDate: 200 });
  const e3 = upsertEpisode(db, subscribed, { guid: '3', title: 'Medieval', description: 'Life in the dark ages', enclosureUrl: 'https://a.example.com/3.mp3', pubDate: 300 });
  upsertEpisode(db, other, { guid: '4', title: 'Dark Ages again', enclosureUrl: 'https://b.example.com/4.mp3' });

  const ids = (q, opts) => searchLibrary(db, user.id, q, opts).episodes.map(e => e.id);

  assert.deepEqual(ids('dark ages'), [e3, e2, e1], 'every word must match, in titles or descriptions, newest first');
  assert.deepEqual(ids('"dark ages"'), [e3, e1], 'a quoted query is one phrase');
  assert.deepEqual(ids('DARK'), [e3, e2, e1], 'case does not matter');
  assert.deepEqual(ids('dark', { descriptions: false }), [e2, e1], 'titles only');
  assert.deepEqual(ids('dark', { titles: false }), [e3], 'descriptions only');
  assert.deepEqual(ids('100%'), [e2], 'percent signs are literal');
  assert.deepEqual(ids('dark', { titles: false, descriptions: false }), []);

  const page = searchLibrary(db, user.id, 'dark', { limit: 2 });
  assert.equal(page.episodes.length, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(searchLibrary(db, user.id, 'dark', { limit: 2, offset: 2 }).episodes.map(e => e.id), [e1]);

  assert.deepEqual(searchLibrary(db, user.id, 'history ann').podcasts.map(p => p.id), [subscribed], 'podcasts match by title, author or description');
  assert.deepEqual(searchLibrary(db, user.id, 'subscribed').podcasts, [], 'only subscribed podcasts');
});
