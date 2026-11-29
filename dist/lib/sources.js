'use strict'
// The source store (design-v2 "How it rides on the services mechanism"): one record per `inbox-feed`
// provider, kept in line with the provider set and the `item` / `gone` / `sync` events they emit.
//
// - A source is keyed by the `pluginId` the registry passes with every event and every provider
//   entry, never by a field in the data: a provider cannot place items under another source. Each
//   stored item gets `source` set from that id (`itemOf` drops any `source` the data carried).
// - `describe()` and `features()` are asked once per provider instance: from the moment a plugin id
//   joins the set until it leaves. A plugin that leaves and rejoins (disabled, reloaded, updated) is a
//   new instance, described again. A failed describe falls back to a name built from the id and is
//   asked again with the next `snapshot()` of that source.
// - `snapshot()` is asked when the store starts and for every provider that joins (`onChange`). While
//   a source's snapshot is pending its events are buffered and applied after it, in emit order, so an
//   older snapshot never overwrites a newer `item`. A throwing or late snapshot is that source's error
//   line only; the buffered events are still applied (they are newer than anything Inbox has).
// - Buffered events are checked first and only what they carry is held: a refused one is a count, and a
//   `sync` that replaces the set replaces everything buffered before it. Past MAX_BUFFER the buffer is
//   dropped and the snapshot asked again once at once, then with a growing delay, so a provider that
//   floods every snapshot cannot keep Inbox asking in a loop.
// - The log names a fixed category for a failed call, never the provider's error text (it can hold mail
//   text); the source's line in the panel still shows it, as text.
// - `item` replaces the whole item, `gone` removes ids, `sync` replaces the set. A non-ok `sync`
//   (signedOut, error) keeps the last list, marked stale, with its message.
// - Everything coming in is checked by `feed.js` (`itemOf`, `goneOf`, `syncOf`); what they refuse
//   is counted on the source (`refused`, `overCap`), so a refusal shows on its line.
// Nothing here throws on a hostile provider: a bad answer is a state on that source.

const { CAPS, describeOf, featuresOf, itemOf, goneOf, syncOf } = require('./feed')
const { why, withTimeout, failureOf } = require('./util')

const CALL_MS = 10000
// Events buffered for one source while its snapshot is pending. A provider that emits past this
// before answering its snapshot gets its buffer dropped and a second snapshot (bounded memory; the
// second snapshot is newer than every dropped event, so nothing is lost).
const MAX_BUFFER = 2000
const EVENTS = ['item', 'gone', 'sync']
// After the one immediate retry of an overflowed snapshot: 5 s, doubling, at most 5 minutes.
const RETRY_MS = 5000
const MAX_RETRY_MS = 5 * 60000

/**
 * The store over `set` (`ctx.services.useAll('inbox-feed')`). `opts`: `log` ({ warn }), `onChange(pluginId)`
 * (after any change to a source: an event applied, a snapshot or describe answered, a source left), `callMs`
 * (per-call limit, default 10 s), `timers` (`{ set(fn, ms), clear(t) }`, the overflow retry). Call `start()`
 * once; `dispose()` unsubscribes.
 */
function createSources(set, opts = {}) {
  const log = opts.log || { warn() {} }
  const onChange = opts.onChange || (() => {})
  const callMs = opts.callMs ?? CALL_MS
  const timers = opts.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) }
  /** pluginId -> record (see `newRecord`) */
  const sources = new Map()
  const disposers = []
  let disposed = false

  const changed = (pluginId) => {
    if (disposed) return
    try {
      onChange(pluginId)
    } catch (e) {
      log.warn(`sources: change callback: ${why(e)}`)
    }
  }

  function newRecord(p) {
    return {
      pluginId: p.pluginId,
      handle: p.handle,
      desc: describeOf(undefined, p.pluginId),
      described: false,
      describing: null,
      features: new Set(),
      /** id -> item, each with `source` = pluginId */
      items: new Map(),
      state: 'ok',
      message: null,
      error: null,
      asOf: null,
      loaded: false,
      refused: 0,
      overCap: 0,
      /** null when no snapshot is pending, else the events that came meanwhile */
      buffer: null,
      overflow: false,
      /** refusals counted while a snapshot was pending, added once it is applied */
      bufferedRefused: 0,
      pending: null,
      retries: 0,
      retryTimer: null,
    }
  }

  function stopRetry(r) {
    if (r.retryTimer === null) return
    timers.clear(r.retryTimer)
    r.retryTimer = null
  }

  const live = (r) => !disposed && sources.get(r.pluginId) === r

  /** describe + features once per instance; a failure keeps the fallback and is asked again next snapshot. */
  function describeRecord(r) {
    if (r.described || r.describing) return r.describing || Promise.resolve()
    r.describing = Promise.all([
      withTimeout(r.handle.describe(), callMs, `${r.pluginId} describe`),
      withTimeout(r.handle.features(), callMs, `${r.pluginId} features`).catch(() => []),
    ]).then(
      ([d, f]) => {
        r.describing = null
        if (!live(r)) return
        r.desc = describeOf(d, r.pluginId)
        r.features = featuresOf(f)
        r.described = true
        changed(r.pluginId)
      },
      (e) => {
        r.describing = null
        if (live(r)) log.warn(`source ${r.pluginId} describe: ${failureOf(e, callMs)}`)
      }
    )
    return r.describing
  }

  /** Keep at most CAPS.perSource items, the newest by `time`; the rest count in `overCap`. */
  function capItems(r) {
    if (r.items.size <= CAPS.perSource) return
    const keep = [...r.items.values()].sort((a, b) => b.time - a.time).slice(0, CAPS.perSource)
    r.overCap += r.items.size - keep.length
    r.items = new Map(keep.map((it) => [it.id, it]))
  }

  /** A checked Sync (from `syncOf`) applied to the record. */
  function applySync(r, s) {
    r.loaded = true
    r.state = s.state
    r.message = s.state === 'ok' ? null : s.message || null
    r.refused = s.refused
    r.overCap = s.overCap
    // A non-ok sync carries the last known list; an empty one keeps the list Inbox already has.
    if (s.state === 'ok' || s.items.length > 0) {
      r.items = new Map(s.items.map((it) => [it.id, { ...it, source: r.pluginId }]))
      if (s.asOf !== null) r.asOf = s.asOf
    }
    // An answer came: the error line was about a call that failed, this one did not.
    r.error = null
  }

  /** One event's raw data, checked: `{ event, value, refused }` (`value` null when nothing applies). */
  function check(event, data) {
    if (event === 'item') {
      const { item, refused } = itemOf(data)
      return { event, value: item, refused }
    }
    if (event === 'gone') {
      const g = goneOf(data)
      // Ids past the 500 of one event are not applied: refused, like any part of an event Inbox cannot use.
      return { event, value: g.ids.length ? g.ids : null, refused: g.refused + g.overCap }
    }
    return { event, value: syncOf(data), refused: 0 }
  }

  /** Does this checked sync replace the item list? (A non-ok one with no items keeps the list.) */
  const replacesSet = (s) => s.state === 'ok' || s.items.length > 0

  /** One checked event applied to the record (the record has no snapshot pending). */
  function applyChecked(r, c) {
    r.refused += c.refused
    if (!c.value) return
    if (c.event === 'item') {
      r.items.set(c.value.id, { ...c.value, source: r.pluginId })
      capItems(r)
    } else if (c.event === 'gone') {
      for (const id of c.value) r.items.delete(id)
    } else applySync(r, c.value)
  }

  /**
   * Ask the source's `snapshot()`; events meanwhile are buffered, then applied in order. One snapshot
   * per source at a time (a second call while one is pending shares it). Never rejects.
   */
  function snapshot(pluginId) {
    const r = sources.get(pluginId)
    if (!r || disposed) return Promise.resolve()
    if (r.pending) return r.pending
    stopRetry(r)
    r.buffer = []
    r.overflow = false
    r.bufferedRefused = 0
    const describing = describeRecord(r)
    r.pending = (async () => {
      let answer
      let failed = null
      try {
        answer = syncOf(await withTimeout(r.handle.snapshot(), callMs, `${pluginId} snapshot`))
      } catch (e) {
        failed = e
      }
      // The error line names the source by its described label, so wait for describe first.
      await describing
      if (!live(r)) return
      if (answer) applySync(r, answer)
      else {
        r.error = `${r.desc.label}: ${why(failed)}`
        log.warn(`source ${pluginId} snapshot: ${failureOf(failed, callMs)}`)
      }
      const buffered = r.buffer
      const again = r.overflow
      const refusedMeanwhile = r.bufferedRefused
      r.buffer = null
      r.pending = null
      r.bufferedRefused = 0
      for (const c of buffered) applyChecked(r, c)
      r.refused += refusedMeanwhile
      changed(pluginId)
      if (!again) r.retries = 0
      else if (r.retries === 0) {
        // Once at once: the second snapshot is newer than every dropped event.
        r.retries = 1
        await snapshot(pluginId)
      } else {
        // It flooded the buffer again: ask later, each time later (bounded), events applied live meanwhile.
        const delay = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (r.retries - 1))
        r.retries++
        log.warn(`source ${pluginId}: too many events while its snapshot was pending; asked again later`)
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
    let r = sources.get(pluginId)
    if (!r) {
      // An event before the onChange that announces its provider: join it now (its snapshot covers
      // anything it emitted before Inbox subscribed), and buffer this event behind that snapshot.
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
      // Refusals are counts, not payloads; only checked values are held.
      r.bufferedRefused += c.refused
      if (!c.value) return
      const held = { ...c, refused: 0 }
      // Every sync sets the counts (applySync), so refusals buffered before it are not added after it.
      if (c.event === 'sync') r.bufferedRefused = 0
      if (c.event === 'sync' && replacesSet(c.value)) {
        // The whole list replaced: everything buffered before it is moot, an overflow's dropped events too.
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
    applyChecked(r, c)
    changed(pluginId)
  }

  // A read the registry refuses is not "no sources": the app removes a closing window's declarations
  // before it deactivates the plugins, and a change notice in between reaches this store, whose own
  // declaration is gone by then. Dropping every source there would, in a copy that lives on, turn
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
          log.warn(`sources: could not read the sources (${readError}); the ${sources.size} it had are kept, read again every minute`)
        }
        readFailed(RECHECK_LATER_MS)
        return
      }
      readWarned = false
      void apply(list).catch((e) => log.warn(`sources: sync: ${why(e)}`))
    }, ms)
  }

  function join(p) {
    const r = newRecord(p)
    sources.set(p.pluginId, r)
    void snapshot(p.pluginId)
    return r
  }

  /** Bring the records in line with the providers now; resolves once the joined ones answered their snapshot. */
  async function sync() {
    if (disposed) return
    const list = providers()
    if (!list) return readFailed(RECHECK_MS)
    await apply(list)
  }

  async function apply(list) {
    if (disposed) return
    const ids = new Set(list.map((p) => p.pluginId))
    for (const id of [...sources.keys()]) {
      if (ids.has(id)) continue
      // A leaving provider takes its items with it; a late answer to its snapshot is dropped (`live`).
      stopRetry(sources.get(id))
      sources.delete(id)
      changed(id)
    }
    const pending = []
    for (const p of list) {
      if (!sources.has(p.pluginId)) join(p)
      const r = sources.get(p.pluginId)
      if (r.pending) pending.push(r.pending)
    }
    await Promise.all(pending)
  }

  /** A plain view of one record, items newest first. */
  function view(r) {
    return {
      pluginId: r.pluginId,
      desc: { ...r.desc },
      features: new Set(r.features),
      items: [...r.items.values()].sort((a, b) => b.time - a.time),
      state: r.state,
      message: r.message,
      error: r.error,
      // A list Inbox cannot vouch for: the source is not ok, or its last snapshot failed.
      stale: r.items.size > 0 && (r.state !== 'ok' || r.error !== null),
      asOf: r.asOf,
      loaded: r.loaded,
      pending: r.pending !== null,
      refused: r.refused,
      overCap: r.overCap,
    }
  }

  return {
    /** Subscribe and read every provider now; resolves once their snapshots answered. */
    start() {
      if (disposers.length || disposed) return sync()
      for (const event of EVENTS) disposers.push(set.on(event, (data, pluginId) => onEvent(event, data, pluginId)))
      disposers.push(set.onChange(() => void sync().catch((e) => log.warn(`sources: sync: ${why(e)}`))))
      return sync()
    },
    sync,
    snapshot,
    /** The handle to call `act` on, or null when the source is not in the set. */
    handle: (pluginId) => (sources.has(pluginId) ? sources.get(pluginId).handle : null),
    get: (pluginId) => (sources.has(pluginId) ? view(sources.get(pluginId)) : null),
    list: () => [...sources.values()].map(view),
    dispose() {
      disposed = true
      for (const r of sources.values()) stopRetry(r)
      if (recheck !== null) timers.clear(recheck)
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      sources.clear()
    },
  }
}

module.exports = { createSources, MAX_BUFFER }
