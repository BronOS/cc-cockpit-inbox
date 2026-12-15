'use strict'
// Inbox with no placement provider in force posts exactly the recorded baseline (docs/design-v2.md "The placement
// contract": not active means the baseline exactly). test/fixtures/golden-0.7.0.json was recorded by running
// test/golden-scenario.js on Inbox 0.7.0 (0.5.0's run until 0.7.0 took read items out of the groups); every case here runs the same scenario on today's code and wants
// the same bytes: every post broadcast on an app without `ctx.views`; with it, the owner's desktop page gets those bytes
// and every post goes per view, a guest's state with no annotator's line, labels or list (a guest never sees an
// annotator's summary of a private item, provider active or not).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runScenario } = require('./golden-scenario')
const { fakePlacement } = require('./fakes')

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'golden-0.7.0.json'), 'utf8'))
const T = { timeout: 15000 }

/** A provider that would be active on an app with both APIs: two groups and a placement for an item the scenario has. */
function grouped() {
  return fakePlacement({
    groups: [{ id: 'act', name: 'To act on', badge: true }, { id: 'fyi', name: 'FYI' }],
    placements: [{ source: 'bronos.mail', id: 'm1', rev: 'm1-r1', state: 'judged', group: 'act', score: 80, summary: 'SENTINEL summary' }],
    status: { text: 'on' },
  })
}

/** Two views open, the owner's desktop and a read guest's browser: a per-view post would show as twice the posts. */
const twoViews = (ctx) => {
  ctx.openView('desktop', 'owner')
  ctx.openView('web:1', 'read')
}

async function same(ctxOpts, prepare) {
  const { record, postOpts, guestPosts } = await runScenario(ctxOpts, prepare)
  assert.deepEqual(record, FIXTURE)
  if (!ctxOpts.views) {
    assert.ok(postOpts.every((o) => o === null), 'every post goes to every view')
    return record
  }
  assert.ok(postOpts.every((o) => o !== null && typeof o.view === 'string'), 'never a broadcast')
  const states = guestPosts.filter((m) => m.type === 'state')
  assert.ok(states.length > 0, 'the guest gets states')
  const text = JSON.stringify(guestPosts)
  // The scenario's annotator gives m1 a line and the label needs-reply, and c3 a line.
  for (const s of ['Ann asks to move the deploy window.', 'Ann asks a fresh question.', 'needs-reply', '"line"', '"lineBy"']) assert.ok(!text.includes(s), `a guest got ${s}`)
  assert.ok(states.every((m) => m.annotators.length === 0), 'no annotators list')
  // The owner's own page did get them (the scenario is not empty of annotations).
  assert.ok(JSON.stringify(record.posts).includes('Ann asks to move the deploy window.'))
  return record
}

test('no placement provider and no new API: the posted state is the 0.7.0 baseline byte for byte', T, async () => {
  const { record } = await runScenario()
  assert.equal(JSON.stringify(record, null, 1) + '\n', fs.readFileSync(path.join(__dirname, 'fixtures', 'golden-0.7.0.json'), 'utf8'))
})

test('an app with ctx.views but no services.provider: the baseline for the owner, per view, the guest without annotations', T, async () => {
  await same({ views: true }, twoViews)
})

test('an app with services.provider but no ctx.views: the baseline, and the provider is never called', T, async () => {
  const pl = grouped()
  await same({ provider: true }, (ctx) => ctx.addPlacement('bronos.secretary', pl))
  assert.equal(pl.calls.length, 0)
})

test('an app with ctx.views but no services.provider, a provider with groups installed: the baseline, never called', T, async () => {
  const pl = grouped()
  await same({ views: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl)
  })
  assert.equal(pl.calls.length, 0)
})

test('both APIs, no provider picked (provider() is null): the baseline', T, async () => {
  const pl = grouped()
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl, false)
  })
})

test('both APIs, provider() throws: the baseline', T, async () => {
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', grouped())
    ctx.providerThrows = true
  })
})

test('both APIs, the picked provider has no groups: the baseline', T, async () => {
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', fakePlacement({ groups: [], placements: [], status: { text: 'starting' } }))
  })
})

test('both APIs, the picked provider answers a malformed snapshot: the baseline', T, async () => {
  const pl = grouped()
  pl.answer = { groups: 'not a list' }
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl)
  })
})
