'use strict'
// What the providers answer, checked and capped (design-v2 "The feed contract" and "The item").
// Every provider is another plugin, so its answers are untrusted input: a value of the
// wrong type is dropped (or the whole answer turns into a source error), strings are cut, arrays
// capped, unknown fields left out, and nothing here ever throws on a hostile answer. The panel
// renders every string as text; colours are names from a fixed palette, never CSS.

const CAPS = { perSource: 1000, gone: 500, id: 200, rev: 100, preview: 1000, name: 120, address: 254, placeStatus: 60, scope: 120, labels: 20, labelLen: 40, actions: 8, actionLabel: 40, title: 300, label: 24, badge: 6, message: 300 }
// The annotate contract's caps (design-v2 "The annotate contract"): a line, labels per annotation, the
// annotations held per annotator (matched or waiting for their item), keys per `cleared`, and the
// merged labels of a row (the source's 20 plus annotators').
const ANN_CAPS = { line: 200, labels: 5, held: 5000, cleared: 500, merged: 25 }
const COLORS = new Set(['green', 'red', 'blue', 'amber', 'violet', 'grey'])
const KINDS = new Set(['chat', 'mail', 'issues', 'other'])
const STATES = new Set(['ok', 'signedOut', 'error'])
const { isObj, keyOf } = require('./util')
/** A one-line string cut to `max` (control characters and newlines become spaces), or null. */
function text(v, max) {
  if (typeof v !== 'string') return null
  const one = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}
/** An own property only (a hostile answer can't reach `__proto__` or a getter on the prototype). */
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined)

/** `describe()`'s answer, or a fallback built from the plugin id (a provider that answers junk still shows). */
function describeOf(raw, pluginId) {
  const fallback = { label: text(String(pluginId).split('.').pop() || 'Source', CAPS.label), badge: 'FEED', color: 'grey', kind: 'other' }
  if (!isObj(raw)) return fallback
  const label = text(own(raw, 'label'), CAPS.label)
  const badge = text(own(raw, 'badge'), CAPS.badge)
  const color = own(raw, 'color')
  const kind = own(raw, 'kind')
  // `scope`: what the source feeds, shown on its line.
  const scope = text(own(raw, 'scope'), CAPS.scope)
  return {
    label: label || fallback.label,
    badge: (badge || fallback.badge).toUpperCase(),
    color: COLORS.has(color) ? color : 'grey',
    kind: KINDS.has(kind) ? kind : 'other',
    ...(scope ? { scope } : {}),
  }
}

// ---- the item (design-v2 "The item"): item / gone / sync events and snapshot() ------------------
const TO = new Set(['direct', 'group', 'cc'])
const PLACE_KINDS = new Set(['channel', 'folder', 'project'])
const ACTION_ID = /^[a-z][A-Za-z0-9-]{0,39}$/
// Control characters (C0, DEL, C1, line and paragraph separators) never belong in an id or a label.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
/** A time key: finite and > 0 (design table). */
const posTime = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
/** An id as the table wants it: 1..max characters, no control characters, else null (refused, never cut). */
function idText(v, max) {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && !CONTROL.test(v) ? v : null
}
/** A one-line string with whitespace runs collapsed to one space, cut to `max`, or null when empty or not a string. */
function line(v, max) {
  if (typeof v !== 'string') return null
  const one = v.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  if (!one) return null
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function actionsOf(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const a of raw) {
    if (out.length >= CAPS.actions) break
    if (!isObj(a)) continue
    const id = own(a, 'id')
    const label = line(own(a, 'label'), CAPS.actionLabel)
    if (typeof id !== 'string' || !ACTION_ID.test(id) || !label || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label })
  }
  return out
}

// Zero-width and bidi controls (and the BOM): a U+202E in a line reverses the rest of the row, and a label
// holding an invisible character never matches the rule that names it. Stripped from an annotation's line,
// refused in its labels. (Feed labels keep the rule they always had.)
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/
const INVISIBLE_ALL = new RegExp(INVISIBLE.source, 'g')
// How many entries of a label list are looked at: a list of 250,000 duplicates must not cost 250,000 checks.
const LABEL_SCAN = 50

/**
 * At most `max` labels (the feed's 20, an annotation's 5, a merged row's 25), cut and de-duplicated.
 * `opts.scan`: entries looked at (default 50; the host's merge of lists already checked passes its length);
 * `opts.refuse`: a pattern whose labels are left out.
 */
function labelsOf(raw, max = CAPS.labels, opts = {}) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  const scan = Math.min(raw.length, opts.scan ?? LABEL_SCAN)
  for (let i = 0; i < scan; i++) {
    if (out.length >= max) break
    const l = raw[i]
    if (opts.refuse && typeof l === 'string' && opts.refuse.test(l)) continue
    const t = line(l, CAPS.labelLen)
    // Compared case-insensitively: "Alert" and "alert" are one label (the first spelling is kept).
    if (!t || seen.has(t.toLowerCase())) continue
    seen.add(t.toLowerCase())
    out.push(t)
  }
  return out
}

/**
 * One v2 FeedItem. Returns `{ item, refused }`: `item` is null and `refused` 1 when a required field (id,
 * rev, title, time) is missing or bad; optional fields of the wrong type are left out. Never throws.
 */
function itemOf(raw) {
  const bad = { item: null, refused: 1 }
  if (!isObj(raw)) return bad
  const id = idText(own(raw, 'id'), CAPS.id)
  const rev = line(own(raw, 'rev'), CAPS.rev)
  const title = line(own(raw, 'title'), CAPS.title)
  const time = posTime(own(raw, 'time'))
  if (!id || !rev || !title || time === null) return bad
  const read = own(raw, 'read')
  const out = { id, rev, title, time, mentionsMe: own(raw, 'mentionsMe') === true, read: typeof read === 'boolean' ? read : null }
  const preview = line(own(raw, 'preview'), CAPS.preview)
  if (preview) out.preview = preview
  const from = own(raw, 'from')
  if (isObj(from)) {
    const name = line(own(from, 'name'), CAPS.name)
    const address = line(own(from, 'address'), CAPS.address)
    if (name || address) out.from = { ...(name ? { name } : {}), ...(address ? { address } : {}) }
  }
  const to = own(raw, 'to')
  if (TO.has(to)) out.to = to
  const place = own(raw, 'place')
  if (isObj(place) && PLACE_KINDS.has(own(place, 'kind'))) {
    const name = line(own(place, 'name'), CAPS.name)
    const status = line(own(place, 'status'), CAPS.placeStatus)
    if (name) out.place = { kind: own(place, 'kind'), name, ...(status ? { status } : {}) }
  }
  out.labels = labelsOf(own(raw, 'labels'))
  out.actions = actionsOf(own(raw, 'actions'))
  return { item: out, refused: 0 }
}

/**
 * A `sync` / `snapshot()` answer: `{ items, state, message?, asOf, refused, overCap }`. `refused` counts items
 * left out (bad, or a duplicate id: the first wins); `overCap` counts items past 1000 (the newest by `time` stay).
 * A malformed answer is a source error with no items.
 */
function syncOf(raw) {
  if (!isObj(raw) || !Array.isArray(own(raw, 'items'))) {
    return { items: [], state: 'error', message: 'the source answered something Inbox cannot read', asOf: null, refused: 0, overCap: 0 }
  }
  const list = own(raw, 'items')
  const seen = new Set()
  let items = []
  let refused = 0
  // Bound the work on a hostile 10-million-entry array: past twice the cap everything is counted, not parsed.
  const scan = Math.min(list.length, CAPS.perSource * 2)
  for (let i = 0; i < scan; i++) {
    const { item } = itemOf(list[i])
    if (!item || seen.has(item.id)) {
      refused++
      continue
    }
    seen.add(item.id)
    items.push(item)
  }
  let overCap = list.length - scan
  if (items.length > CAPS.perSource) {
    overCap += items.length - CAPS.perSource
    items = items.sort((a, b) => b.time - a.time).slice(0, CAPS.perSource)
  }
  const state = own(raw, 'state')
  const message = line(own(raw, 'message'), CAPS.message)
  return { items, state: STATES.has(state) ? state : 'ok', ...(message ? { message } : {}), asOf: posTime(own(raw, 'asOf')), refused, overCap }
}

/**
 * A `gone` event's data `{ ids }`: `{ ids, refused, overCap }`, 1-500 ids. Bad ids are counted in `refused`
 * (an empty or missing list counts 1: the event carried nothing usable), duplicates are folded, and only valid
 * unique ids past the 500th count in `overCap`. The scan stops after 4 times the cap (the rest is counted
 * `refused`, not parsed) so a hostile huge array costs bounded work.
 */
function goneOf(raw) {
  const ok = isObj(raw) && Array.isArray(own(raw, 'ids'))
  const list = ok ? own(raw, 'ids') : []
  const seen = new Set()
  const ids = []
  let refused = ok && list.length > 0 ? 0 : 1
  let overCap = 0
  const scan = Math.min(list.length, CAPS.gone * 4)
  refused += list.length - scan
  for (let i = 0; i < scan; i++) {
    const id = idText(list[i], CAPS.id)
    if (!id) refused++
    else if (!seen.has(id)) {
      seen.add(id)
      if (ids.length < CAPS.gone) ids.push(id)
      else overCap++
    }
  }
  return { ids, refused, overCap }
}

/** `act()`'s answer: `{ ok: true }` or `{ ok: false, message? }` with the message one line, at most 300 characters. Junk is a failure. */
function actReplyOf(raw) {
  if (!isObj(raw) || typeof own(raw, 'ok') !== 'boolean') return { ok: false, message: 'the source answered something Inbox cannot read' }
  if (own(raw, 'ok')) return { ok: true }
  const message = line(own(raw, 'message'), CAPS.message)
  return { ok: false, ...(message ? { message } : {}) }
}

/**
 * `features()`'s answer as a set of plain one-line strings (feed v2 defines `'content'`; later additions
 * pass through): each at most 40 characters, at most 32 of them.
 */
function featuresOf(raw) {
  const out = new Set()
  if (!Array.isArray(raw)) return out
  for (const f of raw.slice(0, 256)) {
    const t = line(f, CAPS.labelLen)
    if (t) out.add(t)
    if (out.size >= 32) break
  }
  return out
}

// ---- the annotate contract (design-v2 "The annotate contract", `inbox-annotate` v1) -------------
// Another plugin's line and labels for an item. Who annotated is the listener's pluginId (the store's
// business), never a field here: an `annotator` or `by` in the data is an unknown field, dropped.

/** `describe()` of an annotator: `{ label }` 1-24 characters, else a name built from the plugin id. */
function annotatorDescOf(raw, pluginId) {
  const fallback = text(String(pluginId).split('.').pop() || 'Annotator', CAPS.label) || 'Annotator'
  const label = isObj(raw) ? text(own(raw, 'label'), CAPS.label) : null
  return { label: label || fallback }
}

/**
 * One Annotation: `{ annotation, refused }`. The key (`source`, `id`) and `rev` are required and
 * refused whole when bad (a non-string rev too); `rev` goes through the same `line(…, CAPS.rev)` as
 * the item's rev, so an echo of the feed's rev compares equal. `line` is cut at 200, labels as the
 * source's (at most 5). Unknown fields are dropped. Never throws.
 */
function annotationOf(raw) {
  const bad = { annotation: null, refused: 1 }
  if (!isObj(raw)) return bad
  const source = idText(own(raw, 'source'), CAPS.id)
  const id = idText(own(raw, 'id'), CAPS.id)
  const rev = line(own(raw, 'rev'), CAPS.rev)
  if (!source || !id || !rev) return bad
  const out = { source, id, rev }
  const rawLine = own(raw, 'line')
  const l = line(typeof rawLine === 'string' ? rawLine.replace(INVISIBLE_ALL, '') : rawLine, ANN_CAPS.line)
  if (l) out.line = l
  out.labels = labelsOf(own(raw, 'labels'), ANN_CAPS.labels, { refuse: INVISIBLE })
  return { annotation: out, refused: 0 }
}

/**
 * A `snapshot()` answer or a `sync` event: `{ annotations, refused, overCap }`, or `annotations: null`
 * when the answer is not `{ annotations: [] }` (the store keeps what it had). A duplicate key: the first
 * wins, the rest refused; past 5,000 the first 5,000 stay and the rest count in `overCap`; the scan
 * stops at twice that (the rest counted, not parsed).
 */
function annotationsOf(raw) {
  if (!isObj(raw) || !Array.isArray(own(raw, 'annotations'))) return { annotations: null, refused: 1, overCap: 0 }
  const list = own(raw, 'annotations')
  const seen = new Set()
  const annotations = []
  let refused = 0
  let overCap = 0
  const scan = Math.min(list.length, ANN_CAPS.held * 2)
  overCap += list.length - scan
  for (let i = 0; i < scan; i++) {
    const { annotation } = annotationOf(list[i])
    const key = annotation ? keyOf(annotation.source, annotation.id) : null
    if (!annotation || seen.has(key)) {
      refused++
      continue
    }
    seen.add(key)
    if (annotations.length < ANN_CAPS.held) annotations.push(annotation)
    else overCap++
  }
  return { annotations, refused, overCap }
}

/**
 * A `cleared` event's data `{ keys: { source, id }[] }`, 1-500: `{ keys, refused, overCap }`, counted
 * as `goneOf` counts (an empty or missing list is 1 refused; the scan stops at 4 times the cap).
 */
function clearedOf(raw) {
  const ok = isObj(raw) && Array.isArray(own(raw, 'keys'))
  const list = ok ? own(raw, 'keys') : []
  const seen = new Set()
  const keys = []
  let refused = ok && list.length > 0 ? 0 : 1
  let overCap = 0
  const scan = Math.min(list.length, ANN_CAPS.cleared * 4)
  refused += list.length - scan
  for (let i = 0; i < scan; i++) {
    const k = list[i]
    const source = isObj(k) ? idText(own(k, 'source'), CAPS.id) : null
    const id = isObj(k) ? idText(own(k, 'id'), CAPS.id) : null
    if (!source || !id) {
      refused++
      continue
    }
    const key = keyOf(source, id)
    if (seen.has(key)) continue
    seen.add(key)
    if (keys.length < ANN_CAPS.cleared) keys.push({ source, id })
    else overCap++
  }
  return { keys, refused, overCap }
}

// ---- the placement contract (design-v2 "The placement contract", `inbox-placement` v1) -----------
// One provider (the project's pick, never every provider: `use`, not `useAll`) places items in its own
// groups with a summary, a reason and notes. Everything it sends is another plugin's text: checked here as
// annotations are, cut, invisible and bidi characters stripped, unknown fields dropped, never thrown on.

const PLACE_CAPS = Object.freeze({ groups: 20, groupName: 40, placements: 5000, summary: 200, why: 160, due: 80, notes: 3, note: 40, rowActions: 2, wrongChoices: 6, actionLabel: 40, status: 60, label: 24, today: 1000000, cleared: 500, wrongNote: 500 })
// A provider's group id (lowercase, so Inbox's reserved `_unjudged` can never be one of them).
const PLACE_GROUP_ID = /^[a-z][a-z0-9-]{0,31}$/
const CHOICE_ID = /^[a-z][A-Za-z0-9:-]{0,39}$/
const PLACE_STATES = new Set(['judged', 'stale', 'pending'])
const ROW_ACTION_IDS = new Set(['wrong', 'undo'])
// Entries looked at in a provider's short lists (notes, row actions, choices, groups): junk past these is not parsed.
const SHORT_SCAN = 50

/** Provider text: one line, zero-width and bidi controls stripped, cut to `max`; null when empty or not a string. */
function clean(v, max) {
  return line(typeof v === 'string' ? v.replace(INVISIBLE_ALL, '') : v, max)
}

/** `[{ id, label }]` with ids passing `ok(id)`, unique, labels cleaned, at most `max`. */
function choicesOf(raw, ok, max) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const c of raw.slice(0, SHORT_SCAN)) {
    if (out.length >= max) break
    if (!isObj(c)) continue
    const id = own(c, 'id')
    const label = clean(own(c, 'label'), PLACE_CAPS.actionLabel)
    if (typeof id !== 'string' || !ok(id) || !label || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label })
  }
  return out
}

/** `describe()` of the placement provider: `{ label, features }`, a label built from the plugin id when it sends none. */
function placementDescOf(raw, pluginId) {
  const fallback = text(String(pluginId).split('.').pop() || 'Placement', PLACE_CAPS.label) || 'Placement'
  const label = isObj(raw) ? clean(own(raw, 'label'), PLACE_CAPS.label) : null
  return { label: label || fallback, features: [...featuresOf(isObj(raw) ? own(raw, 'features') : null)] }
}

/** A `status` event's data or a sync's `status`: `{ text }`, '' when there is none. */
function placementStatusOf(raw) {
  return { text: (isObj(raw) && clean(own(raw, 'text'), PLACE_CAPS.status)) || '' }
}

/**
 * A sync's groups: `{ groups, refused, overCap }`, at most 20, ids unique, a name required. `special` is kept on
 * the first group that claims it only; `badge` only as `true`; `today` only as an integer from 0.
 */
function placementGroupsOf(raw) {
  const out = []
  let refused = 0
  let overCap = 0
  if (!Array.isArray(raw)) return { groups: out, refused: 1, overCap }
  const seen = new Set()
  let special = false
  const scan = Math.min(raw.length, SHORT_SCAN)
  refused += raw.length - scan
  for (let i = 0; i < scan; i++) {
    const g = raw[i]
    const id = isObj(g) ? own(g, 'id') : null
    const name = isObj(g) ? clean(own(g, 'name'), PLACE_CAPS.groupName) : null
    if (typeof id !== 'string' || !PLACE_GROUP_ID.test(id) || !name || seen.has(id)) {
      refused++
      continue
    }
    if (out.length >= PLACE_CAPS.groups) {
      overCap++
      continue
    }
    seen.add(id)
    const group = { id, name }
    if (own(g, 'special') === true && !special) {
      special = true
      group.special = true
    }
    if (own(g, 'badge') === true) group.badge = true
    const today = own(g, 'today')
    if (Number.isInteger(today) && today >= 0) group.today = Math.min(today, PLACE_CAPS.today)
    out.push(group)
  }
  return { groups: out, refused, overCap }
}

/**
 * One Placement: `{ placement, refused }`. The key, `rev` and `state` are required (refused whole when bad); `group`
 * is kept only as a well-formed id (whether the latest sync has it is the host's check, at build time); `score` only
 * as an integer 0-100; texts cleaned and cut; notes, row actions and choices capped. Never throws.
 */
function placementOf(raw) {
  const bad = { placement: null, refused: 1 }
  if (!isObj(raw)) return bad
  const source = idText(own(raw, 'source'), CAPS.id)
  const id = idText(own(raw, 'id'), CAPS.id)
  const rev = line(own(raw, 'rev'), CAPS.rev)
  const state = own(raw, 'state')
  if (!source || !id || !rev || !PLACE_STATES.has(state)) return bad
  const out = { source, id, rev, state }
  const group = own(raw, 'group')
  if (typeof group === 'string' && PLACE_GROUP_ID.test(group)) out.group = group
  const score = own(raw, 'score')
  if (Number.isInteger(score) && score >= 0 && score <= 100) out.score = score
  for (const [k, max] of [['summary', PLACE_CAPS.summary], ['why', PLACE_CAPS.why], ['due', PLACE_CAPS.due]]) {
    const v = clean(own(raw, k), max)
    if (v) out[k] = v
  }
  const notes = own(raw, 'notes')
  if (Array.isArray(notes)) {
    const kept = []
    for (const n of notes.slice(0, SHORT_SCAN)) {
      const v = clean(n, PLACE_CAPS.note)
      if (v && !kept.includes(v)) kept.push(v)
      if (kept.length >= PLACE_CAPS.notes) break
    }
    if (kept.length) out.notes = kept
  }
  const actions = choicesOf(own(raw, 'rowActions'), (x) => ROW_ACTION_IDS.has(x), PLACE_CAPS.rowActions)
  if (actions.length) out.rowActions = actions
  const choices = choicesOf(own(raw, 'wrongChoices'), (x) => CHOICE_ID.test(x), PLACE_CAPS.wrongChoices)
  if (choices.length) out.wrongChoices = choices
  return { placement: out, refused: 0 }
}

/**
 * A `snapshot()` answer or a `sync` event: `{ sync: { groups, placements, status } | null, refused, overCap }`. Null
 * when it is not `{ groups: [], placements: [] }`: the caller keeps what it held (a valid sync with no groups is a
 * real answer and applies). A duplicate key: the first wins; past 5,000 the rest count in `overCap`; the scan stops
 * at twice that.
 */
function placementSyncOf(raw) {
  if (!isObj(raw) || !Array.isArray(own(raw, 'groups')) || !Array.isArray(own(raw, 'placements'))) return { sync: null, refused: 1, overCap: 0 }
  const g = placementGroupsOf(own(raw, 'groups'))
  const list = own(raw, 'placements')
  const seen = new Set()
  const placements = []
  let refused = g.refused
  let overCap = g.overCap
  const scan = Math.min(list.length, PLACE_CAPS.placements * 2)
  overCap += list.length - scan
  for (let i = 0; i < scan; i++) {
    const { placement } = placementOf(list[i])
    const key = placement ? keyOf(placement.source, placement.id) : null
    if (!placement || seen.has(key)) {
      refused++
      continue
    }
    seen.add(key)
    if (placements.length < PLACE_CAPS.placements) placements.push(placement)
    else overCap++
  }
  return { sync: { groups: g.groups, placements, status: placementStatusOf(own(raw, 'status')) }, refused, overCap }
}

module.exports = {
  CAPS,
  ANN_CAPS,
  PLACE_CAPS,
  PLACE_GROUP_ID,
  CHOICE_ID,
  INVISIBLE_ALL,
  describeOf,
  itemOf,
  syncOf,
  goneOf,
  actReplyOf,
  featuresOf,
  labelsOf,
  annotatorDescOf,
  annotationOf,
  annotationsOf,
  clearedOf,
  clean,
  placementDescOf,
  placementStatusOf,
  placementGroupsOf,
  placementOf,
  placementSyncOf,
}
