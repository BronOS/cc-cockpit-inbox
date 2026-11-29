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
// - Refusals are counted on the annotator (shown on the settings page) and logged at most once a
//   minute per annotator, so a hostile one cannot flood the plugin's log.
// Nothing here throws on a hostile provider.

const { ANN_CAPS, annotatorDescOf, annotationOf, annotationsOf, clearedOf } = require('./feed')
const { why, withTimeout, keyOf } = require('./util')

const CALL_MS = 10000
// As in lib/sources.js: events buffered while a snapshot is pending; past this the buffer is dropped
// and a second snapshot is asked (it is newer than every dropped event).
const MAX_BUFFER = 2000
const EVENTS = ['annotation', 'cleared', 'sync']
const WARN_EVERY_MS = 60000

/** What the host would draw differently: the rev, the line and the labels (labels have no newline). */
const sigOf = (a) => (a ? [a.rev, a.line || '', ...a.labels].join('\n') : '')

/**
 * The store over `set` (`ctx.services.useAll('inbox-annotate')`). `opts`: `log` ({ warn }),
 * `onChange(keys)` (a Set of item keys, see above), `isLive(key)` (does Inbox hold that item now:
 * the cap drops those it does not first), `callMs`, `now`. Call `start()` once; `dispose()` unsubscribes.
 */
function createAnnotations(set, opts = {}) {
  const log = opts.log || { warn() {} }
  const onChange = opts.onChange || (() => {})
  const isLive = opts.isLive || (() => false)
  const callMs = opts.callMs ?? CALL_MS
  const now = opts.now || Date.now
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
      pending: null,
    }
  }

  const live = (r) => !disposed && annotators.get(r.pluginId) === r

  /** Count refusals on the record; one warn a minute at most. */
  function refuse(r, n, what) {
    if (!n) return
    r.refused += n
    const t = now()
    if (t - r.warnAt < WARN_EVERY_MS) return
    r.warnAt = t
    log.warn(`annotator ${r.pluginId}: ${what} refused (${r.refused} since it joined)`)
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
        if (live(r)) log.warn(`annotator ${r.pluginId} describe: ${why(e)}`)
      }
    )
    return r.describing
  }

  /** Over 5,000: drop the oldest whose item Inbox does not hold, then the oldest of the rest. */
  function capItems(r, keys) {
    let excess = r.items.size - ANN_CAPS.held
    if (excess <= 0) return
    for (const key of [...r.items.keys()]) {
      if (excess <= 0) break
      if (isLive(key)) continue
      r.items.delete(key)
      r.overCap++
      excess--
    }
    for (const key of [...r.items.keys()]) {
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

  function applyEvent(r, event, data, keys) {
    if (event === 'annotation') {
      const { annotation } = annotationOf(data)
      if (!annotation) return refuse(r, 1, 'an annotation')
      put(r, annotation, keys)
      capItems(r, keys)
    } else if (event === 'cleared') {
      const c = clearedOf(data)
      // Keys past the 500 of one event are not applied: refused, like the feed's `gone`.
      refuse(r, c.refused + c.overCap, 'part of a cleared event')
      for (const { source, id } of c.keys) {
        const key = keyOf(source, id)
        if (r.items.delete(key)) keys.add(key)
      }
    } else if (event === 'sync') {
      const s = annotationsOf(data)
      // A sync Inbox cannot read keeps the set it has (as a malformed feed sync keeps no items, but an
      // annotator's empty set is a real answer: Paused sends one).
      if (!s.annotations) return refuse(r, 1, 'a sync')
      replaceAll(r, s, keys)
    }
  }

  /** Ask the annotator's `snapshot()`; events meanwhile are buffered and applied after it. Never rejects. */
  function snapshot(pluginId) {
    const r = annotators.get(pluginId)
    if (!r || disposed) return Promise.resolve()
    if (r.pending) return r.pending
    r.buffer = []
    r.overflow = false
    const describing = describeRecord(r)
    r.pending = (async () => {
      let answer = null
      let failed = null
      try {
        answer = annotationsOf(await withTimeout(r.handle.snapshot(), callMs, `${pluginId} snapshot`))
        if (!answer.annotations) failed = new Error('the annotator answered something Inbox cannot read')
      } catch (e) {
        failed = e
      }
      await describing
      if (!live(r)) return
      const keys = new Set()
      if (!failed) replaceAll(r, answer, keys)
      else {
        r.error = `${r.desc.label}: ${why(failed)}`
        log.warn(`annotator ${pluginId} snapshot: ${why(failed)}`)
      }
      const buffered = r.buffer
      const again = r.overflow
      r.buffer = null
      r.pending = null
      for (const [event, data] of buffered) applyEvent(r, event, data, keys)
      changed(keys)
      if (again) await snapshot(pluginId)
    })()
    return r.pending
  }

  function onEvent(event, data, pluginId) {
    if (disposed || typeof pluginId !== 'string') return
    let r = annotators.get(pluginId)
    if (!r) {
      // An event before the onChange that announces its provider: join it now, behind its snapshot.
      const p = providers().find((x) => x.pluginId === pluginId)
      if (!p) return
      r = join(p)
    }
    if (r.buffer) {
      if (r.buffer.length >= MAX_BUFFER) {
        r.buffer = []
        r.overflow = true
      }
      r.buffer.push([event, data])
      return
    }
    const keys = new Set()
    applyEvent(r, event, data, keys)
    if (keys.size) changed(keys)
  }

  function providers() {
    try {
      const list = set.providers()
      return Array.isArray(list) ? list.filter((p) => p && typeof p.pluginId === 'string') : []
    } catch (e) {
      log.warn(`annotations: providers: ${why(e)}`)
      return []
    }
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
    const ids = new Set(list.map((p) => p.pluginId))
    for (const [id, r] of [...annotators]) {
      if (ids.has(id)) continue
      // A leaving annotator takes its annotations with it (rule 7: a disabled one cannot send an empty sync).
      annotators.delete(id)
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
