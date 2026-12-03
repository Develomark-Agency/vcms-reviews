import { useEffect, useState } from "react";
import { defineReactWidget } from "vibe-cms/admin/react";
import { Button } from "vibe-cms/admin/ui";

/** Toggle buttons for every tag in use on synced reviews, with how many reviews have each. */
export default defineReactWidget<string[] | undefined>(({ value, onChange, field, cms }) => {
  const [tags, setTags] = useState<Array<{ tag: string, count: number }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    cms.api<Array<{ tag: string, count: number }>>("/actions/google-reviews.tags", { method: "POST", json: {} })
      .then(setTags, (e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load tags"));
  }, [cms]);

  const selected = Array.isArray(value) ? value : [];
  // Tags chosen here that no review has any more still show, so they can be removed.
  const all = [...(tags ?? []), ...selected.filter(t => !tags?.some(x => x.tag === t)).map(tag => ({ tag, count: 0 }))];
  function toggle(tag: string) {
    onChange(selected.includes(tag) ? selected.filter(t => t !== tag) : [...selected, tag]);
  }

  if(error) return <p className="text-sm text-destructive">{error}</p>;
  if(!tags) return <p className="text-sm text-muted-foreground">Loading tags…</p>;
  if(!all.length) return <p className="text-sm text-muted-foreground">No tags yet. Add them on the Google reviews page.</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {all.map(({ tag, count }) => (
        <Button key={tag} type="button" size="sm" disabled={field.readOnly} variant={selected.includes(tag) ? "default" : "outline"} aria-pressed={selected.includes(tag)} onClick={() => toggle(tag)}>
          {tag} <span className="opacity-60">{count}</span>
        </Button>
      ))}
    </div>
  );
});
