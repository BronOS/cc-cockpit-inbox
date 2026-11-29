'use strict'
// The annotation store (design-v2 "The annotate contract"): one record per `inbox-annotate` provider,
// kept in line with the provider set and the `annotation` / `cleared` / `sync` events they emit. It is
// lib/sources.js's machinery over a second collected name, with these differences:
//
// - An annotator is keyed by the `pluginId` the registry passes, never by a field in the data, so one
//   annotator can neither fill nor clear another's annotations.
// - An annotation never creates an item. It is kept by (source, id) whether or not Inbox holds that
//   item yet (the annotator hears the feeds itself, so its annotation can come first) and the host
//   applies it only while its `rev` is the item's current rev.
// - At most 5,000 per annotator in all, in insertion order (an update re-inserts). Past that the
//   oldest whose item Inbox does not hold go first (`isLive`), then the oldest of the rest: a flood
//   of annotations for unknown items cannot push out the lines of the rows on screen.
// - `onChange(keys)` names the item keys whose annotation from some annotator changed (an event, an
//   answered snapshot, a provider leaving: old and new keys both), and is called with an empty set when
//   only a description changed. The host re-places an item only when its merged labels change.
// - Refusals are counted on the annotator (shown on the settings page). Every warning about an annotator
//   (refusals, a failed describe or snapshot, refreshes included) goes through one throttle, at most once a
//   minute per annotator, and names a fixed category, never the provider's error text (it can hold mail).
// - While a snapshot is pending, events are checked first and only what they carry is buffered: a refused
//   event is a count, a `sync` replaces everything buffered before it. Past MAX_BUFFER the buffer is
//   dropped and the snapshot asked again once at once, then with a growing delay (an annotator that floods
//   every snapshot must not keep Inbox asking in a loop).
// Nothing here throws on a hostile provider.

const { ANN_CAPS, annotatorDescOf, annotationOf, annotationsOf, clearedOf } = require('./feed')
const { why, withTimeout, failureOf, keyOf } = require('./util')

const CALL_MS = 10000
// As in lib/sources.js: events buffered while a snapshot is pending; past this the buffer is dropped
// and a second snapshot is asked (it is newer than every dropped event).
const MAX_BUFFER = 2000
const EVENTS = ['annotation', 'cleared', 'sync']
const WARN_EVERY_MS = 60000
// After the one immediate retry of an overflowed snapshot: 5 s, doubling, at most 5 minutes.
const RETRY_MS = 5000
const MAX_RETRY_MS = 5 * 60000

/** What the host would draw differently: the rev, the line and the labels (labels have no newline). */
const sigOf = (a) => (a ? [a.rev, a.line || '', ...a.labels].join('\n') : '')

/**
 * The store over `set` (`ctx.services.useAll('inbox-annotate')`). `opts`: `log` ({ warn }),
 * `onChange(keys)` (a Set of item keys, see above), `isLive(key)` (does Inbox hold that item now:
 * the cap drops those it does not first), `callMs`, `now`, `timers` (`{ set(fn, ms), clear(t) }`, for
 * the overflow retry). Call `start()` once; `dispose()` unsubscribes.
 */
function createAnnotations(set, opts = {}) {
  const log = opts.log || { warn() {} }
  const onChange = opts.onChange || (() => {})
  const isLive = opts.isLive || (() => false)
  const callMs = opts.callMs ?? CALL_MS
  const now = opts.now || Date.now
  const timers = opts.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) }
  /** pluginId -> record (see `newRecord`) */
  const annotators = new Map()
  /** The records by plugin id, alphabetical: the first one with a current line gives the row its line. */
  let ordered = []
  const disposers = []
  let disposed = false

  const reorder = () => {
    ordered = [...annotators.values()].sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0))
  }

  const changed = (keys) => {
    if (disposed) return
    try {
      onChange(keys)
    } catch (e) {
      log.warn(`annotations: change callback: ${why(e)}`)
    }
  }

  function newRecord(p) {
    return {
      pluginId: p.pluginId,
      handle: p.handle,
      desc: annotatorDescOf(undefined, p.pluginId),
      described: false,
      describing: null,
      /** item key -> annotation, insertion order = age */
      items: new Map(),
      error: null,
      loaded: false,
      refused: 0,
      overCap: 0,
      warnAt: -Infinity,
      buffer: null,
      overflow: false,
      /** refusals counted while a snapshot was pending, added once it is applied */
      bufferedRefused: 0,
      pending: null,
      /** overflow retries: 1 after an immediate one, then the backoff's step; the delayed retry's timer */
      retries: 0,
      retryTimer: null,
    }
  }

  function stopRetry(r) {
    if (r.retryTimer === null) return
    timers.clear(r.retryTimer)
    r.retryTimer = null
  }

  const live = (r) => !disposed && annotators.get(r.pluginId) === r

  /** One warning about an annotator a minute at most, of any kind; the text is ours, never the provider's. */
  function warn(r, text) {
    const t = now()
    if (t - r.warnAt < WARN_EVERY_MS) return
    r.warnAt = t
    log.warn(`annotator ${r.pluginId}: ${text}`)
  }

  /** Count refusals on the record (the settings page shows them) and warn, throttled. */
  function refuse(r, n, what) {
    if (!n) return
    r.refused += n
    warn(r, `${what} refused (${r.refused} since its last full set)`)
  }

  function describeRecord(r) {
    if (r.described || r.describing) return r.describing || Promise.resolve()
    r.describing = withTimeout(r.handle.describe(), callMs, `${r.pluginId} describe`).then(
      (d) => {
        r.describing = null
        if (!live(r)) return
        r.desc = annotatorDescOf(d, r.pluginId)
        r.described = true
        changed(new Set())
      },
      (e) => {
        r.describing = null
        if (live(r)) warn(r, `describe ${failureOf(e, callMs)}`)
      }
    )
    return r.describing
  }

  /** Over 5,000: drop the oldest whose item Inbox does not hold, then the oldest of the rest. */
  function capItems(r, keys) {
    let excess = r.items.size - ANN_CAPS.held
    if (excess <= 0) return
    // Deleting the entry being visited is safe in a Map's iteration (no copy of 5,000 keys per event).
    for (const key of r.items.keys()) {
      if (excess <= 0) break
      if (isLive(key)) continue
      r.items.delete(key)
      r.overCap++
      excess--
    }
    for (const key of r.items.keys()) {
      if (excess <= 0) break
      r.items.delete(key)
      keys.add(key)
      r.overCap++
      excess--
    }
  }

  function put(r, a, keys) {
    const key = keyOf(a.source, a.id)
    const prev = r.items.get(key)
    // Deleted first so an update moves to the end: insertion order is the age the cap reads.
    r.items.delete(key)
    r.items.set(key, a)
    if (sigOf(prev) !== sigOf(a)) keys.add(key)
  }

  /** A checked snapshot or `sync` replaces the record's set; keys whose annotation differs are reported. */
  function replaceAll(r, s, keys) {
    const old = r.items
    r.items = new Map()
    for (const a of s.annotations) r.items.set(keyOf(a.source, a.id), a)
    for (const [key, a] of old) if (sigOf(a) !== sigOf(r.items.get(key))) keys.add(key)
    for (const [key, a] of r.items) if (!old.has(key) && sigOf(a) !== '') keys.add(key)
    r.loaded = true
    r.error = null
    // As a feed's sync does on its source line: the counts are this answer's, then events add to them.
    r.refused = 0
    r.overCap = s.overCap
    refuse(r, s.refused, `${s.refused} annotations of a full set`)
  }

  /**
   * One event's raw data, checked: `{ event, value, refused, what }`, `value` null when nothing of it can
   * be applied. Only the checked value is ever held (a buffer of raw payloads would hold 2,000 unparsed
   * syncs of 5,000 each).
   */
  function check(event, data) {
    if (event === 'annotation') {
      const { annotation } = annotationOf(data)
      return { event, value: annotation, refused: annotation ? 0 : 1, what: 'an annotation' }
    }
    if (event === 'cleared') {
      const c = clearedOf(data)
      // Keys past the 500 of one event are not applied: refused, like the feed's `gone`.
      return { event, value: c.keys.length ? c.keys : null, refused: c.refused + c.overCap, what: 'part of a cleared event' }
    }
    // A sync Inbox cannot read keeps the set it has (an annotator's empty set is a real answer: Paused).
    const s = annotationsOf(data)
    return { event, value: s.annotations ? s : null, refused: s.annotations ? 0 : 1, what: 'a sync' }
  }

  function applyChecked(r, c, keys) {
    refuse(r, c.refused, c.what)
    if (!c.value) return
    if (c.event === 'annotation') {
      put(r, c.value, keys)
      capItems(r, keys)
    } else if (c.event === 'cleared') {
      for (const { source, id } of c.value) {
        const key = keyOf(source, id)
        if (r.items.delete(key)) keys.add(key)
      }
    } else replaceAll(r, c.value, keys)
  }

  /** Ask the annotator's `snapshot()`; events meanwhile are buffered and applied after it. Never rejects. */
  function snapshot(pluginId) {
    const r = annotators.get(pluginId)
    if (!r || disposed) return Promise.resolve()
    if (r.pending) return r.pending
    // A snapshot asked now (a join, a refresh) supersedes a delayed overflow retry.
    stopRetry(r)
    r.buffer = []
    r.overflow = false
    r.bufferedRefused = 0
    const describing = describeRecord(r)
    r.pending = (async () => {
      let answer = null
      // The settings line and the log say what went wrong in our words only (never the provider's text).
      let failed = null
      try {
        answer = annotationsOf(await withTimeout(r.handle.snapshot(), callMs, `${pluginId} snapshot`))
      } catch (e) {
        failed = failureOf(e, callMs)
      }
      await describing
      if (!live(r)) return
      const keys = new Set()
      if (!failed && answer.annotations) replaceAll(r, answer, keys)
      else if (!failed) {
        // An answer Inbox cannot read is a refusal, as a malformed sync is: counted, the set kept. The
        // annotator did answer, so it is no longer loading and no longer failing.
        r.loaded = true
        r.error = null
        refuse(r, 1, 'a snapshot answer')
      } else {
        r.error = `${r.desc.label}: snapshot ${failed}`
        warn(r, `snapshot ${failed}`)
      }
      const buffered = r.buffer
      const again = r.overflow
      const refusedMeanwhile = r.bufferedRefused
      r.buffer = null
      r.pending = null
      r.bufferedRefused = 0
      // After the buffered events: a buffered sync resets the counts, and the refusals counted here came
      // after it (a sync's arrival drops the refusals buffered before it).
      for (const c of buffered) applyChecked(r, c, keys)
      refuse(r, refusedMeanwhile, 'events while its snapshot was pending')
      changed(keys)
      if (!again) r.retries = 0
      else if (r.retries === 0) {
        // Once at once: the second snapshot is newer than every dropped event.
        r.retries = 1
        await snapshot(pluginId)
      } else {
        // It flooded the buffer again: ask later, each time later (bounded), events applied live meanwhile.
        const delay = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (r.retries - 1))
        r.retries++
        warn(r, 'too many events while its snapshot was pending; asked again later')
        r.retryTimer = timers.set(() => {
          r.retryTimer = null
          if (live(r)) void snapshot(pluginId)
        }, delay)
      }
    })()
    return r.pending
  }

  function onEvent(event, data, pluginId) {
    if (disposed || typeof pluginId !== 'string') return
    let r = annotators.get(pluginId)
    if (!r) {
      // An event before the onChange that announces its provider: join it now, behind its snapshot.
      const list = providers()
      // The registry refused the read: the recheck joins it (its snapshot covers this event).
      if (!list) return readFailed(RECHECK_MS)
      const p = list.find((x) => x.pluginId === pluginId)
      if (!p) return
      r = join(p)
    }
    if (!EVENTS.includes(event)) return
    const c = check(event, data)
    if (r.buffer) {
      // Refusals are counts, not payloads.
      r.bufferedRefused += c.refused
      if (!c.value) return
      const held = { ...c, refused: 0 }
      if (c.event === 'sync') {
        // A full set replaces everything before it, the events an overflow dropped included.
        r.buffer = [held]
        r.overflow = false
        r.bufferedRefused = 0
        return
      }
      if (r.buffer.length >= MAX_BUFFER) {
        r.buffer = []
        r.overflow = true
      }
      r.buffer.push(held)
      return
    }
    const keys = new Set()
    const counts = r.refused + ':' + r.overCap
    applyChecked(r, c, keys)
    // A refusal or a sync's new counts move no item but change what an open settings page shows.
    if (keys.size || counts !== r.refused + ':' + r.overCap) changed(keys)
  }

  // A read the registry refuses is not "no annotators": the app removes a closing window's declarations
  // before it deactivates the plugins, and a change notice in between reaches this store, whose own
  // declaration is gone by then. Dropping every annotator there would, in a copy that lives on, turn
  // them off silently. So a failed read keeps the set as it is and is read again in a second; a
  // store disposed by then (the window closed) says nothing; one still failing warns once, then is
  // read again every minute.
  const RECHECK_MS = 1000
  const RECHECK_LATER_MS = 60000
  let recheck = null
  let readWarned = false
  let readError = null

  /** The providers, or null when the registry refused the read (`readError` says why). */
  function providers() {
    try {
      const list = set.providers()
      return Array.isArray(list) ? list.filter((p) => p && typeof p.pluginId === 'string') : []
    } catch (e) {
      readError = why(e)
      return null
    }
  }

  function readFailed(ms) {
    if (disposed || recheck !== null) return
    recheck = timers.set(() => {
      recheck = null
      if (disposed) return
      const list = providers()
      if (!list) {
        if (!readWarned) {
          readWarned = true
          log.warn(`annotations: could not read the annotators (${readError}); the ${annotators.size} it had are kept, read again every minute`)
        }
        readFailed(RECHECK_LATER_MS)
        return
      }
      readWarned = false
      void apply(list).catch((e) => log.warn(`annotations: sync: ${why(e)}`))
    }, ms)
  }

  function join(p) {
    const r = newRecord(p)
    annotators.set(p.pluginId, r)
    reorder()
    void snapshot(p.pluginId)
    return r
  }

  /** Bring the records in line with the providers; resolves once the joined ones answered their snapshot. */
  async function sync() {
    if (disposed) return
    const list = providers()
    if (!list) return readFailed(RECHECK_MS)
    await apply(list)
  }

  async function apply(list) {
    if (disposed) return
    const ids = new Set(list.map((p) => p.pluginId))
    for (const [id, r] of [...annotators]) {
      if (ids.has(id)) continue
      // A leaving annotator takes its annotations with it (a disabled one cannot send an empty sync).
      annotators.delete(id)
      stopRetry(r)
      reorder()
      changed(new Set(r.items.keys()))
    }
    const pending = []
    for (const p of list) {
      if (!annotators.has(p.pluginId)) join(p)
      const r = annotators.get(p.pluginId)
      if (r.pending) pending.push(r.pending)
    }
    await Promise.all(pending)
  }

  return {
    /** Subscribe and read every provider now; resolves once their snapshots answered. */
    start() {
      if (disposers.length || disposed) return sync()
      for (const event of EVENTS) disposers.push(set.on(event, (data, pluginId) => onEvent(event, data, pluginId)))
      disposers.push(set.onChange(() => void sync().catch((e) => log.warn(`annotations: sync: ${why(e)}`))))
      return sync()
    },
    sync,
    snapshot,
    /** Every annotator's `snapshot()` again (the header's refresh). */
    refresh: () => Promise.all([...annotators.keys()].map(snapshot)),
    /** The annotations held for one item key, `[{ pluginId, annotation }]` by plugin id; any rev. */
    at(key) {
      const out = []
      for (const r of ordered) {
        const a = r.items.get(key)
        if (a) out.push({ pluginId: r.pluginId, annotation: a })
      }
      return out
    },
    /** The annotator's described label, or null when it is not in the set. */
    label: (pluginId) => (annotators.has(pluginId) ? annotators.get(pluginId).desc.label : null),
    /** A plain view per annotator, by plugin id: label, how many held, refusals, the last snapshot error. */
    list: () =>
      ordered.map((r) => ({ pluginId: r.pluginId, label: r.desc.label, count: r.items.size, refused: r.refused, overCap: r.overCap, error: r.error, loaded: r.loaded, pending: r.pending !== null })),
    dispose() {
      disposed = true
      for (const r of annotators.values()) stopRetry(r)
      if (recheck !== null) timers.clear(recheck)
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      annotators.clear()
      ordered = []
    },
  }
}

module.exports = { createAnnotations, MAX_BUFFER, WARN_EVERY_MS }
