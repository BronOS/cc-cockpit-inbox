'use strict'
// Times in these tests are Berlin wall time (TZ set before any Date use), so "tomorrow 9:00" can be
// checked across the end of daylight saving time (25 Oct 2026, 03:00 CEST -> 02:00 CET).
process.env.TZ = 'Europe/Berlin'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createState, storageKey, untilOf, KEEP_MS } = require('../dist/lib/state')
const { rankKey } = require('../dist/lib/state')
const { fakeAppStorage } = require('./fakes')

const NOW = Date.parse('2026-11-03T12:42:00+01:00')
const MIN = 60000
const HOUR = 60 * MIN
const row = (id, rev = 'r1', pluginId = 'bronos.mail') => ({ pluginId, id, rev, title: `T ${id}`, badge: 'MAIL' })
const v2 = (id, rev = 'r1', source = 'bronos.mail', title = `T ${id}`) => ({ source, id, rev, title })
const look = (st, now, r) => st.status(v2(r.id, r.rev, r.pluginId), now)

test('storage keys fit the store rule; ids that do not are hashed', () => {
  assert.equal(storageKey('bronos.mail', 'abc123'), 'st:bronos.mail:abc123')
  const hashed = storageKey('bronos.chat', 'spaces/AAA/messages/BBB.CCC')
  assert.match(hashed, /^st:h[0-9a-f]{40}$/)
  assert.notEqual(hashed, storageKey('bronos.chat', 'spaces/AAA/messages/BBB.CCD'))
  assert.match(storageKey('p', 'x'.repeat(150)), /^st:h/)
})

test('snooze until a time: hidden before, back after; a read or label change does not wake it', async () => {
  const st = createState(fakeAppStorage())
  await st.snooze(row('a'), NOW + HOUR, NOW)
  assert.deepEqual(look(st, NOW + 59 * MIN, row('a')), { hidden: true, back: false })
  assert.deepEqual(st.status({ ...v2('a'), read: true, labels: ['x'] }, NOW + MIN), { hidden: true, back: false })
  assert.deepEqual(look(st, NOW + HOUR, row('a')), { hidden: false, back: true })
  assert.deepEqual(st.status(v2('other'), NOW), { hidden: false, back: false })
})

test('snooze until it changes; a new reply also wakes a timed snooze early', async () => {
  const st = createState(fakeAppStorage())
  await st.snooze(row('a'), null, NOW)
  await st.snooze(row('b'), NOW + 5 * HOUR, NOW)
  assert.equal(look(st, NOW + 48 * HOUR, row('a')).hidden, true)
  assert.deepEqual(look(st, NOW + MIN, row('a', 'r2')), { hidden: false, back: true })
  assert.equal(look(st, NOW + MIN, row('b', 'r2')).hidden, false)
})

test('undo puts back what was there; restore deletes', async () => {
  const store = fakeAppStorage()
  const st = createState(store)
  const t1 = await st.snooze(row('a'), NOW + HOUR, NOW)
  const t2 = await st.snooze(row('a'), null, NOW)
  await st.undo(t2)
  assert.equal(st.entries().get(rankKey('bronos.mail', 'a')).until, NOW + HOUR)
  await st.undo(t1)
  assert.equal(st.entries().size, 0)
  assert.equal(store.map.size, 0)
  await st.snooze(row('b'), null, NOW)
  await st.restore('bronos.mail', 'b')
  assert.equal(look(st, NOW, row('b')).hidden, false)
})

test('two windows: different items never collide, each sees the other after a load', async () => {
  const store = fakeAppStorage()
  const w1 = createState(store)
  const w2 = createState(store)
  await w1.load()
  await w2.load()
  await Promise.all([w1.snooze(row('a'), null, NOW), w2.snooze(row('b'), null, NOW)])
  await w1.load()
  await w2.load()
  for (const w of [w1, w2]) {
    assert.equal(look(w, NOW, row('a')).hidden, true)
    assert.equal(look(w, NOW, row('b')).hidden, true)
  }
})

test('a key that needs hashing round-trips through load', async () => {
  const store = fakeAppStorage()
  const r = row('spaces/A/messages/B', 'r1', 'bronos.chat')
  await createState(store).snooze(r, null, NOW)
  const fresh = createState(store)
  await fresh.load()
  assert.equal(look(fresh, NOW, r).hidden, true)
})

test('junk in the store is ignored; entries unseen for 14 days are pruned; touch bumps once a day', async () => {
  const store = fakeAppStorage()
  await store.set('st:junk', { nope: 1 })
  await store.set('other', 1)
  const st = createState(store)
  await st.snooze(row('old'), null, NOW - KEEP_MS - HOUR)
  await st.snooze(row('kept'), null, NOW - KEEP_MS - HOUR)
  await st.load()
  assert.equal(st.entries().size, 2)
  await st.touch([{ pluginId: 'bronos.mail', id: 'kept' }], NOW)
  await st.prune(NOW)
  assert.deepEqual([...st.entries().values()].map((e) => e.id), ['kept'])
  assert.equal(store.map.has('other'), true)
})

test('woken snoozes are announced once', async () => {
  const st = createState(fakeAppStorage())
  await st.snooze(row('a'), NOW + HOUR, NOW)
  assert.equal(st.woken(NOW).length, 0)
  const [e] = st.woken(NOW + HOUR)
  assert.equal(e.id, 'a')
  await st.markNotified(e)
  assert.equal(st.woken(NOW + 2 * HOUR).length, 0)
})

test('snooze times: 1 h, afternoon (today or tomorrow), tomorrow morning across the DST change', () => {
  assert.equal(untilOf('1h', NOW), NOW + HOUR)
  assert.equal(untilOf('afternoon', Date.parse('2026-11-03T10:00:00+01:00')), Date.parse('2026-11-03T14:00:00+01:00'))
  assert.equal(untilOf('afternoon', NOW), Date.parse('2026-11-03T14:00:00+01:00'))
  assert.equal(untilOf('afternoon', Date.parse('2026-11-03T15:00:00+01:00')), Date.parse('2026-11-04T14:00:00+01:00'))
  assert.equal(untilOf('tomorrow', NOW), Date.parse('2026-11-04T09:00:00+01:00'))
  // Sat 24 Oct 2026 22:00 CEST: tomorrow 9:00 is Sun 25 Oct 09:00 CET (a 25-hour day in between).
  assert.equal(untilOf('tomorrow', Date.parse('2026-10-24T22:00:00+02:00')), Date.parse('2026-10-25T09:00:00+01:00'))
  assert.equal(untilOf('tomorrow', NOW, { afternoon: '15:00', morning: '08:00' }), Date.parse('2026-11-04T08:00:00+01:00'))
  assert.equal(untilOf('changes', NOW), null)
  assert.throws(() => untilOf('never', NOW), /unknown snooze/)
})

test('0.7.0: an older Inbox\'s Done entry is treated as absent, never deleted (a delete could erase another window\'s snooze); a snooze overwrites it', async () => {
  const store = fakeAppStorage()
  // As 0.6.x (and 0.1.0) wrote them: a Done and a snooze under the same key form.
  await store.set('st:bronos.mail:old', { pluginId: 'bronos.mail', id: 'old', title: 'Old', badge: 'MAIL', kind: 'done', rev: 'r1', at: NOW, seen: NOW })
  await store.set('st:bronos.mail:zz', { pluginId: 'bronos.mail', id: 'zz', title: 'Z', badge: 'MAIL', kind: 'snooze', rev: 'r1', at: NOW, until: null, seen: NOW })
  let deletes = 0
  const del = store.delete.bind(store)
  store.delete = async (k) => {
    deletes++
    return del(k)
  }
  const st = createState(store)
  await st.load()
  // The item marked Done comes back (unread, if its source says so: the host decides that by `read`).
  assert.deepEqual(st.status(v2('old', 'r1'), NOW), { hidden: false, back: false })
  assert.equal(st.entries().has(rankKey('bronos.mail', 'old')), false)
  assert.equal(deletes, 0, 'load deletes nothing')
  assert.equal(st.status(v2('zz', 'r1'), NOW).hidden, true)
  await st.snooze(row('old'), null, NOW)
  assert.equal(store.map.get('st:bronos.mail:old').kind, 'snooze')
  assert.equal(st.status(v2('old', 'r1'), NOW).hidden, true)
  assert.equal(typeof st.done, 'undefined', 'no Done in the state any more')
})

test('a gone item keeps its snooze entry until pruned; it stays snoozed on return with the same rev', async () => {
  const st = createState(fakeAppStorage())
  await st.snooze(row('a'), null, NOW)
  await st.prune(NOW + 13 * 24 * HOUR)
  assert.equal(st.status(v2('a'), NOW).hidden, true)
  await st.prune(NOW + 15 * 24 * HOUR)
  assert.equal(st.status(v2('a'), NOW).hidden, false)
})

test('a load keeps this window\'s writes and deletes made while it ran', async () => {
  const store = fakeAppStorage()
  const st = createState(store)
  await st.snooze(row('old'), null, NOW)
  // Hold the load between its key list and its gets, then act: a snooze, and a restore of a key the
  // load already listed.
  let release
  const gate = new Promise((r) => (release = r))
  const realKeys = store.keys
  store.keys = async () => {
    const ks = await realKeys()
    await gate
    return ks
  }
  const loading = st.load()
  await new Promise((r) => setImmediate(r))
  await st.snooze(row('new'), null, NOW)
  await st.restore('bronos.mail', 'old')
  store.keys = realKeys
  release()
  await loading
  assert.equal(look(st, NOW, row('new')).hidden, true, 'the snooze made during the load is kept')
  assert.equal(look(st, NOW, row('old')).hidden, false, 'the restore made during the load is kept')
  // The next load reads the store alone again.
  await st.load()
  assert.equal(look(st, NOW, row('new')).hidden, true)
  assert.equal(st.entries().has(rankKey('bronos.mail', 'old')), false)
})
