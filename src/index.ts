import { definePlugin } from "vibe-cms";

export { ReviewTags } from "./tags.ts";
export type { ReviewQuery, StoreContext } from "./store.ts";

/**
 * Google reviews, synced from the business's Google Maps listing through SerpApi.
 *
 * Editors set the listing's Maps link and a SerpApi key on the editor's Google reviews page,
 * choose which reviews to bring in, and press Sync. Synced reviews are kept in the site's D1
 * database: a sync adds new ones and refreshes ones it sees again, and never removes any.
 * Editors tag reviews (and can hide one) so a section can show only reviews on a topic.
 *
 * The site reads reviews and the cached overall rating with the helpers in `vcms-reviews/server`.
 * The API key is read from the editor page first, else the Worker's `SERPAPI_API_KEY` secret.
 *
 * The site supplies the D1 database in `createHandler`'s bindings, under `"google-reviews"`.
 */
export const GoogleReviewsPlugin = definePlugin<{ db: D1Database }>()(() => ({
  name: "google-reviews",
  options: {},
  server: () => import("./plugin.server.ts"),
  admin: () => import("./plugin.admin.tsx"),
  // Given role by role on the Roles page, under Google reviews. Owners have both at the top level.
  permissions: {
    reviews: {
      label: "Reviews",
      description: "See synced reviews and the rating, or also sync, tag and hide them",
      levels: [{ value: "view", label: "View" }, { value: "curate", label: "Sync, tag & hide" }]
    },
    setup: {
      label: "Setup",
      description: "See which business and API key are used, or also change them and the sync settings",
      levels: [{ value: "view", label: "View" }, { value: "edit", label: "Edit" }]
    }
  }
}));

/** The plugin's permissions as the editor names them (`cms.can`), which needs the plugin's name in front. */
export const PERMISSIONS = { reviews: "google-reviews.reviews", setup: "google-reviews.setup" } as const;

/** A business on Google Maps, as resolved from the link an editor pasted. */
export interface Place {
  title: string,
  address: string | null,
  placeId: string | null,
  /** SerpApi's `data_id`, `0x…:0x…`: what the reviews API is called with. */
  dataId: string,
  /** Google's customer ID (decimal), the second half of `dataId`. */
  cid: string
}

export type SyncSort = "newest" | "relevant" | "highest";

export interface SyncOptions {
  /** Only reviews with at least this many stars are imported (1 imports every review). */
  minRating: 1 | 2 | 3 | 4 | 5,
  /** Which reviews Google lists first, and so which ones `limit` keeps. */
  sort: SyncSort,
  /** Import at most this many matching reviews per sync; `null` for every one. */
  limit: number | null,
  /** Skip reviews that are only a star rating, with no written review. */
  requireText: boolean
}

export interface ReviewSettings {
  /** The link the editor pasted, as pasted. */
  mapsUrl: string | null,
  place: Place | null,
  sync: SyncOptions,
  /** How often the site re-syncs on its own: new reviews, the overall rating and the review count. */
  cacheHours: number
}

export const defaultSettings: ReviewSettings = {
  mapsUrl: null,
  place: null,
  sync: { minRating: 4, sort: "newest", limit: 50, requireText: true },
  cacheHours: 24
};

export interface RatingSummary {
  rating: number,
  count: number,
  /** ISO time it was fetched from Google. */
  fetchedAt: string
}

export interface SyncResult {
  at: string,
  /** `full`: the Sync button, per the sync options. `new`: the automatic re-sync, newest first until nothing is new. */
  mode: "full" | "new",
  added: number,
  updated: number,
  /** Seen but left out by the sync options (stars, no text). */
  skipped: number,
  /** SerpApi calls made (each uses one search credit). */
  requests: number
}

export interface Review {
  id: string,
  author: string,
  authorUrl: string | null,
  authorPhoto: string | null,
  rating: number,
  text: string,
  /** ISO time the review was posted. */
  publishedAt: string | null,
  /** The review on Google Maps. */
  url: string | null,
  /** Photos the reviewer attached. Size them with `reviewImage`. */
  images: string[],
  tags: string[],
  hidden: boolean,
  firstSyncedAt: string
}

/** What the editor page loads. The API key itself never leaves the server. */
export interface AdminState {
  settings: ReviewSettings,
  /** `hint` (the key's first and last four characters) only for people with Setup: View. */
  apiKey: { source: "panel" | "env" | null, hint: string | null },
  summary: RatingSummary | null,
  lastSync: SyncResult | null,
  tags: Array<{ tag: string, count: number }>,
  total: number,
  untagged: number,
  hidden: number
}

export interface ReviewPage {
  reviews: Review[],
  /** How many match the filter, across every page. */
  total: number
}

/**
 * A review photo at a given size. Google's image URLs take their size after the last `=`:
 * `square` crops to a square (for thumbnails), otherwise the width is capped and the shape kept.
 */
export function reviewImage(url: string, size: number, square = false) {
  if(!url.includes("googleusercontent.com/")) return url;
  const base = url.replace(/=[^/=]*$/, "");
  return `${base}=${square ? `w${size}-h${size}-p` : `w${size}`}-k-no`;
}

/** Tags are lowercase words joined by hyphens: "Long distance " becomes "long-distance". */
export function normalizeTag(tag: string) {
  return tag.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}
