# vcms-reviews

Google reviews for [Vibe CMS](https://github.com/Develomark-Agency/vibe-cms) sites.

Editors paste the business's Google Maps link and a [SerpApi](https://serpapi.com) key on the editor's **Google reviews** page, choose which reviews to bring in, and press **Sync**. Reviews are kept in the site's D1 database: a sync adds new ones and refreshes ones it sees again, and never removes any. Editors tag reviews and can hide one, so a section can show only reviews on a topic. The site re-syncs on its own (new reviews, the overall rating and the review count) every few hours, set on the same page.

## Install

```sh
bun add github:Develomark-Agency/vcms-reviews#v0.1.0
```

Leave off `#v0.1.0` to track `main`. The package is TypeScript source with no build step: the site's Vite build compiles it like the site's own code.

Needs `vibe-cms` 0.7.1 or later, `react` 19 and `zod` 4, which a Vibe CMS site already has.

## Set up

**1. Add the plugin** in `vibe-cms.config.ts`:

```ts
import { defineConfig } from "vibe-cms";
import { GoogleReviewsPlugin } from "vcms-reviews";

export default defineConfig({
  plugins: [GoogleReviewsPlugin()],
  // …
});
```

**2. Give it a D1 database** in `createHandler`'s bindings, under `"google-reviews"`. The site's own database is fine: the plugin keeps to its own tables (`google_reviews`, `google_review_tags`, `google_reviews_state`) and creates them on first use.

```ts
export const vibe = createHandler(config, {
  bindings: (env: Cloudflare.Env) => ({
    db: env.DB,
    storage: env.MEDIA,
    "google-reviews": { db: env.DB }
  })
});
```

**3. Optional: a SerpApi key as a secret.** Editors can paste the key on the Google reviews page. Without one there, the plugin uses the Worker's `SERPAPI_API_KEY`.

That's it: the editor now has a **Google reviews** page in its nav.

## Show reviews on the site

Read them in server code (Astro frontmatter, a Worker route) from `vcms-reviews/server`:

```ts
import { env } from "cloudflare:workers";
import { listReviews, ratingSummary } from "vcms-reviews/server";

// Visible reviews with text, newest first.
const reviews = await listReviews(env.DB, { tags: ["roofing"], minRating: 4, limit: 12 });

// The overall Google rating and review count, or null before the first sync.
const rating = await ratingSummary({ db: env.DB, envKey: env.SERPAPI_API_KEY });
```

`ratingSummary` also drives the automatic re-sync: when the cache is older than the re-sync time, it returns the cached numbers and re-syncs after the response. Call it on pages people visit (a layout is a good place).

`listReviews` options:

| Option | |
|---|---|
| `tags` | Only reviews with these tags. Empty or left out: every review |
| `match` | `"any"` (default) or `"all"` of `tags` |
| `minRating` | Fewest stars |
| `withText` | Leave out star-only reviews. Default `true` |
| `sort` | `"newest"` (default) or `"rating"` |
| `limit`, `offset` | Paging. `limit` defaults to 50, at most 200 |

`countReviews(db, query)` counts the same, and `listTags(db)` lists the tags in use.

Review photos are Google image URLs; size them with `reviewImage(url, size, square?)` from `vcms-reviews`.

## Let editors pick tags in a block

`ReviewTags` is a field widget that shows the tags in use as toggle buttons:

```ts
import v from "vibe-cms/schema";
import { ReviewTags } from "vcms-reviews";

tags: v.array(v.text(), {
  label: "Only reviews tagged",
  description: "Leave empty to show every review",
  widget: ReviewTags()
})
```

## Permissions

The plugin has two permissions, given role by role on the **Roles** page under Google reviews (owners have both):

| Permission | Levels |
|---|---|
| Reviews | **View** the synced reviews and rating, or also **Sync, tag & hide** them |
| Setup | **View** which business and key are used, or also **Edit** them and the sync settings |

The API key never leaves the server; people with Setup: View see only its first and last four characters.

## Actions

Everything the editor page does is a plugin action, so the CLI and agents can do it too (`vibe-cms actions --site <url>`): `google-reviews.state`, `.reviews`, `.tags`, `.configure`, `.setApiKey`, `.sync`, `.resync`, `.updateReview`.

## Releasing

Bump `version` in `package.json`, commit, then tag and push:

```sh
git tag v<version> && git push --tags
```

Sites move to it by changing the `#v…` in their `package.json` and running `bun install`.
