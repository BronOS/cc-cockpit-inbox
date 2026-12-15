'use strict'
// Snooze and its undo (design-v2 "Read items and the Read view"), kept in ctx.appStorage: app-wide, so
// snoozed in one window is snoozed in all. App storage has no compare-and-set (each call is atomic, a get then a
// set is not, and nothing tells another window of a write), so there is no shared record to
// read-modify-write: **one key per item**. Two windows acting on different items never collide; on
// the same item the last write wins, which is the same intent either way. Another window's change
// is seen on the next `load()` (the host reloads every 60 s and when the panel comes into view).
//
// An entry: `{ pluginId, id, title, badge, kind: 'snooze', rev, at, until (null: until it changes),
// seen, notified? }`. Rules:
// - Inbox 0.7.0 has no Done (read items are the Read view, decided by the source's read state): a stored
//   `kind: 'done'` entry of an older Inbox is not an entry here (treated as absent, never deleted: a delete
//   has no condition and could erase a snooze another window just wrote), so an item marked Done but still
//   unread comes back, unread; a later snooze of that item overwrites the key;
// - snooze hides it until `until`, or until its rev changes ("until it changes", and a new reply
//   wakes any snooze early); once woken it gets the snooze-back bonus for the rest of that day;
// - an entry not seen for 14 days (its item gone from every feed) is dropped by `prune`.

const crypto = require('node:crypto')

const PREFIX = 'st:'
// The store's key rule (`ccc guide api`): ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$.
const KEY_OK = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const PART_OK = /^[A-Za-z0-9._-]{1,200}$/

// The item key: one rule with rules.js (sorting, traces) and the host, from the leaf (lib/util.js).
const { keyOf: rankKey, KEEP_MS, SEEN_EVERY_MS, SNOOZE_CHOICES, DEFAULT_TIMES } = require('./util')

/**
 * The storage key of an item: `st:<pluginId>:<id>` when that fits the store's rule, else
 * `st:h<hash>` (Chat message names have `/`, a long id or plugin id would pass 128 characters).
 * The entry itself carries the plugin id and the id, so a hashed key loses nothing.
 */
function storageKey(pluginId, id) {
  const plain = `${PREFIX}${pluginId}:${id}`
  if (PART_OK.test(pluginId) && PART_OK.test(id) && KEY_OK.test(plain)) return plain
  return `${PREFIX}h${crypto.createHash('sha256').update(`${pluginId}\u0000${id}`).digest('hex').slice(0, 40)}`
}

/** Local midnight that starts the day of `t` (DST-safe: built from the calendar date, not by subtracting hours). */
function startOfDay(t) {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** `hh:mm` on the day of `t` plus `addDays`, local time. */
function atTime(t, hhmm, addDays = 0) {
  const d = new Date(t)
  const [h, m] = hhmm.split(':').map(Number)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays, h, m).getTime()
}

/**
 * When a snooze choice ends: `1h`, `afternoon` (today at the afternoon time, or tomorrow's if that
 * has passed), `tomorrow` (the morning time tomorrow), `changes` (no time: until the item changes).
 */
function untilOf(choice, now, times = DEFAULT_TIMES) {
  if (choice === '1h') return now + 3600000
  if (choice === 'afternoon') {
    const today = atTime(now, times.afternoon)
    return today > now ? today : atTime(now, times.afternoon, 1)
  }
  if (choice === 'tomorrow') return atTime(now, times.morning, 1)
  if (choice === 'changes') return null
  throw new Error(`inbox: unknown snooze "${choice}" (${SNOOZE_CHOICES.slice(0, -1).join(', ')} or ${SNOOZE_CHOICES[SNOOZE_CHOICES.length - 1]})`)
}

const isEntry = (v) => typeof v === 'object' && v !== null && typeof v.pluginId === 'string' && typeof v.id === 'string' && v.kind === 'snooze'

/** The state over one app-wide store. `store` is ctx.appStorage. */
function createState(store) {
  /** rank key -> entry, as of the last load (plus this window's own writes). */
  let entries = new Map()
  /**
   * This window's own writes and deletes while a load runs (rank key -> entry, or null for a
   * delete), applied over what the load read before it swaps the map in. A load is one `keys()`
   * then one `get` per entry, so a snooze whose set lands after the key list was read, or a restore
   * of a key already read, would otherwise be undone in memory until the next load (up to a
   * minute: a snoozed item back on screen, a restored one still hidden). lib/jev.js keeps its own
   * answers the same way. Null while no load runs; overlapping loads share it until the last ends.
   */
  let during = null
  let loading = 0

  function note(key, entry) {
    if (during) during.set(key, entry)
  }

  async function load() {
    if (!during) during = new Map()
    const mine = during
    loading++
    try {
      const keys = (await store.keys()).filter((k) => k.startsWith(PREFIX))
      const next = new Map()
      for (const k of keys) {
        const v = await store.get(k)
        // An older Inbox's Done entry is not an entry (isEntry), so it is treated as absent. Never deleted here: a
        // delete has no condition, and another window may have written a snooze under the same key since the read.
        // The next write of that key (a snooze) replaces it.
        if (isEntry(v)) next.set(rankKey(v.pluginId, v.id), v)
      }
      for (const [key, entry] of mine) {
        if (entry) next.set(key, entry)
        else next.delete(key)
      }
      entries = next
      return entries
    } finally {
      if (--loading === 0) during = null
    }
  }

  /** `key` back to `before` (an entry or undefined) when it still holds `mine`: a write that failed. */
  function putBack(key, mine, before) {
    if (entries.has(key) ? entries.get(key) !== mine : mine !== null) return
    if (before) entries.set(key, before)
    else entries.delete(key)
    note(key, before || null)
  }

  // Memory first (the panel is redrawn from it at once), then the store. A store call that fails
  // puts memory back, so a snooze that was never stored does not hide the item here only until the
  // next load, and the caller's error (the panel's notice) is the whole story.
  async function write(entry) {
    const key = rankKey(entry.pluginId, entry.id)
    const before = entries.get(key)
    entries.set(key, entry)
    note(key, entry)
    try {
      await store.set(storageKey(entry.pluginId, entry.id), entry)
    } catch (e) {
      putBack(key, entry, before)
      throw e
    }
  }

  async function remove(pluginId, id) {
    const key = rankKey(pluginId, id)
    const before = entries.get(key)
    entries.delete(key)
    note(key, null)
    try {
      await store.delete(storageKey(pluginId, id))
    } catch (e) {
      putBack(key, null, before)
      throw e
    }
  }

  /** What this snooze entry says about the item now: hidden, its bonus, back with something new. */
  function judge(entry, item, now, bonus) {
    if (!entry) return { hidden: false, extra: 0, back: false }
    const changed = item.rev !== entry.rev
    const timeUp = entry.until !== null && entry.until !== undefined && now >= entry.until
    if (!changed && !timeUp) return { hidden: true, extra: 0, back: false }
    const wokeAt = timeUp ? entry.until : now
    const today = now < startOfDay(wokeAt) + 24 * 3600000 && now >= startOfDay(wokeAt)
    return { hidden: false, extra: today ? bonus : 0, back: changed }
  }

  /** Snooze a row until `until` (ms) or until it changes (`until` null). Returns the undo token. */
  async function snooze(row, until, now) {
    const prev = entries.get(rankKey(row.pluginId, row.id)) || null
    await write({ pluginId: row.pluginId, id: row.id, title: row.title, badge: row.badge, kind: 'snooze', rev: row.rev, at: now, until: until ?? null, seen: now })
    return { pluginId: row.pluginId, id: row.id, prev }
  }

  // --- v2: rules place items, so there is no score to lift. ---

  /**
   * Hidden or back for a live item (feed v2 shape: `source`, `id`, `rev`). A snooze hides until its time or
   * a rev change (a read or label change leaves the rev alone); once woken the item is placed by the rules
   * like any other, marked "back".
   */
  function status(item, now) {
    const j = judge(entries.get(rankKey(item.source, item.id)), item, now, 0)
    return { hidden: j.hidden, back: j.back || (j.extra === 0 && !j.hidden && entries.has(rankKey(item.source, item.id))) }
  }

  /** End an item's mark (opening a woken snooze: it was seen). */
  async function restore(pluginId, id) {
    if (entries.has(rankKey(pluginId, id))) await remove(pluginId, id)
  }

  /** Undo a snooze: the entry before it comes back (or none). */
  async function undo(token) {
    if (!token) return
    if (token.prev) await write(token.prev)
    else await remove(token.pluginId, token.id)
  }

  /**
   * Snoozes whose time is up and that were not announced yet: the host notifies once per entry
   * (`notified` is written, so another window that also sees it reads it on its next load; a
   * second notification from a window that had not loaded yet is the accepted worst case).
   */
  function woken(now) {
    return [...entries.values()].filter((e) => e.kind === 'snooze' && e.until !== null && e.until !== undefined && now >= e.until && !e.notified)
  }
  async function markNotified(entry) {
    await write({ ...entry, notified: true })
  }

  /** Best-effort "last seen" bumps for listed items: at most one write a day per entry. */
  async function touch(items, now) {
    for (const { pluginId, id } of items) {
      const e = entries.get(rankKey(pluginId, id))
      if (e && now - (e.seen || 0) > SEEN_EVERY_MS) await write({ ...e, seen: now }).catch(() => {})
    }
  }

  /** Drop entries no feed has listed for 14 days. */
  async function prune(now) {
    for (const e of [...entries.values()]) if (now - (e.seen || e.at || 0) > KEEP_MS) await remove(e.pluginId, e.id)
  }

  return { load, status, snooze, restore, undo, woken, markNotified, touch, prune, entries: () => entries }
}

module.exports = { createState, storageKey, untilOf, startOfDay, rankKey, KEEP_MS, SNOOZE_CHOICES, DEFAULT_TIMES }
