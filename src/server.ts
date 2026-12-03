/**
 * Reading synced reviews and the overall rating from the site's own pages (server side only).
 *
 * ```ts
 * import { env } from "cloudflare:workers";
 * import { listReviews, ratingSummary } from "vcms-reviews/server";
 *
 * const reviews = await listReviews(env.DB, { tags: ["roofing"], limit: 12 });
 * const rating = await ratingSummary({ db: env.DB, envKey: env.SERPAPI_API_KEY });
 * ```
 *
 * `ratingSummary` is also what keeps reviews fresh: when the cache is older than the editor's re-sync time,
 * it re-syncs after the response, so call it on pages people visit (a layout is a good place).
 */
export { countReviews, listReviews, listTags, ratingSummary } from "./store.ts";
export type { ReviewQuery, StoreContext } from "./store.ts";
