'use strict'
// The placement contract's checks (lib/feed.js) and store (lib/placement.js): docs/design-v2.md "The placement
// contract". Host behaviour (groups, order, guests) is in test/placement-host.test.js and test/hardening.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const F = require('../dist/lib/feed')
const { createPlacement, MEMORY_PAGE } = require('../dist/lib/placement')
const { keyOf } = require('../dist/lib/util')
const { fakeCtx, fakePlacement, flush } = require('./fakes')

const T = { timeout: 10000 }
async function settle() {
  for (let i = 0; i < 20; i++) await flush()
}
const RLO = '\u{202e}'
const ZW = '\u{200b}'

const P = (id, o = {}) => ({ source: 'bronos.mail', id, rev: o.rev || `${id}-r1`, state: o.state || 'judged', ...(o.state === 'pending' ? {} : { group: o.group || 'act' }), ...o.extra })
const GROUPS = [{ id: 'act', name: 'To act on', badge: true }, { id: 'fyi', name: 'FYI' }]

test('placementOf: required fields, caps, invisible characters stripped, unknown fields dropped', T, () => {
  assert.equal(F.placementOf({ source: 'a', id: '1', rev: 'r' }).placement, null, 'no state')
  assert.equal(F.placementOf({ source: 'a', id: '1', rev: 'r', state: 'done' }).placement, null, 'unknown state')
  assert.equal(F.placementOf({ source: 'a', id: '', rev: 'r', state: 'judged' }).refused, 1)
  const long = 'x'.repeat(500)
  const { placement: p } = F.placementOf({
    source: 'a', id: '1', rev: 'r', state: 'judged', group: 'act', score: 42,
    summary: `Ann${RLO} asks${ZW}\nabout ${long}`, why: long, due: long,
    notes: ['would mark read', 'would mark read', `n${RLO}2`, long, 'fourth'],
    rowActions: [{ id: 'wrong', label: 'Wrong?' }, { id: 'run', label: 'Run' }, { id: 'undo', label: 'Undo' }, { id: 'wrong', label: 'again' }],
    wrongChoices: Array.from({ length: 9 }, (_, i) => ({ id: `not:a${i}`, label: `A ${i}` })).concat([{ id: 'Bad', label: 'x' }]),
    by: 'someone', html: '<b>',
  })
  assert.equal(p.summary.startsWith('Ann asks about x'), true)
  assert.equal(p.summary.length, 200)
  assert.equal(p.why.length, 160)
  assert.equal(p.due.length, 80)
  assert.deepEqual(p.notes.slice(0, 2), ['would mark read', 'n2'])
  assert.equal(p.notes.length, 3)
  assert.equal(p.notes[2].length, 40)
  assert.deepEqual(p.rowActions, [{ id: 'wrong', label: 'Wrong?' }, { id: 'undo', label: 'Undo' }])
  assert.equal(p.wrongChoices.length, 6)
  assert.equal('by' in p || 'html' in p, false)
  for (const [score, kept] of [[0, true], [100, true], [101, false], [-1, false], [4.5, false], ['9', false]]) {
    assert.equal('score' in F.placementOf({ source: 'a', id: '1', rev: 'r', state: 'judged', score }).placement, kept, String(score))
  }
  assert.equal('group' in F.placementOf({ source: 'a', id: '1', rev: 'r', state: 'judged', group: '_unjudged' }).placement, false, 'the reserved id is never a provider group')
})

test('placementGroupsOf: ids, names, at most one special, badge and today', T, () => {
  const g = F.placementGroupsOf([
    { id: 'act', name: 'Act', special: true, badge: true, today: 3 },
    { id: 'act', name: 'again' },
    { id: '_unjudged', name: 'mine' },
    { id: 'Upper', name: 'x' },
    { id: 'fyi', name: '' },
    { id: 'later', name: `La${RLO}ter`, special: true, badge: 'yes', today: -1 },
    { id: 'rest', name: 'Rest', today: 2.5 },
  ])
  assert.deepEqual(g.groups, [{ id: 'act', name: 'Act', special: true, badge: true, today: 3 }, { id: 'later', name: 'Later' }, { id: 'rest', name: 'Rest' }])
  assert.equal(g.refused, 4)
  const many = F.placementGroupsOf(Array.from({ length: 25 }, (_, i) => ({ id: `g${i}`, name: `G${i}` })))
  assert.equal(many.groups.length, 20)
  assert.equal(many.overCap, 5)
})

test('placementSyncOf: malformed is null (the held set stays), no groups is a real answer, duplicates and the cap', T, () => {
  for (const bad of [null, [], { groups: [] }, { placements: [] }, { groups: 'x', placements: [] }]) assert.equal(F.placementSyncOf(bad).sync, null)
  assert.deepEqual(F.placementSyncOf({ groups: [], placements: [] }).sync, { groups: [], placements: [], status: { text: '' } })
  const s = F.placementSyncOf({ groups: GROUPS, placements: [P('1'), P('1', { group: 'fyi' }), { junk: 1 }], status: { text: `on${ZW} · 2 would-do` } })
  assert.deepEqual(s.sync.placements.map((p) => p.group), ['act'])
  assert.equal(s.refused, 2)
  assert.equal(s.sync.status.text, 'on · 2 would-do')
  const big = F.placementSyncOf({ groups: GROUPS, placements: Array.from({ length: 5003 }, (_, i) => P(String(i))) })
  assert.equal(big.sync.placements.length, 5000)
  assert.equal(big.overCap, 3)
})

/** A store over a fake ctx with `services.provider`; `pl` picked as bronos.secretary unless `pick` is false. */
function setup(pl = fakePlacement({ groups: GROUPS, placements: [P('m1')], status: { text: 'on' } }), o = {}) {
  const ctx = fakeCtx({ provider: true })
  if (pl) ctx.addPlacement('bronos.secretary', pl, o.pick !== false)
  const seen = { changes: 0, loaded: [] }
  const store = createPlacement(ctx.services, {
    log: ctx.log,
    callMs: 200,
    isLive: o.isLive,
    timers: o.timers,
    onChange: () => seen.changes++,
    onLoaded: (id) => seen.loaded.push(id),
  })
  store.start()
  return { ctx, pl, store, seen }
}

test('no provider picked: poll is null, nothing asked, not active', T, async () => {
  const { pl, store } = setup(undefined, { pick: false })
  assert.equal(store.poll(), null)
  await settle()
  assert.equal(pl.calls.length, 0)
  assert.equal(store.active(), false)
  store.dispose()
})

test('a picked provider: snapshot and describe asked once, active with groups, onLoaded once', T, async () => {
  const { pl, store, seen } = setup()
  assert.equal(store.poll(), 'bronos.secretary')
  assert.equal(store.active(), false, 'not before its snapshot answered')
  await settle()
  assert.equal(store.active(), true)
  assert.deepEqual(store.groups().map((g) => g.id), ['act', 'fyi'])
  assert.equal(store.at(keyOf('bronos.mail', 'm1')).group, 'act')
  assert.equal(store.status(), 'on')
  assert.equal(store.label(), 'Secretary')
  store.poll()
  store.poll()
  await settle()
  assert.equal(pl.count('snapshot'), 1)
  assert.equal(pl.count('describe'), 1)
  assert.deepEqual(seen.loaded, ['bronos.secretary'])
  store.dispose()
})

test('events: placement replaces, cleared removes, status, a malformed sync keeps the set, a sync with no groups turns it off', T, async () => {
  const { ctx, store } = setup()
  store.poll()
  await settle()
  ctx.emitPlacement('bronos.secretary', 'placement', P('m2', { group: 'fyi', extra: { summary: 'two' } }))
  ctx.emitPlacement('bronos.secretary', 'placement', P('m1', { group: 'fyi' }))
  ctx.emitPlacement('bronos.secretary', 'status', { text: 'model down' })
  await settle()
  assert.equal(store.at(keyOf('bronos.mail', 'm1')).group, 'fyi')
  assert.equal(store.at(keyOf('bronos.mail', 'm2')).summary, 'two')
  assert.equal(store.status(), 'model down')
  ctx.emitPlacement('bronos.secretary', 'cleared', { keys: [{ source: 'bronos.mail', id: 'm2' }] })
  ctx.emitPlacement('bronos.secretary', 'sync', { groups: 'broken' })
  await settle()
  assert.equal(store.at(keyOf('bronos.mail', 'm2')), undefined)
  assert.equal(store.at(keyOf('bronos.mail', 'm1')).group, 'fyi', 'a malformed sync keeps what was held')
  assert.equal(store.active(), true)
  ctx.emitPlacement('bronos.secretary', 'sync', { groups: [], placements: [], status: { text: 'paused' } })
  await settle()
  assert.equal(store.active(), false)
  assert.equal(store.at(keyOf('bronos.mail', 'm1')), undefined)
  store.dispose()
})

test('events while the snapshot is pending are buffered and applied after it; a sync replaces what was buffered', T, async () => {
  const { ctx, pl, store } = setup()
  const release = pl.hold()
  store.poll()
  await settle()
  ctx.emitPlacement('bronos.secretary', 'placement', P('m1', { group: 'fyi' }))
  await settle()
  assert.equal(store.at(keyOf('bronos.mail', 'm1')), undefined, 'nothing applied before the snapshot')
  release()
  await settle()
  assert.equal(store.at(keyOf('bronos.mail', 'm1')).group, 'fyi', 'the event is newer than the snapshot')
  // A second snapshot (refresh) with a sync buffered after an event: the sync wins.
  const release2 = pl.hold()
  void store.snapshot()
  await settle()
  ctx.emitPlacement('bronos.secretary', 'placement', P('m9'))
  ctx.emitPlacement('bronos.secretary', 'sync', { groups: GROUPS, placements: [P('m3')] })
  await settle()
  release2()
  await settle()
  assert.equal(store.at(keyOf('bronos.mail', 'm9')), undefined)
  assert.equal(store.at(keyOf('bronos.mail', 'm3')).group, 'act')
  store.dispose()
})

test('a pick change found by polling drops everything and asks the new provider; the old one\'s late answer is dropped', T, async () => {
  const { ctx, pl, store, seen } = setup()
  store.poll()
  await settle()
  const other = fakePlacement({ groups: [{ id: 'mine', name: 'Mine' }], placements: [P('m1', { group: 'mine' })] }, { label: 'Other' })
  const releaseOld = pl.hold()
  void store.snapshot()
  ctx.addPlacement('bronos.other', other)
  assert.equal(store.poll(), 'bronos.other')
  assert.equal(store.active(), false, 'nothing of the old provider is used')
  await settle()
  releaseOld()
  await settle()
  assert.deepEqual(store.groups().map((g) => g.id), ['mine'])
  assert.equal(store.at(keyOf('bronos.mail', 'm1')).group, 'mine')
  assert.equal(store.label(), 'Other')
  assert.deepEqual(seen.loaded, ['bronos.secretary', 'bronos.other'])
  ctx.removePlacement('bronos.other')
  assert.equal(store.poll(), null)
  assert.equal(store.active(), false)
  store.dispose()
})

test('provider() throwing reads as none (placement off), logged once a minute', T, async () => {
  const { ctx, store } = setup()
  store.poll()
  await settle()
  ctx.providerThrows = true
  assert.equal(store.poll(), null)
  assert.equal(store.poll(), null)
  assert.equal(store.active(), false)
  assert.equal(ctx.logs.filter((l) => /could not read the provider/.test(l[1])).length, 1)
  store.dispose()
})

test('a failed snapshot is asked again by tick(), not in a loop', T, async () => {
  const pl = fakePlacement({ groups: GROUPS, placements: [] })
  pl.throwOn = 'snapshot'
  const { store } = setup(pl)
  store.poll()
  await settle()
  assert.equal(store.active(), false)
  assert.equal(pl.count('snapshot'), 1)
  await settle()
  assert.equal(pl.count('snapshot'), 1, 'no retry by itself')
  pl.throwOn = null
  store.tick()
  await settle()
  assert.equal(store.active(), true)
  store.tick()
  await settle()
  assert.equal(pl.count('snapshot'), 2)
  store.dispose()
})

test('memory: paged by 1000, full on the first page only; a failure resolves false and warns once', T, async () => {
  const { pl, store, ctx } = setup()
  store.poll()
  await settle()
  const entries = Array.from({ length: 2 * MEMORY_PAGE + 5 }, (_, i) => ({ source: 'bronos.mail', id: String(i), rev: 'r', kind: 'done', at: 1 }))
  assert.equal(await store.memory(entries, true), true)
  const calls = pl.calls.filter((c) => c[0] === 'memory').map((c) => [c[1].entries.length, c[1].full])
  assert.deepEqual(calls, [[1000, true], [1000, false], [5, false]])
  pl.throwOn = 'memory'
  assert.equal(await store.memory(entries.slice(0, 1), false), false)
  assert.equal(await store.memory(entries.slice(0, 1), false), false)
  assert.equal(ctx.logs.filter((l) => /memory failed/.test(l[1])).length, 1)
  store.dispose()
})

test('rowAction: the provider\'s reply checked, a failure in Inbox\'s words', T, async () => {
  const { pl, store } = setup()
  store.poll()
  await settle()
  const ref = { source: 'bronos.mail', id: 'm1', rev: 'm1-r1' }
  assert.deepEqual(await store.rowAction(ref, 'undo'), { ok: true })
  pl.reply = { ok: false, message: `no\nway ${'y'.repeat(400)}` }
  const r = await store.rowAction(ref, 'undo')
  assert.equal(r.ok, false)
  assert.equal(r.message.length, 300)
  pl.reply = 'junk'
  assert.equal((await store.rowAction(ref, 'undo')).ok, false)
  pl.throwOn = 'rowAction'
  assert.deepEqual(await store.rowAction(ref, 'undo'), { ok: false, message: 'the placement provider failed' })
  assert.deepEqual(pl.calls.find((c) => c[0] === 'rowAction').slice(1, 3), [ref, 'undo'])
  store.dispose()
})

test('the cap: past 5,000 the oldest Inbox does not hold go first', T, async () => {
  const live = new Set([keyOf('bronos.mail', '0')])
  const { ctx, store } = setup(fakePlacement({ groups: GROUPS, placements: Array.from({ length: 5000 }, (_, i) => P(String(i))) }), { isLive: (k) => live.has(k) })
  store.poll()
  await settle()
  ctx.emitPlacement('bronos.secretary', 'placement', P('new'))
  await settle()
  assert.ok(store.at(keyOf('bronos.mail', '0')), 'the live one stays')
  assert.equal(store.at(keyOf('bronos.mail', '1')), undefined, 'the oldest not live went')
  assert.ok(store.at(keyOf('bronos.mail', 'new')))
  assert.equal(store.info().overCap, 1)
  store.dispose()
})

test('dispose unsubscribes every listener', T, async () => {
  const { ctx, store } = setup()
  store.poll()
  await settle()
  assert.equal(ctx.placementListenerCount(), 4)
  store.dispose()
  assert.equal(ctx.placementListenerCount(), 0)
})
