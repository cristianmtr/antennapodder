// Audio bookmarks, shared with the AntennaPod app.
// A bookmark is a position in an episode with a note. Web bookmarks get a clip
// (cut with ffmpeg), a transcript (OpenAI) and a Karakeep entry, like in the app.
// Phone bookmarks are processed on the phone and only stored here.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';

const OPENAI_TRANSCRIPTION_URL = 'https://api.openai.com/v1/audio/transcriptions';
const CLIP_EXTENSIONS = new Set(['mp3', 'm4a', 'webm', 'ogg', 'opus']);
const CLIP_MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', webm: 'audio/webm', ogg: 'audio/ogg', opus: 'audio/ogg' };

const dataDirs = new WeakMap();

export function initBookmarkTables(db, dataDir) {
  dataDirs.set(db, dataDir);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bookmarks (
      uid TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      podcast_url TEXT,
      episode_url TEXT,
      guid TEXT,
      podcast_title TEXT,
      episode_title TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      created_at INTEGER NOT NULL,
      clip_start INTEGER NOT NULL DEFAULT 0,
      clip_end INTEGER NOT NULL DEFAULT 0,
      clip_file TEXT,
      transcript TEXT,
      karakeep_id TEXT,
      origin TEXT NOT NULL DEFAULT 'web',
      status TEXT NOT NULL DEFAULT 'ready',
      error TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS bookmarks_user_updated ON bookmarks(user_id, updated_at);
  `);
}

export function getBookmarkConfig() {
  return {
    openAiKey: (process.env.OPENAI_API_KEY || '').trim(),
    model: (process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe').trim(),
    karakeepUrl: normalizeKarakeepUrl(process.env.KARAKEEP_URL || ''),
    karakeepKey: (process.env.KARAKEEP_API_KEY || '').trim(),
    clipBeforeSecs: parseInt(process.env.BOOKMARK_CLIP_BEFORE_SECS || '30', 10),
    clipAfterSecs: parseInt(process.env.BOOKMARK_CLIP_AFTER_SECS || '30', 10),
    ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg'
  };
}

function normalizeKarakeepUrl(url) {
  let value = url.trim().replace(/\/+$/, '');
  if (value && !/^https?:\/\//i.test(value)) value = 'https://' + value;
  return value;
}

export function clipsDir(db) {
  return path.join(dataDirs.get(db) || process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'bookmarks');
}

// A clock that never goes back, so "since" queries never miss a change.
let lastStamp = 0;
function stamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

export function formatPosition(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function karakeepTitle(b) {
  return `${b.podcast_title || ''} – ${b.episode_title || ''} @ ${formatPosition(b.position)}`;
}

export function karakeepText(b) {
  if (!b.note) return b.transcript;
  return `${b.note}\n\n---\n\n${b.transcript}`;
}

function clipExt(b) {
  return b.clip_file ? path.extname(b.clip_file).slice(1) : null;
}

function hasClipFile(db, b) {
  return Boolean(b.clip_file) && fs.existsSync(path.join(clipsDir(db), b.clip_file));
}

function toApi(db, b) {
  return {
    uid: b.uid,
    podcast: b.podcast_url,
    episode: b.episode_url,
    guid: b.guid,
    podcast_title: b.podcast_title,
    episode_title: b.episode_title,
    position: b.position,
    note: b.note || '',
    created_at: b.created_at,
    clip_start: b.clip_start,
    clip_end: b.clip_end,
    has_clip: hasClipFile(db, b),
    clip_ext: clipExt(b),
    transcript: b.transcript,
    karakeep_id: b.karakeep_id,
    origin: b.origin,
    ready: b.status !== 'processing',
    error: b.error,
    deleted: Boolean(b.deleted),
    updated_at: b.updated_at
  };
}

function getRow(db, userId, uid) {
  return db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND uid = ?').get(userId, uid);
}

function deleteClipFile(db, b) {
  if (!b.clip_file) return;
  try {
    fs.rmSync(path.join(clipsDir(db), b.clip_file), { force: true });
  } catch (e) {
    // the row is gone anyway
  }
}

// ----------------------------------------------------
// Phone sync: /api/antennapodder/bookmarks.json
// ----------------------------------------------------

export function getBookmarkChanges(db, userId, since) {
  const sinceMs = Number.parseInt(since, 10) || 0;
  const timestamp = stamp();
  const rows = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND updated_at > ? ORDER BY updated_at').all(userId, sinceMs);
  return { timestamp, bookmarks: rows.map(b => toApi(db, b)) };
}

function str(value) {
  return value === undefined || value === null ? null : String(value);
}

function int(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

// The phone uploads all its bookmarks and the uids it deleted.
// The phone's note wins (it pulled web changes just before), a transcript or
// Karakeep id only fills an empty field. A bookmark that is deleted here stays
// deleted and is reported back so the phone removes it too.
export function uploadBookmarksFromClient(db, userId, body) {
  const phone = Array.isArray(body.bookmarks) ? body.bookmarks.filter(b => b && typeof b.uid === 'string' && b.uid) : [];
  const deleted = Array.isArray(body.deleted) ? body.deleted.filter(u => typeof u === 'string' && u) : [];
  const phoneUids = new Set(phone.map(b => b.uid));
  const deletedOnServer = [];
  const missingClips = [];

  db.exec('BEGIN');
  try {
    for (const uid of deleted) {
      const row = getRow(db, userId, uid);
      if (row && !row.deleted) {
        deleteClipFile(db, row);
        db.prepare('UPDATE bookmarks SET deleted = 1, clip_file = NULL, updated_at = ? WHERE uid = ?').run(stamp(), uid);
      } else if (!row) {
        db.prepare(`INSERT INTO bookmarks (uid, user_id, created_at, origin, deleted, updated_at) VALUES (?, ?, ?, 'phone', 1, ?)`)
          .run(uid, userId, Date.now(), stamp());
      }
    }

    for (const b of phone) {
      const row = getRow(db, userId, b.uid);
      if (row && row.deleted) {
        deletedOnServer.push(b.uid);
        continue;
      }
      if (!row) {
        db.prepare(`
          INSERT INTO bookmarks (uid, user_id, podcast_url, episode_url, guid, podcast_title, episode_title, position, note,
            created_at, clip_start, clip_end, transcript, karakeep_id, origin, status, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'phone', 'ready', ?)
        `).run(b.uid, userId, str(b.podcast), str(b.episode), str(b.guid), str(b.podcast_title), str(b.episode_title),
          int(b.position), str(b.note) || '', int(b.created_at) || Date.now(), int(b.clip_start), int(b.clip_end),
          str(b.transcript), str(b.karakeep_id), stamp());
      } else {
        const next = {
          note: str(b.note) || '',
          transcript: row.transcript || str(b.transcript),
          karakeep_id: row.karakeep_id || str(b.karakeep_id),
          podcast_url: row.podcast_url || str(b.podcast),
          episode_url: row.episode_url || str(b.episode),
          guid: row.guid || str(b.guid)
        };
        const changed = Object.keys(next).some(k => (row[k] || null) !== (next[k] || null));
        if (changed) {
          db.prepare(`UPDATE bookmarks SET note = ?, transcript = ?, karakeep_id = ?, podcast_url = ?, episode_url = ?, guid = ?, updated_at = ? WHERE uid = ?`)
            .run(next.note, next.transcript, next.karakeep_id, next.podcast_url, next.episode_url, next.guid, stamp(), b.uid);
        }
      }
      const current = getRow(db, userId, b.uid);
      if (b.has_clip && !hasClipFile(db, current)) missingClips.push(b.uid);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const missingOnPhone = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND deleted = 0 ORDER BY created_at').all(userId)
    .filter(b => !phoneUids.has(b.uid))
    .map(b => toApi(db, b));
  return { timestamp: stamp(), missing_clips: missingClips, deleted_on_server: deletedOnServer, missing_on_phone: missingOnPhone };
}

export function saveClipFromClient(db, userId, uid, body) {
  const row = getRow(db, userId, uid);
  if (!row || row.deleted) return null;
  const ext = String(body?.ext || '').toLowerCase();
  if (!CLIP_EXTENSIONS.has(ext) || typeof body?.data !== 'string') return null;
  const data = Buffer.from(body.data, 'base64');
  if (data.length === 0) return null;
  fs.mkdirSync(clipsDir(db), { recursive: true });
  const fileName = `${uid}.${ext}`;
  if (row.clip_file && row.clip_file !== fileName) deleteClipFile(db, row);
  fs.writeFileSync(path.join(clipsDir(db), fileName), data);
  db.prepare('UPDATE bookmarks SET clip_file = ?, updated_at = ? WHERE uid = ?').run(fileName, stamp(), uid);
  return { success: true };
}

export function getClip(db, userId, uid) {
  const row = getRow(db, userId, uid);
  if (!row || row.deleted || !hasClipFile(db, row)) return null;
  const ext = clipExt(row);
  return { file: path.join(clipsDir(db), row.clip_file), mime: CLIP_MIME[ext] || 'application/octet-stream', ext };
}

// ----------------------------------------------------
// Web app
// ----------------------------------------------------

export function listBookmarks(db, userId) {
  const rows = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND deleted = 0 ORDER BY created_at DESC').all(userId);
  const findEpisode = db.prepare(`
    SELECT e.id, e.podcast_id, e.image_url, p.image_url as podcast_image_url
    FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    WHERE e.enclosure_url = ? ORDER BY e.id LIMIT 1
  `);
  return rows.map(b => {
    const ep = b.episode_url ? findEpisode.get(b.episode_url) : null;
    return {
      ...toApi(db, b),
      episode_id: ep ? ep.id : null,
      podcast_id: ep ? ep.podcast_id : null,
      image_url: ep ? (ep.image_url || ep.podcast_image_url) : null
    };
  });
}

export function createWebBookmark(db, userId, episodeId, positionMs, note) {
  const ep = db.prepare(`
    SELECT e.id, e.title, e.enclosure_url, e.guid, e.duration, p.title as podcast_title, p.url as podcast_url
    FROM episodes e JOIN podcasts p ON p.id = e.podcast_id WHERE e.id = ?
  `).get(episodeId);
  if (!ep) return null;
  const config = getBookmarkConfig();
  const position = Math.max(0, Math.round(positionMs));
  const clipStart = Math.max(0, position - config.clipBeforeSecs * 1000);
  let clipEnd = position + config.clipAfterSecs * 1000;
  if (ep.duration > 0) clipEnd = Math.min(clipEnd, ep.duration * 1000);
  const uid = crypto.randomUUID();
  db.prepare(`
    INSERT INTO bookmarks (uid, user_id, podcast_url, episode_url, guid, podcast_title, episode_title, position, note,
      created_at, clip_start, clip_end, origin, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'web', 'processing', ?)
  `).run(uid, userId, ep.podcast_url, ep.enclosure_url, ep.guid, ep.podcast_title, ep.title, position,
    String(note || ''), Date.now(), clipStart, Math.max(clipEnd, clipStart), stamp());
  return getRow(db, userId, uid);
}

export function updateBookmarkNote(db, userId, uid, note) {
  const row = getRow(db, userId, uid);
  if (!row || row.deleted) return null;
  db.prepare('UPDATE bookmarks SET note = ?, updated_at = ? WHERE uid = ?').run(String(note || ''), stamp(), uid);
  return getRow(db, userId, uid);
}

export function deleteBookmarks(db, userId, uids) {
  let count = 0;
  for (const uid of uids) {
    const row = getRow(db, userId, uid);
    if (!row || row.deleted) continue;
    deleteClipFile(db, row);
    db.prepare('UPDATE bookmarks SET deleted = 1, clip_file = NULL, updated_at = ? WHERE uid = ?').run(stamp(), uid);
    count++;
  }
  return count;
}

export function isPending(b, config = getBookmarkConfig()) {
  if (b.status === 'processing') return true;
  if (!b.transcript) return Boolean(config.openAiKey);
  return !b.karakeep_id && Boolean(config.karakeepUrl && config.karakeepKey);
}

// ----------------------------------------------------
// Processing: clip -> transcript -> Karakeep
// ----------------------------------------------------

function runFfmpeg(config, args) {
  return new Promise((resolve, reject) => {
    execFile(config.ffmpeg, args, { timeout: 180000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`ffmpeg failed: ${(stderr || err.message).toString().trim().slice(-300)}`));
      else resolve();
    });
  });
}

async function cutClip(db, b, config) {
  if (!b.episode_url) throw new Error('The bookmark has no episode URL');
  fs.mkdirSync(clipsDir(db), { recursive: true });
  const fileName = `${b.uid}.mp3`;
  const target = path.join(clipsDir(db), fileName);
  const start = (b.clip_start / 1000).toFixed(3);
  const duration = Math.max(1, (b.clip_end - b.clip_start) / 1000).toFixed(3);
  const input = /^https?:/i.test(b.episode_url) ? ['-user_agent', 'AntennaPodder'] : [];
  await runFfmpeg(config, ['-nostdin', '-y', '-loglevel', 'error', ...input,
    '-ss', start, '-i', b.episode_url, '-t', duration, '-vn', '-ac', '1', '-b:a', '64k', '-f', 'mp3', target]);
  if (!fs.existsSync(target) || fs.statSync(target).size === 0) throw new Error('ffmpeg wrote no clip');
  return fileName;
}

async function readJson(response, service) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${service} returned HTTP ${response.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${service} returned invalid JSON`);
  }
}

export async function transcribe(config, file, fetchImpl = fetch) {
  const ext = path.extname(file).slice(1);
  const form = new FormData();
  form.append('model', config.model);
  form.append('file', new Blob([fs.readFileSync(file)], { type: CLIP_MIME[ext] || 'audio/mpeg' }), path.basename(file));
  const json = await readJson(await fetchImpl(OPENAI_TRANSCRIPTION_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.openAiKey}` },
    body: form
  }), 'OpenAI');
  const text = String(json.text || '').trim();
  if (!text) throw new Error('OpenAI returned no text');
  return text;
}

export async function saveToKarakeep(config, title, text, fetchImpl = fetch) {
  const json = await readJson(await fetchImpl(`${config.karakeepUrl}/api/v1/bookmarks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.karakeepKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'text', title, text })
  }), 'Karakeep');
  if (!json.id) throw new Error('Karakeep returned no bookmark id');
  return String(json.id);
}

const running = new Set();

// Cuts a missing clip (web bookmarks only), then transcribes and saves to
// Karakeep when the keys are set. Errors are stored on the bookmark.
export async function processBookmark(db, uid, fetchImpl = fetch) {
  if (running.has(uid)) return;
  running.add(uid);
  const config = getBookmarkConfig();
  try {
    let b = db.prepare('SELECT * FROM bookmarks WHERE uid = ?').get(uid);
    if (!b || b.deleted) return;
    try {
      if (!hasClipFile(db, b) && b.origin === 'web') {
        const fileName = await cutClip(db, b, config);
        db.prepare('UPDATE bookmarks SET clip_file = ?, updated_at = ? WHERE uid = ?').run(fileName, stamp(), uid);
        b = db.prepare('SELECT * FROM bookmarks WHERE uid = ?').get(uid);
      }
      if (!b.transcript && config.openAiKey && hasClipFile(db, b)) {
        const text = await transcribe(config, path.join(clipsDir(db), b.clip_file), fetchImpl);
        db.prepare('UPDATE bookmarks SET transcript = ?, updated_at = ? WHERE uid = ?').run(text, stamp(), uid);
        b = db.prepare('SELECT * FROM bookmarks WHERE uid = ?').get(uid);
      }
      if (b.transcript && !b.karakeep_id && config.karakeepUrl && config.karakeepKey) {
        const id = await saveToKarakeep(config, karakeepTitle(b), karakeepText(b), fetchImpl);
        db.prepare('UPDATE bookmarks SET karakeep_id = ?, updated_at = ? WHERE uid = ?').run(id, stamp(), uid);
      }
      db.prepare(`UPDATE bookmarks SET status = 'ready', error = NULL, updated_at = ? WHERE uid = ?`).run(stamp(), uid);
    } catch (e) {
      console.error(`[Bookmarks] Processing ${uid} failed: ${e.message}`);
      db.prepare(`UPDATE bookmarks SET status = 'ready', error = ?, updated_at = ? WHERE uid = ?`).run(e.message.slice(0, 500), stamp(), uid);
    }
  } finally {
    running.delete(uid);
  }
}

// Bookmarks that were still processing when the server stopped.
export function resumeProcessing(db) {
  const rows = db.prepare(`SELECT uid FROM bookmarks WHERE status = 'processing' AND deleted = 0`).all();
  for (const { uid } of rows) processBookmark(db, uid);
}

// ----------------------------------------------------
// ZIP export (bookmarks.csv + clips/), same layout as the app
// ----------------------------------------------------

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function formatDate(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

export function exportBookmarksZip(db, userId, uids = null) {
  let rows = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND deleted = 0 ORDER BY created_at DESC').all(userId);
  if (uids) {
    const wanted = new Set(uids);
    rows = rows.filter(b => wanted.has(b.uid));
  }
  const entries = [];
  let csv = 'created,podcast,episode,position,note,transcript,clip\r\n';
  rows.forEach((b, i) => {
    let clipPath = '';
    if (hasClipFile(db, b)) {
      const title = (b.episode_title || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 60);
      clipPath = `clips/${String(i + 1).padStart(3, '0')} ${title} ${formatPosition(b.position).replace(/:/g, '-')}.${clipExt(b)}`;
      entries.push({ name: clipPath, data: fs.readFileSync(path.join(clipsDir(db), b.clip_file)) });
    }
    csv += [formatDate(b.created_at), b.podcast_title, b.episode_title, formatPosition(b.position), b.note, b.transcript, clipPath]
      .map(csvEscape).join(',') + '\r\n';
  });
  entries.unshift({ name: 'bookmarks.csv', data: Buffer.from(csv, 'utf8') });
  return zipStore(entries);
}
