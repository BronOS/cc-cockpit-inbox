'use strict'
// The Inbox panel's decisions, free of the DOM so node:test can check them (test/panel.test.js
// requires this file; the page loads it as a classic script before main.js, where these become
// globals). main.js only turns these models into elements, every provider string through
// textContent. The input is the host's `{ type: 'state', version: 2 }` message (dist/host.js
// `snapshot`): groups of rows already placed by the rules (unread items only), the source lines, the Read view, the
// search results (the host searches; the page only sends the query), the undo.
//
// A view filter (the chips) is the page's own: `all`, a source's plugin id, or `read` (the Read view: every
// read item, which the host keeps out of the groups). It narrows what is drawn and never changes a placement.

const COLORS = ['green', 'red', 'blue', 'amber', 'violet', 'grey']
const LABELS_SHOWN = 3
// v1's snooze times: the host fixes them (v2's settings hold groups, rules and the agenda only).
const SNOOZE_TIMES = { afternoon: '14:00', morning: '09:00' }

/** A palette name for a `.cc-badge` class; anything else is grey (the host checked it already). */
function colorName(c) {
  return COLORS.includes(c) ? c : 'grey'
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Local calendar days from `at` to `now` (0 the same day, 1 yesterday). Midnights, rounded: a DST day has 23 or 25 hours. */
function dayDiff(at, now) {
  const a = new Date(at)
  const b = new Date(now)
  const mid = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  return Math.round((mid(b) - mid(a)) / 86400000)
}

/**
 * The time column of a row, short, in local time: "now", "5m", "39m", "3h" (the same day),
 * "Yesterday", the weekday for the last week ("Mon": a name that cannot repeat within 7 days),
 * "3 Nov" this year, "3 Nov 2025" another. Hours only within the same calendar day: at 00:30 a
 * message of 22:00 is "Yesterday", which is how a person files it, not "2h". A time ahead of `now`
 * (a clock off by a little) is "now" on the same day, else its date. "" without a time.
 */
function whenText(at, now) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return ''
  const days = dayDiff(at, now)
  const d = new Date(at)
  const date = () => `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`}`
  if (at > now) return days === 0 ? 'now' : date()
  const m = Math.floor((now - at) / 60000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  if (days === 0) return `${Math.floor(m / 60)}h`
  if (days === 1) return 'Yesterday'
  if (days < 7) return WEEKDAYS[d.getDay()]
  return date()
}

/** The `title` (hover) of the time column: "Fri 6 Nov 2026, 09:21", local. "" without a time. */
function fullTimeText(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return ''
  const d = new Date(at)
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${clockText(at)}`
}

/** `14:05` local. */
function clockText(ms) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const str = (v) => (typeof v === 'string' ? v : '')
const arr = (v) => (Array.isArray(v) ? v : [])
const count = (v) => (Number.isFinite(v) && v > 0 ? v : 0)

/** The first line of a preview (the host cut it to 200; sources already made it one line). */
function firstLine(s) {
  return str(s).split(/\r?\n/, 1)[0].trim()
}

/** `Ann Example`, else the address; '' when the item has no sender. */
function fromText(from) {
  if (!from || typeof from !== 'object') return ''
  return str(from.name) || str(from.address)
}

/** `PROJ · In review`, `general`, ''. */
function placeText(place) {
  if (!place || typeof place !== 'object') return ''
  const name = str(place.name)
  const status = str(place.status)
  return name && status ? `${name} · ${status}` : name || status
}

/** `title` without a trailing ellipsis (a source's cut), for a prefix test. */
const uncut = (s) => s.replace(/…$/, '').trim()

/**
 * The first line of a chat row: `{ dm, place, thread, from }` (the mockup "Chat rows"). The place
 * (the space) leads, bold, then the sender, muted; the message itself goes on the second line. The
 * feed item is left as the source sent it: its `title` is still what rules (`title contains …`)
 * and Autopilot read, this only lays the fields out.
 * - A DM is `to: 'direct'` (the contract's "DM / group chat or space"; bronos.chat sets it from
 *   the conversation kind, and its `place.name` is then the words "Direct message", so the place
 *   says nothing). Only the person shows, with a DM tag. The person is the title (Chat's DM title
 *   is the other person), unless the title is the message itself, then the sender: the sender of
 *   the latest message is "you" when the person wrote last, which would name the wrong one.
 * - A thread: bronos.chat's title of a thread is its start's first line, its place the space. When
 *   the title is neither the place nor the start of the message shown (a reply is the latest), it
 *   is the thread's name: "Space › thread". When the start is the latest message, the title would
 *   only repeat the second line, so it is left out.
 */
function chatHead(r, message) {
  const title = str(r.title)
  const from = fromText(r.from)
  if (r.to === 'direct') {
    const person = title && title !== message ? title : from || title
    return { dm: true, place: person, thread: '', from: '' }
  }
  const place = r.place && typeof r.place === 'object' ? str(r.place.name) : ''
  const t = uncut(title)
  const thread = t && place && title !== place && !message.startsWith(t) ? title : ''
  return { dm: false, place: place || title, thread, from: from && from !== (place || title) ? from : '' }
}

/**
 * What one row draws: the source badge, the first line, the time column, the meta line, the
 * preview, at most 3 labels, the rule's reason and the marks (back; read, snoozed in a search).
 * - Every row: the time on the right end of the first line, short (`when`, whenText), the full date
 *   and time for its hover (`whenTitle`); it is no longer in the meta.
 * - A chat row (the source's kind is `chat`, sent by the host as `kind`): `head` is the first line
 *   (chatHead), `message` the second (the preview, else the title), clamped to 2 lines by the page;
 *   the meta holds only the marks and the reason, since the place and the sender are in the head.
 *   An @mention is a mark ("mentions you").
 * - Any other row: the title, then the meta (from · place), then the preview's first line.
 * - An annotator's line (`line`, `lineBy`: design-v2 "The annotate contract") is the row's
 *   `summary`, its main text, and the source's own text becomes `original`, one dim line under it
 *   (a chat row: the message; others: the preview's first line); `preview` and `message` are then
 *   empty. `summaryTitle` is the marker's hover, "Summary by <label> (<plugin id>)", or "Summary by
 *   <plugin id>" when the state does not name the annotator. `chatHead` still reads the raw message:
 *   it compares the title with it to name the DM person and the thread. With no line the row is as
 *   it always was. `labels` (annotatorLabels) gives each annotator's label.
 * `actions` are the source's (the host left `open` out: it is the row click; Mark read and unread among them), then
 * Snooze, Inbox's own (`own: true`); a read row and a snoozed search hit have none of Inbox's own (snooze is for the list).
 */
function rowModel(r, now, labels = new Map(), placementLabel = '') {
  const chat = r.kind === 'chat'
  // A placement provider's summary (the owner's state only) is the row's main text in place of an annotator's line
  // (the host sends no line beside one: rule 4 of the placement contract).
  const placed = firstLine(r.summary)
  const line = placed || firstLine(r.line)
  const by = placed ? '' : str(r.lineBy)
  const marks = []
  if (chat && r.mentionsMe === true) marks.push('mentions you')
  if (r.back) marks.push('back: new activity')
  if (r.readHit) marks.push('read')
  if (r.snoozed) marks.push('snoozed')
  const own = r.read === true || r.snoozed ? [] : [{ id: 'snooze', label: 'Snooze', own: true }]
  const sourceActions = arr(r.actions)
    .filter((a) => a && typeof a.id === 'string' && a.id !== 'open')
    .map((a) => ({ id: a.id, label: str(a.label) || a.id, own: false }))
  const raw = chat ? firstLine(r.preview) || str(r.title) : ''
  const sourceText = chat ? raw : firstLine(r.preview)
  const name = labels.get(by)
  const summaryTitle = placed
    ? `Summary by ${str(placementLabel) || 'the placement provider'}`
    : !line ? '' : !by ? 'Summary by an annotator' : name && name !== by ? `Summary by ${name} (${by})` : `Summary by ${by}`
  return {
    key: r.key,
    badge: str(r.badge) || 'FEED',
    color: colorName(r.color),
    source: str(r.label) || str(r.source),
    title: str(r.title),
    head: chat ? chatHead(r, raw) : null,
    message: chat && !line ? raw : '',
    meta: chat ? '' : [fromText(r.from), placeText(r.place)].filter(Boolean).join(' · '),
    preview: chat || line ? '' : sourceText,
    summary: line,
    summaryTitle,
    original: line ? sourceText : '',
    when: whenText(r.time, now),
    whenTitle: fullTimeText(r.time),
    labels: arr(r.labels).filter((l) => typeof l === 'string' && l).slice(0, LABELS_SHOWN),
    reason: str(r.reason),
    marks,
    unread: r.read === false,
    canOpen: r.canOpen === true,
    actions: [...sourceActions, ...own],
    // The placement provider's part (placementOf in the host; absent on a guest's state and on a row it did not
    // judge): the dim reason line, the deadline as written, its notes, Undo and Wrong? with the form's choices.
    why: firstLine(r.why),
    due: str(r.due),
    notes: arr(r.notes).filter((n) => typeof n === 'string' && n).slice(0, 3),
    rowActions: arr(r.rowActions)
      .filter((a) => a && (a.id === 'wrong' || a.id === 'undo'))
      .map((a) => ({ id: a.id, label: str(a.label) || (a.id === 'wrong' ? 'Wrong?' : 'Undo') })),
    wrongChoices: arr(r.wrongChoices).filter((c) => c && typeof c.id === 'string').map((c) => ({ id: c.id, label: str(c.label) || c.id })),
    // A row in Not judged yet: drawn as a plain row (the source's preview or an annotator's line). Its only provider
    // part is a pending placement's notes ("model answer unusable"), owner's state only, drawn as the notes above.
    notJudged: r.notJudged === true,
  }
}

/** The in-page status chip: "Secretary: on · 2 would-do", or null (no provider in the state: every guest's). */
function placementLine(state) {
  const p = state && state.placement
  if (!p || typeof p !== 'object') return null
  const label = str(p.label)
  const status = str(p.status)
  if (!label) return null
  return status ? `${label}: ${status}` : label
}

/**
 * The Wrong? form of one row: the provider's groups (`state.placement.groups`), the one picked (the draft's, else
 * the row's own group), the row's choices with the ones ticked, the note (at most 500) and "improve the
 * instructions". `draft` is what the person has entered so far (it outlives a redraw).
 */
function wrongForm(state, row, groupId, draft = {}) {
  const groups = arr(state && state.placement && state.placement.groups)
    .filter((g) => g && typeof g.id === 'string')
    // `now` marks the row's own group: Send without a change records "it belongs where it is", so the select says so.
    .map((g) => ({ id: g.id, name: str(g.name) || g.id, now: g.id === groupId }))
  const has = (id) => groups.some((g) => g.id === id)
  const group = has(draft.group) ? draft.group : has(groupId) ? groupId : groups.length ? groups[0].id : null
  const ticked = new Set(arr(draft.actions))
  const choices = arr(row && row.wrongChoices)
    .filter((c) => c && typeof c.id === 'string')
    .map((c) => ({ id: c.id, label: str(c.label) || c.id, on: ticked.has(c.id) }))
  // `rev`: the version the form was opened for (kept in the draft from its first draw), sent with the form.
  const rev = str(draft.rev) || (row ? str(row.rev) : '')
  // `stale`: whether the verdict it was opened on was the old rev's stand-in (kept like `rev`).
  const stale = typeof draft.stale === 'boolean' ? draft.stale : Boolean(row && row.stale === true)
  return { key: row ? row.key : null, rev, stale, groups, group, choices, note: str(draft.note).slice(0, 500), improve: draft.improve === true }
}

/**
 * A note chip's kind, read from the note's own words (Secretary's gates.js writes them: "would file", "would start
 * <playbook>", "would mark read", "not allowed: <label>", "cap reached", "not run", "model answer unusable"). Each kind
 * gets its own colour; any other text, from this provider or another, stays a plain chip.
 */
function noteKind(text) {
  const t = str(text).toLowerCase()
  if (t.startsWith('would start ')) return 'start'
  if (t.startsWith('would ')) return 'would'
  if (t.startsWith('not allowed')) return 'refused'
  if (t.startsWith('cap reached')) return 'cap'
  return 'plain'
}

/** What the form sends: the host checks every field again against what it holds for the row. */
function wrongMessage(form) {
  return { type: 'wrong', key: form.key, rev: form.rev, stale: form.stale === true, group: form.group, actions: form.choices.filter((c) => c.on).map((c) => c.id), note: form.note, improve: form.improve }
}

/**
 * Whether the open Wrong? form's row now shows another version of the item than the one the form was opened for (a
 * new reply came): the form closes, since what the person entered judged the old one. False while the row is not
 * drawn (a filter or a collapsed group) or the form has no version yet.
 */
function wrongStale(model, wrong) {
  if (!wrong || !wrong.rev || !model) return false
  for (const g of arr(model.groups)) for (const r of arr(g.rows)) if (r && r.key === wrong.key) return str(r.rev) !== wrong.rev || (typeof wrong.stale === 'boolean' && wrong.stale !== (r.stale === true))
  return false
}

/** The annotators' labels by plugin id, from the state's `annotators` (each sent once, not per row). */
function annotatorLabels(state) {
  const out = new Map()
  for (const a of arr(state && state.annotators)) if (a && typeof a.pluginId === 'string' && a.pluginId) out.set(a.pluginId, str(a.label) || a.pluginId)
  return out
}

/**
 * One source's `.cc-error-line`, or null when it has nothing to say: not ok (signed out, an error),
 * a failed snapshot, refused items, items over the 1000 cap. A stale list says since when it is shown.
 */
function sourceLine(s) {
  const label = str(s.label) || str(s.pluginId)
  const parts = []
  if (s.state && s.state !== 'ok') parts.push(str(s.message) || (s.state === 'signedOut' ? 'signed out' : 'not available'))
  // The error already names the source (lib/sources.js): the label is not said twice.
  const err = str(s.error)
  if (err) parts.push(err.startsWith(`${label}: `) ? err.slice(label.length + 2) : err)
  if (!parts.length && !count(s.refused) && !count(s.overCap)) return null
  let text = `${label}: ${parts.join('; ') || 'some items were left out'}`
  if (s.stale && typeof s.asOf === 'number') text += `, showing items from ${clockText(s.asOf)}`
  const counts = []
  if (count(s.refused)) counts.push(`${count(s.refused)} ${count(s.refused) === 1 ? 'item' : 'items'} refused`)
  if (count(s.overCap)) counts.push(`${count(s.overCap)} older ${count(s.overCap) === 1 ? 'item' : 'items'} left out (over 1000)`)
  if (counts.length) text += ` · ${counts.join(' · ')}`
  return text
}

/** The lines above the groups, one per source with something to say (with a source filter, its own only). */
function sourceLines(state, filter) {
  return arr(state && state.sources)
    .filter((s) => filter === 'all' || filter === 'read' || s.pluginId === filter)
    .map(sourceLine)
    .filter((l) => l !== null)
}

/** The chips: All (unread items in the groups), one per source (its shown count, its colour, a mark on a problem), Read. */
function chipsModel(state, filter) {
  const sources = arr(state && state.sources)
  const total = arr(state && state.groups).reduce((n, g) => n + (Number.isFinite(g.count) ? g.count : arr(g.rows).length), 0)
  return [
    { filter: 'all', label: 'All', count: total, on: filter === 'all' },
    ...sources.map((s) => ({
      filter: s.pluginId,
      label: str(s.label) || s.pluginId,
      count: count(s.shown),
      color: colorName(s.color),
      problem: sourceLine(s) !== null,
      on: filter === s.pluginId,
    })),
    { filter: 'read', label: 'Read', count: count(state && state.read && state.read.count), on: filter === 'read' },
  ]
}

/** The filter after a chip click: a click on the chip already on goes back to All. */
function chipFilter(current, clicked) {
  return clicked !== 'all' && clicked === current ? 'all' : clicked
}

/** A filter that names a source no longer there goes back to All. */
function validFilter(state, filter) {
  if (filter === 'all' || filter === 'read') return filter
  return arr(state && state.sources).some((s) => s.pluginId === filter) ? filter : 'all'
}

/** Is a group open: what the person last did with it (this page, else the host's memory), else its setting (Rest collapsed). */
function groupOpen(g, remembered) {
  return remembered && Object.prototype.hasOwnProperty.call(remembered, g.id) ? Boolean(remembered[g.id]) : !g.collapsed
}

/**
 * What the body shows: `{ kind, groups, read, empty }`.
 * - `groups`: `{ id, name, count, more, open, rows }`, only those with rows after the filter; `more`
 *   is how many the host did not send (it sends 200 rows a group).
 * - `kind: 'search'`: the host's unread results grouped as the list is (every group open), then the read hits
 *   (`read`, each marked `readHit`, drawn in a Read section); the Read chip keeps the read hits only.
 * - `kind: 'read'`: the Read view, newest first; `more` how many older ones the host did not send.
 * - `empty`: why nothing is drawn, `'loading'` while a source has not answered yet, or null.
 */
function viewModel(state, ui) {
  const filter = validFilter(state, ui.filter)
  const bySource = (r) => filter === 'all' || filter === 'read' || r.source === filter
  const sources = arr(state && state.sources)
  if (state && state.search) {
    const q = state.search
    const groups = filter === 'read' ? [] : arr(q.groups)
      .map((g) => {
        const rows = arr(g.rows).filter(bySource)
        return { id: g.id, name: str(g.name), count: rows.length, more: 0, open: true, rows }
      })
      .filter((g) => g.rows.length)
    const read = arr(q.read).filter(bySource).map((r) => ({ ...r, readHit: true }))
    // What is drawn (a chip narrows it) against what the host found: it sends at most 200 rows.
    const drawn = groups.reduce((n, g) => n + g.rows.length, 0) + read.length
    const sent = arr(q.groups).reduce((n, g) => n + arr(g.rows).length, 0) + arr(q.read).length
    const found = Number.isFinite(q.count) ? q.count : sent
    return { kind: 'search', query: str(q.query), groups, read, more: 0, drawn, cut: Math.max(0, found - sent), empty: groups.length || read.length ? null : `No match for “${str(q.query)}”.` }
  }
  if (filter === 'read') {
    const read = arr(state && state.read && state.read.rows)
    const total = state && state.read && Number.isFinite(state.read.count) ? state.read.count : read.length
    return { kind: 'read', groups: [], read, more: Math.max(0, total - read.length), empty: read.length ? null : 'Nothing read. Items you mark read (here or at their source) are listed here.' }
  }
  // The host's memory (every window, the last start) under this page's own clicks since it loaded.
  const host = state && state.groupsOpen && typeof state.groupsOpen === 'object' && !Array.isArray(state.groupsOpen) ? state.groupsOpen : {}
  const remembered = { ...host, ...(ui.open || {}) }
  const groups = arr(state && state.groups)
    .map((g) => {
      const rows = arr(g.rows).filter(bySource)
      const n = filter === 'all' && Number.isFinite(g.count) ? g.count : rows.length
      // A provider's group: "· N today" in its header; Not judged yet is never collapsed.
      const extra = {
        ...(Number.isInteger(g.today) && g.today >= 0 ? { today: g.today } : {}),
        ...(g.special === true ? { special: true } : {}),
        ...(g.notJudged === true ? { notJudged: true } : {}),
      }
      return { id: g.id, name: str(g.name), count: n, more: Math.max(0, n - rows.length), open: g.notJudged === true ? true : groupOpen(g, remembered), rows, ...extra }
    })
    .filter((g) => g.count > 0)
  let empty = null
  if (!groups.length) {
    if (!sources.length) empty = 'No source yet: install or enable a plugin that offers an inbox feed (Chat, Gmail, Jira).'
    else if (sources.some((s) => !s.loaded)) empty = 'loading'
    else if (filter !== 'all') empty = `Nothing from ${str((sources.find((s) => s.pluginId === filter) || {}).label) || filter}.`
    else empty = 'Inbox zero: nothing needs you.'
  }
  return { kind: 'groups', groups, read: [], more: 0, empty }
}

/** The line above search results: the rows drawn, and how many the host found but did not send. */
function searchHeader(model) {
  const cut = model.cut > 0 ? `, ${model.cut} more not shown: narrow the search` : ''
  return `${model.drawn} found for “${model.query}”${cut}`
}

/** The row keys the keyboard moves over, in drawn order: rows of open groups, then the read rows. */
function selectableKeys(model) {
  const keys = []
  for (const g of model.groups) if (g.open) for (const r of g.rows) keys.push(r.key)
  for (const r of model.read) keys.push(r.key)
  return keys
}

/** The snooze menu: the four choices (the afternoon one says "tomorrow" once it passed). */
function snoozeChoices(now, times = SNOOZE_TIMES) {
  const [h, m] = times.afternoon.split(':').map(Number)
  const d = new Date(now)
  const passed = d.getHours() * 60 + d.getMinutes() >= h * 60 + m
  return [
    { choice: '1h', label: '1 hour', key: '1' },
    { choice: 'afternoon', label: passed ? `Tomorrow afternoon, ${times.afternoon}` : `This afternoon, ${times.afternoon}`, key: '2' },
    { choice: 'tomorrow', label: `Tomorrow ${times.morning.replace(/^0/, '')}`, key: '3' },
    { choice: 'changes', label: 'Until it changes', key: '4' },
  ]
}

/**
 * A key press outside a field: `ui` is `{ sel, menu, searching, undo }` (`undo`: an undo toast is live), `keys` the
 * selectable keys in order, `rowOf(key)` the row as drawn (`read` on a read row, `snoozed` on such a search hit,
 * `canOpen`, `canRead` / `canUnread`: the source offers Mark read / Mark unread). Returns null or `{ type }`:
 * `select` (with `key`), `open`, `act` (with `key` and `action`: the source's markRead or markUnread, the path a
 * row button click takes), `menu`, `snooze` (with `choice`), `closeMenu`, `undo`, `search` (focus the field),
 * `leaveSearch`. `e` is Mark read; `u` is Undo while a toast is live, else Mark unread (the Read view).
 */
function keyAction(ui, key, keys, rowOf, mods) {
  if (mods && (mods.alt || mods.ctrl || mods.meta)) return null
  if (ui.menu) {
    const choice = { 1: '1h', 2: 'afternoon', 3: 'tomorrow', 4: 'changes' }[key]
    if (choice) return { type: 'snooze', key: ui.menu, choice }
    if (key === 'Escape') return { type: 'closeMenu' }
    return null
  }
  const at = keys.indexOf(ui.sel)
  const sel = at >= 0 ? ui.sel : null
  const row = sel ? rowOf(sel) : null
  // Snooze is for an item in the list: not for a read row or a snoozed search hit.
  const inList = Boolean(row && !row.read && !row.snoozed)
  switch (key) {
    case 'j':
    case 'ArrowDown':
      return keys.length ? { type: 'select', key: keys[Math.min(keys.length - 1, at + 1)] } : null
    case 'k':
    case 'ArrowUp':
      return keys.length ? { type: 'select', key: keys[Math.max(0, at - 1)] } : null
    case 'Enter':
      return row && row.canOpen ? { type: 'open', key: sel } : null
    case 'e':
      return row && !row.read && row.canRead ? { type: 'act', key: sel, action: 'markRead' } : null
    case 's':
      return inList ? { type: 'menu', key: sel } : null
    case 'u':
      if (ui.undo) return { type: 'undo' }
      return row && row.canUnread ? { type: 'act', key: sel, action: 'markUnread' } : null
    case '/':
      return { type: 'search' }
    case 'Escape':
      return ui.searching ? { type: 'leaveSearch' } : null
    default:
      return null
  }
}

/** After a row left (read, unread or snoozed): the row now at its place, or the one before at the end. */
function nextSelection(keysBefore, gone, keysAfter) {
  const at = keysBefore.indexOf(gone)
  if (!keysAfter.length) return null
  if (keysAfter.includes(gone)) return gone
  return keysAfter[Math.min(Math.max(0, at), keysAfter.length - 1)]
}

/**
 * Holds redraws while a mouse button is down. A click fires only when the press and the release land
 * on the same element, and a redraw replaces every element: the first click into an unfocused panel
 * focuses its window, the page posts `visible`, and the host's answer used to rebuild the list
 * between press and release, so that click did nothing (the second one worked). `request()` draws at
 * once when no button is down; else once, after the release and the click it makes (`defer` runs
 * after the click's own handlers).
 */
function createRenderGate(draw, defer = (fn) => setTimeout(fn, 0)) {
  let down = false
  let pending = false
  return {
    down() {
      down = true
    },
    up() {
      defer(() => {
        down = false
        if (pending) {
          pending = false
          draw()
        }
      })
    },
    request() {
      if (down) pending = true
      else draw()
    },
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    searchHeader,
    COLORS,
    SNOOZE_TIMES,
    colorName,
    whenText,
    fullTimeText,
    chatHead,
    clockText,
    firstLine,
    fromText,
    placeText,
    rowModel,
    placementLine,
    wrongForm,
    wrongMessage,
    wrongStale,
    noteKind,
    annotatorLabels,
    sourceLine,
    sourceLines,
    chipsModel,
    chipFilter,
    validFilter,
    groupOpen,
    viewModel,
    selectableKeys,
    snoozeChoices,
    keyAction,
    nextSelection,
    createRenderGate,
  }
}
