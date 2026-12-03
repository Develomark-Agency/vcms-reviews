import { waitUntil } from "cloudflare:workers";
import {
  defaultSettings, normalizeTag,
  type AdminState, type RatingSummary, type Review, type ReviewSettings, type SyncResult
} from "./index.ts";
import { reviewsPage, SerpApiError, type FetchedReview } from "./serpapi.ts";

/**
 * Where synced reviews, their tags, the plugin's settings and the cached rating live: three
 * tables in the site's D1 database. Used by the plugin's routes and, read only, by the site.
 */

export interface StoreContext {
  db: D1Database,
  /** The Worker's `SERPAPI_API_KEY`, used when no key was saved on the editor page. */
  envKey?: string | undefined
}

/** A full sync with no limit stops after this many pages (10 + 24 × 20 = 490 reviews, 25 credits). */
const MAX_PAGES = 25;
/** A re-sync for new reviews reads at most this many pages, newest first (usually it stops after one). */
const MAX_NEW_PAGES = 5;
/** While one request refreshes the cached rating, others don't start another for this long. */
const REFRESH_LOCK_MS = 2 * 60_000;
/** A page with no rating cached yet waits at most this long for the first one. */
const FIRST_FETCH_TIMEOUT_MS = 4000;

let ready: Promise<unknown> | undefined;
function ensureTables(db: D1Database) {
  return ready ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS google_reviews (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      author_id TEXT,
      place TEXT NOT NULL,
      author TEXT NOT NULL,
      author_url TEXT,
      author_photo TEXT,
      rating INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      published_at TEXT,
      url TEXT,
      images TEXT NOT NULL DEFAULT '[]',
      hidden INTEGER NOT NULL DEFAULT 0,
      first_synced_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    )`),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS google_reviews_review_id ON google_reviews (review_id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS google_reviews_published ON google_reviews (published_at DESC)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS google_review_tags (
      review_id TEXT NOT NULL REFERENCES google_reviews (id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (review_id, tag)
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS google_review_tags_tag ON google_review_tags (tag)"),
    db.prepare("CREATE TABLE IF NOT EXISTS google_reviews_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  ]).then(() => addMissingColumns(db)).catch(error => {
    ready = undefined;
    throw error;
  });
}

/** Columns added after the table was first created, for sites that synced before them. */
async function addMissingColumns(db: D1Database) {
  const { results } = await db.prepare("PRAGMA table_info(google_reviews)").all<{ name: string }>();
  const have = new Set(results.map(c => c.name));
  if(!have.has("images")) await db.prepare("ALTER TABLE google_reviews ADD COLUMN images TEXT NOT NULL DEFAULT '[]'").run();
}

/* ------------------------------------------------------------------ State */

type StateKey = "settings" | "apiKey" | "summary" | "summaryLock" | "lastSync";

async function readState(db: D1Database, keys: StateKey[]) {
  await ensureTables(db);
  const { results } = await db.prepare(`SELECT key, value FROM google_reviews_state WHERE key IN (${keys.map(() => "?").join(",")})`)
    .bind(...keys).all<{ key: StateKey, value: string }>();
  const map = new Map(results.map(r => [r.key, r.value]));
  function json<T>(key: StateKey): T | null {
    const raw = map.get(key);
    if(raw === undefined) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  const stored = json<Partial<ReviewSettings>>("settings");
  return {
    settings: { ...defaultSettings, ...stored, sync: { ...defaultSettings.sync, ...stored?.sync } } satisfies ReviewSettings,
    apiKey: map.get("apiKey") ?? null,
    summary: json<RatingSummary>("summary"),
    lastSync: json<SyncResult>("lastSync"),
    summaryLock: Number(map.get("summaryLock") ?? 0)
  };
}

function writeState(db: D1Database, key: StateKey, value: unknown) {
  return db.prepare("INSERT INTO google_reviews_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, typeof value === "string" ? value : JSON.stringify(value));
}

export async function getSettings(db: D1Database) {
  return (await readState(db, ["settings"])).settings;
}

export async function saveSettings(db: D1Database, settings: ReviewSettings) {
  await ensureTables(db);
  await writeState(db, "settings", settings).run();
}

export async function saveApiKey(db: D1Database, key: string | null) {
  await ensureTables(db);
  if(key) await writeState(db, "apiKey", key).run();
  else await db.prepare("DELETE FROM google_reviews_state WHERE key = 'apiKey'").run();
}

export async function saveSummary(db: D1Database, rating: number, count: number) {
  await ensureTables(db);
  const summary: RatingSummary = { rating, count, fetchedAt: new Date().toISOString() };
  await writeState(db, "summary", summary).run();
  return summary;
}

function keyOf(ctx: StoreContext, stored: string | null) {
  const key = stored ?? ctx.envKey ?? null;
  return key?.trim() || null;
}

export async function requireKey(ctx: StoreContext) {
  const key = keyOf(ctx, (await readState(ctx.db, ["apiKey"])).apiKey);
  if(!key) throw new SerpApiError("Add a SerpApi API key first.");
  return key;
}

export async function adminState(ctx: StoreContext): Promise<AdminState> {
  const state = await readState(ctx.db, ["settings", "apiKey", "summary", "lastSync"]);
  const key = keyOf(ctx, state.apiKey);
  const [tags, total, untagged, hidden] = await ctx.db.batch<{ tag?: string, count: number }>([
    ctx.db.prepare("SELECT tag, COUNT(*) AS count FROM google_review_tags GROUP BY tag ORDER BY tag"),
    ctx.db.prepare("SELECT COUNT(*) AS count FROM google_reviews"),
    ctx.db.prepare("SELECT COUNT(*) AS count FROM google_reviews WHERE id NOT IN (SELECT review_id FROM google_review_tags)"),
    ctx.db.prepare("SELECT COUNT(*) AS count FROM google_reviews WHERE hidden = 1")
  ]);
  return {
    settings: state.settings,
    apiKey: { source: state.apiKey ? "panel" : key ? "env" : null, hint: key ? `${key.slice(0, 4)}••••${key.slice(-4)}` : null },
    summary: state.summary,
    lastSync: state.lastSync,
    tags: (tags!.results as Array<{ tag: string, count: number }>),
    total: total!.results[0]?.count ?? 0,
    untagged: untagged!.results[0]?.count ?? 0,
    hidden: hidden!.results[0]?.count ?? 0
  };
}

/** The tags in use, with how many reviews have each. */
export async function listTags(db: D1Database) {
  await ensureTables(db);
  const { results } = await db.prepare("SELECT tag, COUNT(*) AS count FROM google_review_tags GROUP BY tag ORDER BY tag").all<{ tag: string, count: number }>();
  return results;
}

/* ------------------------------------------------------------------- Sync */

/** Adds reviews not seen before and refreshes the rest, leaving tags and `hidden` alone. */
async function upsert(db: D1Database, place: string, reviews: FetchedReview[]) {
  if(!reviews.length) return { added: 0, updated: 0 };
  const now = new Date().toISOString();
  const reviewIds = reviews.map(r => r.reviewId);
  const authorIds = reviews.flatMap(r => r.authorId ? [r.authorId] : []);
  // Google allows one review per person per place, so the author also identifies a review whose ID changed.
  const { results } = await db.prepare(`SELECT id, review_id, author_id FROM google_reviews
    WHERE review_id IN (${reviewIds.map(() => "?").join(",")})
    ${authorIds.length ? `OR (place = ? AND author_id IN (${authorIds.map(() => "?").join(",")}))` : ""}`)
    .bind(...reviewIds, ...(authorIds.length ? [place, ...authorIds] : []))
    .all<{ id: string, review_id: string, author_id: string | null }>();
  const byReview = new Map(results.map(r => [r.review_id, r.id]));
  const byAuthor = new Map(results.flatMap(r => r.author_id ? [[r.author_id, r.id] as const] : []));

  let added = 0;
  let updated = 0;
  const statements = reviews.map(r => {
    const existing = byReview.get(r.reviewId) ?? (r.authorId ? byAuthor.get(r.authorId) : undefined);
    if(existing) {
      updated++;
      return db.prepare(`UPDATE google_reviews SET review_id = ?, author_id = ?, author = ?, author_url = ?, author_photo = ?,
        rating = ?, text = ?, published_at = ?, url = ?, images = ?, last_seen_at = ? WHERE id = ?`)
        .bind(r.reviewId, r.authorId, r.author, r.authorUrl, r.authorPhoto, r.rating, r.text, r.publishedAt, r.url, JSON.stringify(r.images), now, existing);
    }
    added++;
    return db.prepare(`INSERT INTO google_reviews (id, review_id, author_id, place, author, author_url, author_photo,
      rating, text, published_at, url, images, first_synced_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(`grv_${crypto.randomUUID()}`, r.reviewId, r.authorId, place, r.author, r.authorUrl, r.authorPhoto,
        r.rating, r.text, r.publishedAt, r.url, JSON.stringify(r.images), now, now);
  });
  await db.batch(statements);
  return { added, updated };
}

/**
 * Brings in the place's reviews that match the sync options. Never removes a review.
 *
 * `full` (the Sync button) reads in the options' order up to their limit. `new` (the automatic re-sync) reads
 * newest first and stops at the first page with nothing new, since new reviews always come first in that order:
 * usually one search, which also refreshes the rating and review count. It still applies the stars and text
 * options, but not the order or the limit.
 */
export async function syncReviews(ctx: StoreContext, mode: SyncResult["mode"] = "full"): Promise<SyncResult> {
  const { db } = ctx;
  const { settings, apiKey } = await readState(db, ["settings", "apiKey"]);
  const key = keyOf(ctx, apiKey);
  if(!key) throw new SerpApiError("Add a SerpApi API key first.");
  const { place, sync } = settings;
  if(!place) throw new SerpApiError("Save the business's Google Maps link first.");

  const result: SyncResult = { at: new Date().toISOString(), mode, added: 0, updated: 0, skipped: 0, requests: 0 };
  const sort = mode === "new" ? "newest" : sync.sort;
  const limit = mode === "new" ? null : sync.limit;
  let matched = 0;
  let token: string | undefined;
  for(let page = 0; page < (mode === "new" ? MAX_NEW_PAGES : MAX_PAGES); page++) {
    const res = await reviewsPage(place.dataId, sort, key, token);
    result.requests++;
    if(page === 0 && res.rating !== null && res.count !== null) await saveSummary(db, res.rating, res.count);

    const keep: FetchedReview[] = [];
    let done = false;
    for(const r of res.reviews) {
      if(r.rating < sync.minRating) {
        result.skipped++;
        // Sorted by stars, so everything after this has too few as well.
        if(sort === "highest") done = true;
        continue;
      }
      if(sync.requireText && !r.text) {
        result.skipped++;
        continue;
      }
      keep.push(r);
      if(limit && ++matched >= limit) {
        done = true;
        break;
      }
    }
    const { added, updated } = await upsert(db, place.dataId, keep);
    result.added += added;
    result.updated += updated;
    // Newest first: once a page reaches a review we already have (or has nothing new), everything after it is
    // older and already here, so a re-sync that finds new reviews still usually takes one search.
    if(mode === "new" && (added === 0 || updated > 0)) done = true;
    if(done || !res.next) break;
    token = res.next;
  }
  await writeState(db, "lastSync", result).run();
  return result;
}

/* ---------------------------------------------------------- Re-sync */

/** The automatic re-sync, also run by "Re-sync now": new reviews, the rating and the review count. */
export async function resync(ctx: StoreContext) {
  const result = await syncReviews(ctx, "new");
  const { summary } = await readState(ctx.db, ["summary"]);
  return { result, summary };
}

/** Claims the right to refresh, so a burst of page views starts one fetch, not one each. */
async function claimRefresh(db: D1Database) {
  const now = Date.now();
  const res = await db.prepare(`INSERT INTO google_reviews_state (key, value) VALUES ('summaryLock', ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(value AS INTEGER) < ?`)
    .bind(String(now), now - REFRESH_LOCK_MS).run();
  return res.meta.changes > 0;
}

/**
 * The overall Google rating and review count for pages, from the cache, and the trigger for the automatic re-sync.
 *
 * When the last re-sync is older than the editor's re-sync time, the page gets the cached numbers anyway and a
 * re-sync runs after the response (`waitUntil`): new reviews, the rating and the count, so the next visitor sees
 * them. Only when nothing has been fetched yet does the page wait, briefly, for the first numbers. Returns `null`
 * when there's no value and none could be fetched (no link or key yet, or Google failed).
 */
export async function ratingSummary(ctx: StoreContext): Promise<RatingSummary | null> {
  let state: Awaited<ReturnType<typeof readState>>;
  try {
    state = await readState(ctx.db, ["settings", "apiKey", "summary"]);
  } catch (error) {
    console.error("google-reviews: couldn't read the cached rating", error);
    return null;
  }
  const { summary, settings } = state;
  const age = summary ? Date.now() - Date.parse(summary.fetchedAt) : Infinity;
  if(age < settings.cacheHours * 3_600_000) return summary;
  if(!settings.place || !keyOf(ctx, state.apiKey)) return summary;

  async function refresh() {
    if(!await claimRefresh(ctx.db)) return null;
    return (await resync(ctx)).summary;
  }

  if(summary) {
    waitUntil(refresh().catch(error => console.error("google-reviews: re-sync failed", error)));
    return summary;
  }
  const first = refresh().catch(error => {
    console.error("google-reviews: first re-sync failed", error);
    return null;
  });
  waitUntil(first);
  const timeout = new Promise<null>(resolve => setTimeout(resolve, FIRST_FETCH_TIMEOUT_MS, null));
  return Promise.race([first, timeout]);
}

/* ------------------------------------------------------------------ Reads */

export interface ReviewQuery {
  /** Only reviews with these tags (normalised like the editor's). Empty or omitted: every review. */
  tags?: readonly string[] | undefined,
  /** With several tags: reviews with `any` of them (the default), or with `all` of them. */
  match?: "any" | "all" | undefined,
  minRating?: number | undefined,
  /** Leave out reviews that are only a star rating. Default true. */
  withText?: boolean | undefined,
  sort?: "newest" | "rating" | undefined,
  limit?: number | undefined,
  offset?: number | undefined,
  /** Editor only: include hidden reviews. */
  includeHidden?: boolean | undefined,
  /** Editor only: only hidden reviews (true) or only visible ones (false). */
  hidden?: boolean | undefined,
  /** Editor only: only reviews with no tags. */
  untagged?: boolean | undefined,
  /** Editor only: words in the author or the text. */
  search?: string | undefined
}

interface ReviewRow {
  id: string,
  author: string,
  author_url: string | null,
  author_photo: string | null,
  rating: number,
  text: string,
  published_at: string | null,
  url: string | null,
  images: string,
  hidden: number,
  first_synced_at: string
}

function filters(query: ReviewQuery) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if(query.hidden !== undefined) where.push(query.hidden ? "r.hidden = 1" : "r.hidden = 0");
  else if(!query.includeHidden) where.push("r.hidden = 0");
  if(query.withText ?? true) where.push("r.text <> ''");
  if(query.minRating) {
    where.push("r.rating >= ?");
    binds.push(query.minRating);
  }
  const tags = [...new Set((query.tags ?? []).map(normalizeTag).filter(Boolean))];
  if(tags.length) {
    const list = tags.map(() => "?").join(",");
    where.push(query.match === "all"
      ? `r.id IN (SELECT review_id FROM google_review_tags WHERE tag IN (${list}) GROUP BY review_id HAVING COUNT(*) = ${tags.length})`
      : `r.id IN (SELECT review_id FROM google_review_tags WHERE tag IN (${list}))`);
    binds.push(...tags);
  }
  if(query.untagged) where.push("r.id NOT IN (SELECT review_id FROM google_review_tags)");
  if(query.search?.trim()) {
    where.push("(r.author LIKE ? OR r.text LIKE ?)");
    const like = `%${query.search.trim().replace(/[%_]/g, "")}%`;
    binds.push(like, like);
  }
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", binds };
}

/** Synced reviews, newest first unless sorted by stars. Hidden reviews are left out. */
export async function listReviews(db: D1Database, query: ReviewQuery = {}): Promise<Review[]> {
  await ensureTables(db);
  const { sql, binds } = filters(query);
  const order = query.sort === "rating"
    ? "r.rating DESC, r.published_at DESC NULLS LAST"
    : "r.published_at DESC NULLS LAST, r.first_synced_at DESC";
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0);

  const { results } = await db.prepare(`SELECT r.*, (SELECT json_group_array(tag) FROM google_review_tags t WHERE t.review_id = r.id) AS tags
    FROM google_reviews r ${sql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`)
    .bind(...binds).all<ReviewRow & { tags: string }>();

  return results.map(r => ({
    id: r.id,
    author: r.author,
    authorUrl: r.author_url,
    authorPhoto: r.author_photo,
    rating: r.rating,
    text: r.text,
    publishedAt: r.published_at,
    url: r.url,
    images: parseImages(r.images),
    tags: (JSON.parse(r.tags) as string[]).sort(),
    hidden: Boolean(r.hidden),
    firstSyncedAt: r.first_synced_at
  }));
}

function parseImages(raw: string) {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((url): url is string => typeof url === "string") : [];
  } catch {
    return [];
  }
}

/** How many reviews match, for paging. */
export async function countReviews(db: D1Database, query: ReviewQuery = {}) {
  await ensureTables(db);
  const { sql, binds } = filters(query);
  const row = await db.prepare(`SELECT COUNT(*) AS count FROM google_reviews r ${sql}`).bind(...binds).first<{ count: number }>();
  return row?.count ?? 0;
}

/** Sets a review's tags and whether it's hidden from the site. Returns false if there's no such review. */
export async function updateReview(db: D1Database, id: string, change: { tags?: readonly string[] | undefined, hidden?: boolean | undefined }) {
  await ensureTables(db);
  const exists = await db.prepare("SELECT 1 FROM google_reviews WHERE id = ?").bind(id).first();
  if(!exists) return false;
  const statements: D1PreparedStatement[] = [];
  if(change.hidden !== undefined) statements.push(db.prepare("UPDATE google_reviews SET hidden = ? WHERE id = ?").bind(change.hidden ? 1 : 0, id));
  if(change.tags) {
    statements.push(db.prepare("DELETE FROM google_review_tags WHERE review_id = ?").bind(id));
    for(const tag of new Set(change.tags.map(normalizeTag).filter(Boolean))) {
      statements.push(db.prepare("INSERT INTO google_review_tags (review_id, tag) VALUES (?, ?)").bind(id, tag));
    }
  }
  if(statements.length) await db.batch(statements);
  return true;
}
