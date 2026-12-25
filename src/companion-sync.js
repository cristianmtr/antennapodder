import fs from 'node:fs';
import { getBookmarkChanges, uploadBookmarksFromClient, saveClipFromClient, getClip } from './bookmarks.js';

// Queue and tag sync. The gPodder protocol has no queue and no tags, so
// AntennaPod clients that know this server use the /api/antennapodder/ routes.
// Both the queue and the tag map are stored whole per user, with a server
// timestamp (milliseconds) that changes on every write.

export function initCompanionTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue_items (
      user_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      podcast_url TEXT,
      episode_url TEXT NOT NULL,
      guid TEXT,
      PRIMARY KEY(user_id, position),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS podcast_tags (
      user_id INTEGER NOT NULL,
      podcast_url TEXT NOT NULL,
      tag TEXT NOT NULL,
      PRIMARY KEY(user_id, podcast_url, tag),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS inbox_items (
      user_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      podcast_url TEXT,
      episode_url TEXT NOT NULL,
      guid TEXT,
      PRIMARY KEY(user_id, position),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS inbox_dismissals (
      user_id INTEGER NOT NULL,
      episode_url TEXT NOT NULL,
      guid TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, episode_url),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sync_timestamps (
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, name),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
}

function getTimestamp(db, userId, name) {
  const row = db.prepare('SELECT updated_at FROM sync_timestamps WHERE user_id = ? AND name = ?').get(userId, name);
  return row ? row.updated_at : 0;
}

function touchTimestamp(db, userId, name) {
  const previous = getTimestamp(db, userId, name);
  const next = Math.max(Date.now(), previous + 1);
  db.prepare('INSERT OR REPLACE INTO sync_timestamps (user_id, name, updated_at) VALUES (?, ?, ?)').run(userId, name, next);
  return next;
}

function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ----------------------------------------------------
// Queue
// ----------------------------------------------------

export function normalizeQueueItems(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const episode = typeof item.episode === 'string' ? item.episode.trim() : '';
    if (!episode || seen.has(episode)) continue;
    seen.add(episode);
    result.push({
      podcast: typeof item.podcast === 'string' && item.podcast.trim() ? item.podcast.trim() : null,
      episode,
      guid: typeof item.guid === 'string' && item.guid.trim() ? item.guid.trim() : null
    });
  }
  return result;
}

export function getQueue(db, userId) {
  const rows = db.prepare('SELECT podcast_url, episode_url, guid FROM queue_items WHERE user_id = ? ORDER BY position ASC').all(userId);
  return {
    timestamp: getTimestamp(db, userId, 'queue'),
    items: rows.map(r => ({ podcast: r.podcast_url, episode: r.episode_url, guid: r.guid }))
  };
}

export function replaceQueue(db, userId, items) {
  const clean = normalizeQueueItems(items);
  return inTransaction(db, () => {
    db.prepare('DELETE FROM queue_items WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO queue_items (user_id, position, podcast_url, episode_url, guid) VALUES (?, ?, ?, ?, ?)');
    clean.forEach((item, index) => {
      insert.run(userId, index, item.podcast, item.episode, item.guid);
    });
    const timestamp = touchTimestamp(db, userId, 'queue');
    return { timestamp, items: clean };
  });
}

// Last edit wins. A client upload is applied when the client saw the current
// server queue (base_timestamp matches) or when its local edit is newer than
// the server queue. Otherwise the server queue is returned unchanged.
export function uploadQueueFromClient(db, userId, body) {
  const current = getQueue(db, userId);
  const base = Number(body?.base_timestamp) || 0;
  const changedAt = Number(body?.changed_at) || 0;
  if (base === current.timestamp || changedAt > current.timestamp) {
    return { applied: true, ...replaceQueue(db, userId, body?.items) };
  }
  return { applied: false, ...current };
}

function episodeToQueueItem(db, episodeId) {
  const row = db.prepare(`
    SELECT e.enclosure_url, e.guid, p.url as podcast_url
    FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    WHERE e.id = ?
  `).get(episodeId);
  if (!row) return null;
  return { podcast: row.podcast_url, episode: row.enclosure_url, guid: row.guid };
}

// Matches by episode URL only: some feeds reuse one guid for many episodes.
function queueIndexOf(items, item) {
  return items.findIndex(i => i.episode === item.episode);
}

export function addEpisodeToQueue(db, userId, episodeId, where = 'front', onlyIfAbsent = false) {
  const item = episodeToQueueItem(db, episodeId);
  if (!item) return null;
  const queue = getQueue(db, userId);
  const { items } = queue;
  const existing = queueIndexOf(items, item);
  if (existing >= 0 && onlyIfAbsent) return queue;
  if (existing >= 0) items.splice(existing, 1);
  if (where === 'front') {
    items.unshift(item);
  } else {
    items.push(item);
  }
  return replaceQueue(db, userId, items);
}

export function removeEpisodeFromQueue(db, userId, episodeId) {
  const item = episodeToQueueItem(db, episodeId);
  if (!item) return null;
  const { items } = getQueue(db, userId);
  const index = queueIndexOf(items, item);
  if (index < 0) return getQueue(db, userId);
  items.splice(index, 1);
  return replaceQueue(db, userId, items);
}

export function moveQueueEpisode(db, userId, episodeId, toIndex) {
  const item = episodeToQueueItem(db, episodeId);
  if (!item) return null;
  const { items } = getQueue(db, userId);
  const index = queueIndexOf(items, item);
  if (index < 0) return null;
  const [moved] = items.splice(index, 1);
  const target = Math.max(0, Math.min(items.length, parseInt(toIndex, 10) || 0));
  items.splice(target, 0, moved);
  return replaceQueue(db, userId, items);
}

export function removePlayedFromQueue(db, userId, episodeUrl, guid) {
  const { items } = getQueue(db, userId);
  const index = queueIndexOf(items, { episode: episodeUrl, guid });
  if (index < 0) return false;
  items.splice(index, 1);
  replaceQueue(db, userId, items);
  return true;
}

// ----------------------------------------------------
// Inbox: the phone is the source. It uploads its whole inbox on each sync.
// The web app records removals as dismissals; the phone downloads them,
// removes those episodes from its inbox, then uploads the new inbox.
// ----------------------------------------------------

export function getInbox(db, userId) {
  const rows = db.prepare('SELECT podcast_url, episode_url, guid FROM inbox_items WHERE user_id = ? ORDER BY position ASC').all(userId);
  const dismissed = db.prepare('SELECT episode_url, guid FROM inbox_dismissals WHERE user_id = ? ORDER BY created_at ASC').all(userId);
  return {
    timestamp: getTimestamp(db, userId, 'inbox'),
    items: rows.map(r => ({ podcast: r.podcast_url, episode: r.episode_url, guid: r.guid })),
    dismissed: dismissed.map(r => ({ episode: r.episode_url, guid: r.guid }))
  };
}

export function replaceInboxFromClient(db, userId, items) {
  const clean = normalizeQueueItems(items);
  return inTransaction(db, () => {
    db.prepare('DELETE FROM inbox_items WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO inbox_items (user_id, position, podcast_url, episode_url, guid) VALUES (?, ?, ?, ?, ?)');
    clean.forEach((item, index) => {
      insert.run(userId, index, item.podcast, item.episode, item.guid);
    });
    const episodes = new Set(clean.map(i => i.episode));
    const dismissals = db.prepare('SELECT episode_url, guid FROM inbox_dismissals WHERE user_id = ?').all(userId);
    const remove = db.prepare('DELETE FROM inbox_dismissals WHERE user_id = ? AND episode_url = ?');
    for (const d of dismissals) {
      if (!episodes.has(d.episode_url)) {
        remove.run(userId, d.episode_url);
      }
    }
    touchTimestamp(db, userId, 'inbox');
    return getInbox(db, userId);
  });
}

export function dismissInboxEpisodes(db, userId, episodeIds) {
  const now = Date.now();
  const insert = db.prepare('INSERT OR REPLACE INTO inbox_dismissals (user_id, episode_url, guid, created_at) VALUES (?, ?, ?, ?)');
  let count = 0;
  inTransaction(db, () => {
    for (const id of episodeIds) {
      const item = episodeToQueueItem(db, parseInt(id, 10));
      if (!item) continue;
      insert.run(userId, item.episode, item.guid, now);
      count++;
    }
  });
  return count;
}

// Resolves synced items (podcast, episode, guid) to episode rows of this server.
function resolveEpisodes(db, userId, items) {
  const byUrl = db.prepare(`
    SELECT e.id FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    WHERE e.enclosure_url = ? ORDER BY (p.url = ?) DESC, e.id DESC LIMIT 1
  `);
  const byGuid = db.prepare(`
    SELECT e.id FROM episodes e JOIN podcasts p ON p.id = e.podcast_id
    WHERE e.guid = ? ORDER BY (p.url = ?) DESC, e.id DESC LIMIT 1
  `);
  const details = db.prepare(`
    SELECT e.*, p.id as podcast_id, p.title as podcast_title, p.url as podcast_url, p.image_url as podcast_image_url,
           COALESCE(es.position, 0) as position,
           COALESCE(es.total, e.duration) as total_duration,
           COALESCE(es.is_played, 0) as is_played,
           COALESCE(es.is_favorite, 0) as is_favorite
    FROM episodes e
    JOIN podcasts p ON p.id = e.podcast_id
    LEFT JOIN episode_states es ON es.user_id = ? AND (
      es.episode_url = e.enclosure_url
      OR (e.guid IS NOT NULL AND es.guid IS NOT NULL AND es.guid = e.guid)
    )
    WHERE e.id = ?
  `);
  const episodes = [];
  let missing = 0;
  for (const item of items) {
    let row = byUrl.get(item.episode, item.podcast || '');
    if (!row && item.guid) row = byGuid.get(item.guid, item.podcast || '');
    const ep = row ? details.get(userId, row.id) : null;
    if (!ep) {
      missing++;
      continue;
    }
    episodes.push(ep);
  }
  return { episodes, missing };
}

// Inbox for the web UI: hides episodes that were dismissed, queued or played
// on the web since the phone's last upload.
export function getInboxEpisodes(db, userId) {
  const inbox = getInbox(db, userId);
  const hidden = new Set(inbox.dismissed.map(d => d.episode));
  for (const q of getQueue(db, userId).items) {
    hidden.add(q.episode);
  }
  const visible = inbox.items.filter(i => !hidden.has(i.episode));
  const { episodes, missing } = resolveEpisodes(db, userId, visible);
  return {
    timestamp: inbox.timestamp,
    episodes: episodes.filter(e => !e.is_played),
    missing
  };
}

// Queue with episode details for the web UI. Items that the server does not
// know yet (feed not fetched) are counted but not returned.
export function getQueueEpisodes(db, userId) {
  const queue = getQueue(db, userId);
  const { episodes, missing } = resolveEpisodes(db, userId, queue.items);
  return { timestamp: queue.timestamp, episodes, missing };
}

// ----------------------------------------------------
// Web playback history: episodes played in the web app, newest play per
// episode. AntennaPod puts them in its playback history.
// ----------------------------------------------------

export function getWebPlaybackHistory(db, userId, sinceMs) {
  const sinceSeconds = Math.floor((Number(sinceMs) || 0) / 1000);
  const rows = db.prepare(`
    SELECT podcast_url, episode_url, MAX(guid) as guid, MAX(created_at_epoch) as played_at
    FROM episode_actions
    WHERE user_id = ? AND device = 'web-player' AND action IN ('play', 'pause') AND created_at_epoch >= ?
    GROUP BY podcast_url, episode_url
    ORDER BY played_at ASC
  `).all(userId, sinceSeconds);
  return {
    timestamp: Date.now(),
    items: rows.map(r => ({
      podcast: r.podcast_url,
      episode: r.episode_url,
      guid: r.guid,
      played_at: r.played_at * 1000
    }))
  };
}

// ----------------------------------------------------
// Tags
// ----------------------------------------------------

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const clean = new Set();
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const t = tag.trim();
    if (!t || t === '#root') continue;
    clean.add(t);
  }
  return [...clean].sort((a, b) => a.localeCompare(b));
}

export function getTagMap(db, userId) {
  const rows = db.prepare('SELECT podcast_url, tag FROM podcast_tags WHERE user_id = ? ORDER BY podcast_url, tag').all(userId);
  const tags = {};
  for (const r of rows) {
    if (!tags[r.podcast_url]) tags[r.podcast_url] = [];
    tags[r.podcast_url].push(r.tag);
  }
  return { timestamp: getTimestamp(db, userId, 'tags'), tags };
}

export function replaceTagMap(db, userId, tagMap) {
  const map = tagMap && typeof tagMap === 'object' && !Array.isArray(tagMap) ? tagMap : {};
  return inTransaction(db, () => {
    db.prepare('DELETE FROM podcast_tags WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO podcast_tags (user_id, podcast_url, tag) VALUES (?, ?, ?)');
    for (const [url, tags] of Object.entries(map)) {
      const podcastUrl = String(url).trim();
      if (!podcastUrl) continue;
      for (const tag of normalizeTags(tags)) {
        insert.run(userId, podcastUrl, tag);
      }
    }
    touchTimestamp(db, userId, 'tags');
    return getTagMap(db, userId);
  });
}

// The client merges its tags with the server map it downloaded and uploads the
// result with that map's timestamp. If the server map changed in between, the
// upload is refused and the client merges again on its next sync.
export function uploadTagsFromClient(db, userId, body) {
  const current = getTagMap(db, userId);
  const base = Number(body?.base_timestamp) || 0;
  if (base !== current.timestamp) {
    return { applied: false, ...current };
  }
  return { applied: true, ...replaceTagMap(db, userId, body.tags) };
}

export function setPodcastTags(db, userId, podcastUrl, tags) {
  return inTransaction(db, () => {
    db.prepare('DELETE FROM podcast_tags WHERE user_id = ? AND podcast_url = ?').run(userId, podcastUrl);
    const insert = db.prepare('INSERT INTO podcast_tags (user_id, podcast_url, tag) VALUES (?, ?, ?)');
    const clean = normalizeTags(tags);
    for (const tag of clean) {
      insert.run(userId, podcastUrl, tag);
    }
    touchTimestamp(db, userId, 'tags');
    return clean;
  });
}

// ----------------------------------------------------
// Client routes: /api/antennapodder/queue.json and /api/antennapodder/tags.json
// ----------------------------------------------------

export function handleCompanionRoutes(db, authUser, req, res, pathname, body, query = null) {
  if (handleBookmarkSyncRoutes(db, authUser, req, res, pathname, body, query)) return true;
  const method = req.method.toUpperCase();
  const sendJson = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  if (pathname === '/api/antennapodder/queue.json') {
    if (method === 'GET') {
      sendJson(200, getQueue(db, authUser.id));
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
        sendJson(400, { error: 'items must be an array' });
        return true;
      }
      sendJson(200, uploadQueueFromClient(db, authUser.id, body));
      return true;
    }
  }

  if (pathname === '/api/antennapodder/inbox.json') {
    if (method === 'GET') {
      sendJson(200, getInbox(db, authUser.id));
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
        sendJson(400, { error: 'items must be an array' });
        return true;
      }
      const result = replaceInboxFromClient(db, authUser.id, body.items);
      sendJson(200, { timestamp: result.timestamp, count: result.items.length, dismissed: result.dismissed });
      return true;
    }
  }

  if (pathname === '/api/antennapodder/history.json' && method === 'GET') {
    sendJson(200, getWebPlaybackHistory(db, authUser.id, query?.get('since')));
    return true;
  }

  if (pathname === '/api/antennapodder/tags.json') {
    if (method === 'GET') {
      sendJson(200, getTagMap(db, authUser.id));
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      if (!body || typeof body !== 'object' || typeof body.tags !== 'object' || Array.isArray(body.tags)) {
        sendJson(400, { error: 'tags must be an object' });
        return true;
      }
      sendJson(200, uploadTagsFromClient(db, authUser.id, body));
      return true;
    }
  }

  return false;
}

// Bookmark sync: /api/antennapodder/bookmarks.json and /api/antennapodder/bookmark-clip?uid=
function handleBookmarkSyncRoutes(db, authUser, req, res, pathname, body, query) {
  const method = req.method.toUpperCase();
  const sendJson = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (pathname === '/api/antennapodder/bookmarks.json') {
    if (method === 'GET') {
      sendJson(200, getBookmarkChanges(db, authUser.id, query?.get('since')));
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      if (!body || typeof body !== 'object' || !Array.isArray(body.bookmarks)) {
        sendJson(400, { error: 'bookmarks must be an array' });
        return true;
      }
      sendJson(200, uploadBookmarksFromClient(db, authUser.id, body));
      return true;
    }
  }
  if (pathname === '/api/antennapodder/bookmark-clip') {
    const uid = query?.get('uid') || '';
    if (method === 'GET') {
      const clip = getClip(db, authUser.id, uid);
      if (!clip) {
        sendJson(404, { error: 'No clip' });
        return true;
      }
      res.writeHead(200, { 'Content-Type': clip.mime, 'Content-Length': fs.statSync(clip.file).size });
      fs.createReadStream(clip.file).pipe(res);
      return true;
    }
    if (method === 'PUT' || method === 'POST') {
      const result = saveClipFromClient(db, authUser.id, uid, body);
      sendJson(result ? 200 : 400, result || { error: 'Invalid clip' });
      return true;
    }
  }
  return false;
}
