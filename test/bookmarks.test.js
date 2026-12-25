import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getDatabase, getUserByUsername, upsertPodcast, upsertEpisode } from '../src/db.js';
import {
  uploadBookmarksFromClient,
  getBookmarkChanges,
  saveClipFromClient,
  getClip,
  createWebBookmark,
  deleteBookmarks,
  updateBookmarkNote,
  listBookmarks,
  processBookmark,
  exportBookmarksZip,
  karakeepTitle,
  karakeepText
} from '../src/bookmarks.js';

const FEED = 'https://feeds.example.com/show.xml';

const DIR = path.join(process.cwd(), 'data-test-bookmarks');
fs.rmSync(DIR, { recursive: true, force: true });
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

function setup() {
  const dir = DIR;
  const db = getDatabase(dir);
  const user = getUserByUsername(db, 'admin');
  const podcastId = upsertPodcast(db, { url: FEED, title: 'Show' });
  const episodeId = upsertEpisode(db, podcastId, { guid: 'g1', title: 'Ep 1', enclosureUrl: 'https://cdn.example.com/1.mp3', duration: 3600 });
  return { dir, db, user, episodeId };
}

function phoneBookmark(uid, extra = {}) {
  return {
    uid,
    podcast: FEED,
    episode: 'https://cdn.example.com/1.mp3',
    guid: 'g1',
    podcast_title: 'Show',
    episode_title: 'Ep 1',
    position: 754000,
    note: 'note',
    created_at: 1700000000000,
    clip_start: 724000,
    clip_end: 784000,
    has_clip: false,
    transcript: null,
    karakeep_id: null,
    ...extra
  };
}

test('Phone bookmarks sync both ways with explicit deletes', (t) => {
  const { dir, db, user, episodeId } = setup();

  const first = uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p1', { has_clip: true })], deleted: [] });
  assert.deepEqual(first.missing_clips, ['p1'], 'the server asks for the clip it does not have');
  assert.deepEqual(first.missing_on_phone, []);

  assert.ok(saveClipFromClient(db, user.id, 'p1', { ext: 'mp3', data: Buffer.from('clip').toString('base64') }));
  assert.equal(fs.readFileSync(getClip(db, user.id, 'p1').file, 'utf8'), 'clip');

  const web = createWebBookmark(db, user.id, episodeId, 61000, 'from web');
  assert.equal(web.clip_start, 31000);
  const second = uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p1', { has_clip: true })], deleted: [] });
  assert.deepEqual(second.missing_clips, []);
  assert.deepEqual(second.missing_on_phone.map(b => b.uid), [web.uid], 'a web bookmark the phone lacks is sent to it');
  assert.equal(second.missing_on_phone[0].ready, false, 'not ready while it is processed');

  const since = second.timestamp;
  updateBookmarkNote(db, user.id, 'p1', 'edited on web');
  const changes = getBookmarkChanges(db, user.id, since);
  assert.deepEqual(changes.bookmarks.map(b => [b.uid, b.note]), [['p1', 'edited on web']]);

  uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p1', { note: 'edited on web', transcript: 'text', karakeep_id: 'kk1' })], deleted: [] });
  const row = listBookmarks(db, user.id).find(b => b.uid === 'p1');
  assert.equal(row.transcript, 'text');
  assert.equal(row.karakeep_id, 'kk1');
  assert.equal(row.episode_id, episodeId);

  const missingFromRestoredPhone = uploadBookmarksFromClient(db, user.id, { bookmarks: [], deleted: [] });
  assert.ok(listBookmarks(db, user.id).some(b => b.uid === 'p1'), 'a bookmark the phone does not send is not deleted');
  assert.ok(missingFromRestoredPhone.missing_on_phone.some(b => b.uid === 'p1'), 'and it is sent back to the phone');

  uploadBookmarksFromClient(db, user.id, { bookmarks: [], deleted: ['p1'] });
  assert.ok(!listBookmarks(db, user.id).some(b => b.uid === 'p1'), 'an explicit phone delete deletes it');
  assert.equal(getClip(db, user.id, 'p1'), null, 'with its clip');

  deleteBookmarks(db, user.id, [web.uid]);
  const afterWebDelete = uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark(web.uid)], deleted: [] });
  assert.deepEqual(afterWebDelete.deleted_on_server, [web.uid], 'a stale phone copy of a web-deleted bookmark is reported');
  assert.ok(getBookmarkChanges(db, user.id, since).bookmarks.some(b => b.uid === web.uid && b.deleted));
});

test('Processing transcribes a clip and saves it to Karakeep', async (t) => {
  const { dir, db, user } = setup();
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.KARAKEEP_URL;
    delete process.env.KARAKEEP_API_KEY;
  });
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.KARAKEEP_URL = 'karakeep.example.com/';
  process.env.KARAKEEP_API_KEY = 'kk-test';

  uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p2', { has_clip: true })], deleted: [] });
  saveClipFromClient(db, user.id, 'p2', { ext: 'm4a', data: Buffer.from('clip').toString('base64') });

  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('openai')) return new Response(JSON.stringify({ text: ' Hello. ' }), { status: 200 });
    return new Response(JSON.stringify({ id: 'kk42' }), { status: 201 });
  };
  await processBookmark(db, 'p2', fakeFetch);

  const b = listBookmarks(db, user.id).find(x => x.uid === 'p2');
  assert.equal(b.transcript, 'Hello.');
  assert.equal(b.karakeep_id, 'kk42');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer sk-test');
  assert.equal(calls[1].url, 'https://karakeep.example.com/api/v1/bookmarks');
  const sent = JSON.parse(calls[1].options.body);
  assert.deepEqual(sent, { type: 'text', title: 'Show – Ep 1 @ 0:12:34', text: 'note\n\n---\n\nHello.' });
  assert.equal(karakeepTitle(b), 'Show – Ep 1 @ 0:12:34');
  assert.equal(karakeepText({ note: '', transcript: 'x' }), 'x');

  const failing = async () => new Response('{"error":"bad key"}', { status: 401 });
  uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p2'), phoneBookmark('p3', { has_clip: true })], deleted: [] });
  saveClipFromClient(db, user.id, 'p3', { ext: 'mp3', data: Buffer.from('clip').toString('base64') });
  await processBookmark(db, 'p3', failing);
  const p3 = listBookmarks(db, user.id).find(x => x.uid === 'p3');
  assert.match(p3.error, /OpenAI returned HTTP 401/);
  assert.equal(p3.ready, true);
});

test('Export writes a ZIP with bookmarks.csv and clips', (t) => {
  const { dir, db, user } = setup();
  uploadBookmarksFromClient(db, user.id, { bookmarks: [phoneBookmark('p4', { note: 'a, "b"' })], deleted: [] });
  saveClipFromClient(db, user.id, 'p4', { ext: 'mp3', data: Buffer.from('clipdata').toString('base64') });
  const zip = exportBookmarksZip(db, user.id);
  const zipFile = path.join(dir, 'out.zip');
  fs.writeFileSync(zipFile, zip);
  let listing = '';
  try {
    listing = execFileSync('unzip', ['-l', zipFile]).toString();
  } catch (e) {
    t.skip('unzip is not installed');
    return;
  }
  assert.match(listing, /bookmarks\.csv/);
  assert.match(listing, /clips\/\d{3} Ep 1 0-12-34\.mp3/);
  const csv = execFileSync('unzip', ['-p', zipFile, 'bookmarks.csv']).toString();
  assert.match(csv, /^created,podcast,episode,position,note,transcript,clip\r\n/);
  assert.match(csv, /"a, ""b"""/);
});

test('Web bookmarks get a clip cut with ffmpeg', async (t) => {
  let hasFfmpeg = true;
  try {
    execFileSync('ffmpeg', ['-version']);
  } catch (e) {
    hasFfmpeg = false;
  }
  if (!hasFfmpeg) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const { dir, db, user } = setup();
  const source = path.join(dir, 'source.mp3');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=90', '-ac', '1', source]);
  const podcastId = upsertPodcast(db, { url: 'https://feeds.example.com/local.xml', title: 'Local' });
  const episodeId = upsertEpisode(db, podcastId, { guid: 'l1', title: 'Local 1', enclosureUrl: source, duration: 90 });
  const web = createWebBookmark(db, user.id, episodeId, 60000, '');
  await processBookmark(db, web.uid);
  const b = listBookmarks(db, user.id).find(x => x.uid === web.uid);
  assert.equal(b.error, null);
  assert.equal(b.has_clip, true);
  assert.equal(b.clip_end, 90000, 'the clip ends at the episode end');
  assert.ok(fs.statSync(getClip(db, user.id, web.uid).file).size > 1000);
});
