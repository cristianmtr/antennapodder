// Full text search across the episodes and podcasts of the user's
// subscriptions, with the same rules as the AntennaPod app: a query fully in
// double quotes is one exact phrase, otherwise every word must match.

export function parseSearchQuery(query) {
  const trimmed = String(query || '').trim();
  if (trimmed.length > 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const phrase = trimmed.slice(1, -1);
    return phrase.trim() ? [phrase] : [];
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

function likePattern(term) {
  return '%' + term.replace(/[\\%_]/g, c => '\\' + c) + '%';
}

export function searchLibrary(db, userId, query, options = {}) {
  const terms = parseSearchQuery(query);
  const searchTitles = options.titles !== false;
  const searchDescriptions = options.descriptions !== false;
  const limit = Math.max(1, Math.min(200, parseInt(options.limit, 10) || 50));
  const offset = Math.max(0, parseInt(options.offset, 10) || 0);
  if (terms.length === 0 || (!searchTitles && !searchDescriptions)) {
    return { terms, podcasts: [], episodes: [], hasMore: false };
  }

  const episodeConditions = [];
  const episodeParams = [];
  for (const term of terms) {
    const fields = [];
    if (searchTitles) fields.push("e.title LIKE ? ESCAPE '\\'");
    if (searchDescriptions) fields.push("e.description LIKE ? ESCAPE '\\'");
    episodeConditions.push('(' + fields.join(' OR ') + ')');
    for (let i = 0; i < fields.length; i++) episodeParams.push(likePattern(term));
  }

  const episodes = db.prepare(`
    SELECT e.*, p.id as podcast_id, p.title as podcast_title, p.url as podcast_url, p.image_url as podcast_image_url,
           COALESCE(es.position, 0) as position,
           COALESCE(es.total, e.duration) as total_duration,
           COALESCE(es.is_played, 0) as is_played,
           COALESCE(es.is_favorite, 0) as is_favorite
    FROM episodes e
    JOIN podcasts p ON p.id = e.podcast_id
    JOIN subscriptions s ON s.podcast_url = p.url AND s.user_id = ? AND s.is_active = 1
    LEFT JOIN episode_states es ON es.user_id = s.user_id AND es.episode_url = e.enclosure_url
    WHERE ${episodeConditions.join(' AND ')}
    ORDER BY e.pub_date DESC, e.id DESC
    LIMIT ? OFFSET ?
  `).all(userId, ...episodeParams, limit + 1, offset);

  let podcasts = [];
  if (offset === 0) {
    const podcastConditions = [];
    const podcastParams = [];
    for (const term of terms) {
      podcastConditions.push("(p.title LIKE ? ESCAPE '\\' OR p.author LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\')");
      podcastParams.push(likePattern(term), likePattern(term), likePattern(term));
    }
    podcasts = db.prepare(`
      SELECT p.id, p.url as podcast_url, p.title, p.author, p.image_url
      FROM podcasts p
      JOIN subscriptions s ON s.podcast_url = p.url AND s.user_id = ? AND s.is_active = 1
      WHERE ${podcastConditions.join(' AND ')}
      ORDER BY p.title COLLATE NOCASE ASC
      LIMIT 50
    `).all(userId, ...podcastParams);
  }

  return {
    terms,
    podcasts,
    episodes: episodes.slice(0, limit),
    hasMore: episodes.length > limit
  };
}
