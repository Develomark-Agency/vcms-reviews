import { z } from "zod";
import { ORPCError } from "vibe-cms/actions";
import { defineAction, defineServer } from "vibe-cms/server";
import type { GoogleReviewsPlugin, ReviewPage, ReviewSettings } from "./index.ts";
import { checkKey, parseMapsUrl, resolvePlace, SerpApiError } from "./serpapi.ts";
import {
  adminState, countReviews, getSettings, listReviews, listTags, requireKey, resync, saveApiKey,
  saveSettings, saveSummary, syncReviews, updateReview, type StoreContext
} from "./store.ts";

/** SerpApi problems (no key, a link that isn't a business) are the caller's to fix, not server faults. */
async function refusal<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if(error instanceof SerpApiError) throw new ORPCError("UNPROCESSABLE_CONTENT", { message: error.message });
    throw error;
  }
}

/**
 * Everything is an action rather than a route, so the CMS checks the plugin's own permissions (declared
 * in `./index.ts`, given out on the Roles page) before the handler runs. The editor page calls them over
 * REST. Activity logging records which action ran, not its input, so the API key never reaches the log.
 */
export default defineServer<typeof GoogleReviewsPlugin>(({ bindings, env, can }) => {
  const ctx: StoreContext = { db: bindings.db, envKey: (env as { SERPAPI_API_KEY?: string }).SERPAPI_API_KEY };
  const viewReviews = { permission: "reviews", level: "view" };
  const curate = { permission: "reviews", level: "curate" };
  const editSetup = { permission: "setup", level: "edit" };

  return {
    actions: {
      state: defineAction({
        summary: "Google reviews page state",
        description: "The business, sync options, cached rating, last sync and tags. Never includes the API key; how it begins and ends only with Setup: View.",
        readOnly: true,
        permit: viewReviews,
        handler: async ({ engine }) => {
          const state = await adminState(ctx);
          if(!can(engine.scope.session, "setup", "view")) state.apiKey.hint = null;
          return state;
        }
      }),

      reviews: defineAction({
        summary: "List synced Google reviews",
        description: "Synced Google reviews with their tags, newest first, a page at a time. Hidden reviews are included and marked.",
        readOnly: true,
        permit: viewReviews,
        input: z.object({
          tag: z.string().optional().describe("Only reviews with this tag"),
          untagged: z.boolean().optional().describe("Only reviews with no tags"),
          hidden: z.boolean().optional().describe("Only hidden reviews (true) or only visible ones (false)"),
          q: z.string().max(100).optional().describe("Words in the author or the text"),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(100).default(25)
        }),
        handler: async ({ input }): Promise<ReviewPage> => {
          const query = { includeHidden: true, withText: false, tags: input.tag ? [input.tag] : undefined, untagged: input.untagged, hidden: input.hidden, search: input.q };
          const [reviews, total] = await Promise.all([listReviews(ctx.db, { ...query, offset: input.offset, limit: input.limit }), countReviews(ctx.db, query)]);
          return { reviews, total };
        }
      }),

      // For the tag picker on Reviews sections, which people editing any page use.
      tags: defineAction({
        summary: "Google review tags",
        description: "The tags in use on synced Google reviews, with how many reviews have each.",
        readOnly: true,
        handler: () => listTags(ctx.db)
      }),

      configure: defineAction({
        summary: "Set up Google reviews",
        description: "Sets the business's Google Maps link (any link form), the sync options and how long the overall rating is cached.",
        permit: editSetup,
        input: z.object({
          mapsUrl: z.string().trim().max(2000).nullable().optional(),
          sync: z.object({
            minRating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
            sort: z.enum(["newest", "relevant", "highest"]),
            limit: z.number().int().min(1).max(1000).nullable(),
            requireText: z.boolean()
          }).optional(),
          cacheHours: z.number().min(0.25).max(24 * 30).optional()
        }),
        handler: ({ input }) => refusal(async () => {
          const current = await getSettings(ctx.db);
          const next: ReviewSettings = {
            ...current,
            ...(input.sync && { sync: input.sync }),
            ...(input.cacheHours !== undefined && { cacheHours: input.cacheHours })
          };
          const url = input.mapsUrl === undefined ? current.mapsUrl : input.mapsUrl || null;
          if(url !== current.mapsUrl || (url && !current.place)) {
            next.mapsUrl = url;
            next.place = null;
            if(url) {
              const { rating, count, ...place } = await resolvePlace(await parseMapsUrl(url), await requireKey(ctx));
              next.place = place;
              if(place.dataId !== current.place?.dataId && rating !== null && count !== null) await saveSummary(ctx.db, rating, count);
            }
          }
          await saveSettings(ctx.db, next);
          return next;
        })
      }),

      // Write-only: the key is checked with SerpApi and stored, and never returned.
      setApiKey: defineAction({
        summary: "Set the SerpApi key",
        description: "Saves (or with null, removes) the SerpApi API key used to read Google reviews.",
        permit: editSetup,
        input: z.object({ apiKey: z.string().trim().max(200).nullable() }),
        handler: ({ input }) => refusal(async () => {
          if(input.apiKey) await checkKey(input.apiKey);
          await saveApiKey(ctx.db, input.apiKey || null);
          return { ok: true };
        })
      }),

      sync: defineAction({
        summary: "Sync Google reviews",
        description: "A full sync: imports the business's Google reviews that match the sync options, in their order and up to their limit. Adds new reviews and refreshes known ones; never removes any. Uses a SerpApi search credit per page.",
        idempotent: true,
        permit: curate,
        handler: () => refusal(() => syncReviews(ctx))
      }),

      resync: defineAction({
        summary: "Check for new Google reviews",
        description: "What the site does on its own every re-sync period: reads Google reviews newest first until a page has nothing new, adding new ones that match the stars and text options, and refreshes the overall rating and review count. Usually one SerpApi search credit.",
        idempotent: true,
        permit: curate,
        handler: () => refusal(() => resync(ctx))
      }),

      updateReview: defineAction({
        summary: "Tag or hide a Google review",
        description: "Replaces a synced review's tags, or hides it from (or shows it on) the site.",
        idempotent: true,
        permit: curate,
        input: z.object({
          id: z.string(),
          tags: z.array(z.string().max(60)).max(30).optional(),
          hidden: z.boolean().optional()
        }),
        handler: async ({ input }) => {
          if(!await updateReview(ctx.db, input.id, input)) throw new ORPCError("NOT_FOUND", { message: "No such review" });
          return { ok: true };
        }
      })
    }
  };
});
