'use strict'
// lib/fresh.js on its own: which rows are news for the `inbox` service's `new` event (seeding, known
// keys, staleness, read and hidden rows, a new rev, the wait for a line or a Jev answer, the re-check).
const test = require('node:test')
const assert = require('node:assert/strict')
const { createFresh, STALE_MS, WAIT_MS } = require('../dist/lib/fresh')

const NOW = Date.parse('2026-11-03T12:42:00Z')
const MIN = 60000
const MAIL = { label: 'Mail', kind: 'mail' }

function fakeTimers() {
  const list = new Map()
  let n = 0
  return {
    set(fn, ms) {
      list.set(++n, { fn, ms })
      return n
    },
    clear(id) {
      list.delete(id)
    },
    fireAll() {
      for (const [id, t] of [...list]) {
        list.delete(id)
        t.fn()
      }
    },
    size: () => list.size,
    delays: () => [...list.values()].map((t) => t.ms),
  }
}

const item = (id, o = {}) => ({ source: 'bronos.mail', id, rev: o.rev || `${id}-r1`, title: o.title || `Item ${id}`, time: o.time ?? NOW - MIN, read: o.read ?? false, mentionsMe: false, ...(o.from ? { from: o.from } : {}), ...(o.line ? { line: o.line } : {}) })
const row = (it, o = {}) => ({ item: it, group: o.group || 'mail', groupName: o.groupName || 'Mail', jevPending: o.jevPending || false })

function setup(o = {}) {
  const timers = fakeTimers()
  let due = 0
  const fresh = createFresh({ timers, onDue: () => due++ })
  const step = (t, rows, extra = {}) =>
    fresh.observe(t, { sources: extra.sources || [{ pluginId: 'bronos.mail', pending: false, loaded: true }], rows, hidden: extra.hidden || [], descOf: () => MAIL, annotated: extra.annotated ?? o.annotated ?? false })
  return { fresh, timers, step, due: () => due }
}

test('the first build seeds silently; an item after it is news once, with the contract shape', () => {
  const { step } = setup()
  const old = Array.from({ length: 50 }, (_, i) => row(item(`m${i}`)))
  assert.deepEqual(step(NOW, old), [])
  assert.deepEqual(step(NOW + MIN, old), [])
  const fresh1 = item('new1', { time: NOW + MIN, from: { name: 'Ann Example', address: 'ann@example.com' }, title: 'The contract' })
  const out = step(NOW + MIN, [...old, row(fresh1)])
  assert.deepEqual(out, [{ key: 'bronos.mail:new1:new1-r1', source: 'bronos.mail', sourceLabel: 'Mail', kind: 'mail', group: 'mail', groupName: 'Mail', title: 'The contract', from: 'Ann Example', line: null, time: NOW + MIN, mentionsMe: false }])
  assert.deepEqual(step(NOW + 2 * MIN, [...old, row(fresh1)]), [], 'one emit per key')
})

test('a source is seeded until its first snapshot settles, also when it joins later or joins again', () => {
  const { step } = setup()
  const mail = { pluginId: 'bronos.mail', pending: false, loaded: true }
  assert.deepEqual(step(NOW, [], { sources: [mail] }), [])
  const chatItem = (id) => ({ ...item(id), source: 'bronos.chat' })
  // Joining: its snapshot pending (buffered items may already show), then settled with more.
  assert.deepEqual(step(NOW, [row(chatItem('c1'))], { sources: [mail, { pluginId: 'bronos.chat', pending: true, loaded: false }] }), [])
  assert.deepEqual(step(NOW, [row(chatItem('c1')), row(chatItem('c2'))], { sources: [mail, { pluginId: 'bronos.chat', pending: false, loaded: true }] }), [], 'what the first settled snapshot brought is the seed')
  assert.equal(step(NOW, [row(chatItem('c1')), row(chatItem('c2')), row(chatItem('c3'))], { sources: [mail, { pluginId: 'bronos.chat', pending: false, loaded: true }] }).length, 1)
  // It leaves and comes back (reloaded, updated): seeded again.
  step(NOW, [], { sources: [mail] })
  assert.deepEqual(step(NOW, [row(chatItem('c9'))], { sources: [mail, { pluginId: 'bronos.chat', pending: false, loaded: true }] }), [])
  // A later snapshot pending again (refresh, overflow) does not re-seed: news still counts.
  assert.equal(step(NOW, [row(chatItem('c9')), row(chatItem('c10'))], { sources: [mail, { pluginId: 'bronos.chat', pending: true, loaded: true }] }).length, 1)
})

test('re-adding known items says nothing; a key left more than 15 minutes ago is forgotten', () => {
  const { step, fresh } = setup()
  const a = row(item('a'))
  step(NOW, [a])
  assert.deepEqual(step(NOW + MIN, []), [], 'gone')
  assert.deepEqual(step(NOW + 2 * MIN, [a]), [], 'back at the same rev: known')
  step(NOW + 3 * MIN, [])
  step(NOW + 3 * MIN + STALE_MS + 1, [])
  assert.equal(fresh.size().known, 0, 'memory is bounded by the stale window')
  assert.deepEqual(step(NOW + 3 * MIN + STALE_MS + 2, [a]), [], 'and it could only come back as old news')
})

test('never news: older than 15 minutes, read, hidden; a hidden one shown again is not news; a new rev is', () => {
  const { step } = setup()
  step(NOW, [])
  assert.deepEqual(step(NOW, [row(item('old', { time: NOW - STALE_MS - 1 }))]), [])
  assert.deepEqual(step(NOW, [row(item('r', { read: true }))]), [])
  assert.deepEqual(step(NOW, [], { hidden: [item('h')] }), [], 'done or snoozed')
  assert.deepEqual(step(NOW + MIN, [row(item('h'))]), [], 'woken or undone at the same rev')
  const reply = step(NOW + MIN, [row(item('h', { rev: 'h-r2', time: NOW + MIN }))])
  assert.deepEqual(reply.map((e) => e.key), ['bronos.mail:h:h-r2'])
  assert.deepEqual(step(NOW + MIN, [], { hidden: [item('h', { rev: 'h-r3', time: NOW + MIN })] }), [], 'a reply that stays hidden')
  assert.deepEqual(step(NOW + 2 * MIN, [row(item('h', { rev: 'h-r3', time: NOW + MIN }))]), [], 'brought back later: seen while hidden')
})

test('with an annotator: waits for the line of that rev, at most 20 s, then emits with line null', () => {
  const { step, timers, due, fresh } = setup({ annotated: true })
  step(NOW, [])
  assert.deepEqual(step(NOW, [row(item('a')), row(item('b'))]), [])
  assert.equal(fresh.size().held, 2)
  const out = step(NOW + 5000, [row(item('a', { line: 'Ann wants the contract signed' })), row(item('b'))])
  assert.deepEqual(out.map((e) => [e.key, e.line]), [['bronos.mail:a:a-r1', 'Ann wants the contract signed']])
  assert.equal(timers.size(), 1, 'the emitted one dropped its timer')
  timers.fireAll()
  assert.equal(due(), 1, 'the wait running out asks for a build')
  const late = step(NOW + WAIT_MS, [row(item('a', { line: 'x' })), row(item('b'))])
  assert.deepEqual(late.map((e) => [e.key, e.line]), [['bronos.mail:b:b-r1', null]])
  assert.deepEqual(step(NOW + WAIT_MS + 1000, [row(item('a', { line: 'x' })), row(item('b', { line: 'late' }))]), [], 'one emit per key')
})

test('without an annotator nothing waits for a line', () => {
  const { step, timers } = setup()
  step(NOW, [])
  assert.equal(step(NOW, [row(item('a'))]).length, 1)
  assert.equal(timers.size(), 0)
})

test('a placement pending on Jev waits; the group is the one at emit time', () => {
  const { step } = setup()
  step(NOW, [])
  assert.deepEqual(step(NOW, [row(item('a'), { group: 'rest', groupName: 'Rest', jevPending: true })]), [])
  const out = step(NOW + 3000, [row(item('a'), { group: 'now', groupName: 'Now' })])
  assert.deepEqual(out.map((e) => [e.group, e.groupName]), [['now', 'Now']])
  assert.deepEqual(step(NOW, [row(item('b'), { group: 'rest', groupName: 'Rest', jevPending: true })]), [])
  assert.deepEqual(step(NOW + WAIT_MS, [row(item('b'), { group: 'rest', groupName: 'Rest', jevPending: true })]).map((e) => e.group), ['rest'], 'no answer in 20 s: where it is')
})

test('re-checked at emit time: read, gone, hidden or a newer rev meanwhile drop it', () => {
  const { step, fresh, timers } = setup({ annotated: true })
  step(NOW, [])
  step(NOW, [row(item('read')), row(item('gone')), row(item('hid')), row(item('rev'))])
  assert.equal(fresh.size().held, 4)
  const out = step(NOW + WAIT_MS, [row(item('read', { read: true })), row(item('rev', { rev: 'rev-r2', time: NOW + 1000 }))], { hidden: [item('hid')] })
  assert.deepEqual(out, [])
  assert.equal(fresh.size().held, 1, 'only the newer rev waits, as its own key')
  fresh.dispose()
  assert.equal(timers.size(), 0, 'dispose clears every timer')
  assert.deepEqual(step(NOW + 2 * WAIT_MS, [row(item('z'))]), [])
})

test('a source whose first snapshot failed or timed out settles nothing: its first good snapshot is the seed', () => {
  const { step } = setup()
  const failed = { pluginId: 'bronos.mail', pending: false, loaded: false }
  // The failed first read: nothing listed, nothing settled.
  assert.deepEqual(step(NOW, [], { sources: [failed] }), [])
  // Items before any good snapshot (an `item` event meanwhile) are seeded too.
  assert.deepEqual(step(NOW + 1000, [row(item('e1'))], { sources: [failed] }), [])
  // The next snapshot answers with recent unread mail: the seed, not news.
  const ok = { pluginId: 'bronos.mail', pending: false, loaded: true }
  const recent = Array.from({ length: 5 }, (_, i) => row(item(`m${i}`)))
  assert.deepEqual(step(NOW + 60000, [row(item('e1')), ...recent], { sources: [ok] }), [])
  // After that, news as usual.
  assert.equal(step(NOW + 61000, [row(item('e1')), ...recent, row(item('n1', { time: NOW + 61000 }))], { sources: [ok] }).length, 1)
})

test('a wait timer that fires early is set again for what is left; the row is said when its wait is over', () => {
  const { step, timers, due } = setup({ annotated: true })
  step(NOW, [])
  assert.deepEqual(step(NOW, [row(item('a'))]), [])
  assert.deepEqual(timers.delays(), [WAIT_MS])
  timers.fireAll()
  assert.equal(due(), 1)
  // The build the timer asked for runs 2 s early by the clock it is given: the row still waits, re-armed.
  assert.deepEqual(step(NOW + WAIT_MS - 2000, [row(item('a'))]), [])
  assert.deepEqual(timers.delays(), [2000])
  // A build with no timer fired yet does not stack a second one.
  step(NOW + WAIT_MS - 1500, [row(item('a'))])
  assert.equal(timers.size(), 1)
  timers.fireAll()
  assert.equal(due(), 2)
  const out = step(NOW + WAIT_MS, [row(item('a'))])
  assert.deepEqual(out.map((e) => [e.key, e.line]), [['bronos.mail:a:a-r1', null]])
  assert.equal(timers.size(), 0)
  // Very early (the floor): never a 0 ms loop.
  step(NOW + WAIT_MS, [row(item('a')), row(item('b'))])
  timers.fireAll()
  step(NOW + 2 * WAIT_MS - 10, [row(item('a')), row(item('b'))])
  assert.ok(timers.delays()[0] >= 250, String(timers.delays()))
})

test('placing: a row waits for a judged placement (not a line), its line is the one the host gives; unjudged after the wait goes out', { timeout: 10000 }, () => {
  const timers = fakeTimers()
  const fresh = createFresh({ timers })
  const step = (t, rows) => fresh.observe(t, { sources: [{ pluginId: 'bronos.mail', pending: false, loaded: true }], rows, hidden: [], descOf: () => MAIL, annotated: true, placing: true })
  assert.deepEqual(step(NOW, []), [])
  const a = item('a', { time: NOW })
  const b = item('b', { time: NOW, line: 'an annotator line' })
  // Unjudged, even with an annotator's line: waits.
  assert.deepEqual(step(NOW + 1000, [{ ...row(a), unjudged: true, line: null }, { ...row(b), unjudged: true, line: 'an annotator line' }]), [])
  // Judged: out at once, with the summary as its line, though no annotator line came.
  const out = step(NOW + 2000, [{ ...row(a, { group: 'act', groupName: 'To act on' }), unjudged: false, line: 'the summary' }, { ...row(b), unjudged: true, line: 'an annotator line' }])
  assert.deepEqual(out.map((e) => [e.key, e.group, e.line]), [['bronos.mail:a:a-r1', 'act', 'the summary']])
  const late = step(NOW + 1000 + WAIT_MS, [{ ...row(b, { group: '_unjudged', groupName: 'Not judged yet' }), unjudged: true, line: 'an annotator line' }])
  assert.deepEqual(late.map((e) => [e.key, e.group, e.line]), [['bronos.mail:b:b-r1', '_unjudged', 'an annotator line']])
  fresh.dispose()
})
