'use strict'
// The placement contract's checks (lib/feed.js) and store (lib/placement.js): docs/design-v2.md "The placement
// contract". Host behaviour (groups, order, guests) is in test/placement-host.test.js and test/hardening.test.js.
const test = require('node:test')
const assert = require('node:assert/strict')
const F = require('../dist/lib/feed')
const { createPlacement, MEMORY_PAGE } = require('../dist/lib/placement')
const { keyOf } = require('../dist/lib/util')
const { fakeCtx, fakePlacement, fakeAnnotator, item2, NOW, HOUR } = require('./fakes')
const { settle, P, GROUPS, active, stateOf, rowsBy, rowIn } = require('./placement-fixtures')

const T = { timeout: 10000 }
const RLO = '\u{202e}'
const ZW = '\u{200b}'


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

const MIN = 60000

test('active: Not judged yet first, the provider\'s groups, Rest; rows by score then time; an unjudged row ordered by Inbox\'s rules', T, async () => {
  const items = [
    item2('a1', { time: NOW - 10 * MIN }), item2('a2', { time: NOW - 5 * MIN }), item2('a3', { time: NOW - MIN }), item2('f1'),
    item2('old', { rev: 'old-r2' }), item2('nogroup'), item2('pend'),
    item2('u-urgent', { title: 'urgent thing', time: NOW - 3 * HOUR }), item2('u-none', { time: NOW - 2 * MIN }), item2('u-deleted', { title: 'old group', time: NOW - 4 * MIN }),
    item2('bulk', { labels: ['bulk'] }),
  ]
  const sync = {
    groups: [{ id: 'act', name: 'To act on', badge: true, today: 4 }, { id: 'fyi', name: 'FYI', special: true }],
    placements: [
      P('a1', { extra: { score: 80, summary: 'Ann asks for the report', why: 'asks you directly', due: 'Friday', notes: ['would mark read'], rowActions: [{ id: 'wrong', label: 'Wrong?' }], wrongChoices: [{ id: 'not:markRead', label: 'Mark read' }] } }),
      P('a2', { extra: { score: 20 } }),
      P('a3'),
      P('f1', { group: 'fyi', state: 'stale', extra: { rowActions: [{ id: 'undo', label: 'Undo' }] } }),
      P('old', { rev: 'old-r1' }),
      P('nogroup', { group: 'nope' }),
      P('pend', { state: 'pending' }),
    ],
    status: { text: 'on · 2 would-do' },
  }
  const { ctx, inbox } = await active({ items, sync })
  const s = stateOf(ctx, 'desktop')
  assert.deepEqual(s.groups.map((g) => g.id), ['_unjudged', 'act', 'fyi', 'rest'])
  // Not judged yet: the rule to Now first (an old placement rev, an unknown group and a pending one count as not
  // judged), then the rows no rule placed (Rest's position), each by time. A rule to Rest, and a rule to a group
  // since deleted, go to Rest. A provider group by score, unscored last.
  assert.deepEqual(rowsBy(s), {
    _unjudged: ['u-urgent', 'u-none', 'nogroup', 'old', 'pend'],
    act: ['a1', 'a2', 'a3'],
    fyi: ['f1'],
    rest: ['u-deleted', 'bulk'],
  })
  const g = Object.fromEntries(s.groups.map((x) => [x.id, x]))
  assert.equal(g._unjudged.name, 'Not judged yet')
  assert.equal(g._unjudged.notJudged, true)
  assert.equal(g._unjudged.collapsed, false)
  assert.equal(g.fyi.special, true)
  assert.equal(g.fyi.collapsed, true)
  assert.equal(g.act.today, 4)
  assert.equal('today' in g.fyi, false)
  const a1 = rowIn(s, 'a1')
  assert.equal(a1.summary, 'Ann asks for the report')
  assert.equal(a1.why, 'asks you directly')
  assert.equal(a1.due, 'Friday')
  assert.deepEqual(a1.notes, ['would mark read'])
  assert.deepEqual(a1.rowActions, [{ id: 'wrong', label: 'Wrong?' }])
  assert.deepEqual(a1.wrongChoices, [{ id: 'not:markRead', label: 'Mark read' }])
  assert.equal('reason' in a1, false, 'a placed row has no rule reason')
  const un = rowIn(s, 'u-urgent')
  assert.equal(un.notJudged, true)
  assert.match(un.reason, /^rule 1/)
  assert.equal('summary' in un || 'rowActions' in un, false)
  assert.deepEqual(s.placement, { label: 'Secretary', status: 'on · 2 would-do', groups: [{ id: 'act', name: 'To act on' }, { id: 'fyi', name: 'FYI' }] })
  // The badge: unread rows of Not judged yet and the provider's badge groups (act), one count.
  assert.equal(ctx.badges.at(-1), 5 + 3)
  assert.deepEqual(await ctx.provided.inbox.groups(), [{ id: '_unjudged', name: 'Not judged yet' }, { id: 'act', name: 'To act on' }, { id: 'fyi', name: 'FYI' }, { id: 'rest', name: 'Rest' }])
  inbox.dispose()
})

test('a score-only change re-sorts; a new rev unplaces the row until the provider places that rev', T, async () => {
  const items = [item2('a1', { time: NOW - 3 * MIN }), item2('a2', { time: NOW - 2 * MIN }), item2('a3', { time: NOW - MIN })]
  const { ctx, inbox } = await active({ items, sync: { groups: GROUPS, placements: [P('a1', { extra: { score: 50 } }), P('a2', { extra: { score: 40 } }), P('a3')] } })
  assert.deepEqual(rowsBy(stateOf(ctx, 'desktop')).act, ['a1', 'a2', 'a3'])
  ctx.emitPlacement('bronos.secretary', 'placement', P('a3', { extra: { score: 90 } }))
  await settle()
  assert.deepEqual(rowsBy(stateOf(ctx, 'desktop')).act, ['a3', 'a1', 'a2'])
  ctx.emitFeed('bronos.mail', 'item', item2('a1', { rev: 'a1-r2', time: NOW - 3 * MIN }))
  await settle()
  assert.deepEqual(rowsBy(stateOf(ctx, 'desktop')), { _unjudged: ['a1'], act: ['a3', 'a2'] })
  ctx.emitPlacement('bronos.secretary', 'placement', P('a1', { rev: 'a1-r2', state: 'stale', extra: { score: 50 } }))
  await settle()
  assert.deepEqual(rowsBy(stateOf(ctx, 'desktop')), { act: ['a3', 'a1', 'a2'] })
  inbox.dispose()
})

test('a pending placement\'s notes at the current rev show on the owner\'s Not judged yet row; never an old rev\'s, never a guest\'s', T, async () => {
  const items = [item2('p1'), item2('p2', { rev: 'p2-r2' }), item2('p3')]
  const sync = {
    groups: GROUPS,
    placements: [
      P('p1', { state: 'pending', extra: { notes: ['model answer unusable'] } }),
      // Its notes are about rev 1: the item is at rev 2 now.
      P('p2', { state: 'pending', extra: { notes: ['model answer unusable'] } }),
      P('p3', { state: 'pending' }),
    ],
  }
  const { ctx, inbox } = await active({ items, sync })
  const s = stateOf(ctx, 'desktop')
  assert.deepEqual(rowsBy(s), { _unjudged: ['p1', 'p2', 'p3'] })
  const p1 = rowIn(s, 'p1')
  assert.equal(p1.notJudged, true)
  assert.deepEqual(p1.notes, ['model answer unusable'])
  assert.equal('notes' in rowIn(s, 'p2'), false, 'an old rev\'s notes are not this version\'s')
  assert.equal('notes' in rowIn(s, 'p3'), false)
  assert.equal(JSON.stringify(ctx.postsTo('web:1')).includes('model answer unusable'), false, 'a guest never gets them')
  // Judged now: the placement's own fields, the pending notes gone.
  ctx.emitPlacement('bronos.secretary', 'placement', P('p1', { extra: { summary: 'judged at last' } }))
  await settle()
  const j = rowIn(stateOf(ctx, 'desktop'), 'p1')
  assert.equal(j.summary, 'judged at last')
  assert.equal('notes' in j, false)
  inbox.dispose()
})

test('a guest never gets an annotator\'s line, labels or list, the provider active or not; a label rule moves only the owner\'s row', T, async () => {
  const items = [item2('a1'), item2('u1')]
  const ann = (text, label) => ['a1', 'u1'].map((id) => ({ source: 'bronos.mail', id, rev: `${id}-r1`, line: `${text} ${id}`, labels: [label] }))
  // Not active (the provider's instructions do not parse: no groups), but its annotations are there: the owner sees
  // them as from any annotator, a guest sees none, and the label rule "bulk" moves the owner's row only.
  const own = fakeAnnotator({ label: 'Secretary notes' }, ann('OWN LINE', 'bulk'))
  const off = await active({ items, annotators: { 'bronos.secretary': own }, sync: { groups: [], placements: [], status: { text: 'no groups' } } })
  const o1 = stateOf(off.ctx, 'desktop')
  assert.equal(rowIn(o1, 'u1').line, 'OWN LINE u1')
  assert.deepEqual(rowsBy(o1), { rest: ['a1', 'u1'].sort() })
  assert.deepEqual(o1.annotators.map((a) => a.pluginId), ['bronos.secretary'])
  const g1 = stateOf(off.ctx, 'web:1')
  assert.match(rowIn(o1, 'u1').reason, /bulk/)
  assert.doesNotMatch(rowIn(g1, 'u1').reason || '', /bulk/, 'placed by the rules over the source item: the label rule does not apply')
  assert.deepEqual(g1.annotators, [])
  for (const s of ['OWN LINE', 'bulk', '"lineBy"']) assert.equal(JSON.stringify(off.ctx.postsTo('web:1')).includes(s), false, s)
  assert.ok(off.ctx.postOpts.every((x) => x !== null), 'never a broadcast')
  // A guest's search runs over the source's items: a word only the line has finds nothing there.
  await off.ctx.sendPanel({ type: 'search', query: 'OWN LINE' }, { view: 'desktop', access: 'owner' })
  await settle()
  assert.equal(stateOf(off.ctx, 'desktop').search.count, 2)
  assert.equal(stateOf(off.ctx, 'web:1').search.count, 0)
  off.inbox.dispose()
  // Active: another annotator's line still shows on the owner's row with no summary, never on a guest's.
  const fm = fakeAnnotator({ label: 'Summary' }, ann('fm', 'fm-label'))
  const on = await active({ items, annotators: { 'bronos.fm': fm }, sync: { groups: GROUPS, placements: [P('a1')] } })
  assert.equal(rowIn(stateOf(on.ctx, 'desktop'), 'u1').line, 'fm u1')
  const g2 = stateOf(on.ctx, 'web:1')
  assert.equal('line' in rowIn(g2, 'u1'), false)
  assert.deepEqual(rowIn(g2, 'u1').labels, [])
  assert.deepEqual(g2.annotators, [])
  for (const s of ['fm u1', 'fm a1', 'fm-label']) assert.equal(JSON.stringify(on.ctx.postsTo('web:1')).includes(s), false, s)
  on.inbox.dispose()
})

test('the provider\'s own annotations are not read; another annotator\'s line shows only on a row with no summary', T, async () => {
  const items = [item2('a1'), item2('a2'), item2('u1')]
  const own = fakeAnnotator({ label: 'Secretary notes' }, ['a1', 'a2', 'u1'].map((id) => ({ source: 'bronos.mail', id, rev: `${id}-r1`, line: 'OWN LINE', labels: ['urgent-own'] })))
  const fm = fakeAnnotator({ label: 'Summary' }, ['a1', 'a2', 'u1'].map((id) => ({ source: 'bronos.mail', id, rev: `${id}-r1`, line: `fm ${id}`, labels: ['fm-label'] })))
  const { ctx, inbox } = await active({ items, annotators: { 'bronos.secretary': own, 'bronos.fm': fm }, sync: { groups: GROUPS, placements: [P('a1', { extra: { summary: 'the summary' } }), P('a2')] } })
  const s = stateOf(ctx, 'desktop')
  assert.equal(rowIn(s, 'a1').summary, 'the summary')
  assert.equal('line' in rowIn(s, 'a1'), false)
  assert.equal(rowIn(s, 'a2').line, 'fm a2')
  assert.equal(rowIn(s, 'u1').line, 'fm u1')
  assert.deepEqual(rowIn(s, 'u1').labels, ['fm-label'])
  assert.deepEqual(s.annotators.map((a) => a.pluginId), ['bronos.fm'])
  for (const view of ['desktop', 'web:1']) assert.equal(JSON.stringify(ctx.postsTo(view)).includes('OWN LINE'), false, view)
  inbox.dispose()
})

test('the pick read by polling: the provider removed turns placement off (0.5.0\'s state again, still per view)', T, async () => {
  const { ctx, inbox } = await active({ items: [item2('a1')], sync: { groups: GROUPS, placements: [P('a1')] } })
  assert.ok(rowsBy(stateOf(ctx, 'desktop')).act)
  ctx.removePlacement('bronos.secretary')
  const n = ctx.posts.length
  await inbox.tick()
  await settle()
  const after = ctx.posts.slice(n).filter((m) => m.type === 'state')
  assert.ok(after.length >= 1)
  // With ctx.views never a broadcast, provider or not: the guest's state never carries an annotator's text.
  assert.ok(ctx.postOpts.slice(n).every((o) => o !== null && typeof o.view === 'string'), 'per view')
  assert.deepEqual(stateOf(ctx, 'desktop').groups.map((g) => g.id), ['now', 'mail', 'rest'])
  assert.deepEqual(stateOf(ctx, 'web:1').groups.map((g) => g.id), ['now', 'mail', 'rest'])
  inbox.dispose()
})

test('search in the owner\'s state covers the summary and why; a guest\'s does not', T, async () => {
  const { ctx, inbox } = await active({ items: [item2('a1'), item2('a2')], sync: { groups: GROUPS, placements: [P('a1', { extra: { summary: 'quarterly figures', why: 'budget owner' } })] } })
  await ctx.sendPanel({ type: 'search', query: 'budget' }, { view: 'desktop', access: 'owner' })
  await settle()
  assert.deepEqual(stateOf(ctx, 'desktop').search.groups.map((g) => [g.id, g.rows.map((r) => r.id)]), [['act', ['a1']]])
  assert.equal(stateOf(ctx, 'desktop').search.groups[0].rows[0].summary, 'quarterly figures')
  assert.deepEqual(stateOf(ctx, 'web:1').search.groups, [])
  inbox.dispose()
})

test('the inbox service while active: a stale placement (the old rev\'s verdict) is not judged: the row waits, never with the old summary', T, async () => {
  const { ctx, clock, timers, inbox } = await active({ items: [] })
  clock.t = NOW + MIN
  ctx.emitFeed('bronos.mail', 'item', item2('s1', { time: NOW + MIN - 1000 }))
  ctx.emitFeed('bronos.mail', 'item', item2('s2', { time: NOW + MIN - 1000 }))
  ctx.emitPlacement('bronos.secretary', 'placement', P('s1', { state: 'stale', extra: { summary: 'OLD summary of the last message' } }))
  ctx.emitPlacement('bronos.secretary', 'placement', P('s2', { state: 'stale', extra: { summary: 'OLD summary two' } }))
  await settle()
  assert.deepEqual(ctx.news(), [], 'a stale placement does not count as judged')
  ctx.emitPlacement('bronos.secretary', 'placement', P('s1', { extra: { summary: 'the new message, judged' } }))
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key.split(':')[1], e.line]), [['s1', 'the new message, judged']])
  // Still stale after 20 s: it goes out, but its line is not the previous message's summary.
  clock.t += 21000
  timers.fire()
  await settle()
  const s2 = ctx.news().find((e) => e.key.split(':')[1] === 's2')
  assert.ok(s2, 'it goes out after the wait')
  assert.notEqual(s2.line, 'OLD summary two')
  assert.deepEqual([s2.group, s2.groupName], ['_unjudged', 'Not judged yet'], 'not the old verdict\'s group')
  inbox.dispose()
})

test('the inbox service while active: a new row waits for a judged placement, its line is the summary; unjudged after 20 s goes out in Not judged yet', T, async () => {
  const { ctx, clock, timers, inbox } = await active({ items: [] })
  clock.t = NOW + MIN
  ctx.emitFeed('bronos.mail', 'item', item2('n1', { time: NOW + MIN - 1000 }))
  ctx.emitFeed('bronos.mail', 'item', item2('n2', { time: NOW + MIN - 1000 }))
  await settle()
  assert.deepEqual(ctx.news(), [], 'both wait for a judged placement')
  ctx.emitPlacement('bronos.secretary', 'placement', P('n1', { extra: { summary: 'Ann needs the deck' } }))
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key.split(':')[1], e.group, e.line]), [['n1', 'act', 'Ann needs the deck']])
  clock.t += 21000
  timers.fire()
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key.split(':')[1], e.group, e.groupName]), [['n1', 'act', 'To act on'], ['n2', '_unjudged', 'Not judged yet']])
  inbox.dispose()
})

test('Wrong? opened on a stale verdict: refused once the judged one lands at the same rev; the row says stale until then', T, async () => {
  const W = { rowActions: [{ id: 'wrong', label: 'Wrong?' }] }
  const { ctx, pl, inbox } = await active({ items: [item2('s1')], sync: { groups: GROUPS, placements: [P('s1', { state: 'stale', extra: W })] } })
  const OWNER = { view: 'desktop', access: 'owner' }
  assert.equal(rowIn(stateOf(ctx, 'desktop'), 's1').stale, true)
  assert.equal('stale' in rowIn(stateOf(ctx, 'web:1'), 's1'), false, 'never on a guest row')
  const key = rowIn(stateOf(ctx, 'desktop'), 's1').key
  await ctx.sendPanel({ type: 'wrong', key, rev: 's1-r1', stale: true, group: 'fyi' }, OWNER)
  await settle()
  const sent = () => pl.calls.filter((c) => c[0] === 'rowAction').length
  assert.equal(sent(), 1, 'still the stand-in: accepted')
  ctx.emitPlacement('bronos.secretary', 'placement', P('s1', { extra: W }))
  await settle()
  assert.equal('stale' in rowIn(stateOf(ctx, 'desktop'), 's1'), false)
  await ctx.sendPanel({ type: 'wrong', key, rev: 's1-r1', stale: true, group: 'fyi' }, OWNER)
  await settle()
  assert.equal(sent(), 1, 'the form judged the stand-in: refused')
  const notices = ctx.postsTo('desktop').filter((m) => m.type === 'notice').map((m) => m.text)
  assert.ok(notices.some((t) => /changed while the Wrong\? form was open/.test(t)), JSON.stringify(notices))
  await ctx.sendPanel({ type: 'wrong', key, rev: 's1-r1', stale: false, group: 'fyi' }, OWNER)
  await settle()
  assert.equal(sent(), 2)
  inbox.dispose()
})

test('a sync buffered during a snapshot still gets the full memory push when a flood then drops the buffer', T, async () => {
  const { MAX_BUFFER } = require('../dist/lib/placement')
  const { ctx, pl, store, seen } = setup()
  store.poll()
  await settle()
  assert.deepEqual(seen.loaded, ['bronos.secretary'])
  // A second snapshot held open; meanwhile the provider restarts (its sync) and then floods.
  const release = pl.hold()
  const done = store.snapshot()
  ctx.emitPlacement('bronos.secretary', 'sync', { groups: GROUPS, placements: [P('m1')], status: { text: 'on' } })
  for (let i = 0; i <= MAX_BUFFER; i++) ctx.emitPlacement('bronos.secretary', 'placement', P('f' + i))
  await settle()
  release()
  await done
  await settle()
  assert.equal(seen.loaded.length, 2, 'the restart still gets the whole memory: ' + JSON.stringify(seen.loaded))
  store.dispose()
})

test('0.7.0: a read item leaves the provider\'s group the moment it is read and comes back on unread, with no new provider call; owner and guest get the Read view', T, async () => {
  const { ctx, pl, inbox } = await active({
    items: [item2('a1', { title: 'Report' }), item2('a2'), item2('r0', { read: true, time: NOW - HOUR })],
    sync: { groups: GROUPS, placements: [P('a1', { extra: { summary: 'Ann wants the report', why: 'asks you directly' } }), P('a2'), P('r0')], status: { text: 'on' } },
  })
  // Judged and read already: in the Read view, not in the provider's group (its verdict at this rev does not win).
  let owner = stateOf(ctx, 'desktop')
  assert.deepEqual(rowsBy(owner), { act: ['a1', 'a2'] })
  assert.deepEqual(owner.read.rows.map((r) => r.id), ['r0'])
  const calls = pl.calls.length
  // Read at the source (same rev): out of To act on at once.
  ctx.emitFeed('bronos.mail', 'item', item2('a1', { title: 'Report', read: true }))
  await settle()
  owner = stateOf(ctx, 'desktop')
  assert.deepEqual(rowsBy(owner), { act: ['a2'] })
  assert.deepEqual(owner.read.rows.map((r) => r.id), ['a1', 'r0'])
  const readRow = owner.read.rows[0]
  assert.equal(readRow.badge, 'MAIL')
  for (const f of ['summary', 'why', 'rowActions', 'reason']) assert.equal(f in readRow, false, `a read row carries no ${f}`)
  // The guest's Read view: Inbox's own data, no provider field either.
  const guest = stateOf(ctx, 'web:1')
  assert.deepEqual(guest.read.rows.map((r) => r.id), ['a1', 'r0'])
  assert.ok(!JSON.stringify(guest).includes('Ann wants the report'))
  assert.deepEqual(rowsBy(guest).act, undefined, 'a guest has Inbox\'s own groups')
  assert.ok(!Object.values(rowsBy(guest)).flat().includes('a1'))
  // Unread again: back in To act on from the held verdict; the provider was never asked again.
  ctx.emitFeed('bronos.mail', 'item', item2('a1', { title: 'Report', read: false }))
  await settle()
  owner = stateOf(ctx, 'desktop')
  assert.deepEqual(rowsBy(owner), { act: ['a1', 'a2'] })
  assert.equal(rowIn(owner, 'a1').summary, 'Ann wants the report')
  assert.equal(pl.calls.length, calls, 'no new provider call: the verdict at the same rev is still held')
  // `ccc inbox why` on a read item: in the Read view, not placed.
  assert.match((await ctx.runCli(['why', 'bronos.mail:r0'])).stdout, /read: in the Read view/)
  // The badge counts unread rows of badge groups only.
  assert.equal(ctx.badges.at(-1), 2)
  inbox.dispose()
})
