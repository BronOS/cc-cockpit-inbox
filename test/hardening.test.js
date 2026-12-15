'use strict'
// Hardening (design-v2 "The annotate contract", "How it rides on the services mechanism"): what a hostile
// or busy provider can make the stores and the host do, and what reaches the log.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createAnnotations } = require('../dist/lib/annotations')
const { createSources, MAX_BUFFER } = require('../dist/lib/sources')
const { createInbox } = require('../dist/host')
const { labelsOf, annotationOf } = require('../dist/lib/feed')
const { keyOf } = require('../dist/lib/util')
const { fakeCtx, fakeFeedV2, fakeAnnotator, item2, flush, NOW, MAIL } = require('./fakes')

async function settle(n = 40) {
  for (let i = 0; i < n; i++) await flush()
}
/** Manual timers: `fire()` runs every pending one; `delays()` lists them. */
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
    fire() {
      for (const [id, t] of [...list]) {
        list.delete(id)
        t.fn()
      }
    },
    delays: () => [...list.values()].map((t) => t.ms),
  }
}
const ann = (id, o = {}) => ({ source: 'bronos.mail', id, rev: `${id}-r1`, line: `What ${id} wants`, labels: [], ...o })
const snapshots = (p) => p.calls.filter((c) => c[0] === 'snapshot').length

function annStore(ctx, o = {}) {
  const warns = []
  const timers = o.timers || fakeTimers()
  const t = { now: NOW }
  const changes = []
  const s = createAnnotations(ctx.services.useAll('inbox-annotate'), { log: { warn: (m) => warns.push(m) }, onChange: (keys) => changes.push(keys), callMs: 200, now: () => t.now, timers })
  return { s, warns, timers, t, changes }
}

/** An annotator whose every snapshot() first emits `n` events (made by `ev(i)`) and lets them land. */
function flooding(ctx, pluginId, n, ev) {
  const a = fakeAnnotator({ label: 'Flood' }, [])
  const plain = a.impl.snapshot
  a.impl.snapshot = async () => {
    for (let i = 0; i < n; i++) {
      const [event, data] = ev(i)
      ctx.emitAnnotate(pluginId, event, data)
    }
    await flush()
    return plain()
  }
  return a
}

// ---- the annotate store's buffer while a snapshot is pending ----

test('an annotator that overflows the buffer during every snapshot gets one immediate retry, then a backoff', async () => {
  const ctx = fakeCtx()
  const a = flooding(ctx, 'bronos.fm', MAX_BUFFER + 1, (i) => ['annotation', ann(`m${i}`)])
  ctx.addAnnotator('bronos.fm', a)
  const { s, timers } = annStore(ctx)
  void s.start()
  await settle()
  assert.equal(snapshots(a), 2, 'the first snapshot and one immediate retry, no loop')
  assert.equal(timers.delays().length, 1, 'then a timer')
  const first = timers.delays()[0]
  timers.fire()
  await settle()
  assert.equal(snapshots(a), 3)
  assert.ok(timers.delays()[0] > first, 'the backoff grows')
  s.dispose()
  assert.deepEqual(timers.delays(), [], 'dispose clears the retry')
})

test('events are checked before they are buffered: junk does not fill the buffer, only the newest sync is kept', async () => {
  const ctx = fakeCtx()
  // 2,500 junk events and 2,500 syncs of one annotation each while the snapshot is pending.
  const junk = flooding(ctx, 'a.junk', MAX_BUFFER + 500, () => ['annotation', { not: 'an annotation' }])
  const syncs = flooding(ctx, 'b.syncs', MAX_BUFFER + 500, (i) => ['sync', { annotations: [ann(`m${i}`)] }])
  ctx.addAnnotator('a.junk', junk)
  ctx.addAnnotator('b.syncs', syncs)
  const { s } = annStore(ctx)
  await s.start()
  await settle()
  assert.equal(snapshots(junk), 1, 'refused events are counted, not buffered: no overflow')
  assert.equal(s.list().find((x) => x.pluginId === 'a.junk').refused, MAX_BUFFER + 500)
  assert.equal(snapshots(syncs), 1, 'each sync replaces what was buffered before it: no overflow')
  assert.deepEqual([...s.at(keyOf('bronos.mail', `m${MAX_BUFFER + 499}`))].map((x) => x.pluginId), ['b.syncs'], 'the newest sync won')
  assert.equal(s.list().find((x) => x.pluginId === 'b.syncs').count, 1)
  s.dispose()
})

// ---- the same in Inbox's own feed store ----

function feedStore(ctx, timers = fakeTimers()) {
  const warns = []
  const s = createSources(ctx.services.useAll('inbox-feed'), { log: { warn: (m) => warns.push(m) }, callMs: 200, timers })
  return { s, warns, timers }
}
function floodingFeed(ctx, pluginId, n, ev) {
  const f = fakeFeedV2(MAIL, [])
  const plain = f.impl.snapshot
  f.impl.snapshot = async () => {
    for (let i = 0; i < n; i++) {
      const [event, data] = ev(i)
      ctx.emitFeed(pluginId, event, data)
    }
    await flush()
    return plain()
  }
  return f
}

test('a feed that overflows the buffer during every snapshot gets one immediate retry, then a backoff', async () => {
  const ctx = fakeCtx()
  const f = floodingFeed(ctx, 'bronos.mail', MAX_BUFFER + 1, (i) => ['item', item2(`m${i}`)])
  ctx.addProvider('bronos.mail', f)
  const { s, timers } = feedStore(ctx)
  void s.start()
  await settle()
  assert.equal(snapshots(f), 2)
  assert.equal(timers.delays().length, 1)
  s.dispose()
  assert.deepEqual(timers.delays(), [])
})

test('feed events are checked before buffering; a sync that replaces the set drops what was buffered before it', async () => {
  const ctx = fakeCtx()
  const junk = floodingFeed(ctx, 'a.junk', MAX_BUFFER + 500, () => ['item', { id: '' }])
  const syncs = floodingFeed(ctx, 'b.syncs', MAX_BUFFER + 500, (i) => ['sync', { items: [item2(`m${i}`)], state: 'ok', asOf: NOW }])
  ctx.addProvider('a.junk', junk)
  ctx.addProvider('b.syncs', syncs)
  const { s } = feedStore(ctx)
  await s.start()
  await settle()
  assert.equal(snapshots(junk), 1)
  assert.equal(s.get('a.junk').refused, MAX_BUFFER + 500)
  assert.equal(snapshots(syncs), 1)
  assert.deepEqual(s.get('b.syncs').items.map((i) => i.id), [`m${MAX_BUFFER + 499}`])
  s.dispose()
})

test('a non-ok sync with no items keeps the list, so it does not drop the items buffered before it', async () => {
  const ctx = fakeCtx()
  const f = floodingFeed(ctx, 'bronos.mail', 2, (i) => (i === 0 ? ['item', item2('m1')] : ['sync', { items: [], state: 'signedOut', asOf: NOW }]))
  ctx.addProvider('bronos.mail', f)
  const { s } = feedStore(ctx)
  await s.start()
  await settle()
  assert.deepEqual(s.get('bronos.mail').items.map((i) => i.id), ['m1'])
  assert.equal(s.get('bronos.mail').state, 'signedOut')
  s.dispose()
})

// ---- labelsOf bounds the entries it looks at ----

test('labelsOf looks at a bounded number of entries, not 250,000 duplicates', () => {
  let reads = 0
  const raw = new Proxy(Array.from({ length: 250000 }, () => 'dup'), {
    get(target, prop, recv) {
      if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) reads++
      return Reflect.get(target, prop, recv)
    },
  })
  assert.deepEqual(labelsOf(raw, 5), ['dup'])
  assert.ok(reads <= 50, `examined ${reads}`)
})

// ---- logs carry no text from another plugin ----

test('a failing annotator puts no text of its own in the log, and its warnings are throttled on refresh too', async () => {
  const ctx = fakeCtx()
  const secret = 'Re: salary review for Dana'
  const a = fakeAnnotator({ label: 'Summary' }, [])
  a.impl.describe = async () => {
    throw new Error(secret)
  }
  a.impl.snapshot = async () => {
    throw new Error(secret)
  }
  ctx.addAnnotator('bronos.fm', a)
  const { s, warns } = annStore(ctx)
  await s.start()
  await settle()
  for (let i = 0; i < 5; i++) await s.refresh()
  await settle()
  assert.ok(warns.length > 0)
  assert.ok(warns.every((w) => !w.includes('salary')), warns.join(' | '))
  assert.ok(!(s.list()[0].error || '').includes('salary'), 'nor on the settings page')
  assert.equal(warns.length, 1, 'one warning a minute per annotator, describe, snapshot and refreshes together')
  s.dispose()
})

// ---- a malformed snapshot answer is counted as refused ----

test('a malformed snapshot() answer is a refusal, as a malformed sync is: counted, the set kept, no error line', async () => {
  const ctx = fakeCtx()
  const a = fakeAnnotator({ label: 'Summary' }, [ann('m1')])
  ctx.addAnnotator('bronos.fm', a)
  const { s } = annStore(ctx)
  await s.start()
  await settle()
  a.answer = { items: [] }
  await s.refresh()
  await settle()
  const v = s.list()[0]
  assert.equal(v.refused, 1)
  assert.equal(v.count, 1, 'the set it had is kept')
  assert.equal(v.error, null, 'a refusal, not a failure')
  assert.equal(v.loaded, true)
  s.dispose()
})

test('a first snapshot answer that is malformed still ends the loading state', async () => {
  const ctx = fakeCtx()
  const a = fakeAnnotator({ label: 'Summary' }, [])
  a.answer = 'nonsense'
  ctx.addAnnotator('bronos.fm', a)
  const { s } = annStore(ctx)
  await s.start()
  await settle()
  assert.deepEqual([s.list()[0].refused, s.list()[0].loaded, s.list()[0].error], [1, true, null])
  s.dispose()
})

// ---- the host ----

function setup(o = {}) {
  const ctx = o.ctx || fakeCtx(o.ctxOpts)
  for (const [id, feed] of Object.entries(o.feeds || {})) ctx.addProvider(id, feed)
  for (const [id, a] of Object.entries(o.annotators || {})) ctx.addAnnotator(id, a)
  const inbox = createInbox(ctx, { now: () => NOW, callMs: 200, jevTimers: fakeTimers(), timers: fakeTimers() })
  return { ctx, inbox }
}
const rowOf = (ctx, id) => ctx.lastState().groups.flatMap((g) => g.rows).find((r) => r.id === id)

test('an open settings page hears of annotator changes', async () => {
  const a = fakeAnnotator({ label: 'Summary' }, [ann('m1'), ann('m2')])
  const release = a.hold()
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': fakeFeedV2(MAIL, [item2('m1')]) }, annotators: { 'bronos.fm': a } })
  await inbox.first
  const page = ctx.openSettingsPage()
  await page.send({ type: 'ready' })
  await settle()
  assert.deepEqual(page.last('settings').annotators.map((x) => x.count), [0])
  release()
  await settle()
  assert.deepEqual(page.last('settings').annotators.map((x) => x.count), [2])
  const sent = page.posts.length
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1'))
  await settle()
  assert.equal(page.posts.length, sent, 'nothing new for the page: nothing sent')
  ctx.emitAnnotate('bronos.fm', 'annotation', { junk: true })
  await settle()
  assert.deepEqual(page.last('settings').annotators.map((x) => x.refused), [1], 'a refused event reaches the page')
  ctx.removeAnnotator('bronos.fm')
  await settle()
  assert.deepEqual(page.last('settings').annotators, [], 'so does an annotator leaving')
  ctx.addAnnotator('bronos.fm', fakeAnnotator({ label: 'Summary' }, []))
  await settle()
  const before = page.posts.length
  page.close()
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m3'))
  await settle()
  assert.equal(page.posts.length, before, 'a closed page gets nothing')
  inbox.dispose()
})

test('an annotate set that throws when subscribed does not stop the feeds', async () => {
  const { ctx, inbox } = setup({ ctxOpts: { brokenAnnotate: true }, feeds: { 'bronos.mail': fakeFeedV2(MAIL, [item2('m1')]) } })
  await inbox.first
  await settle()
  assert.ok(rowOf(ctx, 'm1'), 'the feed still shows')
  assert.equal(ctx.logs.filter((l) => l[0] === 'error').length, 0)
  inbox.dispose()
})

test('Refresh publishes the feeds without waiting for a slow annotator', async () => {
  const mail = fakeFeedV2(MAIL, [item2('m1')])
  const a = fakeAnnotator({ label: 'Summary' }, [])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail }, annotators: { 'bronos.fm': a } })
  await inbox.first
  await settle()
  mail.items = [item2('m1'), item2('m2')]
  const release = a.hold()
  // The header's refresh (and `ccc`-driven reads) resolve once the feeds and the shared state are read.
  const raced = await Promise.race([inbox.refresh().then(() => 'done'), settle().then(() => 'still waiting')])
  assert.equal(raced, 'done', 'a held annotator snapshot does not hold the refresh')
  assert.ok(rowOf(ctx, 'm2'), 'the refreshed feed shows while the annotator is held')
  release()
  await settle()
  inbox.dispose()
})

// ---- bidi and zero-width characters ----

test('an annotation line loses bidi and zero-width characters; a label holding one is refused', () => {
  const rlo = String.fromCharCode(0x202e)
  const zw = String.fromCharCode(0x200b)
  const iso = String.fromCharCode(0x2067)
  const a = annotationOf(ann('m1', { line: `Pay ${rlo}gnirts${iso} now${zw}`, labels: [`needs${zw}-reply`, 'ok', `${rlo}x`] })).annotation
  assert.equal(a.line, 'Pay gnirts now')
  assert.deepEqual(a.labels, ['ok'])
})

// ---- a source's action: its error text reaches the person's notice, never the log ----

test("a source's failing action logs a fixed category, not the source's error text", async () => {
  const mail = fakeFeedV2(MAIL, [item2('m1', { actions: [{ id: 'open', label: 'Open' }] })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  mail.throwOn = 'act'
  mail.throwMessage = 'Re: salary review for Dana'
  await ctx.sendPanel({ type: 'open', key: rowOf(ctx, 'm1').key })
  await settle()
  assert.match(ctx.posts.at(-1).text, /^Open failed: /, 'the person still hears of it')
  const logged = ctx.logs.map((l) => l[1]).join(' | ')
  assert.ok(!logged.includes('salary'), logged)
  assert.match(logged, /open: bronos\.mail open failed/, "named by plugin id: a source's label is its own text too")
  assert.ok(!logged.includes('Mail open'), logged)
  inbox.dispose()
})

test('a valid sync that changes only the refused or over-cap counts still notifies (an open settings page shows them)', async () => {
  const ctx = fakeCtx()
  ctx.addAnnotator('bronos.fm', fakeAnnotator({ label: 'Summary' }, [ann('m1')]))
  const { s, changes } = annStore(ctx)
  await s.start()
  await settle()
  changes.length = 0
  ctx.emitAnnotate('bronos.fm', 'sync', { annotations: [ann('m1'), { junk: true }] })
  await settle()
  assert.equal(s.list()[0].refused, 1)
  assert.equal(changes.length, 1, 'the count moved: notified')
  ctx.emitAnnotate('bronos.fm', 'sync', { annotations: [ann('m1')] })
  await settle()
  assert.equal(s.list()[0].refused, 0)
  assert.equal(changes.length, 2, 'back to 0: notified')
  ctx.emitAnnotate('bronos.fm', 'sync', { annotations: [ann('m1')] })
  await settle()
  assert.equal(changes.length, 2, 'nothing moved: no notice')
  s.dispose()
})

test('a refusal buffered before a sync that resets the counts is not added back after it', async () => {
  const ctx = fakeCtx()
  const f = floodingFeed(ctx, 'bronos.mail', 2, (i) => (i === 0 ? ['item', { id: '' }] : ['sync', { items: [], state: 'signedOut', asOf: NOW }]))
  ctx.addProvider('bronos.mail', f)
  const { s } = feedStore(ctx)
  await s.start()
  await settle()
  assert.equal(s.get('bronos.mail').refused, 0, "the sync's counts are the latest")
  s.dispose()
})

// ---- a registry read that fails (the app removes a window's specs before it deactivates the plugins) ----

/** The ctx's collected set for `service`, with a `providers()` that throws while `state.broken`. */
function breakable(ctx, service) {
  const state = { broken: false }
  const set = ctx.services.useAll(service)
  const wrapped = {
    providers: () => {
      if (state.broken) throw new Error(`plugin bronos.inbox does not declare service "${service}" in services.uses`)
      return set.providers()
    },
    on: (...a) => set.on(...a),
    onChange: (...a) => set.onChange(...a),
  }
  return { state, set: wrapped }
}

test('a failed read of the annotators keeps them; a store disposed before the recheck logs nothing', async () => {
  const ctx = fakeCtx()
  ctx.addAnnotator('bronos.fm', fakeAnnotator({ label: 'Summary' }, [ann('m1')]))
  const { state, set } = breakable(ctx, 'inbox-annotate')
  const warns = []
  const timers = fakeTimers()
  const s = createAnnotations(set, { log: { warn: (m) => warns.push(m) }, callMs: 200, now: () => NOW, timers })
  await s.start()
  await settle()
  state.broken = true
  ctx.addAnnotator('bronos.other', fakeAnnotator({ label: 'Other' }, []))
  await settle()
  assert.deepEqual(s.list().map((x) => [x.pluginId, x.count]), [['bronos.fm', 1]], 'not read as "no annotators"')
  assert.deepEqual(warns, [], 'nothing logged yet: the window may be closing')
  s.dispose()
  timers.fire()
  assert.deepEqual(warns, [], 'it was: nothing logged')
})

test('a read of the annotators that keeps failing is warned once, the set kept; the next good read catches up', async () => {
  const ctx = fakeCtx()
  ctx.addAnnotator('bronos.fm', fakeAnnotator({ label: 'Summary' }, [ann('m1')]))
  const { state, set } = breakable(ctx, 'inbox-annotate')
  const warns = []
  const timers = fakeTimers()
  const s = createAnnotations(set, { log: { warn: (m) => warns.push(m) }, callMs: 200, now: () => NOW, timers })
  await s.start()
  await settle()
  state.broken = true
  ctx.addAnnotator('bronos.other', fakeAnnotator({ label: 'Other' }, []))
  await settle()
  timers.fire()
  await settle()
  assert.equal(warns.length, 1, warns.join(' | '))
  assert.match(warns[0], /kept/)
  assert.equal(s.list().length, 1)
  state.broken = false
  timers.fire()
  await settle()
  assert.deepEqual(s.list().map((x) => x.pluginId), ['bronos.fm', 'bronos.other'], 'read again until it works')
  s.dispose()
})

test('a failed read of the feeds keeps the sources', async () => {
  const ctx = fakeCtx()
  ctx.addProvider('bronos.mail', fakeFeedV2(MAIL, [item2('m1')]))
  const { state, set } = breakable(ctx, 'inbox-feed')
  const warns = []
  const timers = fakeTimers()
  const s = createSources(set, { log: { warn: (m) => warns.push(m) }, callMs: 200, timers })
  await s.start()
  await settle()
  state.broken = true
  ctx.addProvider('bronos.other', fakeFeedV2(MAIL, []))
  await settle()
  assert.deepEqual(s.get('bronos.mail').items.map((i) => i.id), ['m1'])
  assert.deepEqual(warns, [])
  s.dispose()
  timers.fire()
  assert.deepEqual(warns, [])
})

test('an event from a provider not yet joined during a failed read throws nothing and is caught up by the recheck', async () => {
  const ctx = fakeCtx()
  const { state, set } = breakable(ctx, 'inbox-annotate')
  const warns = []
  const timers = fakeTimers()
  const s = createAnnotations(set, { log: { warn: (m) => warns.push(m) }, callMs: 200, now: () => NOW, timers })
  await s.start()
  await settle()
  state.broken = true
  ctx.addAnnotator('bronos.fm', fakeAnnotator({ label: 'Summary' }, [ann('m1')]))
  assert.doesNotThrow(() => ctx.emitAnnotate('bronos.fm', 'annotation', ann('m2')))
  await settle()
  assert.equal(timers.delays().length, 1, 'a recheck is pending')
  state.broken = false
  timers.fire()
  await settle()
  assert.deepEqual(s.list().map((x) => [x.pluginId, x.count]), [['bronos.fm', 1]], 'joined, its snapshot read')
  s.dispose()
})

test('a feed event from a provider not yet joined during a failed read throws nothing and is caught up by the recheck', async () => {
  const ctx = fakeCtx()
  const { state, set } = breakable(ctx, 'inbox-feed')
  const timers = fakeTimers()
  const s = createSources(set, { log: { warn: () => {} }, callMs: 200, timers })
  await s.start()
  await settle()
  state.broken = true
  ctx.addProvider('bronos.mail', fakeFeedV2(MAIL, [item2('m1')]))
  assert.doesNotThrow(() => ctx.emitFeed('bronos.mail', 'item', item2('m2')))
  await settle()
  assert.equal(timers.delays().length, 1)
  state.broken = false
  timers.fire()
  await settle()
  assert.deepEqual(s.get('bronos.mail').items.map((i) => i.id), ['m1'])
  s.dispose()
})

// ---- a placement provider active: guests get Inbox's own state, only the owner reaches the provider ----
{
  const { fakePlacement } = require('./fakes')
  const PF = require('./placement-fixtures')
  const T = { timeout: 10000 }
  const OWNER = { view: 'desktop', access: 'owner' }
  const key = (id) => require('../dist/lib/util').keyOf('bronos.mail', id)
  // Every string the provider sends carries SENT, every id it names "sentinel": none may reach a guest's page.
  const SENT_SYNC = {
    groups: [{ id: 'sentinel-act', name: 'SENT group', badge: true, today: 7 }, { id: 'sentinel-fyi', name: 'SENT special', special: true }],
    placements: [
      PF.P('a1', { group: 'sentinel-act', extra: { score: 70, summary: 'SENT summary', why: 'SENT why', due: 'SENT due', notes: ['SENT note'], rowActions: [{ id: 'wrong', label: 'SENT wrong' }, { id: 'undo', label: 'SENT undo' }], wrongChoices: [{ id: 'not:markRead', label: 'SENT choice' }, { id: 'file', label: 'SENT file' }] } }),
      PF.P('a2', { group: 'sentinel-fyi', extra: { summary: 'SENT two' } }),
    ],
    status: { text: 'SENT status' },
  }
  const sentPlacement = () => fakePlacement(structuredClone(SENT_SYNC), { label: 'SENT label', features: [] })
  const views = { desktop: 'owner', 'web:1': 'read', 'web:2': 'write' }

  test('placement active: read and write guests never get a provider string or group id, whatever is clicked', T, async () => {
    const { ctx, inbox } = await PF.active({ items: [PF.item2('a1'), PF.item2('a2'), PF.item2('u1', { title: 'urgent' })], pl: sentPlacement(), views })
    // The owner's state has the provider's fields (the check below would pass on an empty state otherwise).
    assert.ok(JSON.stringify(PF.stateOf(ctx, 'desktop')).includes('SENT summary'))
    for (const [m, from] of [
      [{ type: 'hello' }, { view: 'web:2', access: 'write' }],
      // Words only the provider's summary has: a guest's search must find nothing by them.
      [{ type: 'search', query: 'summary' }, { view: 'web:2', access: 'write' }],
      [{ type: 'search', query: 'item' }, OWNER],
      [{ type: 'groupOpen', id: 'sentinel-act', open: false }, OWNER],
      [{ type: 'rowAction', key: key('a1'), action: 'undo' }, { view: 'web:2', access: 'write' }],
      [{ type: 'wrong', key: key('a1'), group: 'sentinel-fyi' }, OWNER],
      [{ type: 'snooze', key: key('a1'), choice: 'changes' }, OWNER],
    ]) {
      await ctx.sendPanel(m, from)
      await PF.settle()
      if (m.query === 'summary') {
        assert.equal(PF.stateOf(ctx, 'web:2').search.count, 0)
        assert.equal(PF.stateOf(ctx, 'desktop').search.count, 1, 'the owner finds a1 by its summary')
      }
    }
    for (const v of ['web:1', 'web:2']) {
      const text = JSON.stringify(ctx.postsTo(v))
      assert.ok(ctx.postsTo(v).some((m) => m.type === 'state'), v)
      assert.equal(/SENT|sentinel|_unjudged/.test(text), false, `${v} got a provider string: ${(text.match(/.{0,40}(SENT|sentinel|_unjudged).{0,40}/) || [])[0]}`)
      assert.deepEqual(PF.stateOf(ctx, v).groups.map((g) => g.id), ['now', 'mail', 'rest'], 'Inbox\'s own groups')
    }
    assert.equal(/SENT|sentinel/.test(JSON.stringify(ctx.headers)), false, 'never in the panel header')
    // While active nothing is broadcast: a view Inbox does not know gets nothing.
    const since = ctx.postOpts.findIndex((o) => o !== null)
    assert.ok(since >= 0)
    assert.ok(ctx.postOpts.slice(since).every((o) => o !== null && typeof o.view === 'string'))
    assert.deepEqual(ctx.postsTo('web:9').slice(since), [])
    inbox.dispose()
  })

  test('placement active: a closed view gets no more posts; a new one gets its state on the next publish', T, async () => {
    const { ctx, inbox } = await PF.active({ items: [PF.item2('a1')], pl: sentPlacement(), views })
    ctx.closeView('web:1')
    const n = ctx.postsTo('web:1').length
    ctx.openView('web:3', 'read')
    await ctx.sendPanel({ type: 'hello' }, OWNER)
    await PF.settle()
    assert.equal(ctx.postsTo('web:1').length, n)
    assert.equal(/SENT/.test(JSON.stringify(ctx.postsTo('web:3'))), false)
    assert.ok(PF.stateOf(ctx, 'web:3'))
    inbox.dispose()
  })

  test('placement active: rowAction and Wrong? from a guest, a spoofed owner or no from never reach the provider', T, async () => {
    const { ctx, pl, inbox } = await PF.active({ items: [PF.item2('a1')], pl: sentPlacement(), views })
    const before = ctx.logs.length
    for (const from of [{ view: 'web:1', access: 'read' }, { view: 'web:2', access: 'write' }, { view: 'web:1', access: 'owner' }, { view: 'web:9', access: 'owner' }, undefined, { access: 'owner' }]) {
      await ctx.sendPanel({ type: 'rowAction', key: key('a1'), action: 'undo' }, from)
      await ctx.sendPanel({ type: 'wrong', key: key('a1'), group: 'sentinel-fyi', actions: [] }, from)
    }
    await PF.settle()
    assert.equal(pl.count('rowAction'), 0)
    const refusals = ctx.logs.slice(before).filter((l) => /refused, not from the owner/.test(l[1]))
    assert.equal(refusals.length, 12)
    assert.equal(refusals.some((l) => /SENT|a1/.test(l[1])), false, 'logged by category only')
    inbox.dispose()
  })

  test('placement active: the owner\'s row actions go with Inbox\'s own ref; Wrong? checked against the row; answers to the clicking view only', T, async () => {
    const { ctx, pl, inbox } = await PF.active({ items: [PF.item2('a1'), PF.item2('a2')], pl: sentPlacement(), views: { ...views, 'web:4': 'owner' } })
    // A placed row says which version it shows (the Wrong? form checks it); a guest's rows never carry it.
    assert.equal(PF.rowIn(PF.stateOf(ctx, 'desktop'), 'a1').rev, 'a1-r1')
    assert.equal('rev' in PF.rowIn(PF.stateOf(ctx, 'web:1'), 'a1'), false)
    // The page's own id, rev or ref are never used: Inbox builds the ref from what it holds.
    await ctx.sendPanel({ type: 'rowAction', key: key('a1'), action: 'undo', rev: 'forged', ref: { source: 'x', id: 'y', rev: 'z' } }, OWNER)
    await PF.settle()
    assert.deepEqual(pl.calls.filter((c) => c[0] === 'rowAction').map((c) => c.slice(1, 3)), [[{ source: 'bronos.mail', id: 'a1', rev: 'a1-r1' }, 'undo']])
    // An action the row does not offer: no call, a notice to the clicking view only.
    await ctx.sendPanel({ type: 'rowAction', key: key('a2'), action: 'undo' }, OWNER)
    await ctx.sendPanel({ type: 'rowAction', key: key('a1'), action: 'run' }, OWNER)
    // Wrong? with a group the provider does not have, an action the row does not offer, junk: refused.
    for (const bad of [{ group: 'nope' }, { group: 'now' }, { group: 'sentinel-fyi', actions: ['markRead'] }, { group: 'sentinel-fyi', actions: 'file' }, { group: 'sentinel-fyi', actions: Array(60).fill('file') }]) {
      await ctx.sendPanel({ type: 'wrong', key: key('a1'), rev: 'a1-r1', ...bad }, OWNER)
    }
    // A form opened on another version of the item (a reply came while it was open), or one that names none: refused.
    await ctx.sendPanel({ type: 'wrong', key: key('a1'), rev: 'a1-r0', group: 'sentinel-fyi' }, OWNER)
    await ctx.sendPanel({ type: 'wrong', key: key('a1'), group: 'sentinel-fyi' }, OWNER)
    await PF.settle()
    assert.equal(pl.count('rowAction'), 1)
    const RLO = String.fromCodePoint(0x202e)
    const note = `please ${RLO}file\nthis ${'n'.repeat(700)}`
    await ctx.sendPanel({ type: 'wrong', key: key('a1'), rev: 'a1-r1', group: 'sentinel-fyi', actions: ['file', 'not:markRead', 'file'], note, improve: true, extra: 'dropped' }, OWNER)
    await PF.settle()
    const [, ref, action, data] = pl.calls.filter((c) => c[0] === 'rowAction')[1]
    assert.deepEqual([ref, action], [{ source: 'bronos.mail', id: 'a1', rev: 'a1-r1' }, 'wrong'])
    assert.deepEqual(Object.keys(data).sort(), ['actions', 'group', 'improve', 'note'])
    assert.deepEqual(data.actions, ['file', 'not:markRead'])
    assert.equal(data.group, 'sentinel-fyi')
    assert.equal(data.improve, true)
    assert.equal(data.note.length, 500)
    assert.ok(data.note.startsWith('please file this n'))
    // The provider refuses: the notice goes to the clicking view only (not the other owner view, not a guest).
    pl.reply = { ok: false, message: 'model down' }
    await ctx.sendPanel({ type: 'rowAction', key: key('a1'), action: 'undo' }, { view: 'web:4', access: 'owner' })
    await PF.settle()
    const notices = (v) => ctx.postsTo(v).filter((m) => m.type === 'notice').map((m) => m.text)
    assert.deepEqual(notices('web:4'), ['SENT undo failed: model down'])
    assert.equal(notices('desktop').length, 9, 'its own refusals only')
    assert.equal(notices('desktop').filter((t) => /changed while the Wrong\? form was open/.test(t)).length, 2)
    assert.deepEqual(notices('web:1'), [])
    assert.deepEqual(notices('web:2'), [])
    inbox.dispose()
  })
}
