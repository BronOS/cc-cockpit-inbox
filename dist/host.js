'use strict'
// Inbox (bronos.inbox) 0.2.0: one list of every `inbox-feed` v2 provider, placed by the person's rules
// (docs/design-v2.md). The host wires the pieces and owns no logic of its own beyond that:
//
//   sources (lib/sources.js: snapshot, item / gone / sync events)
//     → rules (lib/rules.js, Jev answers from lib/jev.js) → groups → one `state` message to the panel
//   the Read view and snooze (lib/state.js), search (lib/search.js), settings (lib/settings.js), `ccc inbox` (lib/cli.js;
//   its `rules` and `groups` commands in lib/rulescli.js), the `inbox` service's groups and `new` event (lib/fresh.js)
//
// Placement: an item keeps its placement until something about it changes, so the list does not move
// under the person's hand. Rules re-run for one item when its source sends a new copy of it (`item`, or
// a `sync` that replaces the set) and when its Jev answer comes in (`onAnswer`: an answer, the
// 10-minute retry of an unavailable one, a `jev` provider appearing). Every item is placed again only
// when the rules change or a source joins or leaves, and that full placement runs inside `jev.sweep`
// so Jev requests still queued for items gone or questions edited are dropped, never asked.
//
// Read items (`read: true`, a fact from the source) are out of the list before any placement, the
// provider's verdict and Inbox's rules alike, and sit in the Read view (design-v2 "Read items and the
// Read view", 0.7.0): a read change keeps the item's `rev`, so a verdict held at that rev would keep a
// read row in Now. Mark read and unread are the source's actions; every action, `open` included, goes back to the
// source as `act(id, action)` on the `useAll` handle of the item's own plugin; the host checks the
// action is one the item lists and shows the source's `message` when it refuses.
//
// Actions from the panel and the overlay toolbar name an item by its key (`pluginId \0 id`); the host
// looks it up in what the sources gave and never takes an id, a rev or an action list from a page.
//
// The settings page (settings/index.html, `ctx.settingsPage`) edits a draft and sends it whole: the
// host checks every save with lib/settings.js `checkSettings` and refuses one that does not fit with
// the reason, stores and applies one that does (`ccc inbox rules` and `groups` go through the same check
// and the same save functions, so a Claude tab's edit is a page save). App scope edits the global set (ctx.appStorage),
// project scope this project's own (ctx.storage) or switches it back to the global; the set in force
// is the project's own when it has one (applyEffective). Snooze and the Jev answers stay app-wide. It also answers the page's "Test" of one rule over the
// items it holds now, with cached Jev answers only (never a request). The page gets the settings, the
// field table, the sources (label, scope, state, count) and whether a `jev` provider is there; Inbox
// has no secrets, and nothing else goes to it.

const { actReplyOf, labelsOf, ANN_CAPS, PLACE_CAPS, clean } = require('./lib/feed')
const { createPlacement } = require('./lib/placement')
const { createSources } = require('./lib/sources')
const { createAnnotations } = require('./lib/annotations')
const { createJev } = require('./lib/jev')
const { createState, untilOf } = require('./lib/state')
const { createFresh } = require('./lib/fresh')
const { isObj, why, withTimeout, failureOf, keyOf, SNOOZE_CHOICES, DEFAULT_TIMES } = require('./lib/util')
const { placeItem, traceItem, checkRule, byTime, REST, FIELDS, KINDS, TO, MAX_IN, MAX_VALUE, MAX_MINUTES } = require('./lib/rules')
const { search } = require('./lib/search')
const S = require('./lib/settings')
const CLI = require('./lib/cli')
const RC = require('./lib/rulescli')

const PANEL = 'main'
const FEED = 'inbox-feed'
const ANNOTATE = 'inbox-annotate'
// The service Inbox provides (README "Services it provides"): the groups in force and a `new` event.
const SERVICE = 'inbox'
const CALL_MS = 10000
// How long `ccc inbox` waits for the first read (the plugin command limit is 30 s).
const CLI_WAIT_MS = 20000
const REFRESH_S = 60
const UNDO_MS = 6000
// Jev answers of other windows are read this often (every answer is its own key: a full read is one
// call per cached answer, so not every minute like the snooze entries). A missed one costs a duplicate
// request, never a different order.
const JEV_LOAD_MS = 10 * 60000
const AGENDA_HEIGHT = 140
// The panel message must stay under the app's post limit (1 MiB of JSON text,
// MAX_PANEL_MESSAGE_LENGTH): rows per group, Read rows and search results are capped (the counts
// go with them), previews cut. Those caps alone do not bound the total: settings allow 20 groups of
// 200 rows, each row up to ~2 KB (title, preview, labels, actions), so a heavy inbox passes the
// limit, the post throws and the panel would freeze on its last state with no word. So publish()
// measures the message and, over POST_BUDGET (room left for the JSON of the notice and slack),
// drops previews first, then halves the rows per group until it fits, and says so in the panel
// (`limited`); the row counts still show "N more not shown".
const ROWS_SHOWN = 200
const PREVIEW_SHOWN = 200
const POST_BUDGET = 800 * 1024
const MIN_ROWS_SHOWN = 5
const MAX_QUERY = 200
// A snooze that ended while the app was closed is not announced when it opens: only one that ended
// in the last 15 minutes, and at most 3 a refresh (the app caps notifications at 10 a minute).
const NOTIFY_WITHIN_MS = 15 * 60000
const NOTIFY_MAX = 3
const SNOOZES = new Set(SNOOZE_CHOICES)
const SNOOZE_TIMES = DEFAULT_TIMES
// The settings page's "Test": examples shown, and their titles cut (the page draws text only).
const TEST_EXAMPLES = 5
const TEST_TITLE = 120
// A group's open state as the person last left it (design-v2 "The panel": remembered), app-wide
// like the settings. A panel page has an opaque origin (no localStorage), so the host keeps it:
// `{ <group id>: true | false }`, only ids of groups that exist, at most one per group cap.
const OPEN_KEY = 'ui:groupsOpen'
/** How many group states OPEN_KEY keeps across every project's rule set. */
const MAX_OPEN_KEPT = 200
const GROUP_ID = S.ID
const FULL_FIT = Object.freeze({ rows: ROWS_SHOWN, preview: PREVIEW_SHOWN })
// The placement contract (docs/design-v2.md "The placement contract"): Inbox's own group for rows the provider has
// not judged (yet), drawn first, counted in the badge. Its id cannot be a provider's (those start with a-z).
const UNJUDGED = '_unjudged'
const UNJUDGED_NAME = 'Not judged yet'
// `ccc inbox list --read`'s one group id (never a group of a set or a provider: those start with a-z).
const READ_GROUP = '_read'
// A full `memory` push: the newest entries for items in the feeds (the contract's page).
const MEMORY_FULL = 1000
// After a failed `memory` call no diff push for this long (the next one carries everything still unsent).
const MEMORY_RETRY_MS = 60000
// What the page sends with Wrong?: actions looked at (the provider offers at most 6) and the note before it is cut.
const WRONG_SCAN = 50
const WRONG_NOTE_SCAN = 5000
const OLD_APP = 'Inbox needs cc-cockpit 0.10.0 or newer (slots and the services collector). Update the app.'

// What a failed panel action is called in its notice: the button's words, not the message type.
const ACTION_NAMES = { open: 'Open', snooze: 'Snooze', undo: 'Undo', refresh: 'Refresh', act: 'That action' }

const cut = (s, max) => (typeof s === 'string' && s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** What the editor needs to offer only what a save accepts: fields, ops, value kinds and caps. */
const TABLE = Object.freeze({
  fields: FIELDS,
  kinds: KINDS,
  to: TO,
  rest: REST,
  agenda: S.AGENDA,
  caps: { ...S.CAPS, in: MAX_IN, value: MAX_VALUE, minutes: MAX_MINUTES },
})

/** A provider group's order: score descending, unscored after, then `byTime` (a score-only change re-sorts, never re-places). */
const scoreOf = (r) => (r.pl && r.pl.score !== undefined ? r.pl.score : -1)
const byScore = (a, b) => scoreOf(b) - scoreOf(a) || byTime(a, b)
/** Not judged yet: by the position of the group Inbox's rules chose, then `byTime`. */
const byRank = (a, b) => a.rank - b.rank || byTime(a, b)

/** The unread rule (`read: null` is no read state and does not count): the groups' counts and the badge. */
const isUnread = (item) => item.read === false
/** Out of the list, in the Read view (0.7.0): only a source's `true`; `null` (no read state) stays in the list. */
const isRead = (item) => item.read === true

/** The part of a source's line both the panel and the settings page show (the host adds its own extras). */
const sourceLine = (s) => ({
  pluginId: s.pluginId,
  label: s.desc.label,
  badge: s.desc.badge,
  color: s.desc.color,
  kind: s.desc.kind,
  ...(s.desc.scope ? { scope: s.desc.scope } : {}),
  state: s.state,
  count: s.items.length,
})

/**
 * Does this app have what Inbox builds on (0.10.0: the collector and slots)? Overlay buttons were needed only for
 * Inbox's own "Done (Inbox)" button, gone in 0.7.0, so they are no longer checked.
 */
function appIsNew(ctx) {
  return (
    typeof (ctx.services && ctx.services.useAll) === 'function' &&
    typeof ctx.slots === 'object' &&
    ctx.slots !== null
  )
}

/**
 * The Inbox host. `opts` exists for tests: `now` (clock), `callMs` (per-call limit of the sources and
 * of `act`), `jevTimers` (`{ set, clear }` for lib/jev.js), `timers` (the same shape, for the stores' overflow retry), `cliWaitMs`.
 */
function createInbox(ctx, opts = {}) {
  const now = opts.now || Date.now
  const callMs = opts.callMs ?? CALL_MS
  const disposers = []
  let disposed = false
  // A throwing disposer must not keep the others from running.
  const disposeAll = () => {
    for (const d of disposers) {
      try {
        if (typeof d === 'function') d()
      } catch {}
    }
  }

  if (!appIsNew(ctx)) {
    // An older app may still load Inbox (it ignores manifest keys it does not know): say what to do.
    ctx.log.warn(OLD_APP)
    const fatal = () => ctx.panels.post(PANEL, { type: 'state', version: 2, fatal: OLD_APP })
    disposers.push(ctx.panels.onMessage(PANEL, fatal))
    try {
      fatal()
    } catch {}
    const nothing = async () => {}
    return { first: Promise.resolve(), tick: nothing, refresh: nothing, act: nothing, saveSettings: nothing, dispose: disposeAll }
  }

  const call = (p, what) => withTimeout(p, callMs, what)
  const state = createState(ctx.appStorage)
  // Two sets (design-v2 "Rules" › "Per project"): the global one (ctx.appStorage) and this project's
  // own (ctx.storage, null: use the global). `settings` is the effective one, the only one placement,
  // the agenda, the panel and `ccc inbox` read; `settingsSet` names it (`global` or `project`).
  let globalSettings = S.defaults()
  let projectSettings = null
  let settings = globalSettings
  let settingsSet = 'global'
  let settingsJson = JSON.stringify(settings)
  // The last damaged override logged, so a bad value is logged once, not on every minute's read.
  let damagedLogged = null

  /** key → `{ item, placement }` of every visible item; an entry stays while its item object does. */
  const placed = new Map()
  /** Keys to place again on the next build (Jev answers). */
  const dirty = new Set()
  /** Place every item on the next build (start, rules change, a source joining or leaving). */
  let needFull = true
  let sourceIds = null
  /** The last build: groups of rows, the Read view's rows, every live item by key, the sources' views and descriptions. */
  let view = { groups: [], read: [], live: new Map(), list: [], descs: new Map() }
  let started = false
  let updatedAt = null
  let lastUndo = null
  let lastBadge
  let lastHeader = ''
  let lastAgenda
  let query = ''
  /** group id -> open, as the person left it (OPEN_KEY), for this window's groups only. */
  let groupsOpen = {}
  /**
   * Every well-formed entry of OPEN_KEY, also for groups this window does not have. With per-project
   * rule sets another project's groups are not ours, and storing only `groupsOpen` would wipe what the
   * person left in that project's window. Capped so stale ids cannot grow the key without bound.
   */
  let storedOpen = {}
  let jevLoadedAt = -Infinity
  // Whether a placement provider is active, decided at the start of each build (rule 1), and its check of one
  // row: a judged or stale placement at the item's current rev naming one of the provider's groups, else null.
  let placing = false
  let judgedOf = () => null
  // A `pending` placement's notes at the item's current rev (rule 2): the provider's word on a row it has not judged yet
  // ("model answer unusable" when its model failed for good), drawn on the owner's Not judged yet row only.
  let pendingNotesOf = () => null
  let publishQueued = false
  let ticking = null

  const sources = createSources(ctx.services.useAll(FEED), {
    log: ctx.log,
    callMs,
    timers: opts.timers,
    onChange: () => {
      updatedAt = now()
      schedulePublish()
    },
  })
  // The annotate store (design-v2 "The annotate contract"), beside the feeds: any provider of
  // `inbox-annotate` may give an item a line and labels; Inbox does not know what makes them. An app
  // whose `useAll` refuses the name runs without it, rows exactly as before (no annotator is the same).
  let annotations = null
  try {
    annotations = createAnnotations(ctx.services.useAll(ANNOTATE), {
      log: ctx.log,
      callMs,
      now,
      timers: opts.timers,
      // The cap drops annotations of items Inbox does not hold first: the last build's items.
      isLive: (key) => view.live.has(key),
      // A line or labels changed: the next build sees it (labels re-place the item, a line only redraws).
      onChange: () => schedulePublish(),
    })
  } catch (e) {
    ctx.log.warn(`annotations: ${why(e)}; the rows show the sources' previews only`)
  }

  // Views (`ctx.views`, guests): with it, every state goes per view, never a broadcast, the owner's to an owner view
  // and a guest-safe one to a read or write guest's, provider active or not. Annotators are model summaries of private
  // items (Secretary's are; the placement provider may be an annotator while it is not active: its instructions do not
  // parse, no pick among two, another one picked), and a plugin cannot list who provides `inbox-placement`, so a guest
  // gets no annotator's line, labels or list at all (fail closed). `views` is every view a page of ours is open in,
  // with main's word for who is behind it; a view not in it gets nothing. Owner views get exactly what they got before.
  const hasViews = typeof ctx.views === 'object' && ctx.views !== null && typeof ctx.views.access === 'function' && typeof ctx.views.onChange === 'function'
  const views = new Map()
  // false: no ctx.views (0.5.0's broadcast), 'views': per view, 'blind': ctx.views exists but its subscription threw,
  // so the views are unknown: one broadcast of the guest-safe state (no annotator text for anyone, the owner included).
  let perView = false
  if (hasViews) {
    try {
      disposers.push(
        ctx.views.onChange(({ view: v, access } = {}) => {
          if (typeof v !== 'string') return
          if (access === 'owner' || access === 'read' || access === 'write') views.set(v, access)
          else views.delete(v)
          schedulePublish()
        })
      )
      perView = 'views'
    } catch (e) {
      views.clear()
      perView = 'blind'
      ctx.log.warn(`views: ${why(e)}; every view gets the state without annotations`)
    }
  }
  // The placement provider (lib/placement.js): only on an app with `services.provider` (the pick is read with it)
  // and per-view posts (the ones that keep a provider's fields from guests): on any other app Inbox places as 0.5.0.
  const canPlace = typeof ctx.services.provider === 'function' && typeof ctx.services.use === 'function' && perView === 'views'
  let placement = null
  if (canPlace) {
    try {
      placement = createPlacement(ctx.services, {
        log: ctx.log,
        callMs,
        now,
        timers: opts.timers,
        isLive: (key) => view.live.has(key),
        // Only a change that can show: while active, or becoming so (a provider with no groups changes nothing,
        // so Inbox posts exactly what 0.5.0 would, not one post more).
        onChange: () => {
          if (view.active || placement.active()) schedulePublish()
        },
        // The provider's first full set: it gets Inbox's whole memory (rule 5).
        onLoaded: () => void pushMemory(true),
      })
      placement.start()
    } catch (e) {
      if (placement) placement.dispose()
      placement = null
      ctx.log.warn(`placement: ${why(e)}; rows are placed by the rules only`)
    }
  }

  const jev = createJev({
    store: ctx.appStorage,
    services: ctx.services,
    now,
    timers: opts.jevTimers,
    log: ctx.log,
    onAnswer: (refs) => {
      for (const r of refs) dirty.add(keyOf(r.pluginId, r.id))
      schedulePublish()
    },
  })

  // ---- placement ----

  /**
   * raw item -> `{ sig, raw, item, lsig }`: the item with its current annotations merged in (`labels`
   * the source's first then the annotators', at most 25; `line` and `lineBy` from the first annotator
   * by plugin id that has a line), kept while neither changes so every build hands out the same
   * object. `lsig` is the annotators' labels only: placement is redone when it changes, never for a
   * line alone (a line arriving minutes later must not move the row, since rules with time conditions
   * would be checked again). An annotation counts only at the item's current rev, line and labels
   * alike: a reply (new rev) must not keep `needs-reply`. The item's own fields (`preview` first) are
   * never changed, so rules on them, search over them and Jev's cache (title + preview) are as before.
   */
  const merges = new WeakMap()
  /** merged item -> the source's own item: a guest's state is drawn from it (no annotator's line or labels). */
  const rawOf = new WeakMap()
  /** The item as its source gave it, for a guest's state. */
  const plainOf = (item) => rawOf.get(item) || item
  function mergedOf(key, raw) {
    const anns = annotations ? annotations.at(key) : []
    let line = null
    let lineBy = null
    const extra = []
    // Rule 4: while a placement provider is active its own annotations (if it is an annotator too) are not read:
    // its summary is the row's text, and its labels must not move the row through Inbox's rules behind it.
    const skip = placing ? placement.pluginId() : null
    for (const { pluginId, annotation: a } of anns) {
      if (a.rev !== raw.rev || pluginId === skip) continue
      if (line === null && a.line) {
        line = a.line
        lineBy = pluginId
      }
      extra.push(...a.labels)
    }
    if (line === null && !extra.length) return { raw, item: raw, lsig: '' }
    const sourceLabels = raw.labels || []
    // The source's labels are already unique, so the merged list starts with them unchanged.
    const labels = extra.length ? labelsOf([...sourceLabels, ...extra], ANN_CAPS.merged, { scan: sourceLabels.length + extra.length }) : sourceLabels
    const lsig = labels.slice(sourceLabels.length).join('\n')
    const sig = JSON.stringify([lsig, line, lineBy])
    const memo = merges.get(raw)
    if (memo && memo.sig === sig) return memo
    const m = { sig, raw, lsig, item: { ...raw, labels, ...(line ? { line, lineBy } : {}) } }
    merges.set(raw, m)
    rawOf.set(m.item, raw)
    return m
  }

  /**
   * Bring `view` in line with the sources, the read state, the snooze memory and the rules. Visible items keep their
   * placement unless their object changed (a new copy from the source) or they are dirty; a full
   * placement drops them all and runs inside `jev.sweep`.
   */
  function build(t) {
    // Rule 1: the provider in force is read at every build; not active is 0.5.0 exactly (`judgedOf` is null then).
    if (placement) placement.poll()
    placing = Boolean(placement && placement.active())
    if (placing) {
      const ids = new Set(placement.groups().map((g) => g.id))
      judgedOf = (key, item) => {
        const pl = placement.at(key)
        return pl && (pl.state === 'judged' || pl.state === 'stale') && pl.rev === item.rev && pl.group && ids.has(pl.group) ? pl : null
      }
      pendingNotesOf = (key, item) => {
        const pl = placement.at(key)
        return pl && pl.state === 'pending' && pl.rev === item.rev && Array.isArray(pl.notes) && pl.notes.length ? pl.notes : null
      }
    } else {
      judgedOf = () => null
      pendingNotesOf = () => null
    }
    const list = sources.list()
    const descs = new Map(list.map((s) => [s.pluginId, s.desc]))
    const ids = list.map((s) => s.pluginId).sort().join('\u0000')
    if (ids !== sourceIds) {
      sourceIds = ids
      needFull = true
    }
    const live = new Map()
    const merged = new Map()
    for (const s of list) {
      for (const it of s.items) {
        const key = keyOf(s.pluginId, it.id)
        const m = mergedOf(key, it)
        live.set(key, m.item)
        merged.set(key, m)
      }
    }
    const o = { now: t, kindOf: (id) => (descs.get(id) || {}).kind, jevAnswer: jev.answer }
    // A row the provider placed needs Inbox's own placement only for a guest's state (rule 7): from cached Jev
    // answers, never a request. It is placed again with requests once the provider no longer places it.
    const oCached = { ...o, jevAnswer: jev.cachedAnswer }
    const full = needFull
    const run = () => {
      if (full) placed.clear()
      for (const k of dirty) placed.delete(k)
      const visible = []
      const read = []
      for (const [key, item] of live) {
        // Read first, before snooze and before any placement (rule 2): a read row is in the Read view whatever
        // its snooze, and never in a group. Its placement is dropped, so Mark unread places it again: the
        // provider's verdict is still held at the same rev (no new model call), Inbox's from its Jev cache.
        if (isRead(item)) {
          placed.delete(key)
          // Queued or parked Jev work for it would ask about a row no group shows; cached answers stay, so Mark
          // unread places it again for free.
          jev.forget(item.source, item.id)
          read.push({ key, item })
          continue
        }
        const st = state.status(item, t)
        if (st.hidden) {
          // Placed again when it comes back (a woken snooze, an undo): the rules decide where.
          placed.delete(key)
          continue
        }
        let p = placed.get(key)
        const m = merged.get(key)
        const cached = judgedOf(key, item) !== null
        if (!p || p.raw !== m.raw || p.lsig !== m.lsig || p.cached !== cached) {
          p = { item, raw: m.raw, lsig: m.lsig, cached, placement: placeItem(settings, item, cached ? oCached : o) }
          placed.set(key, p)
        }
        visible.push({ key, item, placement: p.placement, back: st.back })
      }
      for (const [key, p] of [...placed]) {
        if (live.has(key)) continue
        placed.delete(key)
        // Left its feed: a Jev request still queued for it is dropped, not asked (a full placement's
        // sweep does the same for everything at once).
        if (!full) jev.forget(p.item.source, p.item.id)
      }
      read.sort(byTime)
      return { visible, read }
    }
    const { visible, read } = full ? jev.sweep(run) : run()
    needFull = false
    dirty.clear()
    const groups = settings.groups.map((g) => ({ ...g, rows: [] }))
    if (!groups.some((g) => g.id === REST)) groups.push({ id: REST, name: 'Rest', collapsed: true, badge: false, rows: [] })
    const at = new Map(groups.map((g) => [g.id, g]))
    for (const r of visible) (at.get(r.placement.group) || at.get(REST)).rows.push(r)
    for (const g of groups) g.rows.sort(byTime)
    // `groups` are Inbox's own (the 0.5.0 list, and a guest's while a provider is active); `placed` the provider's.
    view = { groups, read, live, list, descs, active: placing, placed: placing ? placedGroups(visible) : null }
    return view
  }

  /**
   * Rules 2 and 3: the groups while a provider is active. Not judged yet first, the provider's groups, then Inbox's
   * Rest unless the provider named `rest`. A row the provider judged at its current rev goes to that group; any
   * other row is Inbox's: a rule to Rest (or to a group since deleted) sends it to Rest, any other rule or none to
   * Not judged yet, ordered by where Inbox's rules would have put it.
   */
  function placedGroups(visible) {
    const rest = settings.groups.find((g) => g.id === REST) || { id: REST, name: 'Rest', collapsed: true, badge: false }
    const out = [{ id: UNJUDGED, name: UNJUDGED_NAME, collapsed: false, badge: true, notJudged: true, rows: [] }]
    for (const g of placement.groups()) {
      out.push({ id: g.id, name: g.name, collapsed: g.special === true, badge: g.badge === true, special: g.special === true, ...(g.today !== undefined ? { today: g.today } : {}), rows: [] })
    }
    if (!out.some((g) => g.id === REST)) out.push({ id: REST, name: rest.name, collapsed: rest.collapsed, badge: rest.badge, rows: [] })
    const at = new Map(out.map((g) => [g.id, g]))
    const order = new Map(settings.groups.map((g, i) => [g.id, i]))
    for (const r of visible) {
      const target = targetOf(r.key, r.item, r.placement)
      const pl = target.pl
      at.get(target.group).rows.push({ ...r, pl, ...(target.group === UNJUDGED ? { rank: order.get(r.placement.rule === null ? REST : r.placement.group) ?? order.size } : {}) })
    }
    for (const g of out) g.rows.sort(g.notJudged ? byRank : byScore)
    return out
  }

  /** Where a row goes while a provider is active: `{ group, pl }` (`pl` the judged placement, or null). */
  function targetOf(key, item, ruled) {
    const pl = judgedOf(key, item)
    if (pl) return { group: pl.group, pl }
    return { group: ruled.rule !== null && ruled.group === REST ? REST : UNJUDGED, pl: null }
  }

  /** The groups the owner sees: the provider's while it is active, else Inbox's. */
  const shownGroups = () => (view.active ? view.placed : view.groups)

  const descOf = (pluginId) => view.descs.get(pluginId) || { label: pluginId, badge: 'FEED', color: 'grey', kind: 'other' }

  /** One row as the panel draws it: plain data, text only, the actions minus `open` (the row click). */
  function rowOut(key, item, extra, fit = FULL_FIT) {
    const d = descOf(item.source)
    const actions = item.actions || []
    return {
      key,
      source: item.source,
      id: item.id,
      title: item.title,
      ...(item.preview && fit.preview > 0 ? { preview: cut(item.preview, fit.preview) } : {}),
      // An annotator's line (mergedOf): drawn in place of the preview, which stays for the hover. Kept
      // when the budget drops previews: it is what the row shows. `lineBy` is the plugin id; the
      // state's `annotators` carries each label once.
      ...(item.line ? { line: item.line, lineBy: item.lineBy } : {}),
      time: item.time,
      ...(item.from ? { from: item.from } : {}),
      ...(item.to ? { to: item.to } : {}),
      ...(item.place ? { place: item.place } : {}),
      labels: item.labels || [],
      read: item.read,
      mentionsMe: item.mentionsMe === true,
      actions: actions.filter((a) => a.id !== 'open'),
      canOpen: actions.some((a) => a.id === 'open'),
      badge: d.badge,
      color: d.color,
      label: d.label,
      // The source's kind (describe()): the page lays a chat row out as place · sender, then the message.
      kind: d.kind,
      ...extra,
    }
  }

  /**
   * The provider's fields of a row it placed, for the owner's state only (rule 7): the summary, the dim `why` line,
   * the deadline, the notes and its row actions with the Wrong? form's choices.
   */
  function placedFields(pl) {
    return {
      ...(pl.summary ? { summary: pl.summary } : {}),
      ...(pl.why ? { why: pl.why } : {}),
      ...(pl.due ? { due: pl.due } : {}),
      ...(pl.notes ? { notes: [...pl.notes] } : {}),
      ...(pl.rowActions ? { rowActions: pl.rowActions.map((a) => ({ ...a })) } : {}),
      ...(pl.wrongChoices ? { wrongChoices: pl.wrongChoices.map((c) => ({ ...c })) } : {}),
    }
  }

  /**
   * One row of the owner's state while a provider is active. A row it placed: its fields, no rule reason, and no
   * annotator line when it has a summary (rule 4). Any other row is Inbox's: the rule's reason, and in Not judged
   * yet `notJudged` (the page draws the source's preview, no chip, no Wrong?). `marks`: `back`, or a search hit's
   * `snoozed`.
   */
  function ownerRow(r, group, fit, marks) {
    if (!r.pl) {
      const notes = group === UNJUDGED ? pendingNotesOf(r.key, r.item) : null
      return rowOut(r.key, r.item, { reason: r.placement.reason, jev: r.placement.jev, ...marks, ...(group === UNJUDGED ? { notJudged: true } : {}), ...(notes ? { notes: [...notes] } : {}) }, fit)
    }
    // `rev`: the version the row shows, so an open Wrong? form can tell the item changed under it (the page closes it,
    // and the host refuses a 'wrong' naming another rev; the ref is still built from Inbox's own copy).
    // `stale`: the verdict shown is the old rev's stand-in; a judged one at the same rev is another verdict, so a form
    // opened on the stand-in closes when it lands (as for a new rev).
    const out = rowOut(r.key, r.item, { ...marks, ...placedFields(r.pl), rev: r.item.rev, ...(r.pl.state === 'stale' ? { stale: true } : {}) }, fit)
    if (r.pl.summary) {
      delete out.line
      delete out.lineBy
    }
    return out
  }

  /** The provider's text a search also looks in, for the owner's state (rule 5): a judged row's summary and `why`. */
  const placedText = (item) => {
    const pl = judgedOf(keyOf(item.source, item.id), item)
    return pl ? [pl.summary, pl.why] : []
  }

  /** A Read view row (or a read search hit): the item as its source gave it, with the source's actions, no placement. */
  const readRowOut = (key, item, fit) => rowOut(key, item, {}, fit)

  /**
   * The read hits of a search: newest first, their own cap (`fit.rows`, as a group's), so many unread hits never
   * hide every read one; publish()'s budget shrinks `fit` for both. Never placed (rule 2), so a read hit says
   * nothing a group or a rule would.
   */
  function readHits(read, fit) {
    read.sort(byTime)
    return read.slice(0, fit.rows).map((r) => readRowOut(r.key, r.item, fit))
  }

  /** Search results grouped as the owner's list is while a provider is active; read hits in their own list. */
  function ownerSearchOut(t, fit) {
    const hits = search(query, [...view.live.values()], placedText)
    const groups = view.placed.map((g) => ({ id: g.id, name: g.name, rows: [] }))
    const at = new Map(groups.map((g) => [g.id, g]))
    const o = { now: t, kindOf: (id) => descOf(id).kind, jevAnswer: jev.cachedAnswer }
    const read = []
    for (const h of hits) {
      const key = keyOf(h.pluginId, h.id)
      if (isRead(h.item)) {
        read.push({ key, item: h.item })
        continue
      }
      const p = placed.get(key)
      const ruled = p ? p.placement : placeItem(settings, h.item, o)
      const hidden = state.status(h.item, t).hidden
      const target = targetOf(key, h.item, ruled)
      at.get(target.group).rows.push({ key, item: h.item, placement: ruled, pl: target.pl, snoozed: hidden })
    }
    let shown = 0
    for (const g of groups) {
      g.rows.sort(byTime)
      g.rows = g.rows.slice(0, Math.max(0, fit.rows - shown)).map((r) => ownerRow(r, g.id, fit, { snoozed: r.snoozed }))
      shown += g.rows.length
    }
    return { query, count: hits.length, groups: groups.filter((g) => g.rows.length), read: readHits(read, fit) }
  }

  /** Search results grouped as the list is, snoozed items marked; read hits in their own list (the Read section). */
  function searchOut(t, fit, mode) {
    if (!query) return null
    if (mode === 'owner') return ownerSearchOut(t, fit)
    // A guest's search runs over the sources' own items: a hit on an annotator's line would tell what it says.
    const guest = mode === 'guest'
    const items = [...view.live.values()]
    const hits = search(query, guest ? items.map(plainOf) : items)
    const groups = view.groups.map((g) => ({ id: g.id, name: g.name, rows: [] }))
    const at = new Map(groups.map((g) => [g.id, g]))
    const o = { now: t, kindOf: (id) => descOf(id).kind, jevAnswer: jev.cachedAnswer }
    const read = []
    for (const h of hits) {
      const key = keyOf(h.pluginId, h.id)
      if (isRead(h.item)) {
        read.push({ key, item: h.item })
        continue
      }
      // A guest's hit is placed again over the source's own item (guestGroups); a hidden item has no placement (Jev is
      // never asked for it): placed here from cached answers only.
      const p = guest ? null : placed.get(key)
      const placement = p ? p.placement : placeItem(settings, h.item, o)
      const hidden = state.status(h.item, t).hidden
      ;(at.get(placement.group) || at.get(REST)).rows.push({ key, item: h.item, placement, snoozed: hidden })
    }
    let shown = 0
    for (const g of groups) {
      g.rows.sort(byTime)
      g.rows = g.rows.slice(0, Math.max(0, fit.rows - shown)).map((r) => rowOut(r.key, r.item, { reason: r.placement.reason, jev: r.placement.jev, snoozed: r.snoozed }, fit))
      shown += g.rows.length
    }
    return { query, count: hits.length, groups: groups.filter((g) => g.rows.length), read: readHits(read, fit) }
  }

  /**
   * Inbox's own groups for a guest's state: every visible row placed again by the rules over the source's own item, so
   * no annotator's label moves it (a label rule's group or reason would tell what the annotator said), from cached Jev
   * answers only (a guest's state never asks Jev). A row no annotator touched keeps its placement.
   */
  function guestGroups(t) {
    const o = { now: t, kindOf: (id) => (view.descs.get(id) || {}).kind, jevAnswer: jev.cachedAnswer }
    const groups = view.groups.map((g) => ({ ...g, rows: [] }))
    const at = new Map(groups.map((g) => [g.id, g]))
    for (const g of view.groups) {
      for (const r of g.rows) {
        const item = plainOf(r.item)
        const placement = item === r.item ? r.placement : placeItem(settings, item, o)
        ;(at.get(placement.group) || at.get(REST)).rows.push({ ...r, item, placement })
      }
    }
    for (const g of groups) g.rows.sort(byTime)
    return groups
  }

  /**
   * The panel's whole state: groups, source lines, the Read view, search, undo. `fit` caps rows per
   * group and preview length (publish() lowers them when the message would pass the post limit);
   * `limited` is the panel's line saying so.
   */
  function snapshot(t, fit = FULL_FIT, limited = null, mode = null) {
    // `mode`: null with no provider active (0.5.0's state, every view), else 'owner' (the provider's groups and
    // fields) or 'guest' (rule 7: Inbox's own groups and rules, built by the same code as 0.5.0's state, so no
    // field of the provider's can be in it).
    const owner = mode === 'owner'
    // A guest's state carries no annotator's line, labels or list (see `views`): rows from the source's own items.
    const guest = mode === 'guest'
    const src = owner ? view.placed : guest ? guestGroups(t) : view.groups
    const groups = src.map((g) => ({
      id: g.id,
      name: g.name,
      collapsed: g.collapsed,
      badge: g.badge,
      ...(owner && g.special ? { special: true } : {}),
      ...(owner && g.today !== undefined ? { today: g.today } : {}),
      ...(owner && g.notJudged ? { notJudged: true } : {}),
      count: g.rows.length,
      unread: g.rows.filter((r) => isUnread(r.item)).length,
      rows: g.rows.slice(0, fit.rows).map((r) => (owner ? ownerRow(r, g.id, fit, { back: r.back }) : rowOut(r.key, guest ? plainOf(r.item) : r.item, { reason: r.placement.reason, jev: r.placement.jev, back: r.back }, fit))),
    }))
    const shownBy = new Map()
    for (const g of src) for (const r of g.rows) shownBy.set(r.item.source, (shownBy.get(r.item.source) || 0) + 1)
    return {
      type: 'state',
      version: 2,
      now: t,
      updatedAt,
      groups,
      sources: view.list.map((s) => ({
        ...sourceLine(s),
        message: s.message,
        error: s.error,
        stale: s.stale,
        asOf: s.asOf,
        loaded: s.loaded,
        refused: s.refused,
        overCap: s.overCap,
        shown: shownBy.get(s.pluginId) || 0,
      })),
      // The Read view: every live read item, newest first, with the source's actions (Mark unread). Inbox's own data
      // only, owner and guest alike (a guest's from the source's own item: no annotator's line or labels).
      read: {
        count: view.read.length,
        rows: view.read.slice(0, fit.rows).map((r) => readRowOut(r.key, guest ? plainOf(r.item) : r.item, fit)),
      },
      search: searchOut(t, fit, mode),
      undo: lastUndo && t < lastUndo.until ? { label: lastUndo.label, until: lastUndo.until } : null,
      agenda: settings.agenda,
      // Rule 4: an active provider that also annotates is not listed (its annotations are not read).
      annotators: annotations && !guest ? annotations.list().filter((a) => !(view.active && a.pluginId === placement.pluginId())).map((a) => ({ pluginId: a.pluginId, label: a.label })) : [],
      groupsOpen: owner ? openOf(storedOpen, view.placed.map((g) => g.id)) : openOf(groupsOpen),
      limited,
      // The provider's name and status line: the owner's state only (the in-page chip, never the panel header).
      // `groups`: the provider's own, for the Wrong? form (Not judged yet and Inbox's Rest are not its to name).
      ...(owner ? { placement: { label: placement.label(), status: placement.status(), groups: placement.groups().map((g) => ({ id: g.id, name: g.name })) } } : {}),
    }
  }

  /**
   * The largest snapshot that fits POST_BUDGET: the full one, else without previews, else with the
   * rows per group halved down to MIN_ROWS_SHOWN. Null when even that does not fit (the caller
   * then posts a notice instead of a state the app would refuse).
   */
  function fittedSnapshot(t, mode = null) {
    const full = snapshot(t, FULL_FIT, null, mode)
    if (JSON.stringify(full).length <= POST_BUDGET) return full
    const limited = 'The inbox is too large to show in full: previews are hidden and fewer rows are listed. Search or narrow by source to see the rest.'
    for (let rows = ROWS_SHOWN; rows >= MIN_ROWS_SHOWN; rows = Math.floor(rows / 2)) {
      const s = snapshot(t, { rows, preview: 0 }, limited, mode)
      if (JSON.stringify(s).length <= POST_BUDGET) return s
    }
    return null
  }

  /** The panel badge: unread items in the groups marked `badge` (`read: null`, no read state, does not count). */
  function badgeOf() {
    let n = 0
    // One count for every view (rule 7): the owner's groups (Not judged yet and the provider's `badge` groups).
    for (const g of shownGroups()) if (g.badge) for (const r of g.rows) if (isUnread(r.item)) n++
    return n > 0 ? n : null
  }

  /** The app's title bar of the panel: when a source last changed, and refresh (the app's gear opens the settings page). */
  function header() {
    if (typeof ctx.panels.header !== 'function') return
    const d = updatedAt ? new Date(updatedAt) : null
    const spec = {
      meta: d ? `updated ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : 'loading…',
      // Each source answers snapshot() from what it last fetched (its own poll fetches): the button
      // reads that again, it does not make a source fetch, so the title does not promise one.
      actions: [{ id: 'refresh', icon: 'refresh', title: 'Reload from the sources' }],
    }
    const json = JSON.stringify(spec)
    if (json === lastHeader) return
    lastHeader = json
    try {
      ctx.panels.header(PANEL, spec)
    } catch (e) {
      ctx.log.warn(`panel header: ${why(e)}`)
    }
  }

  /** The agenda slot from the setting; placed again only when the setting changes. Inbox never reads the calendar. */
  function placeAgenda() {
    if (typeof ctx.panels.slots !== 'function') return
    const pos = settings.agenda
    if (pos === lastAgenda) return
    try {
      ctx.panels.slots(PANEL, pos === 'off' ? null : [{ type: 'agenda', position: pos, height: AGENDA_HEIGHT }])
      lastAgenda = pos
    } catch (e) {
      ctx.log.warn(`agenda slot: ${why(e)}`)
    }
  }

  function publish() {
    if (disposed || !started) return
    const t = now()
    build(t)
    announceNew(t)
    header()
    if (perView === 'views') publishViews(t)
    else {
      try {
        const s = fittedSnapshot(t, perView === 'blind' ? 'guest' : null)
        if (s) ctx.panels.post(PANEL, s)
        else {
          ctx.log.error('post: the panel state passes the post limit even cut down')
          notice('The inbox is too large to show. Turn off a source or remove groups in the Inbox settings.')
        }
      } catch (e) {
        ctx.log.error(`post: ${why(e)}`)
        notice(`The inbox could not be shown: ${why(e)}`)
      }
    }
    // Open settings pages hear of the annotators' changes (a slow first snapshot, a refusal, one joining).
    for (const p of settingsPages) p.pushAnnotators()
    // The provider hears of snooze, undo and a snoozed item back (rule 5): a diff, when there is one.
    if (placement) scheduleMemory()
    const b = badgeOf()
    if (b !== lastBadge) {
      lastBadge = b
      try {
        ctx.badge(PANEL, b)
      } catch (e) {
        ctx.log.warn(`badge: ${why(e)}`)
      }
    }
  }

  /**
   * With `ctx.views` (rule 7, fail closed), provider active or not: one post per view known to `ctx.views`, the owner's
   * state to an owner view (0.5.0's while no provider is active) and the guest state to a read or write guest's
   * (Inbox's own groups and rules, no provider field, no annotator's line, labels or list); never a broadcast, so a
   * view Inbox does not know gets nothing. Each state is built once.
   */
  function publishViews(t) {
    const states = new Map()
    for (const [v, access] of views) {
      const mode = access !== 'owner' ? 'guest' : view.active ? 'owner' : null
      try {
        if (!states.has(mode)) states.set(mode, fittedSnapshot(t, mode))
        const s = states.get(mode)
        if (s) ctx.panels.post(PANEL, s, { view: v })
        else {
          ctx.log.error('post: the panel state passes the post limit even cut down')
          notice('The inbox is too large to show. Turn off a source or remove groups in the Inbox settings.', { view: v })
        }
      } catch (e) {
        ctx.log.error(`post: ${why(e)}`)
        notice(`The inbox could not be shown: ${why(e)}`, { view: v })
      }
    }
  }

  /** One publish for a burst of events and answers (each `item` of a burst would be one otherwise). */
  function schedulePublish() {
    if (publishQueued || disposed) return
    publishQueued = true
    queueMicrotask(() => {
      publishQueued = false
      publish()
    })
  }

  // ---- the `inbox` service: groups and the `new` event (lib/fresh.js) ----

  // Only on an app that can provide and emit (Calendar's check); an older one runs Inbox as before.
  const canProvide = typeof ctx.services.provide === 'function' && typeof ctx.services.emit === 'function'
  const fresh = canProvide ? createFresh({ timers: opts.timers, onDue: () => schedulePublish() }) : null

  /** The groups in force as the panel has them, Rest last (build() adds it when the set has none). */
  function groupsOut() {
    // Rule 9: the groups in force are the provider's while it is active (Not judged yet first, Rest last).
    if (view.active) return view.placed.map((g) => ({ id: g.id, name: g.name }))
    const out = settings.groups.map((g) => ({ id: g.id, name: g.name }))
    if (!out.some((g) => g.id === REST)) out.push({ id: REST, name: 'Rest' })
    return out
  }

  /**
   * After each build (publish only, so `ccc inbox` and a rule test never emit): the rows that became
   * news. Its trouble is logged and never stops the panel.
   */
  function announceNew(t) {
    if (!fresh) return
    try {
      const rows = []
      const shown = new Set()
      // While a provider is active (rule 9): its groups, a row waits for a judged placement instead of a line, and
      // the event's line is the summary of a placed row, else the annotator's line.
      for (const g of shownGroups()) {
        for (const r of g.rows) {
          shown.add(r.key)
          // A stale placement is the old rev's verdict kept in place while the new one is judged: its summary is the
          // previous message's, so the row waits as an unjudged one does, and if it goes out unjudged its line is the
          // annotator's, never that summary.
          const judged = r.pl && r.pl.state === 'judged' ? r.pl : null
          const placed = view.active ? { unjudged: !judged, line: judged ? judged.summary || null : r.item.line || null } : {}
          // A stale row sits in its old verdict's group; the event names the group it has now, which is none yet.
          const asUnjudged = view.active && r.pl && !judged
          const un = asUnjudged ? view.placed.find((x) => x.id === UNJUDGED) : null
          const group = asUnjudged ? { group: UNJUDGED, groupName: un ? un.name : UNJUDGED_NAME } : { group: g.id, groupName: g.name }
          rows.push({ item: r.item, ...group, jevPending: r.placement.jev === 'pending', ...placed })
        }
      }
      const hidden = []
      for (const [key, item] of view.live) if (!shown.has(key)) hidden.push(item)
      const events = fresh.observe(t, {
        sources: view.list.map((s) => ({ pluginId: s.pluginId, pending: s.pending, loaded: s.loaded })),
        rows,
        hidden,
        descOf: (id) => descOf(id),
        annotated: Boolean(annotations && annotations.list().length),
        ...(view.active ? { placing: true } : {}),
      })
      // One emit at a time: a throw loses that event only, never the rest of the build's.
      for (const e of events) {
        try {
          ctx.services.emit(SERVICE, 'new', e)
        } catch (err) {
          ctx.log.warn(`new items: emit ${e.key}: ${why(err)}`)
        }
      }
    } catch (e) {
      ctx.log.warn(`new items: ${why(e)}`)
    }
  }

  if (canProvide) {
    try {
      ctx.services.provide(SERVICE, { groups: async () => groupsOut() })
    } catch (e) {
      ctx.log.warn(`provide ${SERVICE}: ${why(e)}`)
    }
  }

  // ---- settings and shared state ----

  /**
   * The effective set from the two: this project's own when it has one, else the global. One that
   * differs from the current: every item placed again, the agenda moved. Changing only which set is
   * in force (the same content) places nothing again; `why` names the new one at once.
   */
  function applyEffective() {
    const next = projectSettings || globalSettings
    settingsSet = projectSettings ? 'project' : 'global'
    const json = JSON.stringify(next)
    if (json === settingsJson) return
    settings = next
    settingsJson = json
    needFull = true
    placeAgenda()
    schedulePublish()
  }

  /** A new global set (read or saved). */
  function applyGlobal(next) {
    globalSettings = next
    applyEffective()
  }

  /** This project's own set (read or saved), or null to use the global one. */
  function applyProject(next) {
    projectSettings = next
    applyEffective()
  }

  /** The stored override of this project, validated; a damaged one is logged once and counts as none. */
  async function loadProject() {
    const o = await S.loadOverride(ctx.storage)
    if (o.damaged && o.damaged !== damagedLogged) ctx.log.warn(`project rules: the stored set is damaged (${o.damaged}); the global rules apply`)
    damagedLogged = o.damaged || null
    return o.settings
  }

  /** Validate and store the global settings (the app's settings page), applied in this window at once. Resolves what was stored. */
  async function saveSettings(raw) {
    const s = await S.saveSettings(ctx.appStorage, raw)
    applyGlobal(s)
    return s
  }

  /** Validate and store this project's own set (its settings page), applied at once. Resolves what was stored. */
  async function saveProjectSettings(raw) {
    const s = await S.saveOverride(ctx.storage, raw)
    damagedLogged = null
    applyProject(s)
    return s
  }

  /** Drop this project's own set: the global rules apply again, every item placed by them. */
  async function useGlobalSettings() {
    await S.clearOverride(ctx.storage)
    damagedLogged = null
    applyProject(null)
  }

  /** The remembered open states of groups that exist now (a deleted group's entry is dropped); `extra`: the provider's. */
  function openOf(raw, extra = []) {
    const ids = new Set([...settings.groups.map((g) => g.id), REST, ...extra])
    const out = {}
    if (isObj(raw)) for (const [id, v] of Object.entries(raw)) if (GROUP_ID.test(id) && ids.has(id) && typeof v === 'boolean') out[id] = v
    return out
  }

  /** OPEN_KEY's well-formed entries, any group id, the newest MAX_OPEN_KEPT (insertion order). */
  function keptOpen(raw) {
    const out = {}
    if (isObj(raw)) for (const [id, v] of Object.entries(raw)) if (GROUP_ID.test(id) && typeof v === 'boolean') out[id] = v
    const ids = Object.keys(out)
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_OPEN_KEPT))) delete out[id]
    return out
  }

  /** The panel's toggle of a group: remembered at once here, stored for the other windows and the next start. */
  async function rememberOpen(id, open) {
    if (typeof id !== 'string' || !GROUP_ID.test(id) || typeof open !== 'boolean') return
    if (!Object.hasOwn(openOf({ [id]: open }, view.active ? view.placed.map((g) => g.id) : []), id)) return
    // Re-inserted last, so the cap drops the longest-untouched ids first.
    const { [id]: _old, ...others } = storedOpen
    const next = keptOpen({ ...others, [id]: open })
    storedOpen = next
    groupsOpen = openOf(next)
    try {
      await ctx.appStorage.set(OPEN_KEY, next)
    } catch (e) {
      ctx.log.warn(`group state: ${why(e)}`)
    }
  }

  /**
   * Both sets (the global one: another window may have saved it; this project's: read the same way,
   * though only this project's page writes it), what other windows may have written: snooze, now
   * and then the Jev answers.
   */
  async function readSettings() {
    try {
      globalSettings = await S.loadSettings(ctx.appStorage)
    } catch (e) {
      ctx.log.warn(`settings: ${why(e)}`)
    }
    try {
      projectSettings = await loadProject()
    } catch (e) {
      ctx.log.warn(`project settings: ${why(e)}`)
    }
    applyEffective()
  }

  async function reloadShared() {
    await readSettings()
    // After the settings: only ids of groups that exist are kept.
    try {
      const raw = await ctx.appStorage.get(OPEN_KEY)
      if (raw !== undefined) {
        storedOpen = keptOpen(raw)
        groupsOpen = openOf(storedOpen)
      }
    } catch (e) {
      ctx.log.warn(`group state: ${why(e)}`)
    }
    try {
      await state.load()
    } catch (e) {
      ctx.log.warn(`state: ${why(e)}`)
    }
    if (now() - jevLoadedAt >= JEV_LOAD_MS) {
      jevLoadedAt = now()
      try {
        await jev.load()
      } catch (e) {
        ctx.log.warn(`jev cache: ${why(e)}`)
      }
    }
  }

  async function announceWoken(t) {
    let sent = 0
    for (const e of state.woken(t)) {
      // A read item is in the Read view: its snooze ending says nothing new (marked handled all the same).
      const it = view.live.get(keyOf(e.pluginId, e.id))
      const fresh = t - e.until <= NOTIFY_WITHIN_MS && Boolean(it) && !isRead(it)
      if (fresh && sent < NOTIFY_MAX) {
        sent++
        // Not awaited: notify resolves when the notification is shown, and a refresh must not wait.
        ctx.notify(e.title || 'A snoozed item is back', { title: 'Inbox: snooze ended' }).catch((err) => ctx.log.warn(`notify: ${why(err)}`))
      }
      // Marked either way: an old or gone one is never announced later.
      await state.markNotified(e).catch((err) => ctx.log.warn(`state: ${why(err)}`))
    }
  }

  /** Every minute: what other windows wrote, upkeep of the memory, woken snoozes. Sources push their own changes. */
  async function tick() {
    if (ticking) return ticking
    ticking = (async () => {
      await first
      await reloadShared()
      if (disposed) return
      // The pick is read again, and a provider whose snapshot failed is asked again (once a minute, never a loop).
      if (placement) placement.tick()
      const t = now()
      build(t)
      const listed = [...view.live.values()].map((it) => ({ pluginId: it.source, id: it.id }))
      await state.touch(listed, t).catch((e) => ctx.log.warn(`touch: ${why(e)}`))
      await state.prune(t).catch((e) => ctx.log.warn(`prune: ${why(e)}`))
      await jev.prune().catch((e) => ctx.log.warn(`jev prune: ${why(e)}`))
      await announceWoken(t)
      publish()
    })().finally(() => {
      ticking = null
    })
    return ticking
  }

  /** The header's refresh: every source's `snapshot()` again. */
  async function refresh() {
    await first
    // The annotators are asked too but not waited for: their answers publish on their own, and a slow one
    // must not hold the refresh (nor `ccc inbox` behind it).
    if (annotations) void annotations.refresh().catch((e) => ctx.log.warn(`annotations: refresh: ${why(e)}`))
    if (placement) void placement.snapshot()
    await Promise.all(sources.list().map((s) => sources.snapshot(s.pluginId)))
    await reloadShared()
    publish()
  }

  // ---- actions ----

  /** A live item by key (hidden or not), or null. */
  const liveByKey = (key) => (typeof key === 'string' ? view.live.get(key) || null : null)
  /** A live item in the list (not read, not snoozed), or null. */
  const visibleByKey = (key) => {
    const it = liveByKey(key)
    return it && !isRead(it) && !state.status(it, now()).hidden ? it : null
  }
  const memoryRow = (it) => ({ pluginId: it.source, id: it.id, title: it.title, badge: descOf(it.source).badge, rev: it.rev })

  function setUndo(token, label, t) {
    lastUndo = { token, label, until: t + UNDO_MS }
  }

  /** Snooze in Inbox's memory only. Resolves `{ item, until }` (the time that was stored), or null when there is none to snooze (or no such choice). */
  async function snoozeItem(key, choice) {
    const it = visibleByKey(key)
    if (!it || !SNOOZES.has(choice)) return null
    const t = now()
    const until = untilOf(choice, t, SNOOZE_TIMES)
    setUndo(await state.snooze(memoryRow(it), until, t), `Snoozed: ${it.title}`, t)
    publish()
    return { item: it, until }
  }

  /**
   * One of the item's actions at its source: `act(id, action)` on its own plugin's handle. Refused here
   * when the item does not list the action (the source checks again). Resolves the source's reply with
   * the action's label.
   */
  async function runAction(key, action, undoRead = false) {
    const it = liveByKey(key)
    if (!it) return { ok: false, message: 'that item is no longer in the Inbox' }
    const listed = (id) => (it.actions || []).find((x) => x.id === id)
    // The Undo of a Mark read may run before the source's `item` event (read, markUnread listed) arrived: the item
    // then still lists markRead only. Either one shows the source has read state, so markUnread is accepted there
    // (the source checks again). Every other path needs the action listed.
    const a = typeof action !== 'string' ? null : listed(action) || (undoRead && action === 'markUnread' && listed('markRead') ? { id: 'markUnread', label: 'Mark unread' } : null)
    if (!a) return { ok: false, message: action === 'open' ? 'this item cannot be opened' : 'this item has no such action now' }
    const label = descOf(it.source).label
    const handle = sources.handle(it.source)
    if (!handle) return { ok: false, label: a.label, message: `${label} is no longer a source` }
    // Opening a woken snooze ends that mark (it was seen); a snoozed one (opened from a search) stays snoozed.
    // Decided before the act but applied after a successful one, so a failed or timed-out open keeps the mark.
    const endsMark = action === 'open' && !state.status(it, now()).hidden
    // An open carries the person's "Close the item after Mark read" (settings.js `closeOnAction`):
    // the source's toolbar buttons run in its own host, so the source keeps it in the overlay's type data.
    // A source that predates it ignores the third argument and keeps its own behaviour.
    const opts = action === 'open' ? [{ closeOnAction: settings.closeOnAction }] : []
    let answer
    try {
      answer = await call(handle.act(it.id, action, ...opts), `${label} ${action}`)
    } catch (e) {
      // The log gets a fixed category: a source's error text can hold mail text. The person's notice
      // (the caller's) still shows it, as text.
      // By plugin id: the source's label is its own text too.
      ctx.log.warn(`${action}: ${it.source} ${action} ${failureOf(e, callMs)}`)
      throw Object.assign(new Error(why(e)), { logged: true })
    }
    const reply = actReplyOf(answer)
    if (endsMark && reply.ok) await state.restore(it.source, it.id)
    // Mark read from Inbox (a row action, `e`, `ccc inbox read` or `act … markRead`): the row leaves the list once
    // the source's `item` event says read, so the person gets 6 s to take it back (the source's Mark unread).
    if (action === 'markRead' && reply.ok) {
      const t = now()
      setUndo({ read: key, rev: it.rev }, `Read: ${it.title}`, t)
      schedulePublish()
    }
    if (action === 'open') schedulePublish()
    return { ...reply, label: a.label }
  }

  /**
   * A notice. With no `ctx.views`: every view, as 0.5.0. With it (rule 7): the clicking view only (`from`), and a
   * notice no click asked for to every view Inbox knows; never a broadcast.
   */
  function notice(text, from) {
    try {
      if (perView !== 'views') ctx.panels.post(PANEL, { type: 'notice', text })
      else if (isObj(from) && typeof from.view === 'string') {
        if (views.has(from.view)) ctx.panels.post(PANEL, { type: 'notice', text }, { view: from.view })
      } else for (const v of views.keys()) ctx.panels.post(PANEL, { type: 'notice', text }, { view: v })
    } catch {
      // the panel went away
    }
  }

  // ---- the placement provider's memory and row actions (rules 5 and 8) ----

  /** Who the provider was last told about each key: `kind \0 rev`. Cleared for a full push. */
  let memSent = new Map()
  let memChain = Promise.resolve()
  let memQueued = false
  let memFailedAt = -Infinity
  // The provider the last full push went to: a diff is only ever sent on top of one (a diff queued before the
  // provider's first set answered would otherwise go first).
  let memBase = null
  const memSig = (m) => keyOf(m.kind, m.rev)

  /**
   * What the provider should hold of Inbox's memory for the items in the feeds now, by key: a hidden item's entry
   * (snooze at the stored rev), and `none` at the item's rev for one that came back (a new rev, a woken snooze):
   * taken back. Only snooze since 0.7.0 (no Done; the contract keeps `done` valid for older Inboxes).
   */
  function memoryWanted(t) {
    const out = new Map()
    for (const [key, e] of state.entries()) {
      const item = view.live.get(key)
      if (!item) continue
      if (state.status(item, t).hidden) out.set(key, { source: e.pluginId, id: e.id, rev: e.rev, kind: e.kind, at: e.at })
      else out.set(key, { source: e.pluginId, id: e.id, rev: item.rev, kind: 'none', at: t })
    }
    return out
  }

  /**
   * One push, after the one before: `full` (the provider's first set) the newest 1000 entries for items in the
   * feeds, replacing its set; else what changed since the last push. A failure is logged by the store (once a
   * minute) and holds diff pushes for a minute; what was not taken goes with the next one.
   */
  function pushMemory(full) {
    memChain = memChain
      .then(async () => {
        if (disposed || !placement) return
        const info = placement.info()
        if (!info || !info.loaded) return
        const t = now()
        if (!full && (memBase !== info.pluginId || t - memFailedAt < MEMORY_RETRY_MS)) return
        if (full) memBase = info.pluginId
        const wanted = memoryWanted(t)
        let send
        const dropped = []
        if (full) {
          send = [...wanted.values()].filter((m) => m.kind !== 'none').sort((a, b) => b.at - a.at).slice(0, MEMORY_FULL)
        } else {
          send = []
          for (const [key, m] of wanted) if (memSent.get(key) !== memSig(m)) send.push(m)
          for (const key of [...memSent.keys()]) {
            if (wanted.has(key)) continue
            const item = view.live.get(key)
            // Undone or restored: taken back. Gone from its feed: nothing to say.
            if (item) {
              send.push({ source: item.source, id: item.id, rev: item.rev, kind: 'none', at: t })
              dropped.push(key)
            } else memSent.delete(key)
          }
          if (!send.length) return
        }
        const ok = await placement.memory(send, full)
        if (!ok) {
          memFailedAt = now()
          if (full) memSent = new Map()
          return
        }
        memFailedAt = -Infinity
        if (full) memSent = new Map([...wanted].map(([key, m]) => [key, memSig(m)]))
        else {
          for (const m of send) memSent.set(keyOf(m.source, m.id), memSig(m))
          for (const key of dropped) memSent.delete(key)
        }
      })
      .catch((e) => ctx.log.warn(`memory: ${why(e)}`))
    return memChain
  }

  /** A diff push soon (one for a burst of publishes). */
  function scheduleMemory() {
    if (memQueued || disposed) return
    memQueued = true
    queueMicrotask(() => {
      memQueued = false
      void pushMemory(false)
    })
  }

  /** Is this message from the owner: the listener's `from` and main's word for that view now both say so (rule 8). */
  function fromOwner(from) {
    if (!isObj(from) || typeof from.view !== 'string' || from.access !== 'owner') return false
    try {
      return views.get(from.view) === 'owner' && ctx.views.access(from.view) === 'owner'
    } catch {
      return false
    }
  }

  /** Wrong?'s data checked against what Inbox holds for the row (rule 8); null when it does not fit. */
  function wrongData(m, pl) {
    const groups = new Set(placement.groups().map((g) => g.id))
    if (typeof m.group !== 'string' || !groups.has(m.group)) return null
    const offered = new Set((pl.wrongChoices || []).map((c) => c.id))
    const raw = m.actions === undefined ? [] : m.actions
    if (!Array.isArray(raw) || raw.length > WRONG_SCAN || !raw.every((a) => typeof a === 'string' && offered.has(a))) return null
    const note = typeof m.note === 'string' ? clean(m.note.slice(0, WRONG_NOTE_SCAN), PLACE_CAPS.wrongNote) || '' : ''
    return { group: m.group, actions: [...new Set(raw)], note, improve: m.improve === true }
  }

  /**
   * A row action of the provider's (`rowAction` with `action`, or `wrong`): only from an owner view, only one the
   * row offers now, with a ref Inbox builds from its own copy (never the page's id or rev). A refusal from anyone
   * else is dropped and logged by category; the provider's answer goes to the clicking view only.
   */
  async function placementAction(m, from) {
    if (!view.active || !fromOwner(from)) {
      ctx.log.warn(`${m.type}: refused, not from the owner's view or no placement provider in force`)
      return
    }
    const it = liveByKey(m.key)
    const pl = it ? placement.at(m.key) : null
    const action = m.type === 'wrong' ? 'wrong' : m.action
    // A read item is out of the provider's groups (rule 2) though its rev is unchanged: no placement action on it.
    const offered = pl && it && !isRead(it) && pl.rev === it.rev && judgedOf(m.key, it) ? (pl.rowActions || []).find((a) => a.id === action) : null
    if (!offered) return notice('That row changed meanwhile: try again.', from)
    // The form was filled in for the version the row showed when it opened: a new reply since (a new rev) is not what
    // the person judged, so the correction is not sent to it.
    if (action === 'wrong' && (m.rev !== it.rev || (m.stale === true) !== (pl.state === 'stale'))) return notice('The item changed while the Wrong? form was open: open it again to say what was wrong now.', from)
    const ref = { source: it.source, id: it.id, rev: it.rev }
    let reply
    if (action === 'wrong') {
      const data = wrongData(m, pl)
      if (!data) return notice('Wrong? was not sent: pick one of the groups and actions shown.', from)
      reply = await placement.rowAction(ref, 'wrong', data)
    } else reply = await placement.rowAction(ref, action)
    if (!reply.ok) notice(`${offered.label} failed: ${reply.message || 'the placement provider refused'}`, from)
  }

  async function act(m, from) {
    switch (m.type) {
      case 'hello':
      case 'visible':
        await first
        await reloadShared()
        publish()
        return
      case 'refresh':
        await refresh()
        return
      case 'open':
      case 'act': {
        const action = m.type === 'open' ? 'open' : m.action
        const reply = await runAction(m.key, action)
        if (!reply.ok) notice(`${reply.label || ACTION_NAMES[m.type]} failed: ${reply.message || 'the source refused'}`, from)
        return
      }
      case 'rowAction':
      case 'wrong':
        await placementAction(m, from)
        return
      case 'snooze':
        await snoozeItem(m.key, m.choice)
        return
      case 'undo':
        await undoLast(from, typeof m.id === 'number' ? m.id : undefined)
        publish()
        return
      case 'groupOpen':
        await rememberOpen(m.id, m.open)
        return
      case 'search':
        query = typeof m.query === 'string' ? m.query.trim().slice(0, MAX_QUERY) : ''
        publish()
        return
      default:
    }
  }

  /**
   * Take back the last read or snooze. A read goes back through the source (its Mark unread, which the item lists
   * once the source sent it as read); a refusal is the clicking view's notice. Resolves the source's reply for a read.
   */
  async function undoLast(from, id, cli = false) {
    // Expired, or not the toast the page showed (`id` is its `until`): an Undo pressed late, or after a newer
    // read or snooze replaced it, must not take back something else.
    if (!lastUndo || now() >= lastUndo.until) return { ok: false, message: 'nothing to undo now' }
    if (id !== undefined && id !== lastUndo.until) return { ok: false, message: 'that undo has been replaced' }
    const { token } = lastUndo
    lastUndo = null
    if (!token || typeof token.read !== 'string') {
      await state.undo(token)
      return { ok: true }
    }
    // New content since the read (a new rev): Mark unread would act on something the person has not seen.
    const it = liveByKey(token.read)
    if (it && it.rev !== token.rev) return { ok: false, message: 'the item changed since it was read' }
    const reply = await runAction(token.read, 'markUnread', true)
    // A panel's Undo: the refusal goes to the clicking view only (notice()'s rule); `ccc inbox undo` gets it on
    // stderr alone, never as a notice to every view (the text is the source's).
    if (!reply.ok && !cli) notice(`Undo failed: ${reply.message || 'the source refused'}`, from)
    return reply
  }

  async function onPanelMessage(m, from) {
    if (!isObj(m) || typeof m.type !== 'string') return
    try {
      await act(m, from)
    } catch (e) {
      if (!e || e.logged !== true) ctx.log.warn(`${m.type}: ${why(e)}`)
      notice(`${ACTION_NAMES[m.type] || 'That'} failed: ${why(e)}`, from)
    }
  }

  disposers.push(ctx.panels.onMessage(PANEL, onPanelMessage))
  if (typeof ctx.panels.onAction === 'function') {
    disposers.push(
      ctx.panels.onAction(PANEL, (id) => {
        if (id === 'refresh') void refresh().catch((e) => ctx.log.warn(`refresh: ${why(e)}`))
      })
    )
  }

  // No overlay button of Inbox's own since 0.7.0 (its "Done (Inbox)" went with Done): an item's overlay has its
  // source's buttons only, Mark read among them.
  disposers.push(ctx.schedule(REFRESH_S, () => tick()))

  // ---- the settings page ----

  /** The sources as the page lists them (read-only): label, kind, scope, state, item count. */
  function pageSources() {
    return sources.list().map((s) => ({ ...sourceLine(s), ...(s.message ? { message: s.message } : {}) }))
  }

  /** The annotators as the page lists them (read-only): label, plugin id, how many held, refusals. */
  function pageAnnotators() {
    return annotations ? annotations.list().map((a) => ({ pluginId: a.pluginId, label: a.label, count: a.count, refused: a.refused + a.overCap, ...(a.error ? { error: a.error } : {}) })) : []
  }

  /**
   * The placement provider as the page lists it (read-only), or null when none is picked: label, plugin id, its
   * groups and placements held, refusals, the last snapshot error (Inbox's words), whether it is in force.
   */
  function pagePlacement() {
    const info = placement ? placement.info() : null
    if (!info) return null
    return { pluginId: info.pluginId, label: info.label, groups: info.groups, count: info.count, refused: info.refused + info.overCap, active: placement.active(), ...(info.error ? { error: info.error } : {}) }
  }

  /**
   * One rule of a draft tried over the items Inbox shows now (read and snoozed left out), with cached
   * Jev answers only: how many it would place where it stands (earlier rules take theirs first), how
   * many it holds for on its own, how many wait for a Jev answer, and five of the placed ones. A
   * disabled rule is tried as if enabled. The draft is checked like a save first. `opts` (for `ccc
   * inbox rules test`): `examples`, how many to list, and `refs`, each example's source and id too.
   */
  function testRule(raw, ruleId, opts = {}) {
    const checked = S.checkSettings(raw)
    if (!checked.ok) return { ok: false, reason: checked.reason, path: checked.path }
    const draft = checked.settings
    const idx = draft.rules.findIndex((r) => r.id === ruleId)
    if (idx < 0) return { ok: false, reason: 'that rule is not in the draft' }
    const rule = { ...draft.rules[idx], enabled: true }
    const tried = { ...draft, rules: draft.rules.map((r, i) => (i === idx ? rule : r)) }
    const t = now()
    build(t)
    const kindOf = (id) => descOf(id).kind
    const o = { now: t, kindOf, jevAnswer: jev.cachedAnswer }
    const placedRows = []
    let total = 0
    let holds = 0
    let pending = 0
    for (const [key, item] of view.live) {
      if (isRead(item) || state.status(item, t).hidden) continue
      total++
      const r = checkRule(rule, item, { ...o, kind: kindOf(item.source) })
      if (r.result === 'held') holds++
      else if (r.result === 'pending') pending++
      const p = placeItem(tried, item, o)
      if (p.ruleId === rule.id) placedRows.push({ key, item, placement: p })
    }
    placedRows.sort(byTime)
    return {
      ok: true,
      rule: idx + 1,
      total,
      placed: placedRows.length,
      holds,
      pending,
      jev: Boolean(rule.jev) && jev.available(),
      examples: placedRows.slice(0, opts.examples ?? TEST_EXAMPLES).map((r) => {
        const d = descOf(r.item.source)
        const ref = opts.refs ? { source: r.item.source, id: r.item.id } : {}
        return { title: cut(r.item.title, TEST_TITLE), label: d.label, badge: d.badge, color: d.color, reason: r.placement.reason, ...ref }
      }),
    }
  }

  const testId = (m) => (typeof m.ruleId === 'string' ? m.ruleId.slice(0, S.MAX_ID_LENGTH) : '')

  /**
   * The settings page's backend. Its scope comes from the app (`page.scope`), never from a message:
   * `app` (Settings > Plugins) edits the global set; `project` (This Project) edits this project's own
   * set, or shows the global one read-only while the project uses it (`useGlobal`). In project scope
   * `useGlobal { on: false }` copies the stored global set into the project (the host reads it, the
   * page sends no settings) and `{ on: true }` deletes the override (the page asked the person
   * first); a save while the project uses the global rules is refused, so a stale page cannot write
   * the global set into a project, nor a project's page the global set.
   */
  /** The settings pages open in this window that said `ready`: each resends when its annotators changed. */
  const settingsPages = new Set()

  function onSettingsPage(page) {
    const send = (m) => {
      try {
        page.post(m)
      } catch (e) {
        ctx.log.warn(`settings page: ${why(e)}`)
      }
    }
    const scope = page.scope === 'app' || page.scope === 'project' ? page.scope : null
    let sentAnnotators = null
    const sendSettings = (saved) => {
      const extra = scope === 'project' ? { useGlobal: projectSettings === null } : {}
      const shown = scope === 'project' ? projectSettings || globalSettings : globalSettings
      const annotatorsNow = pageAnnotators()
      // The placement provider's line only when one is picked: the message is 0.5.0's otherwise.
      const placementNow = pagePlacement()
      sentAnnotators = JSON.stringify([annotatorsNow, placementNow])
      send({ type: 'settings', scope, ...extra, saved, settings: shown, table: TABLE, defaults: S.defaults(), sources: pageSources(), annotators: annotatorsNow, ...(placementNow ? { placement: placementNow } : {}), jev: jev.available() })
    }
    // A plain read (`saved: false`): the page keeps a draft being edited over it, as it does for the sources.
    const entry = {
      pushAnnotators() {
        if (JSON.stringify([pageAnnotators(), pagePlacement()]) !== sentAnnotators) sendSettings(false)
      },
    }
    let closed = false
    page.onClose(() => {
      closed = true
      settingsPages.delete(entry)
    })
    if (!scope) {
      send({ type: 'fatal', reason: 'Inbox has no settings here: edit them under Settings > Plugins or This Project.' })
      return
    }
    page.onMessage(async (m) => {
      if (!isObj(m) || typeof m.type !== 'string') return
      try {
        if (m.type === 'ready') {
          // Another window may have saved since this one last read: the page starts from the stored values.
          await readSettings()
          sendSettings(false)
          if (!closed) settingsPages.add(entry)
          // The sources are still being read: send them again once they are.
          if (!started) void first.then(() => !closed && sendSettings(false))
        } else if (m.type === 'save') {
          const checked = S.checkSettings(m.settings)
          if (!checked.ok) return send({ type: 'refused', reason: checked.reason })
          if (scope === 'app') await saveSettings(checked.settings)
          else {
            // Read again first: this window's copy may be older than the store (another page's switch).
            projectSettings = await loadProject()
            if (projectSettings === null) {
              applyEffective()
              sendSettings(false)
              return send({ type: 'refused', reason: 'This project uses the global rules: turn off "Use the global rules" to give it its own.' })
            }
            await saveProjectSettings(checked.settings)
          }
          sendSettings(true)
        } else if (m.type === 'useGlobal' && scope === 'project' && typeof m.on === 'boolean') {
          if (m.on) await useGlobalSettings()
          else {
            await readSettings()
            // Already its own (a second click, another page): kept, never overwritten by the global.
            if (projectSettings === null) await saveProjectSettings(globalSettings)
          }
          sendSettings(true)
        } else if (m.type === 'test') {
          send({ type: 'test', ruleId: testId(m), result: testRule(m.settings, m.ruleId) })
        }
      } catch (e) {
        ctx.log.warn(`settings page ${m.type}: ${why(e)}`)
        if (m.type === 'test') send({ type: 'test', ruleId: testId(m), result: { ok: false, reason: why(e) } })
        else send({ type: 'refused', reason: `${m.type === 'save' || m.type === 'useGlobal' ? 'Saving' : 'That'} failed: ${why(e)}` })
      }
    })
  }

  if (typeof ctx.settingsPage === 'object' && ctx.settingsPage !== null && typeof ctx.settingsPage.onOpen === 'function') {
    try {
      disposers.push(ctx.settingsPage.onOpen(onSettingsPage))
    } catch (e) {
      ctx.log.warn(`settings page: ${why(e)}`)
    }
  }

  const first = (async () => {
    await reloadShared()
    placeAgenda()
    // Not awaited: a slow annotator must not hold the first paint or `ccc inbox` (lines fill in on a
    // later publish, when its snapshot answers).
    // start() subscribes before it returns a promise, so a set that throws there throws here: caught, the
    // feeds still start.
    if (annotations) {
      try {
        void annotations.start().catch((e) => ctx.log.warn(`annotations: ${why(e)}`))
      } catch (e) {
        ctx.log.warn(`annotations: ${why(e)}; the rows show the sources' previews only`)
      }
    }
    await sources.start()
    started = true
    updatedAt = now()
    publish()
  })().catch((e) => {
    started = true
    ctx.log.error(`first read: ${why(e)}`)
  })

  // ---- `ccc inbox` (lib/cli.js) ----

  /** The list as `ccc inbox` numbers it: every group in order, with the rule that placed each row. */
  function cliRows() {
    const out = []
    // `ccc` runs in the owner's Claude tabs: the owner's groups, and a placed row's summary and `why` (rule 9).
    for (const g of shownGroups()) {
      for (const r of g.rows) {
        const pl = r.pl || null
        const line = r.item.line && !(pl && pl.summary) ? { line: r.item.line, lineBy: r.item.lineBy } : {}
        const placed = pl ? { placedBy: placement.label(), ...(pl.summary ? { summary: pl.summary } : {}), ...(pl.why ? { why: pl.why } : {}) } : {}
        out.push({ key: r.key, item: r.item, pluginId: r.item.source, id: r.item.id, title: r.item.title, badge: descOf(r.item.source).badge, group: g.name, groupId: g.id, reason: pl ? null : r.placement.reason, at: r.item.time, ...line, ...placed })
      }
    }
    return out
  }

  /** The Read view as `ccc inbox list --read` numbers it: newest first, no placement (read items are never placed). */
  function cliReadRows() {
    return view.read.map((r) => ({ key: r.key, item: r.item, pluginId: r.item.source, id: r.item.id, title: r.item.title, badge: descOf(r.item.source).badge, group: 'Read', groupId: READ_GROUP, reason: null, at: r.item.time, read: true, ...(r.item.line ? { line: r.item.line, lineBy: r.item.lineBy } : {}) }))
  }

  /** Wait for the first read of the sources, within the CLI's deadline (it has per-call timeouts; this is the belt to them). */
  async function firstRead() {
    let timer
    await Promise.race([first, new Promise((r) => (timer = setTimeout(r, opts.cliWaitMs ?? CLI_WAIT_MS)))])
    clearTimeout(timer)
  }

  // `ccc inbox rules` and `groups` (lib/rulescli.js). One at a time in this window: each reads the stored
  // set, edits it and saves it whole, and two at once (the app runs up to 4 calls of a plugin) would
  // each save over the other's edit. Another window's page or CLI can still race one, exactly as two
  // pages can: the last whole save wins.
  let rulesChain = Promise.resolve()
  const oneAtATime = (fn) => {
    const run = rulesChain.then(fn, fn)
    rulesChain = run.catch(() => {})
    return run
  }

  /**
   * One rules or groups command. The scope (design-v2 "CLI"): none is the set in effect in this window
   * (this project's own set when it has one, else the global); `--global` the global set; `--project`
   * this project's own set, refused when it has none (a set of its own is made only on the page, by
   * turning off "Use the global rules": never implicitly). Every edit builds the next whole set, is
   * checked by `checkSettings` and stored by `saveSettings` / `saveProjectSettings`, the page's own
   * paths: applied in this window at once (every item placed again), read by the other windows on
   * their next read, as a page save is.
   */
  async function rulesCommand(p, io) {
    return oneAtATime(async () => {
      // The stored sets, not this window's copy: another window may have saved since (the page does
      // the same when it opens).
      await readSettings()
      const own = projectSettings !== null
      if (p.scope === 'project' && !own) {
        return { stderr: 'This project uses the global rules; make it its own in Settings › This Project, or use --global.\n', code: 1 }
      }
      const set = p.scope === 'global' || (p.scope === null && !own) ? 'global' : 'project'
      const current = set === 'project' ? projectSettings : globalSettings
      if (p.sub === 'list') return { stdout: RC.formatSet(current, set, own) }
      if (p.sub === 'export') {
        const e = RC.exportText(current)
        return e.error ? { stderr: `export: ${e.error}\n`, code: 1 } : { stdout: e.stdout }
      }
      if (p.sub === 'test') {
        const t = RC.testDraft(current, p, io.stdin)
        if (t.error) return { stderr: `test: ${t.error}\n`, code: 1 }
        await firstRead()
        const result = testRule(t.draft, t.ruleId, { examples: RC.TEST_LIST, refs: true })
        if (!result.ok) return { stderr: `test: ${result.path ? `${result.path}: ` : ''}${CLI.oneLine(result.reason, 300)}\n`, code: 1 }
        return { stdout: RC.formatTest({ ...result, settings: S.readSettings(t.draft) }, t, set, own) }
      }
      const e = RC.edit(current, p, io.stdin)
      if (e.error) return { stderr: `${p.cmd} ${p.sub}: ${e.error}\n`, code: 1 }
      const checked = S.checkSettings(e.draft)
      if (!checked.ok) return { stderr: `Nothing stored: ${checked.path ? `${checked.path}: ` : ''}${CLI.oneLine(checked.reason, 300)}\n`, code: 1 }
      // Past the app's 30 s the caller has been told it failed (exit 124): do not store behind its back.
      if (io.signal && io.signal.aborted) return { stderr: 'Nothing stored: the command was cancelled.\n', code: 1 }
      const saved = set === 'global' ? await saveSettings(checked.settings) : await saveProjectSettings(checked.settings)
      const where = set === 'global' ? (own ? 'the global rules (not in effect here: this project has its own set)' : 'the global rules') : "this project's rules"
      return { stdout: `${CLI.oneLine(e.report(saved), 600)}\nSaved to ${where}; applied now.\n` }
    })
  }

  if (ctx.cli && typeof ctx.cli.register === 'function') {
    const unregister = ctx.cli.register('inbox', async (argv, io = {}) => {
      const rules = argv[0] === 'rules' || argv[0] === 'groups'
      const p = rules ? RC.parse(argv) : CLI.parse(argv)
      if (p.error) return { stderr: `${p.error}\n`, code: 2 }
      if (p.cmd === 'help') return { stdout: CLI.HELP }
      if (rules) {
        try {
          return await rulesCommand(p, io)
        } catch (e) {
          return { stderr: `${p.cmd} ${p.sub} failed: ${CLI.oneLine(why(e), 300)}\n`, code: 1 }
        }
      }
      await firstRead()
      build(now())
      const rows = cliRows()
      const readRows = cliReadRows()
      // The list names the set only when it is this project's own (the usual case says nothing new);
      // `why` always names it. `--read`: the Read view, which no set places.
      if (p.cmd === 'list') return { stdout: p.read ? CLI.formatList(readRows, now(), null, { read: true }) : CLI.formatList(rows, now(), settingsSet === 'project' ? S.SET_NAMES.project : null) }
      if (p.cmd === 'undo') {
        // Same window as the panel's toast: after it the entry is not offered any more.
        if (!lastUndo || now() >= lastUndo.until) return { stderr: `Nothing to undo (undo lasts ${UNDO_MS / 1000} seconds after a read or snooze).\n`, code: 1 }
        const { label } = lastUndo
        try {
          const reply = await undoLast(null, undefined, true)
          publish()
          if (!reply.ok) return { stderr: `undo failed: ${CLI.oneLine(reply.message || 'the source refused', 300)}\n`, code: 1 }
        } catch (e) {
          return { stderr: `undo failed: ${CLI.oneLine(why(e), 300)}\n`, code: 1 }
        }
        return { stdout: `Undone: ${CLI.oneLine(label, CLI.MAX_TITLE + 20)}\n` }
      }
      // A number counts in the list the command is for: `unread` in `list --read`, every other one in `list`. A ref
      // names a row of either (`why`, `open` and `act` work on a read item too).
      const numbered = /^\d+$/.test(p.target)
      // A ref in both lists (a row seen read and unread across a refresh): refuse rather than pick one.
      if (!numbered && p.cmd === 'unread' && CLI.resolve(rows, p.target).row && CLI.resolve(readRows, p.target).row) {
        return { stderr: `${CLI.oneLine(p.target, 80)} names a row in both lists: use its number from ccc inbox list or ccc inbox list --read.\n`, code: 1 }
      }
      const got = p.cmd === 'unread' ? CLI.resolve(readRows, p.target, { read: true }) : numbered ? CLI.resolve(rows, p.target) : CLI.resolve([...rows, ...readRows], p.target)
      if (got.error) return { stderr: `${got.error}\n`, code: 1 }
      const row = got.row
      const title = CLI.oneLine(row.title, CLI.MAX_TITLE)
      if (p.cmd === 'why') {
        // Read: out before any rule or verdict (rule 2), so there is no trace to give.
        if (row.read) return { stdout: CLI.formatWhyRead(row) }
        // The same pass as the row, from cached Jev answers only: asking is the sweep's job, not a read's.
        const t = now()
        const tr = traceItem(settings, row.item, { now: t, kindOf: (id) => descOf(id).kind, jevAnswer: jev.cachedAnswer })
        return { stdout: CLI.formatWhy(row, tr.text, S.SET_NAMES[settingsSet]) }
      }
      try {
        if (p.cmd === 'act') {
          const reply = await runAction(row.key, p.action)
          if (!reply.ok) return { stderr: `${CLI.oneLine(reply.label || p.action, 40)} failed: ${CLI.oneLine(reply.message || 'the source refused', 300)}\n`, code: 1 }
          return { stdout: `${CLI.oneLine(reply.label || p.action, 40)}: ${title}\n` }
        }
        if (p.cmd === 'open') {
          const reply = await runAction(row.key, 'open')
          if (!reply.ok) return { stderr: `open failed: ${CLI.oneLine(reply.message || 'the source refused', 300)}\n`, code: 1 }
          return { stdout: `Opened ${title}\n` }
        }
        // Mark read and unread are the source's actions, the same path as `act` (and as the row's buttons and `e`/`u`):
        // a read from here gets the undo too (runAction).
        if (p.cmd === 'read' || p.cmd === 'unread') {
          if (p.cmd === 'read' && row.read) return { stderr: `Already read: ${title}\n`, code: 1 }
          const action = p.cmd === 'read' ? 'markRead' : 'markUnread'
          const has = (row.item.actions || []).some((a) => a.id === action)
          if (!has) return { stderr: `This item has no ${p.cmd === 'read' ? 'Mark read' : 'Mark unread'} at its source.\n`, code: 1 }
          const reply = await runAction(row.key, action)
          if (!reply.ok) return { stderr: `${CLI.oneLine(reply.label || action, 40)} failed: ${CLI.oneLine(reply.message || 'the source refused', 300)}\n`, code: 1 }
          return { stdout: `${p.cmd === 'read' ? 'Read' : 'Unread'}: ${title}\n` }
        }
        // The list was built before the call: the item may have been hidden (another window, a
        // panel click) or gone since, and then nothing was snoozed.
        if (row.read) return { stderr: 'That item is read: snooze is for the list (ccc inbox list).\n', code: 1 }
        const snoozed = await snoozeItem(row.key, p.choice)
        if (!snoozed) return { stderr: 'That item is no longer in the list: run `ccc inbox list` again.\n', code: 1 }
        const { until } = snoozed
        return { stdout: `Snoozed until ${until === null ? 'it changes' : CLI.when(until)}: ${title}\n` }
      } catch (e) {
        return { stderr: `${p.cmd} failed: ${CLI.oneLine(why(e), 300)}\n`, code: 1 }
      }
    })
    disposers.push(unregister)
  }

  function dispose() {
    disposed = true
    settingsPages.clear()
    sources.dispose()
    if (fresh) fresh.dispose()
    if (annotations) annotations.dispose()
    if (placement) placement.dispose()
    jev.dispose()
    disposeAll()
  }

  return {
    first,
    tick,
    refresh,
    dispose,
    act: onPanelMessage,
    saveSettings,
    saveProjectSettings,
    useGlobalSettings,
    testRule,
    snapshot: () => {
      build(now())
      return snapshot(now())
    },
    groups: () => build(now()).groups,
    settings: () => settings,
    settingsSet: () => settingsSet,
    state,
    jev,
  }
}

let inbox = null
exports.activate = (ctx) => {
  inbox = createInbox(ctx)
  ctx.log.info('inbox: activated')
}
exports.deactivate = () => {
  if (inbox) inbox.dispose()
  inbox = null
}
exports.createInbox = createInbox
