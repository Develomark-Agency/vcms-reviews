import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { defineAdmin } from "vibe-cms/admin";
import {
  Button, buttonVariants, cn, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, Label,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Spinner, Switch
} from "vibe-cms/admin/ui";
import { normalizeTag, PERMISSIONS, reviewImage, type AdminState, type Review, type ReviewPage, type SyncOptions, type SyncResult } from "./index.ts";

type Cms = Parameters<Parameters<typeof defineAdmin>[0]>[0]["cms"];

const PAGE_SIZE = 25;

/** What the signed-in person may change. Only for showing and hiding: the actions check on the server. */
function canCurate(cms: Cms) {
  return cms.can(PERMISSIONS.reviews, "curate");
}
function canEditSetup(cms: Cms) {
  return cms.can(PERMISSIONS.setup, "edit");
}

/** Runs one of the plugin's actions: the CMS checks the signed-in person's roles first. */
function act<T>(cms: Cms, name: string, input: unknown = {}) {
  return cms.api<T>(`/actions/google-reviews.${name}`, { method: "POST", json: input });
}

function message(e: unknown) {
  return e instanceof Error ? e.message : "Something went wrong";
}
function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function day(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
}
function hoursLabel(hours: number) {
  if(hours < 1) return `Every ${Math.round(hours * 60)} min`;
  if(hours >= 24 && hours % 24 === 0) return hours === 24 ? "Daily" : `Every ${hours / 24} days`;
  return `Every ${hours} h`;
}

/* ------------------------------------------------------------- Primitives */

function Stars({ value, className }: { value: number, className?: string }) {
  return (
    <span className={cn("tracking-wider text-amber-500", className)} aria-label={`${value} stars`}>
      {"★".repeat(value)}<span className="opacity-25">{"★".repeat(5 - value)}</span>
    </span>
  );
}

type ChipTone = "plain" | "ok" | "warn" | "on";
const chipTones: Record<ChipTone, string> = {
  plain: "bg-muted text-foreground",
  ok: "bg-emerald-500/15 text-foreground",
  warn: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
  on: "bg-primary text-primary-foreground"
};

function Chip({ tone = "plain", onClick, children, label }: { tone?: ChipTone, onClick?: () => void, children: ReactNode, label?: string }) {
  const className = cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs", chipTones[tone]);
  const dot = tone === "ok" && <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />;
  return onClick
    ? <button type="button" className={cn(className, "hover:brightness-95")} aria-pressed={tone === "on"} aria-label={label} onClick={onClick}>{dot}{children}</button>
    : <span className={className}>{dot}{children}</span>;
}

/** Label/value pairs, as in the sidebar's summaries. */
function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}

function Panel({ title, action, children }: { title: string, action?: ReactNode, children: ReactNode }) {
  return (
    <section className="grid gap-2.5 p-4">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

interface PanelProps {
  cms: Cms,
  state: AdminState,
  reload: () => Promise<void>
}

/** Runs a change, reloads the page state, and toasts the outcome. */
function useRunner({ cms, reload }: Pick<PanelProps, "cms" | "reload">) {
  const [busy, setBusy] = useState<string | null>(null);
  async function run(kind: string, task: () => Promise<unknown>, done?: string | ((result: unknown) => string)) {
    setBusy(kind);
    try {
      const result = await task();
      await reload();
      if(done) cms.toast(typeof done === "string" ? done : done(result), { type: "success" });
      return true;
    } catch (error) {
      cms.toast(message(error), { type: "error" });
      return false;
    } finally {
      setBusy(null);
    }
  }
  return { busy, run };
}

/* -------------------------------------------------------------- Business */

function SourceDialog({ cms, state, reload, open, onOpenChange }: PanelProps & { open: boolean, onOpenChange: (open: boolean) => void }) {
  const [url, setUrl] = useState(state.settings.mapsUrl ?? "");
  const [key, setKey] = useState("");
  const { busy, run } = useRunner({ cms, reload });
  const { source, hint } = state.apiKey;

  function saveUrl(e: FormEvent) {
    e.preventDefault();
    void run("url", () => act(cms, "configure", { mapsUrl: url.trim() || null }), url.trim() ? "Business found" : "Link removed");
  }
  async function saveKey(apiKey: string | null) {
    if(await run("key", () => act(cms, "setApiKey", { apiKey }), apiKey ? "Key saved" : "Key removed")) setKey("");
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Business</DialogTitle></DialogHeader>
        <form onSubmit={saveUrl} className="grid gap-2">
          <Label htmlFor="gr-url">Google Maps link</Label>
          <div className="flex gap-2">
            <Input id="gr-url" className="flex-1" type="url" placeholder="https://maps.app.goo.gl/…" value={url} onChange={e => setUrl(e.target.value)} />
            <Button type="submit" disabled={busy !== null || url.trim() === (state.settings.mapsUrl ?? "")}>{busy === "url" ? <Spinner /> : "Save"}</Button>
          </div>
        </form>
        <form onSubmit={e => { e.preventDefault(); void saveKey(key.trim()); }} className="grid gap-2">
          <Label htmlFor="gr-key">SerpApi key</Label>
          <p className="text-xs text-muted-foreground">
            {source === "env" && <>Found <code>SERPAPI_API_KEY</code>: <code>{hint}</code></>}
            {source === "panel" && <>Saved: <code>{hint}</code></>}
            {!source && "No key."}
          </p>
          <div className="flex gap-2">
            <Input id="gr-key" className="flex-1" type="password" autoComplete="off" spellCheck={false} placeholder={source ? "Replace key" : "Paste key"} value={key} onChange={e => setKey(e.target.value)} />
            <Button type="submit" disabled={busy !== null || !key.trim()}>{busy === "key" ? <Spinner /> : "Save"}</Button>
            {source === "panel" && <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void saveKey(null)}>Remove</Button>}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function BusinessPanel(props: PanelProps) {
  const { cms, state } = props;
  const [open, setOpen] = useState(false);
  const { place } = state.settings;
  const { source, hint } = state.apiKey;
  return (
    <Panel title="Business" action={canEditSetup(cms) && <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Edit</Button>}>
      {place
        ? <div>
          <a className="font-semibold hover:underline" href={`https://www.google.com/maps?cid=${place.cid}`} target="_blank" rel="noreferrer">{place.title}</a>
          {place.address && <div className="text-xs text-muted-foreground">{place.address}</div>}
        </div>
        : <p className="text-sm text-muted-foreground">{state.settings.mapsUrl ? "Link not matched to a business." : "No business yet."}</p>}
      <div className="flex flex-wrap gap-1.5">
        {place && source ? <Chip tone="ok">Connected{hint && ` · SerpApi ${hint}`}</Chip> : !source && <Chip tone="warn">No SerpApi key</Chip>}
      </div>
      {open && <SourceDialog {...props} open={open} onOpenChange={setOpen} />}
    </Panel>
  );
}

/* ---------------------------------------------------------------- Rating */

function RatingPanel({ state }: PanelProps) {
  const { summary } = state;
  return (
    <Panel title="Overall rating">
      {summary
        ? <div className="flex items-center gap-3">
          <span className="text-4xl font-semibold leading-none tabular-nums">{summary.rating}</span>
          <div className="leading-tight">
            <Stars value={Math.round(summary.rating)} className="text-sm" />
            <div className="text-xs text-muted-foreground">{summary.count} reviews</div>
          </div>
        </div>
        : <p className="text-sm text-muted-foreground">Not fetched yet; the site uses Site settings.</p>}
      {summary && <Facts rows={[["Updated", when(summary.fetchedAt)]]} />}
    </Panel>
  );
}

/* ------------------------------------------------------------------ Sync */

const ratingLabels: Record<SyncOptions["minRating"], string> = { 1: "Any rating", 2: "2+ stars", 3: "3+ stars", 4: "4–5 stars", 5: "5 stars only" };
const sortLabels: Record<SyncOptions["sort"], string> = { newest: "Most recent", relevant: "Most relevant", highest: "Highest rated" };

function SettingsDialog({ cms, state, reload, open, onOpenChange }: PanelProps & { open: boolean, onOpenChange: (open: boolean) => void }) {
  const [opts, setOpts] = useState(state.settings.sync);
  const [limit, setLimit] = useState(state.settings.sync.limit?.toString() ?? "");
  const [hours, setHours] = useState(String(state.settings.cacheHours));
  const { busy, run } = useRunner({ cms, reload });
  const parsedHours = Number(hours);

  async function save(e: FormEvent) {
    e.preventDefault();
    const sync: SyncOptions = { ...opts, limit: limit.trim() ? Math.max(1, Math.trunc(Number(limit))) || null : null };
    if(await run("save", () => act(cms, "configure", { sync, cacheHours: parsedHours }), "Saved")) onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Sync settings</DialogTitle></DialogHeader>
        <form id="gr-settings" onSubmit={save} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label>Stars</Label>
              <Select items={ratingLabels} value={String(opts.minRating)} onValueChange={v => setOpts(o => ({ ...o, minRating: Number(v) as SyncOptions["minRating"] }))}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{([5, 4, 3, 2, 1] as const).map(n => <SelectItem key={n} value={String(n)}>{ratingLabels[n]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label>Order</Label>
              <Select items={sortLabels} value={opts.sort} onValueChange={v => setOpts(o => ({ ...o, sort: v as SyncOptions["sort"] }))}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{(Object.keys(sortLabels) as Array<SyncOptions["sort"]>).map(s => <SelectItem key={s} value={s}>{sortLabels[s]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="gr-limit">Up to</Label>
              <Input id="gr-limit" type="number" min={1} max={1000} placeholder="All" value={limit} onChange={e => setLimit(e.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="gr-hours">Re-sync every (hours)</Label>
              <Input id="gr-hours" type="number" min={0.25} step={0.25} value={hours} onChange={e => setHours(e.target.value)} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={opts.requireText} onCheckedChange={v => setOpts(o => ({ ...o, requireText: v }))} />
            Skip reviews without text
          </label>
        </form>
        <DialogFooter>
          <Button type="submit" form="gr-settings" disabled={busy !== null || !(parsedHours >= 0.25)}>{busy ? <Spinner /> : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SyncPanel({ onSynced, ...props }: PanelProps & { onSynced: () => void }) {
  const { cms, state, reload } = props;
  const [open, setOpen] = useState(false);
  const { busy, run } = useRunner({ cms, reload });
  const { sync } = state.settings;
  const last = state.lastSync;
  const ready = Boolean(state.settings.place && state.apiKey.source);

  async function runSync() {
    const ok = await run("sync", () => act<SyncResult>(cms, "sync"), result => {
      const r = result as SyncResult;
      return `Synced: ${r.added} new, ${r.updated} updated`;
    });
    if(ok) onSynced();
  }

  return (
    <Panel title="Sync">
      <Facts rows={[
        ["Re-sync", hoursLabel(state.settings.cacheHours)],
        ["Filter", `${ratingLabels[sync.minRating]}, ${sortLabels[sync.sort].toLowerCase()}, ${sync.limit ? `up to ${sync.limit}` : "all"}`],
        ["Text", sync.requireText ? "Skip empty reviews" : "Include star-only reviews"],
        ["Last", last ? `${when(last.at)}${last.mode === "new" ? " (automatic)" : ""}` : "Never"]
      ]} />
      {last && (
        <div className="flex flex-wrap gap-1.5">
          <Chip tone="ok">{last.added} new</Chip>
          <Chip>{last.updated} updated</Chip>
          {last.skipped > 0 && <Chip>{last.skipped} skipped</Chip>}
        </div>
      )}
      {!ready && <p className="text-xs text-muted-foreground">Needs a business and a key.</p>}
      <div className="flex flex-wrap gap-2">
        {canCurate(cms) && <Button size="sm" disabled={!ready || busy !== null} onClick={() => void runSync()}>{busy ? <><Spinner /> Syncing…</> : "Sync now"}</Button>}
        {canEditSetup(cms) && <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>Settings</Button>}
      </div>
      {open && <SettingsDialog {...props} open={open} onOpenChange={setOpen} />}
    </Panel>
  );
}

/* ------------------------------------------------------------------ Feed */

function Avatar({ review }: { review: Review }) {
  return review.authorPhoto
    ? <img src={review.authorPhoto} alt="" className="size-8 shrink-0 rounded-full bg-muted" referrerPolicy="no-referrer" />
    : <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-sm font-semibold" aria-hidden="true">{review.author.charAt(0)}</span>;
}

function TagRow({ tags, canEdit, onChange }: { tags: string[], canEdit: boolean, onChange: (tags: string[]) => void }) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  function commit() {
    const tag = normalizeTag(draft);
    if(tag && !tags.includes(tag)) onChange([...tags, tag].sort());
    setDraft("");
    setAdding(false);
  }
  if(!canEdit && !tags.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {tags.map(t => (
        <Chip key={t}>
          {t}
          {canEdit && <button type="button" className="-mr-1 opacity-50 hover:opacity-100" aria-label={`Remove ${t}`} onClick={() => onChange(tags.filter(x => x !== t))}>×</button>}
        </Chip>
      ))}
      {canEdit && (adding
        ? <form onSubmit={e => { e.preventDefault(); commit(); }}>
          <Input
            autoFocus
            className="h-6 w-32 rounded-full px-2.5 text-xs"
            list="gr-known-tags"
            placeholder="Tag, then Enter"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={e => {
              if(e.key === "Escape") {
                setDraft("");
                setAdding(false);
              }
            }}
          />
        </form>
        : <Chip onClick={() => setAdding(true)}>+ tag</Chip>)}
    </div>
  );
}

function ReviewCard({ review, canEdit, onSave }: { review: Review, canEdit: boolean, onSave: (change: { tags?: string[], hidden?: boolean }) => void }) {
  const [open, setOpen] = useState(false);
  const long = review.text.length > 320;
  return (
    <article className={cn("grid gap-2.5 rounded-xl border bg-card p-4", review.hidden && "opacity-60")}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <Avatar review={review} />
        <span className="font-semibold">{review.author}</span>
        <Stars value={review.rating} className="text-sm" />
        <span className="text-xs text-muted-foreground">{day(review.publishedAt)}</span>
        {review.hidden && <Chip tone="warn">Hidden</Chip>}
        <span className="ml-auto flex gap-1">
          {review.url && <a className={buttonVariants({ size: "sm", variant: "ghost" })} href={review.url} target="_blank" rel="noreferrer">Google ↗</a>}
          {canEdit && <Button size="sm" variant="outline" onClick={() => onSave({ hidden: !review.hidden })}>{review.hidden ? "Show" : "Hide"}</Button>}
        </span>
      </div>
      {review.text
        ? <p className="whitespace-pre-line text-sm">
          {long && !open ? `${review.text.slice(0, 300).trimEnd()}… ` : review.text}
          {long && <button type="button" className="text-muted-foreground underline" onClick={() => setOpen(o => !o)}>{open ? " Less" : "More"}</button>}
        </p>
        : <p className="text-sm italic text-muted-foreground">No text; not shown on the site.</p>}
      {review.images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {review.images.map((url, i) => (
            <a key={url} href={reviewImage(url, 1600)} target="_blank" rel="noreferrer" aria-label={`Photo ${i + 1} of ${review.images.length}`}>
              <img src={reviewImage(url, 112, true)} alt="" className="size-14 rounded-md bg-muted object-cover hover:opacity-80" referrerPolicy="no-referrer" loading="lazy" />
            </a>
          ))}
        </div>
      )}
      <TagRow tags={review.tags} canEdit={canEdit} onChange={tags => onSave({ tags })} />
    </article>
  );
}

type Filter = { tag?: string, untagged?: boolean, hidden?: boolean };

function Feed({ cms, state, version, onChanged }: { cms: Cms, state: AdminState, version: number, onChanged: () => void }) {
  const [page, setPage] = useState<ReviewPage | null>(null);
  const [filter, setFilter] = useState<Filter>({});
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search.trim());
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    setError(null);
    try {
      setPage(await act<ReviewPage>(cms, "reviews", { ...filter, q: query || undefined, offset, limit: PAGE_SIZE }));
    } catch (e) {
      setError(message(e));
    }
  }, [cms, filter, query, offset]);
  useEffect(() => { void load(); }, [load, version]);

  async function save(review: Review, change: { tags?: string[], hidden?: boolean }) {
    const before = page;
    setPage(p => p && { ...p, reviews: p.reviews.map(r => r.id === review.id ? { ...r, ...change } : r) });
    try {
      await act(cms, "updateReview", { id: review.id, ...change });
      onChanged();
    } catch (e) {
      setPage(before);
      cms.toast(message(e), { type: "error" });
    }
  }

  function chip(key: string, label: string, next: Filter) {
    const active = JSON.stringify(filter) === JSON.stringify(next);
    return <Chip key={key} tone={active ? "on" : "plain"} onClick={() => { setFilter(next); setOffset(0); }}>{label}</Chip>;
  }
  const last = page ? Math.min(offset + PAGE_SIZE, page.total) : 0;

  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {chip("all", `All ${state.total}`, {})}
        {chip("visible", `Visible ${state.total - state.hidden}`, { hidden: false })}
        {state.hidden > 0 && chip("hidden", `Hidden ${state.hidden}`, { hidden: true })}
        {state.tags.map(t => chip(`tag:${t.tag}`, `${t.tag} ${t.count}`, { tag: t.tag }))}
        {state.tags.length > 0 && chip("untagged", `Untagged ${state.untagged}`, { untagged: true })}
        <Input className="ml-auto h-8 w-full sm:max-w-56" placeholder="Search reviews" value={search} onChange={e => setSearch(e.target.value)} aria-label="Search reviews" />
      </div>
      <datalist id="gr-known-tags">{state.tags.map(t => <option key={t.tag} value={t.tag} />)}</datalist>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!page && !error && <Spinner />}
      {page?.total === 0 && <div className="rounded-xl border bg-card py-10 text-center text-sm text-muted-foreground">{state.total ? "No matches." : "No reviews yet."}</div>}
      {page?.reviews.map(r => <ReviewCard key={r.id} review={r} canEdit={canCurate(cms)} onSave={change => void save(r, change)} />)}
      {page && page.total > PAGE_SIZE && (
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-sm text-muted-foreground tabular-nums">{offset + 1}–{last} of {page.total}</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}>Previous</Button>
            <Button size="sm" variant="outline" disabled={last >= page.total} onClick={() => setOffset(o => o + PAGE_SIZE)}>Next</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------- Page */

function GoogleReviewsPage({ cms }: { cms: Cms }) {
  const [state, setState] = useState<AdminState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const reload = useCallback(async () => {
    try {
      setState(await act<AdminState>(cms, "state"));
    } catch (e) {
      setError(message(e));
    }
  }, [cms]);
  useEffect(() => { void reload(); }, [reload]);

  const props = state && { cms, state, reload };
  return (
    <div className="mx-auto max-w-6xl space-y-5 p-6">
      <h1 className="text-2xl font-semibold">Google reviews</h1>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!state && !error && <Spinner />}
      {props && (
        <div className="grid items-start gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
          <aside className="divide-y rounded-xl border bg-card lg:sticky lg:top-4">
            <BusinessPanel {...props} />
            <RatingPanel {...props} />
            <SyncPanel {...props} onSynced={() => setVersion(v => v + 1)} />
          </aside>
          <Feed cms={cms} state={props.state} version={version} onChanged={() => void reload()} />
        </div>
      )}
    </div>
  );
}

export default defineAdmin(() => ({
  // Hidden from people without Reviews: View. The actions check the same permissions on the server.
  pages: { "/": { title: "Google reviews", component: GoogleReviewsPage, permit: { permission: "reviews" } } },
  slots: { nav: [{ label: "Google reviews", to: "/", icon: "star", permit: { permission: "reviews" } }] }
}));
