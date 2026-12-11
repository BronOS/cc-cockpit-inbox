'use strict'
// The "became new" tracker behind the `inbox` service's `new` event (README "Services it provides"):
// which rows count as news to a listener such as a plugin that reads them aloud. Pure but for the
// timers it is given; the host feeds it each build and emits what it hands back.
//
// - Seeding: a source's items are recorded silently until its first snapshot has answered (`loaded`;
//   one that failed or timed out settles nothing, else its next good snapshot would make every recent
//   unread item news). Inbox's own first build comes after every snapshot of the start, so a cold start
//   with fifty items says nothing; a source joining later (enabled, installed) is seeded the same way.
// - Known keys: every live item at its rev, hidden ones included (a done item whose reply stays hidden
//   with "comes back" off would otherwise be news when the person brings it back), plus each key seen
//   in the last 15 minutes. That is enough memory: an item older than 15 minutes is never news, so a
//   re-sync, a retry or an overflow snapshot that re-adds what Inbox had says nothing.
// - News: a key first seen while visible, not read (`read === true`), not older than 15 minutes by
//   its `time` (the latest activity, design-v2 "The item"). A new rev is a new key (a reply).
// - The wait: an annotator's summary line for that rev, and the placement while a Jev rule before it is
//   still pending (its group can change when the answer comes), each for at most 20 s. No annotator
//   installed: no wait for a line. At emit time the row is checked again: gone, hidden, read or at
//   another rev (a new key) drops it. One emit per key for the life of the window.
// Each window's Inbox runs its own tracker; the listener dedups by key across windows.

const STALE_MS = 15 * 60000
const WAIT_MS = 20000
// A wait timer can fire a little before `t` says the wait is over (two clocks): the re-arm's floor.
const REARM_MS = 250

/**
 * `opts`: `timers` (`{ set(fn, ms), clear(t) }`), `onDue()` (a held row's wait ran out: run a build
 * soon), `staleMs`, `waitMs`. `observe(t, input)` returns the events to emit now.
 */
function createFresh(opts = {}) {
  const timers = opts.timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) }
  const onDue = opts.onDue || (() => {})
  const staleMs = opts.staleMs ?? STALE_MS
  const waitMs = opts.waitMs ?? WAIT_MS
  /** pluginId of each source whose first snapshot has settled, while it stays in the set. */
  const settled = new Set()
  /** event key -> last time it was seen live (or the item's time, when later: a clock ahead of ours). */
  const known = new Map()
  /** event key -> { since, timer } of a row waiting for its line or its Jev answer. */
  const held = new Map()
  let disposed = false

  /** The event's key: one rule for every window, so a listener can dedup across them. */
  const eventKey = (item) => `${item.source}:${item.id}:${item.rev}`

  /** The wait's timer: when it fires, a build soon (`onDue`) decides the row. */
  function arm(key, h, ms) {
    h.timer = timers.set(() => {
      if (held.get(key) === h) h.timer = null
      if (!disposed) onDue()
    }, ms)
  }

  function hold(key, t) {
    const h = { since: t, timer: null }
    held.set(key, h)
    arm(key, h, waitMs)
  }

  function release(key) {
    const h = held.get(key)
    if (h && h.timer !== null) timers.clear(h.timer)
    held.delete(key)
  }

  /** The event as the service's contract has it. */
  function eventOf(key, row, desc) {
    const it = row.item
    const from = it.from ? it.from.name || it.from.address || null : null
    return {
      key,
      source: it.source,
      sourceLabel: desc.label,
      kind: desc.kind,
      group: row.group,
      groupName: row.groupName,
      title: it.title,
      from,
      // While a placement provider is active the host gives the line: a placed row's summary, else the annotator's.
      line: row.line !== undefined ? row.line : it.line || null,
      time: it.time,
      mentionsMe: it.mentionsMe === true,
    }
  }

  /**
   * One build's facts: `sources` `[{ pluginId, pending, loaded }]`, `rows` the visible rows `[{ item, group,
   * groupName, jevPending, unjudged?, line? }]`, `hidden` the live items not shown (done, snoozed), `descOf(pluginId)`
   * (`{ label, kind }`), `annotated` (an annotator is there, so a line may come), `placing` (a placement provider is
   * active: wait for `unjudged` to clear instead).
   */
  function observe(t, input) {
    if (disposed) return []
    const out = []
    const ids = new Set(input.sources.map((s) => s.pluginId))
    for (const id of [...settled]) if (!ids.has(id)) settled.delete(id)
    const seeding = new Set()
    for (const s of input.sources) {
      if (settled.has(s.pluginId)) continue
      // The first settled snapshot is part of the seed: what it brought is already there.
      seeding.add(s.pluginId)
      if (!s.pending && s.loaded === true) settled.add(s.pluginId)
    }
    const visible = new Map()
    for (const row of input.rows) visible.set(eventKey(row.item), row)
    const seen = (key, item) => known.set(key, Math.max(t, Number.isFinite(item.time) ? item.time : 0))
    for (const it of input.hidden) seen(eventKey(it), it)
    for (const [key, row] of visible) {
      const it = row.item
      const isNew = !known.has(key) && !seeding.has(it.source)
      seen(key, it)
      if (isNew && it.read !== true && t - it.time <= staleMs) hold(key, t)
    }
    for (const [key, h] of [...held]) {
      const row = visible.get(key)
      // Gone, hidden (done, snoozed) or replaced by another rev, read, or old by now: never said.
      if (!row || row.item.read === true || t - row.item.time > staleMs) {
        release(key)
        continue
      }
      // While a placement provider is active (`placing`) a row waits for a judged placement instead of a line (the
      // same 20 s); one still unjudged then goes out in Not judged yet.
      const waiting = input.placing ? row.unjudged === true : (input.annotated && !row.item.line) || row.jevPending
      if (waiting && t - h.since < waitMs) {
        // Its timer already fired (early by `t`): set it again for what is left, or the row would wait
        // for some other build to come along.
        if (h.timer === null) arm(key, h, Math.max(REARM_MS, waitMs - (t - h.since)))
        continue
      }
      release(key)
      out.push(eventOf(key, row, input.descOf(row.item.source)))
    }
    // Forget what left more than the stale window ago: it could only come back as old news.
    for (const [key, at] of [...known]) if (t - at > staleMs && !held.has(key)) known.delete(key)
    return out
  }

  return {
    observe,
    eventKey,
    /** For tests: how many keys it remembers and how many rows wait. */
    size: () => ({ known: known.size, held: held.size }),
    dispose() {
      disposed = true
      for (const key of [...held.keys()]) release(key)
      known.clear()
      settled.clear()
    },
  }
}

module.exports = { createFresh, STALE_MS, WAIT_MS }
