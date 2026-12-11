'use strict'
// The placement store (design-v2 "The placement contract", `inbox-placement` v1): what the project's placement
// provider (Secretary) said about each item, its groups and its status line. One provider, the project's pick:
// `ctx.services.use`, never `useAll` (a second plugin providing the name must not be able to place rows).
//
// - Which plugin is in force is read with `services.provider(name)` on every `poll()` (the host polls at each
//   build and in the minute tick): a use handle has no provider-change event. A different answer drops
//   everything held and asks the new provider's `snapshot()`. A read that throws counts as none, so a broken
//   registry gives the 0.5.0 Inbox, never a half-placed one.
// - `active()`: a provider is picked and its last full set (snapshot or `sync`) named at least one group.
// - A placement is held by (source, id) whatever its rev; the host uses it only while its rev is the item's.
//   At most 5,000 (an update re-inserts; past the cap the oldest whose item Inbox does not hold go first).
// - While a snapshot is pending, events are checked and buffered as the annotation store does; a `sync` replaces
//   what was buffered before it; past MAX_BUFFER the buffer is dropped and the snapshot asked again (once at once,
//   then with a growing delay). Every answer is checked against the generation it was asked under: an old
//   provider's late answer after a pick change is dropped.
// - Calls are bounded (`callMs`); a failure is logged by a fixed category at most once a minute, never with the
//   provider's text, and never retried in a loop (`memory` waits for the host's next push).
// Nothing here throws on a hostile provider.

const { PLACE_CAPS, placementDescOf, placementStatusOf, placementOf, placementSyncOf, clearedOf, actReplyOf } = require('./feed')
const { why, withTimeout, failureOf, keyOf } = require('./util')

const SERVICE = 'inbox-placement'
const CALL_MS = 10000
const MAX_BUFFER = 2000
const EVENTS = ['placement', 'cleared', 'sync', 'status']
const WARN_EVERY_MS = 60000
const RETRY_MS = 5000
const MAX_RETRY_MS = 5 * 60000
// `memory`: entries per call (the contract's cap).
const MEMORY_PAGE = 1000

/** What the host would draw or place differently for one placement. */
const sigOf = (p) => (p ? JSON.stringify(p) : '')

/**
 * The store over `services` (`ctx.services`, which has `use` and `provider`: the host checks before it makes
 * one). `opts`: `log`, `callMs`, `now`, `timers`, `isLive(key)`, `onChange()` (something the build reads changed),
 * `onLoaded(pluginId)` (a picked provider's full set arrived: its first snapshot answered, or any `sync`, which a provider
 * sends at its start, so a reload too: the host's full `memory` push). `use` throws on
 * an app that refuses the name: the caller catches it and runs without placement.
 */
function createPlacement(services, opts = {}) {
  const log = opts.log || { warn() {} }
  const callMs = opts.callMs ?? CALL_MS
  const now = opts.now || Date.now
  const timers = opts.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) }
  const isLive = opts.isLive || (() => false)
  const onChange = opts.onChange || (() => {})
  const onLoaded = opts.onLoaded || (() => {})
  const handle = services.use(SERVICE)
  const disposers = []
  let disposed = false

  // What is held for the provider in force; reset() empties it.
  let pluginId = null
  let gen = 0
  let desc = null
  let groups = []
  let byKey = new Map()
  let status = ''
  let loaded = false
  let refused = 0
  let overCap = 0
  let error = null
  let buffer = null
  let overflow = false
  // A `sync` arrived while a snapshot was pending: the full memory push is owed (see onEvent).
  let syncSeen = false
  let pending = null
  let retries = 0
  let retryTimer = null
  const warnAt = new Map()

  /** One warning a minute per category; the text is ours, never the provider's. */
  function warn(category, text) {
    const t = now()
    if (t - (warnAt.get(category) ?? -Infinity) < WARN_EVERY_MS) return
    warnAt.set(category, t)
    log.warn(`placement ${pluginId || '(none)'}: ${text}`)
  }

  const changed = () => {
    if (disposed) return
    try {
      onChange()
    } catch (e) {
      log.warn(`placement: change callback: ${why(e)}`)
    }
  }

  function stopRetry() {
    if (retryTimer === null) return
    timers.clear(retryTimer)
    retryTimer = null
  }

  function reset(next) {
    gen++
    stopRetry()
    pluginId = next
    desc = null
    groups = []
    byKey = new Map()
    status = ''
    loaded = false
    refused = 0
    overCap = 0
    error = null
    buffer = null
    overflow = false
    pending = null
    retries = 0
  }

  function count(n, what) {
    if (!n) return
    refused += n
    warn('refused', `${what} refused (${refused} since its last full set)`)
  }

  /** Past 5,000: the oldest whose item Inbox does not hold, then the oldest. */
  function cap() {
    let excess = byKey.size - PLACE_CAPS.placements
    if (excess <= 0) return
    for (const key of byKey.keys()) {
      if (excess <= 0) break
      if (isLive(key)) continue
      byKey.delete(key)
      overCap++
      excess--
    }
    for (const key of byKey.keys()) {
      if (excess <= 0) break
      byKey.delete(key)
      overCap++
      excess--
    }
  }

  function replaceAll(s, r, o) {
    groups = s.groups
    byKey = new Map(s.placements.map((p) => [keyOf(p.source, p.id), p]))
    status = s.status.text
    refused = 0
    overCap = o
    count(r, 'part of a full set')
  }

  /** One event checked: `{ event, value, refused }`, `value` null when nothing of it applies. */
  function check(event, data) {
    if (event === 'placement') {
      const { placement } = placementOf(data)
      return { event, value: placement, refused: placement ? 0 : 1 }
    }
    if (event === 'cleared') {
      const c = clearedOf(data)
      return { event, value: c.keys.length ? c.keys : null, refused: c.refused + c.overCap }
    }
    if (event === 'status') return { event, value: placementStatusOf(data), refused: 0 }
    const s = placementSyncOf(data)
    return { event, value: s.sync ? s : null, refused: s.sync ? 0 : 1 }
  }

  /** Apply a checked event; true when what the build reads changed. */
  function apply(c) {
    count(c.refused, `a ${c.event} event`)
    if (!c.value) return false
    if (c.event === 'placement') {
      const key = keyOf(c.value.source, c.value.id)
      const before = sigOf(byKey.get(key))
      byKey.delete(key)
      byKey.set(key, c.value)
      cap()
      return before !== sigOf(c.value)
    }
    if (c.event === 'cleared') {
      let any = false
      for (const { source, id } of c.value) any = byKey.delete(keyOf(source, id)) || any
      return any
    }
    if (c.event === 'status') {
      if (status === c.value.text) return false
      status = c.value.text
      return true
    }
    replaceAll(c.value.sync, c.value.refused, c.value.overCap)
    loaded = true
    return true
  }

  function onEvent(event, data) {
    if (disposed || pluginId === null) return
    const c = check(event, data)
    if (buffer) {
      if (c.event === 'sync' && c.value) {
        buffer = [c]
        overflow = false
        // Kept past an overflow (which drops the buffer, this sync too): the provider still restarted, so it still gets
        // the whole memory once the snapshot it is asked again for answers.
        syncSeen = true
        return
      }
      if (buffer.length >= MAX_BUFFER) {
        buffer = []
        overflow = true
      }
      buffer.push(c)
      return
    }
    if (apply(c)) changed()
    if (c.event === 'sync' && c.value) fullSet()
  }

  /**
   * A full set arrived outside a first snapshot: a `sync`. The provider sends one when it starts, so this is also how a
   * reload shows (its memory was in that run's memory only), and how placement goes active when the first snapshot
   * failed. Either way it gets Inbox's whole memory again (`onLoaded`); without it every later diff push was skipped.
   */
  function fullSet() {
    try {
      onLoaded(pluginId)
    } catch (e) {
      log.warn(`placement: loaded callback: ${why(e)}`)
    }
  }

  /** Ask the provider in force for its full set; events meanwhile are buffered. Never rejects. */
  function snapshot() {
    if (disposed || pluginId === null) return Promise.resolve()
    if (pending) return pending
    stopRetry()
    const g = gen
    buffer = []
    overflow = false
    const first = !loaded
    pending = (async () => {
      let answer = null
      let failed = null
      const [snap, d] = await Promise.allSettled([
        withTimeout(handle.snapshot(), callMs, 'placement snapshot'),
        desc ? Promise.resolve(null) : withTimeout(handle.describe(), callMs, 'placement describe'),
      ])
      if (g !== gen || disposed) return
      if (snap.status === 'fulfilled') answer = placementSyncOf(snap.value)
      else failed = failureOf(snap.reason, callMs)
      if (!desc && d.status === 'fulfilled') desc = placementDescOf(d.value, pluginId)
      else if (!desc && d.status === 'rejected') warn('describe', `describe ${failureOf(d.reason, callMs)}`)
      if (answer && answer.sync) {
        replaceAll(answer.sync, answer.refused, answer.overCap)
        loaded = true
        error = null
      } else if (answer) {
        // An answer Inbox cannot read keeps what it held, as a malformed `sync` does.
        count(1, 'a snapshot answer')
        error = null
      } else {
        error = `snapshot ${failed}`
        warn('snapshot', error)
      }
      const buffered = buffer
      const again = overflow
      buffer = null
      pending = null
      for (const c of buffered) apply(c)
      const nowLoaded = loaded
      changed()
      // The first full set, or a `sync` that came while a snapshot was pending (see fullSet), even one an overflow
      // dropped since.
      if ((first && nowLoaded) || (syncSeen && nowLoaded)) {
        syncSeen = false
        fullSet()
      }
      if (!again) retries = 0
      else if (retries === 0) {
        retries = 1
        await snapshot()
      } else {
        const delay = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (retries - 1))
        retries++
        warn('flood', 'too many events while its snapshot was pending; asked again later')
        retryTimer = timers.set(() => {
          retryTimer = null
          if (g === gen && !disposed) void snapshot()
        }, delay)
      }
    })()
    return pending
  }

  /** The project's pick now; a read that throws or answers junk is none. */
  function readPick() {
    try {
      const p = services.provider(SERVICE)
      return typeof p === 'string' && p ? p : null
    } catch (e) {
      warn('provider', `could not read the provider (${why(e)}); placement off until it reads again`)
      return null
    }
  }

  return {
    SERVICE,
    /** Subscribe (once). The first `poll()` asks the snapshot. */
    start() {
      if (disposed || disposers.length) return
      for (const event of EVENTS) disposers.push(handle.on(event, (data) => onEvent(event, data)))
    },
    /** Read the pick; a change drops what was held and asks the new provider. Returns the plugin id in force or null. */
    poll() {
      if (disposed) return null
      const pick = readPick()
      if (pick !== pluginId) {
        const had = loaded || byKey.size > 0
        reset(pick)
        if (pick !== null) void snapshot()
        if (had) changed()
      }
      return pluginId
    },
    snapshot,
    /** The minute tick: poll, and ask again a provider whose snapshot failed (bounded by the tick, never a loop). */
    tick() {
      const id = this.poll()
      if (id !== null && !loaded && pending === null && retryTimer === null) void snapshot()
      return id
    },
    active: () => !disposed && pluginId !== null && loaded && groups.length > 0,
    pluginId: () => pluginId,
    /** The placement held for an item key (any rev), or undefined. */
    at: (key) => byKey.get(key),
    groups: () => groups,
    status: () => status,
    label: () => (desc ? desc.label : pluginId ? placementDescOf(null, pluginId).label : null),
    /** For the settings page: what is held and what went wrong, in Inbox's words. */
    info: () => (pluginId === null ? null : { pluginId, label: desc ? desc.label : placementDescOf(null, pluginId).label, groups: groups.length, count: byKey.size, refused, overCap, error, loaded, pending: pending !== null }),
    /**
     * Inbox's memory to the provider: `entries` `[{ source, id, rev, kind, at }]`, paged by MEMORY_PAGE (a full push
     * is one page: the caller sends the newest 1000). Resolves true when every page was taken; a failure is logged
     * at most once a minute and not retried here.
     */
    async memory(entries, full) {
      if (disposed || pluginId === null) return false
      const g = gen
      const pages = []
      for (let i = 0; i < entries.length; i += MEMORY_PAGE) pages.push(entries.slice(i, i + MEMORY_PAGE))
      if (!pages.length) pages.push([])
      try {
        for (let i = 0; i < pages.length; i++) {
          if (g !== gen) return false
          await withTimeout(handle.memory({ entries: pages[i], full: full === true && i === 0 }), callMs, 'placement memory')
        }
        return g === gen
      } catch (e) {
        if (g === gen) warn('memory', `memory ${failureOf(e, callMs)}`)
        return false
      }
    },
    /**
     * A row action at the provider (`wrong`, `undo`): the caller checked `ref`, `action` and `data` against what it
     * holds. Resolves `{ ok }` or `{ ok: false, message }` (the provider's message, one line, cut to 300); a failure
     * is `{ ok: false }` in Inbox's words.
     */
    async rowAction(ref, action, data) {
      if (disposed || pluginId === null) return { ok: false, message: 'no placement provider is in force' }
      try {
        const args = data === undefined ? [ref, action] : [ref, action, data]
        return actReplyOf(await withTimeout(handle.rowAction(...args), callMs, 'placement rowAction'))
      } catch (e) {
        warn('rowAction', `${action} ${failureOf(e, callMs)}`)
        return { ok: false, message: `the placement provider ${failureOf(e, callMs)}` }
      }
    },
    dispose() {
      disposed = true
      stopRetry()
      for (const d of disposers.splice(0)) {
        try {
          if (typeof d === 'function') d()
        } catch {}
      }
      byKey = new Map()
      groups = []
    },
  }
}

module.exports = { createPlacement, SERVICE, MAX_BUFFER, MEMORY_PAGE, WARN_EVERY_MS }
