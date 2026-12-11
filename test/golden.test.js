'use strict'
// Inbox with no placement provider in force posts exactly what 0.5.0 posted (docs/design-v2.md "The placement
// contract": not active means 0.5.0 exactly). test/fixtures/golden-0.5.0.json was recorded by running
// test/golden-scenario.js on Inbox 0.5.0 itself; every case here runs the same scenario on today's code and wants
// the same bytes, and every post broadcast (no `{ view }`: per-view posts are for an active provider only).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runScenario } = require('./golden-scenario')
const { fakePlacement } = require('./fakes')

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'golden-0.5.0.json'), 'utf8'))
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
  const { record, postOpts } = await runScenario(ctxOpts, prepare)
  assert.deepEqual(record, FIXTURE)
  assert.ok(postOpts.every((o) => o === null), 'every post goes to every view')
  return record
}

test('no placement provider and no new API: the posted state is 0.5.0 byte for byte', T, async () => {
  const { record } = await runScenario()
  assert.equal(JSON.stringify(record, null, 1) + '\n', fs.readFileSync(path.join(__dirname, 'fixtures', 'golden-0.5.0.json'), 'utf8'))
})

test('an app with ctx.views but no services.provider: 0.5.0, one broadcast post with two views open', T, async () => {
  await same({ views: true }, twoViews)
})

test('an app with services.provider but no ctx.views: 0.5.0, and the provider is never called', T, async () => {
  const pl = grouped()
  await same({ provider: true }, (ctx) => ctx.addPlacement('bronos.secretary', pl))
  assert.equal(pl.calls.length, 0)
})

test('an app with ctx.views but no services.provider, a provider with groups installed: 0.5.0, never called', T, async () => {
  const pl = grouped()
  await same({ views: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl)
  })
  assert.equal(pl.calls.length, 0)
})

test('both APIs, no provider picked (provider() is null): 0.5.0', T, async () => {
  const pl = grouped()
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl, false)
  })
})

test('both APIs, provider() throws: 0.5.0', T, async () => {
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', grouped())
    ctx.providerThrows = true
  })
})

test('both APIs, the picked provider has no groups: 0.5.0', T, async () => {
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', fakePlacement({ groups: [], placements: [], status: { text: 'starting' } }))
  })
})

test('both APIs, the picked provider answers a malformed snapshot: 0.5.0', T, async () => {
  const pl = grouped()
  pl.answer = { groups: 'not a list' }
  await same({ views: true, provider: true }, (ctx) => {
    twoViews(ctx)
    ctx.addPlacement('bronos.secretary', pl)
  })
})
