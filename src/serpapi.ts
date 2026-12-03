import { z } from "zod";
import type { Place, SyncSort } from "./index.ts";

/** SerpApi (serpapi.com): Google Maps place lookups and reviews. Server only. */

const ENDPOINT = "https://serpapi.com/search.json";

export class SerpApiError extends Error {}

async function call(params: Record<string, string | undefined>, apiKey: string): Promise<unknown> {
  const query = new URLSearchParams({ hl: "en" });
  for(const [k, v] of Object.entries(params)) if(v !== undefined) query.set(k, v);
  query.set("api_key", apiKey);
  const res = await fetch(`${ENDPOINT}?${query}`);
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  if(!res.ok || !body || typeof body.error === "string") {
    const message = typeof body?.error === "string" ? body.error : `SerpApi answered ${res.status}`;
    throw new SerpApiError(res.status === 401 ? "SerpApi didn't accept the API key" : message);
  }
  return body;
}

/** Checks a key without using a search credit. */
export async function checkKey(apiKey: string) {
  const res = await fetch(`https://serpapi.com/account.json?api_key=${encodeURIComponent(apiKey)}`);
  if(!res.ok) throw new SerpApiError("SerpApi didn't accept the API key");
}

/* ------------------------------------------------------------ Maps links */

const shortHosts = new Set(["maps.app.goo.gl", "goo.gl", "g.co", "share.google"]);
function isGoogleHost(host: string) {
  return /(^|\.)google\.[a-z.]+$/.test(host);
}

/** What a Google Maps link identifies, before looking it up. */
export type PlaceRef =
  | { kind: "dataId", dataId: string }
  | { kind: "cid", cid: string }
  | { kind: "placeId", placeId: string }
  | { kind: "search", query: string, ll?: string | undefined };

/** Follows a short link (maps.app.goo.gl/…, goo.gl/maps/…) to the full Maps URL. */
async function expand(url: URL): Promise<URL> {
  let current = url;
  for(let hops = 0; hops < 6 && shortHosts.has(current.hostname); hops++) {
    const res = await fetch(current, { redirect: "manual" });
    const location = res.headers.get("location");
    if(!location) throw new SerpApiError("That short link doesn't lead anywhere. Open it and copy the full Maps address instead.");
    current = new URL(location, current);
  }
  // EU visitors may be sent through the consent page first; the real address is its `continue`.
  if(current.hostname === "consent.google.com") {
    const next = current.searchParams.get("continue");
    if(next) current = new URL(next);
  }
  return current;
}

/**
 * Reads a Google Maps link in any of its usual forms:
 * share links (maps.app.goo.gl, goo.gl/maps), `/maps/place/<name>/@…/data=…!1s0x…:0x…`,
 * `?cid=…`, `?ftid=0x…:0x…`, `?q=place_id:…`, `/maps/search/?api=1&query_place_id=…`,
 * `/maps/place/?q=…` and `/maps/search/<words>`.
 */
export async function parseMapsUrl(input: string): Promise<PlaceRef> {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SerpApiError("That isn't a link. Paste the address of the business on Google Maps.");
  }
  if(shortHosts.has(url.hostname)) url = await expand(url);
  if(!isGoogleHost(url.hostname)) throw new SerpApiError("That isn't a Google Maps link.");

  const full = decodeURIComponent(url.pathname + url.search);
  const params = url.searchParams;

  const dataId = /(0x[0-9a-f]+:0x[0-9a-f]+)/i.exec(params.get("ftid") ?? "")?.[1]
    ?? /!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i.exec(full)?.[1];
  if(dataId) return { kind: "dataId", dataId: dataId.toLowerCase() };

  const cid = params.get("cid") ?? params.get("ludocid");
  if(cid && /^\d+$/.test(cid)) return { kind: "cid", cid };

  const placeId = params.get("query_place_id") ?? params.get("place_id")
    ?? /place_id:([\w-]+)/.exec(params.get("q") ?? "")?.[1]
    ?? /!1s(ChIJ[\w-]+)/.exec(full)?.[1];
  if(placeId) return { kind: "placeId", placeId };

  const at = /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(url.pathname);
  const ll = at ? `@${at[1]},${at[2]},15z` : undefined;
  const named = /\/maps\/(?:place|search)\/([^/@]+)/.exec(url.pathname)?.[1];
  const query = params.get("q") ?? params.get("query") ?? (named && decodeURIComponent(named.replace(/\+/g, " ")));
  if(query?.trim()) return { kind: "search", query: query.trim(), ll };

  throw new SerpApiError("Couldn't find a business in that link. Open the business on Google Maps and copy the address from there.");
}

/* ----------------------------------------------------------------- Places */

const placeResult = z.object({
  title: z.string(),
  address: z.string().nullish(),
  place_id: z.string().nullish(),
  data_id: z.string().regex(/^0x[0-9a-f]+:0x[0-9a-f]+$/i),
  rating: z.number().nullish(),
  reviews: z.number().nullish()
});
type PlaceResult = z.infer<typeof placeResult>;

const placeResponse = z.object({
  place_results: placeResult.optional().catch(undefined),
  local_results: z.array(z.unknown()).optional()
});

export function cidOf(dataId: string) {
  return BigInt(dataId.split(":")[1]!).toString();
}

function toPlace(r: PlaceResult): Place & { rating: number | null, count: number | null } {
  const dataId = r.data_id.toLowerCase();
  return {
    title: r.title,
    address: r.address ?? null,
    placeId: r.place_id ?? null,
    dataId,
    cid: cidOf(dataId),
    rating: r.rating ?? null,
    count: r.reviews ?? null
  };
}

/** Looks a place up by its customer ID: its details plus the current rating and review count. */
export async function placeByCid(cid: string, apiKey: string) {
  const body = placeResponse.parse(await call({ engine: "google_maps", type: "place", data_cid: cid }, apiKey));
  if(!body.place_results) throw new SerpApiError("Google Maps has no business at that link.");
  return toPlace(body.place_results);
}

export async function resolvePlace(ref: PlaceRef, apiKey: string) {
  if(ref.kind === "dataId") return placeByCid(cidOf(ref.dataId), apiKey);
  if(ref.kind === "cid") return placeByCid(ref.cid, apiKey);

  const params = ref.kind === "placeId"
    ? { engine: "google_maps", type: "place", place_id: ref.placeId }
    : { engine: "google_maps", type: "search", q: ref.query, ll: ref.ll };
  const body = placeResponse.parse(await call(params, apiKey));
  if(body.place_results) return toPlace(body.place_results);
  // A search that matched several businesses: take the first one Google lists.
  for(const item of body.local_results ?? []) {
    const parsed = placeResult.safeParse(item);
    if(parsed.success) return toPlace(parsed.data);
  }
  throw new SerpApiError("Google Maps didn't find a business for that link.");
}

/* ---------------------------------------------------------------- Reviews */

const sortParam: Record<SyncSort, string> = { newest: "newestFirst", relevant: "qualityScore", highest: "ratingHigh" };

const review = z.object({
  review_id: z.string(),
  link: z.string().nullish(),
  images: z.array(z.string()).nullish().catch(null),
  rating: z.number(),
  iso_date: z.string().nullish(),
  snippet: z.string().nullish(),
  extracted_snippet: z.object({ original: z.string().nullish() }).nullish(),
  user: z.object({
    name: z.string(),
    link: z.string().nullish(),
    thumbnail: z.string().nullish(),
    contributor_id: z.string().nullish()
  })
});

const reviewsResponse = z.object({
  place_info: z.object({ rating: z.number().nullish(), reviews: z.number().nullish() }).nullish(),
  reviews: z.array(z.unknown()).default([]),
  serpapi_pagination: z.object({ next_page_token: z.string().nullish() }).nullish()
});

export interface FetchedReview {
  reviewId: string,
  authorId: string | null,
  author: string,
  authorUrl: string | null,
  authorPhoto: string | null,
  rating: number,
  /** The review as written (not Google's translation). */
  text: string,
  publishedAt: string | null,
  url: string | null,
  /** Photos the reviewer attached, as Google serves them. */
  images: string[]
}

/** One page of a place's reviews: 10 on the first page, `num` (up to 20) after. */
export async function reviewsPage(dataId: string, sort: SyncSort, apiKey: string, pageToken?: string) {
  const body = reviewsResponse.parse(await call({
    engine: "google_maps_reviews",
    data_id: dataId,
    sort_by: sortParam[sort],
    next_page_token: pageToken,
    // SerpApi refuses `num` on the first page.
    num: pageToken ? "20" : undefined
  }, apiKey));

  const reviews: FetchedReview[] = [];
  for(const item of body.reviews) {
    const parsed = review.safeParse(item);
    if(!parsed.success) continue;
    const r = parsed.data;
    reviews.push({
      reviewId: r.review_id,
      authorId: r.user.contributor_id ?? null,
      author: r.user.name.trim(),
      authorUrl: r.user.link ?? null,
      authorPhoto: r.user.thumbnail ?? null,
      rating: Math.round(r.rating),
      text: (r.extracted_snippet?.original ?? r.snippet ?? "").trim(),
      publishedAt: r.iso_date ?? null,
      url: r.link ?? null,
      images: (r.images ?? []).filter(url => url.startsWith("https://"))
    });
  }
  return {
    reviews,
    next: body.serpapi_pagination?.next_page_token ?? undefined,
    rating: body.place_info?.rating ?? null,
    count: body.place_info?.reviews ?? null
  };
}
