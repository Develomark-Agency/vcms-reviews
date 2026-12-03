import { defineWidget } from "vibe-cms";

/** Picks review tags for a field, from the tags editors have put on synced Google reviews. */
export const ReviewTags = defineWidget<string[]>({
  id: "vcms-reviews:tags",
  admin: () => import("./tags.admin.tsx")
});
