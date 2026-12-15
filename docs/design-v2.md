# Inbox v2 and the `inbox-feed` v2 contract

Status: built as 0.2.0, 2026-11-04 (deviations at the end). Turns decisions 1-8 and 15 of cc-cockpit's
`docs/feedback/20261104-real-work.md` into a design. The app features it builds on (slots, overlay types and
buttons, the html settings page, the component stylesheet) are in cc-cockpit's `docs/design-next.md`. Where a
decision left a detail open, the simplest choice is written in and repeated under Open questions. `docs/design.md`
(v1, 0.1.0) stays as the record of what v1 does; everything it says about ranking, levels, weights, boosts and the
calendar service is replaced here.

## What changes and why

v1 stacked two triages: each source ranked and cut its own items (Jev levels, noise dropped, top N), then Inbox
re-ranked them with weights and boosts. The result was hard to predict and sometimes missing the item that mattered.
v2 splits the roles:

- **A source is a data provider only** (1): every item in its stated scope, facts only. No level, no dropping, no
  grouping, no cap for Inbox's sake.
- **Inbox orders by the person's rules** (2, 8): an ordered list, first match wins, each rule puts the item in a named
  group; newest first within a group. Deterministic: the same items and rules give the same list.
- **Jev is one kind of rule condition** (3), its answer cached per item, so a lower-priority source can still win a
  top place (the manager's mail) without the order moving around.
- **Inbox knows no source** (4): it draws one standard row from the contract and routes a clicked action back to the
  source (`act(id, action)`); the source opens its own overlay, marks read, and so on.
- **Non-row content goes into slots** (5): the agenda is the Calendar plugin's own page in an `agenda` slot the Inbox
  panel places.
- **Inbox hides nothing for good** (15): unplaced items sit in a collapsed Rest group, read items in the Read view
  (0.7.0; Done items in a Done view before), and search covers everything.

## Roles (15)

- **Inbox**: "what needs me now", across sources, by the person's rules. Needs at least one source; has no account,
  no network, no Jev of its own (it uses the `jev` service when a rule asks).
- **Source plugin**: "everything from here" in its own structure (Jira by project and status, Chat by space, Gmail by
  label, Calendar by week). It may run its own Jev triage for its own panel and works without Inbox. For Inbox it is
  only a provider of `inbox-feed` v2.
- **Same item, same actions everywhere**: the actions come from the source (in the item), whether the person clicks
  them in the Inbox row, in the source's panel, or in the item's overlay toolbar.
- **Scope is stated**: each source says what it feeds (`describe().scope`: "unread + read of the last 14 days",
  "my open issues + mentions of the last 14 days") in its panel and settings, and Inbox shows it per source.

## Architecture

```
 bronos.chat ──┐  provide inbox-feed 2: describe, snapshot, act + events item / gone / sync
 bronos.gmail ─┤ ── ctx.services.useAll('inbox-feed') ──► bronos.inbox panel
 bronos.jira ──┘                                           rules → groups, Read view, snooze, search
                                                           │  places slot 'agenda' (top/bottom)
 bronos.calendar ── contributes.slots agenda ──────────────┘  (the app draws Calendar's page there)
 bronos.jev ── provides jev 1 ── services.use('jev') ─────► Inbox (Jev rule conditions only)
```

Manifest of Inbox 0.2.0: `services: { uses: { "inbox-feed": 2, "jev": 1 }, collects: ["inbox-feed"] }`; one panel
`main` with `"slots": ["agenda"]`; `contributes.settings.page` (scope app) for the rules editor; CLI `ccc inbox`. The
`calendar` service is no longer used. Needs the app release with slots, overlay types and settings pages (0.10.x).

## The feed contract (`inbox-feed`, v2)

### Methods (async, plain data)

- `describe()` → `{ label, badge, color, kind, scope }`: `label` 1-24 characters ("Mail"), `badge` 1-6 ("MAIL"),
  `color` one of `green red blue amber violet grey`, `kind` one of `chat mail issues other` (a fact for the default
  rules only, see Rules), `scope` 1-120 characters of plain text, built from the source's settings.
- `features()` → `string[]`: optional methods and events, so additions need no major bump. Defined: `'content'`
  (the optional `content(id)`, below).
- `snapshot()` → `Sync` (below): the source's full current list, from its cache, never an API call. Inbox calls it when
  it activates and whenever a provider joins (`ServiceSet.onChange`).
- `act(id, action, opts?)` → `{ ok: true } | { ok: false, message }`: run one of the item's current actions. The source checks
  that `id` is one of its items and `action` is in that item's `actions` (the caller is another plugin). It reflects
  the result with an `item` or `gone` event; Inbox does not change the item itself. `message` at most 300 characters.
  `opts` (Inbox 0.2.7+, `open` only): `{ closeOnAction: boolean }`, the person's "Close the item after Mark read"
  ("… or Done" before 0.7.0). The source keeps it in the overlay's type data (`inbox-item { source, id, closeOnAction }`), where its own
  toolbar buttons read it, since they run in its host, not Inbox's: Mark read (and a source's Done) return `{ close: true }` unless
  it is `false`; Mark unread never closes. Untrusted like the rest: only `false` turns closing off, and a missing
  `opts` (an older Inbox, or an open from the source's own panel) means on, the default. A source that ignores it keeps
  its own behaviour; no version bump (an optional argument).

### Events (`ctx.services.emit('inbox-feed', event, data)`)

| Event | Data | Meaning |
|---|---|---|
| `item` | `FeedItem` | new or changed (any field); the whole item, never a patch. Rules re-run for it. |
| `gone` | `{ ids: string[] }` (1-500) | no longer the person's business: archived, closed, resolved, out of scope, deleted |
| `sync` | `Sync` | the full current list: at start, after a reconnect or sign-in, after a recovered error, whenever the source is unsure it told everything |

```ts
interface Sync {
  items: FeedItem[]                         // the whole scope, at most 1000
  state: 'ok' | 'signedOut' | 'error'       // non-ok: `items` is the last known list, Inbox marks the source stale
  message?: string                          // ≤ 300, shown on the source's line when state is not ok
  asOf: number                              // ms of the data
}
```

A source emits `item` and `gone` by diffing each poll's result against what it last told (any field change is an
`item`; a missing id is `gone`), plus right after a local action (a mark read in its panel or through `act`).

### Optional feature `content` (`content(id)`)

A source may let other plugins read an item's full text and pictures (Inbox never calls it; an annotator
does, see "The annotate contract"). Declared in `features()` as `'content'`, so no version bump.

```ts
content(id) → Promise<FeedContent | null>   // null: "not now" (not my item, signed out, busy, backing off, failed)
interface FeedContent {
  rev: string                                                          // the item's rev exactly as last told
  parts: { from?: string; time?: number; text: string; self?: true }[] // oldest first
  images?: { mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; bytes: Uint8Array; name?: string }[]
}
```

- **Share setting**: "Let other plugins read full items" (`shareFullItems`, on by default) in each source. Off:
  `'content'` is left out of `features()` and `content` answers null; a change of the value forces a `sync`, and a
  caller reads `features()` again on each `sync` (a stale read costs one null). Plugins of a window share one host
  process, so this is the person's choice, not a boundary.
- **Null and empty**: null means "not now" and the caller asks again later. An item with nothing to read (no
  description and no comments, only deleted messages, an empty mail) answers `{ rev, parts: [] }` (pictures may still
  come), and the caller uses the title and preview at once.
- **Rev**: only for the rev the source last told. Messages after the rev's message are left out, except the person's
  own later replies, which stay (Chat: the rev's message must be among those fetched). A thread longer than the
  fetched page reads its opening message too, so the first part is the real opening. A source that cannot produce
  content for that rev answers null, and the next poll's `item` brings the new rev.
- **Text**: each part's `text` at most 10,000 characters (a source may cut lower: Jira's comments 4,000, Chat's
  messages 2,500), `from` ≤ 120 (a display name, else the address); the oldest parts dropped whole until the total is
  ≤ 50,000 characters, except the first (the opening message, the description). `self: true` marks the signed-in
  account's own messages.
- **Pictures**: those of the newest kept message not written by the person (Gmail: the newest message up to the rev
  not from the account; Chat: the rev's message; Jira: the newest attachments); the person's own later replies stay
  in the text only. ≤ 4, each ≤ 716,800 bytes (700 KiB, the sources' existing cap); `bytes` a copy (`new
  Uint8Array(buf)`: `structuredClone` of a pooled `Buffer` view copies the whole pool). Both ends checked, by the
  source and again by the caller: the magic bytes against `mime`, and the end (PNG the `IEND` chunk `49 45 4E 44 AE
  42 60 82`, JPEG `FF D9`, GIF `3B`, WebP's RIFF size field equal to the length minus 8); a picture failing either
  is dropped alone. Remote images are never fetched.
- **Bounds**: one call at a time, 30 a minute, no queue (busy answers null at once); 20 s per call, pictures not
  fetched by then left out; a 429 answers null and sets a content-only "not before" (Retry-After, else 60 s), never the
  poll's backoff or the feed's state. Only the item's own text. Unlike `snapshot()`, it may call the source's API.

### How it rides on the services mechanism

No app change is needed for the feed itself. The provider `emit`s; Inbox listens with `useAll('inbox-feed').on(event,
(data, pluginId) => ...)`, which already hears every provider (0.9.7). Event data is `structuredClone`d and dispatched
in the host, with no rate or size limit (it never leaves the host), so a 1000-item `sync` costs a copy, not a round trip.

- **Who sent it** is the `pluginId` the registry passes, never a field in the data: an item's `source` is set by Inbox
  from it, so a provider cannot place items under another source.
- **Missed events**: a provider that emits before Inbox subscribed is covered by `snapshot()` on join. While a
  `snapshot()` for a source is pending, Inbox buffers that source's events and applies them after the snapshot, so an
  older snapshot never overwrites a newer `item`. Each event is checked before it is buffered: a refused one is only
  counted, and a `sync` that replaces the list replaces what was buffered before it. Past 2,000 buffered events the
  buffer is dropped and the snapshot asked again once at once, then after 5 s, doubling up to 5 minutes, so a provider
  that floods every snapshot cannot keep Inbox asking in a loop. The annotators' store works the same way.
- **A refused read**: a `providers()` that throws is not "no providers". The app removes a closing window's
  declarations before it deactivates the plugins, so a change notice in that gap finds Inbox's own declaration gone.
  Both stores keep their set, read again after 1 s, say nothing when Inbox was disposed by then, and otherwise warn
  once and read again every minute.
- **Logs**: a provider's failed call (describe, snapshot, an action) is logged as a fixed category ("failed", "did not
  answer in 10 s"), never with the provider's error text, which can hold mail text.
- **Order**: events of one provider arrive in emit order (one realm). The last `item` for an id wins.
- One small app addition, not required to work: the Plugins page warns on a collector when an enabled plugin provides
  the collected name at another major ("Gmail provides inbox-feed 1, Inbox reads 2: update Gmail"). Today
  `serviceStatus` marks a collected-only name `collectedOnly` with no problem, so a v1 source would be silently absent.

### The item (6)

```ts
interface FeedItem {
  id: string                    // the source's own stable id
  rev: string                   // changes when something new happens (message, comment, status); not on a read change
  title: string
  preview?: string              // plain text; Jev reads title + preview
  time: number                  // ms of the latest activity: the sort key
  from?: { name?: string; address?: string }
  to?: 'direct' | 'group' | 'cc'
  mentionsMe?: boolean
  read: boolean | null          // null: the source has no read state
  place?: { kind: 'channel' | 'folder' | 'project'; name: string; status?: string }
  labels?: string[]             // free tags: "assigned", "priority:high", "alert", "jira:PROJ-12"
  actions: { id: string; label: string }[]
}
```

| Field | Rule (Inbox validates; the source caps too) | Gmail | Chat | Jira |
|---|---|---|---|---|
| `id` | 1-200 characters, no control characters | thread id | `spaces/S/threads/T` | `PROJ-12` |
| `rev` | 1-100 characters | newest message id | latest message name | `updated` |
| `title` | 1-300, one line (whitespace runs become one space) | subject | conversation name | `PROJ-12 Fix the login redirect` |
| `preview` | at most 1000, one line | snippet | latest message text | latest comment, else description start |
| `time` | finite, > 0 | newest message | latest message | `updatedAt` |
| `from` | `name` ≤ 120, `address` ≤ 254 | lead sender | sender name | last actor or reporter |
| `to` | one of the three or absent | in To / Cc / a list | DM / group chat or space | assigned / watching or mentioned |
| `mentionsMe` | boolean, absent = false | absent | `@you` | mentioned in a comment |
| `read` | boolean or null | `!UNREAD` | read state | seen marks |
| `place` | `name` ≤ 120, `status` ≤ 60 | folder `Inbox` | channel = space name | project key + status name |
| `labels` | at most 20, each 1-40 printable characters, compared case-insensitively | label names, `important`, `category:updates`, `alert`, `jira:KEY` | `alert`, `mention:all`, `jira:KEY` | `assigned`, `mentioned`, `priority:high`, `type:bug`, `due:2026-11-06` |
| `actions` | at most 8; `id` `^[a-z][A-Za-z0-9-]{0,39}$`, `label` 1-40 | open, markRead or markUnread | open, markRead or markUnread | open, markRead or markUnread |

Well-known action ids: `open` (the row click and Enter), `markRead`, `markUnread`, `done` (done **at the source**:
archive, resolve; shown with the source's label). Other ids are the source's own and are shown as plain buttons.
Inbox shows `open` as the row click, the rest as row actions and, in the item's overlay, the source registers the same
actions as toolbar buttons (below).

**Validation in Inbox**: every value is untrusted input. Strings over a cap are cut (titles, previews) or refused
(ids, action ids); unknown fields are dropped; an item that fails (no id, bad `time`, duplicate id in one `sync`) is
left out, logged, and counted on the source's line ("2 items from Mail were refused"), so a refusal is visible.
Everything is drawn as text; a colour is a palette name, never CSS. At most 1000 items per source are kept; past that
the oldest by `time` are left out, with that count on the source's line.

## The annotate contract (`inbox-annotate`, v1)

Any plugin may give an item a one-line summary and labels; Inbox draws what it gets and does not know what made it.
Installing an annotator brings the feature; pausing,
disabling or removing it takes it away, and with none the rows are exactly as before. Inbox `uses` and `collects`
`inbox-annotate` 1 beside the feeds (`dist/lib/annotations.js`, lib/sources.js's machinery over a second name).

**Methods** (async, plain data): `describe()` → `{ label }`, 1-24 characters ("Summary": the row's hover and the
settings page); `features()` → `string[]` (v1 defines none; Inbox does not ask); `snapshot()` → `{ annotations }`,
everything the annotator holds for this window, from memory. Asked at start and whenever a provider joins.

**Events** (`ctx.services.emit('inbox-annotate', event, data)`):

| Event | Data | Meaning |
|---|---|---|
| `annotation` | `Annotation` | new or changed; the whole annotation, replacing this annotator's for (source, id) |
| `cleared` | `{ keys: { source, id }[] }` (1-500) | this annotator no longer annotates these items |
| `sync` | `{ annotations: Annotation[] }` | its whole current set (replaces what Inbox holds from it; `[]` when paused) |

```ts
interface Annotation {
  source: string     // the feed's plugin id, as useAll('inbox-feed') reports it
  id: string         // the item's id in that feed (FeedItem.id's rules)
  rev: string        // FeedItem.rev exactly as the feed sent it; read with the same line(…, 100) as the item's rev
  line?: string      // ≤ 200, one line, plain text
  labels?: string[]  // ≤ 5, each 1-40, compared case-insensitively
}
```

**Inbox's rules**

- Who annotated is the `pluginId` the registry passes, never a field in the data.
- An annotation never creates an item. It is kept by (source, id) whether Inbox holds the item yet or not (the
  annotator hears the feeds itself, so it can come first): at most 5,000 per annotator in all, in insertion order (an
  update re-inserts); past that the oldest whose item Inbox does not hold go first, then the oldest; a `snapshot` or
  `sync` over 5,000 keeps the first 5,000.
- The whole annotation, line and labels, applies only while its `rev` is the item's current rev: after a new message
  the row shows its plain preview, and a rule on `needs-reply` no longer holds, until the new annotation comes.
- Validation as for feed items: strings cut at their cap, labels as the source's (the first 50 entries looked at); a
  bad key, a non-object or a non-string rev refused whole; unknown fields dropped; a malformed `sync` or `snapshot()`
  answer keeps the set. A line loses bidi and zero-width characters (U+200B-200F, 202A-202E, 2060-2064, 2066-2069,
  FEFF: one reversed the rest of the row) and a label holding one is left out (it would never match the rule naming
  it). Refusals are counted on the annotator (the settings page's Annotators list, kept up to date while the page is
  open); every warning about an annotator, of any kind, at most once a minute, with Inbox's own words: a failed
  snapshot's error line too. Drawn as text only.
- The merge (`build()`, `mergedOf`): per item, the first annotator by plugin id with a line at the current rev gives
  `line` and `lineBy`; labels of all current annotations join the source's (the source's first, de-duplicated, at
  most 25). The merged object is memoized per raw item, and `view.live` holds it, so placement, search, `why`, the
  settings page's Test and `ccc inbox` all read the same labels. An item is placed again only when its merged labels
  change: a line alone redraws (rules with time conditions would otherwise move a row when its line lands).
- The item's own fields are never changed: rules on `preview`, search over it and Jev's cache (title + preview, keyed
  by rev) behave as before; Jev is not asked again for an annotation.
- The store starts beside the sources but the first paint does not wait for it. An annotator leaving the set takes
  its annotations with it. An app whose `useAll` refuses the name: one warn, no annotations.

## The placement contract (`inbox-placement`, v1)

One plugin (Secretary, `bronos.secretary`) may place the rows itself: its own groups, a summary, a reason, a
deadline, notes and row actions. Inbox `uses` `inbox-placement` 1 and does **not** collect it: the project's pick
applies and only the picked provider's events reach Inbox (`dist/lib/placement.js`, over `ctx.services.use`).

**Provider methods** (async, plain data, every argument untrusted on both sides):

| Method | Returns | Notes |
|---|---|---|
| `describe()` | `{ label: string (1-24), features: string[] }` | v1 features: none |
| `snapshot()` | `PlacementSync` | from memory, never a model call; asked at start and when the pick changes |
| `memory({ entries, full })` | `{ ok: true }` | Inbox to provider, its snoozes (`done` stays valid for older Inboxes; 0.7.0 sends `snooze` and `none` only): `entries: { source, id, rev, kind: 'done' \| 'snooze' \| 'none', at }[]` (at most 1000 a call; `none` = taken back); `full: true` replaces the provider's set and carries the newest 1000 entries of items in the feeds |
| `rowAction(ref, action, data?)` | `{ ok: true } \| { ok: false, message (≤ 300) }` | `ref { source, id, rev }` built by Inbox from its own copy; `action` a row's `rowActions` id (`wrong`, `undo`); `wrong`'s `data { group, actions: string[], note (≤ 500), improve: boolean }` |

**Provider events** (`ctx.services.emit('inbox-placement', …)`):

| Event | Data |
|---|---|
| `placement` | `Placement` (whole; replaces the provider's for (source, id)) |
| `cleared` | `{ keys: { source, id }[] }` (1-500) |
| `sync` | `PlacementSync`; also sent once right after the provider starts |
| `status` | `{ text: string (≤ 60) }`: the owner's status line ("on · 2 would-do", "model down") |

```ts
interface PlacementSync { groups: Group[]; placements: Placement[] /* ≤ 5000 */; status: { text: string } }
interface Group {
  id: string            // ^[a-z][a-z0-9-]{0,31}$, ≤ 20, unique; may be 'rest'
  name: string          // 1-40, one line
  special?: true        // at most one: collapsed, its rows carry Undo
  today?: number        // integer ≥ 0: drawn as "· N today" in the group's header
  badge?: true          // counts unread toward the panel badge
}
interface Placement {
  source: string; id: string; rev: string        // FeedItem rules; applies only while rev is the item's current rev
  state: 'judged' | 'stale' | 'pending'          // stale: the old verdict re-sent at the new rev
  group?: string                                 // absent when pending; a group id of the latest sync's groups
  score?: number                                 // integer 0-100: orders rows in a group, never shown
  summary?: string                               // ≤ 200, one line
  why?: string                                   // ≤ 160, one line: the dim second line (not `reason`: that is the rule's)
  due?: string                                   // ≤ 80: the deadline as written, drawn beside the time
  notes?: string[]                               // ≤ 3, each ≤ 40
  rowActions?: { id: 'wrong' | 'undo'; label: string }[]   // ≤ 2
  wrongChoices?: { id: string; label: string }[]           // ≤ 6, ids ^[a-z][A-Za-z0-9:-]{0,39}$
}
```

**Inbox's rules for it** (the host's comments name them by number):

1. **Active** = the app has `ctx.views` and `ctx.services.provider`, `provider('inbox-placement')` names a plugin,
   and its last full set had at least one group. `provider()` is read at every build and in the minute tick (a use
   handle has no provider-change event; a read that throws is none). Not active: exactly the baseline for an owner view
   (`test/golden.test.js` compares the owner's posted bytes with a run recorded on 0.7.0, which is 0.5.0's but for
   the Read view); on an app with `ctx.views`
   the posts still go per view and a guest's state is rule 7's. A pick change drops everything held and asks `snapshot()`;
   an old provider's late answer is dropped.
2. Read items (`read: true`) are out before any placement, active or not, owner or guest: before the provider's verdict
   and before Inbox's rules; they are in the Read view. A read change keeps the `rev`, so a verdict held at that rev
   would otherwise keep a read row in its group; on Mark unread the held verdict places it again (no new model call).
   Active: Not judged yet (reserved id `_unjudged`, never collapsed, counted in the badge, left out of the page while it
   has no row, as 0.5.0's page drops every empty group) first, then the provider's
   groups, then Inbox's Rest unless the provider named `rest`. A judged or stale placement at the item's current rev
   naming a group of the latest set places the row. Any other row (pending, none, an old rev, an unknown group) is
   placed by Inbox's rules: a rule to Rest (or to a group since deleted) sends it to Rest, any other rule or none to
   Not judged yet, ordered by the position of the rule's group in Inbox's own list, then time. Such a row is drawn as
   a plain row: the source's preview or an annotator's line, its rule's reason. In the owner's state, a Not judged
   yet row whose placement is `pending` at the item's current rev also shows that placement's `notes` as chips (the
   provider's word on why there is no verdict yet, such as "model answer unusable" when its model failed for good).
3. Within a provider group: score descending, unscored after, then time. A score-only change re-sorts.
4. The active provider's own annotations (if it also annotates) are not read, line or labels; another annotator's
   labels count, and its line shows only on a row with no summary.
5. Snooze and undo stay Inbox's (Done is gone, 0.7.0). Search also covers `summary` and `why`, in the owner's state
   only. After the provider's first full set (its first snapshot, or a `sync`) and after every `sync` since (a provider
   sends one at its start, so a reload gets it again) Inbox sends its memory (`full`), after that the changes: snooze,
   undo, a snoozed item back on a new rev (`none` at that rev). Read state is the source's fact, not memory: never pushed. A failed call is logged at most once a minute and holds
   the changes for a minute; the next push carries them. Never a loop.
6. Validation as for annotations: caps cut, a bad key, rev or state refused whole, unknown fields dropped, bidi and
   zero-width characters stripped, refusals counted (the settings page's Placement line); a malformed `sync` or
   `snapshot()` keeps the held set; a valid one with no groups turns placement off.
7. **Guests, fail closed**: on an app with `ctx.views`, active or not, Inbox posts per view known to `ctx.views` (never
   a broadcast; a view it does not know gets nothing): an owner view the full state (the baseline's while not active),
   a read or write guest's Inbox's own state (its Read view too), built by the baseline code over Inbox's groups and rules, with cached Jev answers
   only. No provider group, placement, summary, `why`, note, row action or status reaches a guest, and no
   annotator's line, labels or annotators list either: a guest's rows are the sources' own items, placed by the rules
   over them (an annotator's label moves only the owner's row), and a guest's search runs over them. Annotators write
   summaries of private items, and a placement provider may be one while it is not active (its instructions do not
   parse, two providers and no pick, another one picked); a plugin cannot list who provides `inbox-placement`, so no
   annotator's text reaches a guest. Should `ctx.views.onChange` throw, the views are unknown and every view gets one
   broadcast of the guest state. Notices go to the clicking
   view; the status line is in the owner's state only (never the panel header); the badge is one count for all.
8. `rowAction` and Wrong? reach the provider only from an owner view: the listener's `from.access` and
   `ctx.views.access(view)` both `owner`. The page sends two messages for them, `key` being Inbox's row key (never a
   ref the page builds):
   - `{ type: 'rowAction', key, action }`: a row action other than Wrong? (`undo` in v1);
   - `{ type: 'wrong', key, rev, stale, group, actions, note, improve }`: the Wrong? form, `group` the provider group picked,
     `actions` the `wrongChoices` ids ticked, `note` the person's text, `improve` the "Improve with Claude" box.
     `rev` is the version the row showed when the form opened (a placed row in the owner's state carries `rev`). It
     is only a check: a form opened on another version (a reply came while it was open) is refused with a notice, and
     the page closes the form itself once the row shows a newer one. `stale` is the same check for the verdict: a
     row showing the old rev's stand-in carries `stale: true`, and a form opened on it is refused (and closed) once
     the judged placement lands at the same rev. The ref is still Inbox's own.

   Inbox turns them into `rowAction(ref, 'undo')` and `rowAction(ref, 'wrong', { group, actions, note, improve })`. The row must offer the action now (a judged placement at the current rev);
   Wrong?'s group must be one of the provider's, its actions all among the row's `wrongChoices`, its note is cut to
   500 with controls and bidi characters stripped. Anything else is dropped and logged by a fixed category.
9. The `inbox` service: `groups()` is `[Not judged yet, …the provider's groups, Rest]`; the `new` event waits up
   to 20 s for a judged placement instead of a line, carries the summary as its line (else the annotator's), and a
   row still unjudged then goes out in `_unjudged`. A `stale` placement (the old rev's verdict kept in place) is not
   judged here: its row waits too, and if it goes out unjudged its line is the annotator's, never the old summary.

## Read items and the Read view (7; Done until 0.6)

- **All is unread only.** An item whose source says `read: true` is taken out before placement (the provider's
  verdict and the rules), for every view; `read: false` and `read: null` (no read state) stay. Read state is a fact
  from the source, no model needed, and a read change keeps the `rev`.
- **Read view** (the Read chip): every live read item, newest first, with the source badge and the source's row
  actions (Mark unread). Capped like a group (`count` and "N older not shown"). Snooze hides from All only, not from
  here. Guests get it from Inbox's own data (no provider field, no annotator's text).
- **Mark read / Mark unread** are the source's actions (`act`), from the row button, `e` / `u`, or `ccc inbox read` /
  `unread`. After a Mark read from Inbox: the toast "Read: <title>" for 6 s; its Undo runs the source's `markUnread`.
- **Snooze** (v1) stays Inbox memory, stored per item in `ctx.appStorage` under `st:<pluginId>:<id>` (hashed when
  too long), app-wide, dropped 14 days after the item was last seen in any feed. A woken snooze is placed by the
  rules like any item, marked "back". **Undo** (`u` while the toast shows, else Mark unread on the focused row) takes
  back the last Mark read or snooze.
- No overlay button of Inbox's own: an item's overlay has its source's buttons (Mark read among them).

## Rules (8)

### Format

The global set is stored in `ctx.appStorage` under `settings` (one key, validated on every read, as v1); a project may
override it whole (see "Per project" below):

```ts
interface InboxSettings {
  version: 2
  groups: Group[]                // display order, at most 20; the built-in group `rest` is always last
  rules: Rule[]                  // evaluation order, at most 200
  agenda: 'top' | 'bottom' | 'off'
  closeOnAction?: boolean        // item overlay: Mark read closes it; absent = true (0.2.7)
}
interface Group { id: string; name: string; collapsed?: boolean; badge?: boolean }   // name 1-40
type Rule = {
  id: string                     // stable, minted by the editor
  name?: string                  // ≤ 60
  enabled: boolean
  group: string                  // a group id, `rest` allowed
} & ({ when: Condition[] }       // 1-20 conditions, all must hold
   | { jev: { question: string; min: number } })   // question 1-300 characters, min 0..1
interface Condition { field: Field; op: Op; value: string | number | boolean | null | string[] }
```

| Field | Ops | Value |
|---|---|---|
| `source` (plugin id), `sourceKind` | `is`, `isNot`, `in` | string, string[] |
| `title`, `preview` | `contains`, `notContains`, `startsWith`, `is` | string ≤ 200 |
| `from.name`, `from.address` | `is`, `contains`, `endsWith`, `in` | string, string[] (`endsWith "@example.com"` for a domain) |
| `to` | `is`, `in` | `direct`, `group`, `cc`, `none` |
| `mentionsMe` | `is` | boolean |
| `read` | `is` | true, false, null |
| `place.kind`, `place.name`, `place.status` | `is`, `contains`, `in` | string, string[] |
| `labels` | `has`, `hasNot`, `hasPrefix` | string |
| `time` | `newerThan`, `olderThan` | minutes, whole number 1..525600 |

String comparisons are case-insensitive (NFKC, lower case). No regular expressions (the app's ReDoS rule; plain
substring and prefix cover the cases so far). `in` lists hold at most 50 values.

### Per project (decision 8)

A project may have its own set: the whole `InboxSettings` (groups, rules and agenda as one unit, since rules name
group ids and cannot be mixed with another set's groups), stored in that project's `ctx.storage` under `settings`.
No key there means **use the global rules** (the default). The set in force in a window is the project's own when it has
one, else the global set; placement, the groups, the agenda slot, Jev rules, the panel and `ccc inbox list/why` all read
that effective set, and `why` names it ("by the global rules:" or "by this project's rules:"; `list` says "by this
project's rules" in its header only for a project's own set).

- Validated on every read like the global one. A stored value that is not a v2 set at all (not an object, no version 2
  or later, groups or rules not lists) is damaged: logged once, and the project uses the global rules (not the defaults,
  which would silently replace the person's rules there). A v2 set with a bad entry is repaired as the global one is.
- Both are read at start, every minute (`tick`), when the panel says `hello` or `visible`, and when the settings page
  opens; a save on either page applies in this window at once. A change that alters the effective set places every
  item again (as a rules edit always did); switching to an override with the same content places nothing again.
- Stay app-wide, whatever set placed an item: snooze (lib/state.js), the Jev answer cache (`jv:` keys; an answer
  belongs to a question and an item, not to a set) and the panel's remembered group open states (`ui:groupsOpen`, keyed
  by group id, so a project's groups share the entry of a global group with the same id). A window keeps the stored
  states of groups its own set lacks (another project's), at most 200 ids, the longest-untouched dropped first.

### Evaluation

For each item that is not read (`read: true` goes to the Read view, before any rule) and not snoozed, rules run in order, enabled ones only; the first that holds places the item
in its group. None holds: the item goes to **Rest** with reason "no rule". Within a group: newest `time` first, then
source and id as a stable tie-break. Rules re-run for one item on its `item` event and on its Jev answer, and for all
items when the rules change.

**Jev conditions** (3). The answer is a `noul` score 0..1 for the question over `title + "\n" + preview` (cut to 1500
characters), asked through `ctx.services.use('jev')` `grid(...)`:

- Cached per question and item version: key `jv:<hash(question)>:<hash(pluginId, id)>` in `ctx.appStorage`, value
  `{ rev, score, at }`. A new `rev` asks again (new content); a read or label change does not. Changing the threshold
  needs no new answer; editing the question text does. Pruned like snooze entries.
- Only items that reach the rule are asked (an earlier rule placed the others). Pending questions are batched: one
  `grid` call per question every 2 s at most, 100 items per call.
- **While an answer is pending**, evaluation goes on past the rule as if it did not hold, and the row shows "Jev…"; when
  the answer comes, the item moves at most once, and then stays (cached). That is the only time an item moves without
  a new event or a rules edit.
- **Jev unavailable** (no provider, its cap reached, an error, no answer in 45 s): the rule is treated as not holding,
  nothing is cached, the row's reason says "rule 3 skipped: Jev unavailable", and the question is asked again after 10
  minutes (the item is re-placed then; with no provider, within a minute of one appearing). The settings page shows a
  Jev rule as inactive when no `jev` provider is enabled.
- A placement of every item runs inside `sweep`: requests still queued for items that left the feed or for a question
  edited or deleted are dropped, never asked. A question's queue holds at most 2000 requests.
- Two windows may each ask once for the same item before either has written the cache; the cost is a duplicate
  request, not a different order (both write the same kind of answer; the last write wins).

### Groups, defaults and what a row says

Default settings (also the reset):

| Groups (order) | Rules (order) |
|---|---|
| Now, Chat, Mail, Jira, Rest (collapsed) | 1. `sourceKind is chat` and `mentionsMe is true` → Now · 2. `sourceKind is chat` and `to is direct` → Now · 3. `sourceKind is chat` → Chat · 4. `sourceKind is mail` → Mail · 5. `sourceKind is issues` → Jira |

No `read is true` rule (0.7.0): read items never reach the rules. `checkSettings` refuses a condition `read is true`
("read items are in the Read view"), and a stored rule with one is dropped when the set is read (0.6's default rule
1 among them). `read is false` and `read is null` stay valid.

That is decision 2's default "by source (Chat, Email, Jira)", plus a Now group for what asks for the person in Chat (an
@mention, a direct message), so Chat itself holds the channel traffic. Jira and Gmail have no such rule: in Jira every
assigned issue is `to: direct` and in Gmail most mail is, so it would empty Mail and Jira into Now. The person then adds rules above them, for example
"`from.address in [lead@example.com]` → Now" and "Jev: Is this urgent? ≥ 0.8 → Now" with a group Now first. A source of
kind `other` lands in Rest until a rule names it. `badge: true` groups count toward the panel's icon badge (default
Chat, Mail, Jira); the badge is the number of unread items in them.

Each row shows why it is where it is, muted at the end of its meta line: `rule 3: Jev 0.86`, `rule 1: from.address is
lead@example.com` (the rule's name instead when it has one), `no rule`. The number is the rule's current position.
`ccc inbox why <n|ref>` prints the full trace (each rule checked, why it did not hold).

## The panel

- **Header** (the app's, `ctx.panels.header`): meta "updated 12:58", a refresh action (calls `snapshot()` on every
  source). The app's gear opens Inbox's settings page.
- **Agenda**: `ctx.panels.slots('main', [{ type: 'agenda', position: 'top' | 'bottom', height: 140 }])` from the
  `agenda` setting, `null` when off. The app draws the Calendar plugin's page there; with no provider there is no
  slot, and Inbox draws nothing in its place. Inbox does not read the calendar.
- **Toolbar**: search (`/`; case-insensitive substring over title, preview, from, place, labels (annotators' current
  labels included) and an annotator's current line of every item,
  Rest and read ones included; unread hits grouped as usual, read hits in a Read section, snoozed ones marked),
  chips All (unread) / one per source (a view filter) / Read.
- **Source lines**: a source whose last `sync` was not ok shows one `.cc-error-line` above the groups ("Mail: signed
  out, showing items from 12:58"), with refused and over-cap counts when there are any.
- **Groups**: `details.cc-group` with name and count; Rest collapsed by default; a group's open state is remembered.
- **Row** (`.cc-row`): source badge, title, from · place · time, the preview's first line (muted), up to 3 labels as
  `.cc-chip` (the source's first), the rule reason. With an annotator's current line, the line is the row's main text
  (`.sum`: normal colour, 12px, up to 2 lines), led by a small teal ✦ (`--cc-project-teal`) whose hover reads "Summary
  by <label> (<plugin id>)"; under it the source's preview (a chat row: its message) as one dim line prefixed "↳ "
  (`.orig`). Order: title, meta, summary, original, labels (a chat row: head, summary, original, meta, labels). A row
  with no current line is drawn as before, with no ✦; there is no row-wide hover with the raw preview. The state carries `annotators: [{ pluginId, label }]` once; a row carries `line` and `lineBy`.
  Over the post budget the raw previews go first and the lines stay; actions on hover and focus: the source's actions except `open`, then Snooze. Click or
  Enter runs `act(id, 'open')`.
- **Keys**: `j`/`k` move, Enter opens, `e` Mark read (the row's source action, as its button; nothing when the item has
  none), `u` Undo while the toast is live, else Mark unread on the focused row, `/` search, Esc leaves search.

## The item in an overlay

A source opens its item's overlay itself (the row's `open`): its own window, started with `ctx.overlay.start`, so the
source is the overlay's opener. It is tagged `inbox-item { source: <its plugin id>, id }`, opened at once with
`ready: 'manual'` and filled when the content is there (design-next §3.4). Buttons in the app's toolbar:

- the **source** registers `ctx.overlay.buttons('inbox-item', ...)` and returns its item's current actions (not
  `open`) when `data.source` is its own id and `data.id` is one of its items; `run` calls the same code as `act`;
- **Inbox** registers no button (its "Done (Inbox)" went with Done, 0.7.0);
- the source's Mark read (and its own Done) close the overlay unless its data says `closeOnAction: false` (Inbox passed the
  setting with the open, see `act`); Mark unread never closes (a "look again later" action);
- core's **Discuss with Claude** (the source's `onDiscuss` supplies the item text).

## Settings page (12)

Inbox has no schema form; its settings are one html page (`contributes.settings.page`, scopes `app` and `project`)
inside the app's central Settings, with the component stylesheet:

- **Groups**: add, rename, reorder, delete (its rules move to Rest), collapsed by default, counts toward the badge.
- **Rules**: the ordered list (move up and down, enable, duplicate, delete); each rule edited inline: its group, then
  either conditions (field, op, value rows) or one Jev question with a threshold. "Test" shows how many current items
  the rule would place and five examples (Jev rules use cached answers only, never a new request).
- **Sources**: read-only list: label, scope, state, item count; a note that a source is kept out with a rule
  (`source is X` → Rest) or in that plugin's own settings.
- **Annotators** (only when there is one): read-only list: label, plugin id, annotations held, refusals, a failed
  snapshot; the note names no plugin (Inbox does not know what annotates).
- **Agenda**: top, bottom, off.
- **Item overlay**: "Close the item after Mark read" (on by default), part of the set like the agenda.

Opened under Settings > Plugins (scope `app`) the page edits the global set. Opened under This Project (scope
`project`) it starts with a **Use the global rules** switch (a checkbox with `role="switch"`: the component stylesheet
has no switch): on (the default, no set of the project's own) it shows the global set read-only, with a line saying
it is the global one and that it is edited under Settings > Plugins; off copies the stored global set into the
project (the host reads it, the page sends no settings) and the page then edits the project's set; turning it back on
asks first, inline ("Discard this project's rules and use the global ones?"; a sandboxed page has no `confirm()`), then
deletes the project's set. The host takes the scope from the app (`page.scope`), never from a message, and refuses a
project save while the project uses the global rules. The panel draws no settings.

## CLI

`ccc inbox [list]` (groups with numbered rows and reasons; a row with an annotator's current line gets a `line: …
(by <plugin id>)` line under it; unread items only), `list --read` (the Read view, numbered on its own), `open <n|ref>`,
`act <n|ref> <action>`, `read <n|ref>` and `unread <n|ref>` (the source's Mark read / Mark unread; `unread`'s numbers
are `list --read`'s, a ref finds either list), `undo` (the last read or snooze), `why <n|ref>` (on a read item: in
the Read view, not placed), `help`. A ref is `<pluginId>:<id>`. `snooze` stays as in v1 (refused on a read item).

### Rules and groups (`ccc inbox rules`, `ccc inbox groups`)

A Claude tab asked to change the rules had no way to: they were editable only on the settings page. These commands
read and edit the same sets with the same check and the same save:

- `rules [list]`: which set (the header: "global rules", with "this project uses the global set" or "not in effect
  here", or "this project's rules"), the groups (position, name, id, flags), the numbered rules (on/off, the conditions
  as `why` phrases them, `Jev "<question>" >= <min>`, → group, id) and the agenda. `groups [list]` is the same text.
- `rules export` prints the set as JSON (pretty when it fits the 256 KiB output limit, else compact, else refused:
  never a cut JSON text). `rules import -` replaces the whole set with JSON read from stdin.
- Small edits: `rules add <json|-> [--at <n>]`, `set <n> <json|->` (the old id and on/off kept when the JSON has
  none), `rm <n>`, `move <n> <to>`, `enable <n>`, `disable <n>`; `groups add <name> [--badge] [--collapsed] [--at <n>]`
  (default just before Rest), `rename <id|n> <name>`, `rm <id|n>` (its rules go to Rest), `move <id|n> <to>`. Rest
  cannot be removed or moved. A `-` reads the JSON from stdin (the manifest declares `stdin: true`).
- `rules add` without `--at`: after the leading rules that go to Rest, before the first rule that goes to another
  group (at the end when all go to Rest). The leading Rest rules are filters (such as a newsletter sender) that
  should keep winning; after them the list runs from specific to general and a new rule is nearly always more specific
  than the per-source catch-alls, which at the end would take its items first.
- `rules test <json|-|n> [--at <n>]`: the page's Test (`testRule`) over the items of this window: a new rule put where
  `add` would put it, or rule n where it stands (a disabled one tried as if enabled); the counts, then up to 20 of the
  items it would place (badge, title, source, ref). Jev rules use cached answers only, and the output says so and how
  many have no answer yet. Nothing is stored.
- **Scope**: no flag is the set in effect in this window (the project's own when it has one, else the global set);
  `--global` the global set; `--project` the project's own set, refused when it has none ("This project uses the
  global rules; make it its own in Settings › This Project, or use --global"). A set of its own is made only by the
  page's switch, never implicitly.
- **One validator, one save path**: an edit builds the next whole set from the stored one (read again first, as the
  page does when it opens) and hands it to `checkSettings`; on any problem nothing is stored and the error names the
  place as a JSON path and by position (`rules[1].when[0].op: rule 2, condition 1: labels takes has, hasNot,
  hasPrefix, not "is"`; `checkSettings` returns `path` beside `reason`). A set that passes is stored by the page's
  `saveSettings` / `saveProjectSettings`: applied in this window at once, read by other windows on their next read.
  Ids missing from a rule or group are minted with the editor's `mintId` (`r1`, `g1`, ...); given ids are kept (and
  checked). Group add, rename and delete are the editor's own `addGroup`, `renameGroup`, `deleteGroup`
  (settings/logic.js). Edits of one window run one at a time; across windows the last whole save wins, as with pages.
  An edit whose call the app has already cancelled (30 s, Ctrl+C) stores nothing.
- The skill `inbox-rules` (`skills/inbox-rules/SKILL.md`) carries the rule format, the field table, the commands and
  the scope rule; `test/skill.test.js` checks its field and op table and caps against `rules.js` and `settings.js`.

## Migration

### Inbox 0.6 → 0.7.0

- Done is gone: the ✓ action and button, the overlay's "Done (Inbox)", the Done view, Back to Inbox and `ccc inbox
  done`. Stored Done entries (`st:` keys, `kind: 'done'`) are ignored, never deleted (a delete could erase another window's snooze), so an item marked Done that
  is still unread comes back once, unread; a read one is in the Read view. Snooze entries carry over.
- Stored rules with a `read is true` condition (0.6's default rule 1 among them) are dropped when a set is read.
- The memory push sends `snooze` and `none` only; `done` stays valid in the contract for older Inboxes.
- `test/fixtures/golden-0.7.0.json` replaces `golden-0.5.0.json` (the scenario marks read where it marked Done).

### Inbox 0.1.0 → 0.2.0

- Settings: v1 sources, weights, levels, boosts and counts have no meaning in v2 and are dropped; the defaults above
  apply. The calendar position carries over (`top`, `bottom`, `off`; "in the list" and "beside" become `top`).
- Done and snooze entries (`st:` keys) carried over: same keys and `rev` semantics. v1's "Done also marks read" setting
  went (Done never touched the source).
- v1's Read chip and `recent` went: read items were in the feed (`read: true`), placed by rule 1 into Rest (until 0.7.0).
- Dedupe of a mail whose `jiraKey` matches a listed issue goes: it was a hidden manipulation; a `jira:KEY` label lets a
  rule do it visibly.

### Gmail (next minor)

- **Stops**: `level` (its Jev verdicts stay in its own lanes), the unread-only filter, the noise rule, `limit`,
  `items`/`recent`/`markRead`/`markUnread` methods and `canUnread`, `jiraKey` as a field, the `changed` event.
- **Scope**: the threads of its Unread and Read lanes (Inbox label, `unreadDays` and the read lane's days), alert
  threads included, each its own item (no alert groups in the feed). `scope`: "unread + read of the last N days".
- **Adds**: fields as in the table (label names through its label map; system labels as `important`, `starred`,
  `category:<name>`; alerts as `alert` and `alert:<name>`); `snapshot`, `act` (open, markRead, markUnread); `item` /
  `gone` from a diff after each poll and after a mark; `sync` after activate's first cached view, after a sign-in and
  after a recovered error; overlay buttons for its `inbox-item`s; `ready: 'manual'` opens; `type` on its own
  item window. Its scope line in its panel and in its settings description.

### Chat (next minor)

- **Stops**: `level`, the Mentions-and-DMs-only filter, the noise rule, `limit`, `recent`, `canUnread` (an item that
  cannot be marked unread simply has no `markUnread` action), `jiraKey` as a field, `changed`.
- **Scope**: unread conversations of every lane (mentions, DMs, spaces, alerts) plus read conversations of the last
  `recentDays`. `scope`: "unread + read of the last N days".
- **Adds**: `to` from the conversation kind, `mentionsMe` from `@you`, `mention:all` and `alert:<name>` labels,
  `place` = the space's display name; the same `snapshot` / `act` / events / buttons / opens as Gmail.

### Jira (next minor)

- **Stops**: `level` and the status hints in the feed (they stay for its lanes), the noise rule, `limit`, `dueAt` as a
  field (a `due:YYYY-MM-DD` label instead), `changed`.
- **Scope**: issues of its Backlog, In progress, On hold and Mentioned lanes (Done is `gone`: closed and resolved
  issues leave the Inbox). `scope`: "my open issues + mentions of the last N days".
- **Adds**: `place` = project key + status name, labels `assigned`, `mentioned`, `priority:<name>`, `type:<name>`,
  `due:…`, Jira labels as `label:<name>`; actions open, markRead / markUnread on its seen marks; `preview` from what
  its cache holds (latest comment, else the description's start); events from the poll diff; buttons; opens.

### Calendar (next minor)

- **Adds**: `contributes.slots: [{ "type": "agenda", "entry": "slots/agenda.html", "minHeight": 48, "maxHeight": 320 }]`
  and `ctx.slots.onOpen('agenda', ...)`: its own page with today's timeline and the now line, the next event with a
  countdown and Join (the backend opens the meeting URL with `ctx.openExternal`), and invitations to answer with
  Accept / Decline (its RSVP). From its event cache, `setHeight` to fit.
- **Keeps** the `calendar` v1 service for other consumers; Inbox stops using it. No `inbox-feed`.

### Others

`bronos.jev-triage` is unchanged: sources may keep it for their own panels. A future source (Forgejo) joins by
providing `inbox-feed` 2, with no Inbox release.

## Versioning: v1 and v2

Recommended: **a clean break**. A plugin provides one major per service name (`services.provides` maps a name to one
version), so coexistence would need a second name (`inbox-feed-2`) or a dual-major provide the app does not have.
Inbox 0.2.0 uses `inbox-feed` 2 only; Gmail, Chat and Jira bump to provide 2 and drop 1; all four plus Calendar's slot
are released together, right after the app release they need. In between, an updated source is invisible to Inbox
0.1.0 and an old source to Inbox 0.2.0 (`useAll` lists only providers at the collector's major); the Plugins page
warning above makes that visible. Only Inbox consumes `inbox-feed`, so nobody else breaks.

## Tests

Inbox (`node:test`): contract validation (each cap, unknown fields, duplicates, wrong types, refused counts); event
application (item, gone, sync, buffering during `snapshot`, a provider leaving); rules (each op, first match, disabled
rules, Rest, the stable order: the same input gives the same list); Jev (cache key with `rev`, pending then one move,
unavailable then retry, no request from "Test"); read items (out of every group and placement, in the Read view, back
on unread with the held verdict, owner and guest; `e`/`u`; CLI read, unread, `list --read`, `why`); snooze (prune; an
older Inbox's Done entry dropped); `read is true` rules (dropped on read, refused on add);
settings migration from 0.1.0. Sources: the poll diff emitter (item on any field change, gone on a missing id, sync on
reconnect), field mapping and caps, `act` refusing a foreign id or an action the item does not have, overlay button
attribution. App side: the existing collector e2e grows an `item` / `gone` / `sync` case.

Annotations (`test/annotations.test.js`, `test/feed.test.js`): the parsers' caps and refusals, hostile prototype
keys, the rev read as the item's; the store's buffering, changed keys and the 5,000 cap (unmatched first); rows,
rev matching (stale line and labels hidden), an annotation before its item, two annotators, `cleared` and `sync` per
annotator, an annotator leaving, no annotator and a refusing `useAll` (today's rows), Jev not asked again, labels in
rules, `why` and search, the line searched, a line-only change not re-placing, the first paint not waiting, the
budget keeping lines, the CLI line, the settings page's list; the panel's line, hover and chat head
(`test/panel.test.js`). The fakes keep one set per collected name: both services have a `sync` event.

## Decided questions

All accepted as recommended (Oleg, 2026-11-04).

1. Clean break (feed 2 only, all released together) or coexistence through a second name? Recommended: clean break.
2. Keep snooze in v2 (the decisions name only Done)? Recommended: keep, unchanged, placed by rules when it wakes.
3. Default rule 1 `read is true → Rest`? Recommended: yes, else the read history fills the source groups.
   **Changed (Oleg, 2026-12-14, Inbox 0.7.0)**: read items leave All for a Read view before any rule, so the rule went.
4. Allow field conditions before a Jev question in one rule (so Jev is asked only for mail)? Recommended: yes, as a pre-filter evaluated first.
5. Jev cache keyed by `rev` (a new message re-asks) or by item only? Recommended: by `rev`.
6. Add `due?: number` to the item for "due within N days" rules? Recommended: not now; `due:` label.
7. Per-source on/off in Inbox settings? Recommended: no; a rule to Rest, or the source's own setting.
8. Rules per project as well as app-wide? Recommended: app-wide only. **Changed (Oleg, 2026-11-05)**: a project may
   override the whole set (groups, rules, agenda) in its `ctx.storage`, with "use the global rules" as the default; work
   and personal projects need different sources and rules. Snooze (Done until 0.6) and the Jev cache stay app-wide ("Per project").
9. Calendar invitations as `inbox-feed` items (Accept / Decline actions)? Recommended: later; agenda slot only now.
10. "In the Inbox" marks in source panels (decision 15, optional): an `inbox` service with placements by id? Recommended: later.
11. App: warn on the Plugins page when a provider's major differs from a collector's? Recommended: yes, in the same app release.
12. At most 1000 items kept per source? Recommended: yes, with the over-cap count shown.
13. Annotations (Oleg, 2026-11-29): every item may get a line, mail, chat and Jira alike, through a generic contract
    Inbox collects, knowing nothing of who annotates, drawn in place of the preview line with the raw preview in the
    hover. The item's `preview` is unchanged and annotators' labels join the source's for rules and search.

## As built (annotations, 2026-11-29)

Inbox does not decide what annotates (the first annotator is a separate plugin running Apple's on-device model).
Open: whether a chat row should show the line in place of its message (built that way, like every other row) is
left for Oleg's review.

- `dist/lib/feed.js`: `ANN_CAPS` (`line` 200, `labels` 5, `held` 5,000, `cleared` 500, `merged` 25), `annotationOf`,
  `annotationsOf`, `clearedOf`, `annotatorDescOf`; `labelsOf` takes a cap.
- `dist/lib/annotations.js`: the store; `onChange(keys)` names changed item keys (the host only publishes: placement
  compares the merged labels itself).
- `dist/host.js`: `mergedOf` in `build()`; `placed` entries keep the raw item and the annotators' labels (`lsig`)
  and are placed again only when one of them changes; `rowOut` adds `line` and `lineBy`; the state's `annotators`;
  the settings page's `annotators`; refresh asks the annotators again.
- `panels/rowlogic.js`: `rowModel(r, now, labels)` (`summary`, `summaryTitle` for the ✦, `original`), `annotatorLabels(state)`.

## As built (placement, 0.6.0)

- `dist/lib/feed.js`: `PLACE_CAPS`, `placementOf`, `placementGroupsOf`, `placementSyncOf`, `placementStatusOf`,
  `placementDescOf`, `clean`.
- `dist/lib/placement.js`: the store over `ctx.services.use('inbox-placement')` (`poll`, `tick`, `snapshot`, `memory`
  paged by 1000, `rowAction`, generation-checked answers, the event buffer while a snapshot is pending).
- `dist/host.js`: `build()` decides `placing` once and keeps Inbox's groups (`view.groups`) beside the provider's
  (`view.placed`, `placedGroups`); `snapshot(…, mode)` is 0.5.0's builder for `null`, the same over `guestGroups`
  (the sources' own items through `plainOf`, re-placed by the rules) for `guest`, `ownerRow` for `owner`;
  `publishViews` (every post on an app with `ctx.views`, `perView`); `pushMemory`; `placementAction` and
  `wrongData`; `notice(text, from)`.
- `panels/rowlogic.js`: `rowModel(r, now, labels, placementLabel)` (`why`, `due`, `notes`, `rowActions`,
  `wrongChoices`, `notJudged`), `placementLine`, `wrongForm`, `wrongMessage`; the group model keeps `today`.
- Not run in the app yet: the panel was checked by its unit tests only.

## As built (0.2.0)

- `ccc inbox`: `list` prints a header per non-empty group with its count, each row numbered across groups, and the
  placing rule's reason on a line under it; at most 50 rows. `why` runs `traceItem` over the effective settings with
  cached Jev answers only (it never asks Jev), cut to 60 lines. `undo` honours the 6 s window of the panel's toast.
  `act` checks the action id shape here and the item's list of actions in the host. `snooze` is as in v1.
- Snooze keeps v1's fixed times (1 h, 14:00, 09:00, until it changes); the settings have no snooze fields.
- The Read chip and `recent` are gone; the badge counts unread items in the groups marked `badge`.
- The settings page edits a draft and saves it whole; the field table comes from the host.
