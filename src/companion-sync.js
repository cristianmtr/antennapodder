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

function queueIndexOf(items, item) {
  return items.findIndex(i => i.episode === item.episode || (item.guid && i.guid === item.guid));
}

export function addEpisodeToQueue(db, userId, episodeId, where = 'end') {
  const item = episodeToQueueItem(db, episodeId);
  if (!item) return null;
  const { items } = getQueue(db, userId);
  const existing = queueIndexOf(items, item);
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

// Queue with episode details for the web UI. Items that the server does not
// know yet (feed not fetched) are counted but not returned.
export function getQueueEpisodes(db, userId) {
  const queue = getQueue(db, userId);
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
  for (const item of queue.items) {
    let row = byUrl.get(item.episode, item.podcast || '');
    if (!row && item.guid) row = byGuid.get(item.guid, item.podcast || '');
    if (!row) {
      missing++;
      continue;
    }
    const ep = details.get(userId, row.id);
    if (ep) episodes.push(ep);
  }
  return { timestamp: queue.timestamp, episodes, missing };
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

export function handleCompanionRoutes(db, authUser, req, res, pathname, body) {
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
