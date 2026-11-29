'use strict'
// The annotate contract on Inbox's side (design-v2 "The annotate contract", task 01 rules 1-11 and
// spec-review A14-A29): the store over a fake `inbox-annotate` set, and the host's rows, rules, search,
// Jev, budget, CLI and settings page with annotators beside the feeds.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createInbox } = require('../dist/host')
const { createAnnotations, WARN_EVERY_MS } = require('../dist/lib/annotations')
const { keyOf } = require('../dist/lib/util')
const S = require('../dist/lib/settings')
const { fakeCtx, fakeFeedV2, fakeAnnotator, fakeJev, item2, flush, NOW, CHAT, MAIL, JIRA } = require('./fakes')

const MIN = 60000
async function settle() {
  for (let i = 0; i < 20; i++) await flush()
}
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
    fire(maxMs = 2000) {
      for (const [id, t] of [...list]) {
        if (t.ms > maxMs) continue
        list.delete(id)
        t.fn()
      }
    },
  }
}
/** A host over fake feeds and fake annotators (pluginId -> fakeAnnotator). */
function setup(o = {}) {
  const ctx = o.ctx || fakeCtx(o.ctxOpts)
  const clock = { t: o.t ?? NOW }
  for (const [id, feed] of Object.entries(o.feeds || {})) ctx.addProvider(id, feed)
  for (const [id, ann] of Object.entries(o.annotators || {})) ctx.addAnnotator(id, ann)
  const timers = fakeTimers()
  const inbox = createInbox(ctx, { now: () => clock.t, callMs: o.callMs ?? 200, jevTimers: timers })
  return { ctx, clock, timers, inbox }
}
const rows = (ctx) => ctx.lastState().groups.flatMap((g) => g.rows)
const rowOf = (ctx, id) => rows(ctx).find((r) => r.id === id)
const groupOf = (ctx, id) => (ctx.lastState().groups.find((g) => g.rows.some((r) => r.id === id)) || {}).id
const mailFeed = (items) => fakeFeedV2(MAIL, items)
/** An annotation of a bronos.mail item at its first rev (item2's default rev). */
const ann = (id, o = {}) => ({ source: 'bronos.mail', id, rev: `${id}-r1`, line: `What ${id} wants`, labels: [], ...o })
const warns = (ctx) => ctx.logs.filter((l) => l[0] === 'warn').map((l) => l[1])
const needsReplyRule = { id: 'reply', enabled: true, group: 'now', when: [{ field: 'labels', op: 'has', value: 'needs-reply' }] }

// ---- rows ----

test('rule 2: an annotation that comes before its item is held, and the row shows it once the item arrives', async () => {
  const mail = mailFeed([])
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1')])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  assert.equal(rows(ctx).length, 0, 'an annotation never creates an item')
  assert.deepEqual(ctx.lastState().annotators, [{ pluginId: 'bronos.fm', label: 'Summary' }])
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { preview: 'Hi Oleg, following up on' }))
  await settle()
  const r = rowOf(ctx, 'm1')
  assert.equal(r.line, 'What m1 wants')
  assert.equal(r.lineBy, 'bronos.fm')
  assert.equal(r.preview, 'Hi Oleg, following up on', 'the raw preview stays on the row for the hover')
  assert.equal(r.label, 'Mail', 'no annotator label per row: the state carries it once')
  inbox.dispose()
})

test('rule 1: who annotated is the listener pluginId, never a field in the data', async () => {
  const fm = fakeAnnotator()
  const other = fakeAnnotator({ label: 'Other' })
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) }, annotators: { 'bronos.fm': fm, 'z.other': other } })
  await inbox.first
  await settle()
  // Sent by bronos.fm, naming another (alphabetically first) annotator in its data.
  ctx.emitAnnotate('bronos.fm', 'annotation', { ...ann('m1'), annotator: 'a.first', by: 'a.first', pluginId: 'a.first' })
  await settle()
  assert.equal(rowOf(ctx, 'm1').lineBy, 'bronos.fm')
  // z.other clearing the key clears only its own (it had none): bronos.fm's line stays.
  ctx.emitAnnotate('z.other', 'cleared', { keys: [{ source: 'bronos.mail', id: 'm1' }] })
  await settle()
  assert.equal(rowOf(ctx, 'm1').lineBy, 'bronos.fm')
  inbox.dispose()
})

test('rule 3, A16: a new rev hides the old annotation, its line and its labels alike', async () => {
  const mail = mailFeed([item2('m1', { preview: 'raw' })])
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { labels: ['needs-reply'] })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail }, annotators: { 'bronos.fm': fm } })
  await inbox.saveSettings({ ...S.defaults(), rules: [needsReplyRule, ...S.defaults().rules] })
  await inbox.first
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants')
  assert.deepEqual(rowOf(ctx, 'm1').labels, ['needs-reply'])
  assert.equal(groupOf(ctx, 'm1'), 'now')
  // A reply: a new rev. The row shows its plain preview until the new annotation comes.
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { rev: 'm1-r2', preview: 'raw 2' }))
  await settle()
  const r = rowOf(ctx, 'm1')
  assert.equal(r.line, undefined)
  assert.equal(r.lineBy, undefined)
  assert.deepEqual(r.labels, [])
  assert.equal(groupOf(ctx, 'm1'), 'mail', 'needs-reply of the old rev no longer places it')
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { rev: 'm1-r2', line: 'Now he says thanks' }))
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'Now he says thanks')
  inbox.dispose()
})

test('A1: the annotation rev is read as the item rev is (whitespace collapsed, cut at 100), so an echo matches', async () => {
  const rev = `a  b${'x'.repeat(150)}`
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { rev })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { rev })]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants')
  inbox.dispose()
})

test('rule 5, A16: two annotators: the line of the first by plugin id that has one at the current rev, labels from both', async () => {
  const a = fakeAnnotator({ label: 'A' }, [ann('m1', { line: 'from a', labels: ['a-label'] }), ann('m2', { rev: 'old', line: 'stale a', labels: ['stale'] }), ann('m3', { line: undefined, labels: ['only-labels'] })])
  const z = fakeAnnotator({ label: 'Z' }, [ann('m1', { line: 'from z', labels: ['z-label', 'A-LABEL'] }), ann('m2', { line: 'from z 2' }), ann('m3', { line: 'from z 3' })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { labels: ['src'] }), item2('m2'), item2('m3')]) }, annotators: { 'z.two': z, 'a.one': a } })
  await inbox.first
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'from a')
  assert.equal(rowOf(ctx, 'm1').lineBy, 'a.one')
  assert.deepEqual(rowOf(ctx, 'm1').labels, ['src', 'a-label', 'z-label'], "the source's first, then by annotator, case-insensitively once")
  assert.equal(rowOf(ctx, 'm2').line, 'from z 2', "a.one's annotation of m2 is for another rev")
  assert.deepEqual(rowOf(ctx, 'm2').labels, [])
  assert.equal(rowOf(ctx, 'm3').lineBy, 'z.two', 'a.one gives m3 labels but no line')
  assert.deepEqual(rowOf(ctx, 'm3').labels, ['only-labels'])
  assert.deepEqual(ctx.lastState().annotators.map((x) => x.pluginId), ['a.one', 'z.two'])
  inbox.dispose()
})

test('rule 6: cleared and sync replace only that annotator\'s annotations', async () => {
  const a = fakeAnnotator({ label: 'A' }, [ann('m1', { line: 'a1' }), ann('m2', { line: 'a2' })])
  const z = fakeAnnotator({ label: 'Z' }, [ann('m1', { line: 'z1' }), ann('m2', { line: 'z2' })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) }, annotators: { 'a.one': a, 'z.two': z } })
  await inbox.first
  await settle()
  ctx.emitAnnotate('a.one', 'cleared', { keys: [{ source: 'bronos.mail', id: 'm1' }] })
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'z1')
  assert.equal(rowOf(ctx, 'm2').line, 'a2')
  ctx.emitAnnotate('z.two', 'sync', { annotations: [] })
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, undefined, "z.two's sync took its own away")
  assert.equal(rowOf(ctx, 'm2').line, 'a2', "a.one's stays")
  ctx.emitAnnotate('a.one', 'sync', { annotations: [ann('m1', { line: 'a1 again' })] })
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'a1 again')
  assert.equal(rowOf(ctx, 'm2').line, undefined)
  inbox.dispose()
})

test('rule 7: an annotator leaving takes its annotations off the rows', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { labels: ['needs-reply'] })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants')
  ctx.removeAnnotator('bronos.fm')
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, undefined)
  assert.deepEqual(rowOf(ctx, 'm1').labels, [])
  assert.deepEqual(ctx.lastState().annotators, [])
  inbox.dispose()
})

test("rule 8, A25: no annotator, or an app whose useAll refuses inbox-annotate: the rows are today's", async () => {
  const items = [item2('m1', { preview: 'raw', labels: ['x'] })]
  const plain = setup({ feeds: { 'bronos.mail': mailFeed(structuredClone(items)) } })
  await plain.inbox.first
  await settle()
  const refusing = setup({ ctxOpts: { noAnnotate: true }, feeds: { 'bronos.mail': mailFeed(structuredClone(items)) } })
  await refusing.inbox.first
  await settle()
  const a = rowOf(plain.ctx, 'm1')
  const b = rowOf(refusing.ctx, 'm1')
  assert.deepEqual(a, b)
  assert.equal('line' in a || 'lineBy' in a, false)
  assert.deepEqual(plain.ctx.lastState().annotators, [])
  assert.deepEqual(refusing.ctx.lastState().annotators, [])
  assert.deepEqual(warns(plain.ctx), [])
  const w = warns(refusing.ctx)
  assert.equal(w.length, 1)
  assert.match(w[0], /annotations: .*does not declare service "inbox-annotate".*previews only/)
  // The refusing app still disposes cleanly: only the feed's subscriptions were made.
  refusing.inbox.dispose()
  assert.equal(refusing.ctx.live().feed, 0)
  plain.inbox.dispose()
})

test('rule 9: the preview is unchanged, a rule on it still holds, and a Jev answer is not asked again for an annotation', async () => {
  const jev = fakeJev(() => 0.95)
  const ctx = fakeCtx({ jev })
  const fm = fakeAnnotator()
  const { inbox, timers } = setup({ ctx, feeds: { 'bronos.mail': mailFeed([item2('m1', { preview: 'Please confirm the rotation' })]) }, annotators: { 'bronos.fm': fm } })
  const boss = { id: 'boss', enabled: true, group: 'now', when: [{ field: 'preview', op: 'contains', value: 'confirm' }], jev: { question: 'Is this urgent?', min: 0.8 } }
  await inbox.saveSettings({ ...S.defaults(), rules: [boss, ...S.defaults().rules] })
  await inbox.first
  await settle()
  timers.fire()
  await settle()
  assert.equal(jev.calls.length, 1)
  assert.equal(groupOf(ctx, 'm1'), 'now')
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { line: 'Dana wants a confirmation', labels: ['needs-reply'] }))
  await settle()
  timers.fire()
  await settle()
  assert.equal(jev.calls.length, 1, 'same title, preview and rev: the cached answer')
  assert.equal(rowOf(ctx, 'm1').preview, 'Please confirm the rotation')
  assert.equal(groupOf(ctx, 'm1'), 'now')
  inbox.dispose()
})

test('rule 10: annotation labels join rules and search, de-duplicated case-insensitively, at most 25, the source\'s first', async () => {
  const src = Array.from({ length: 20 }, (_, i) => `s${i}`)
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { labels: ['S0', 'needs-reply', 'b', 'c', 'd'] })])
  const other = fakeAnnotator({ label: 'Other' }, [ann('m1', { line: undefined, labels: ['e', 'f', 'g', 'h', 'i'] })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { labels: src }), item2('m2')]) }, annotators: { 'bronos.fm': fm, 'c.other': other } })
  await inbox.saveSettings({ ...S.defaults(), rules: [needsReplyRule, ...S.defaults().rules] })
  await inbox.first
  await settle()
  const r = rowOf(ctx, 'm1')
  assert.equal(r.labels.length, 25)
  assert.deepEqual(r.labels.slice(0, 20), src, "the source's labels first, unchanged (S0 is s0)")
  // Then by annotator in plugin-id order (bronos.fm before c.other); "S0" is the source's "s0" already.
  assert.deepEqual(r.labels.slice(20), ['needs-reply', 'b', 'c', 'd', 'e'])
  assert.equal(groupOf(ctx, 'm1'), 'now')
  assert.equal(r.reason, 'rule 1: labels has needs-reply')
  assert.equal(groupOf(ctx, 'm2'), 'mail')
  // ccc inbox why reads the same merged labels.
  const why = await ctx.runCli(['why', 'bronos.mail:m1'])
  assert.match(why.stdout, /labels has needs-reply/)
  // Search: an annotation label, and the line (A22); never a stale one.
  await ctx.sendPanel({ type: 'search', query: 'needs-reply' })
  assert.deepEqual(ctx.lastState().search.groups.flatMap((g) => g.rows.map((x) => x.id)), ['m1'])
  await ctx.sendPanel({ type: 'search', query: 'what m1 wants' })
  assert.deepEqual(ctx.lastState().search.groups.flatMap((g) => g.rows.map((x) => x.id)), ['m1'])
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { rev: 'm1-r2', labels: src }))
  await settle()
  await ctx.sendPanel({ type: 'search', query: 'what m1 wants' })
  assert.equal(ctx.lastState().search.count, 0, 'a stale line is not searched')
  inbox.dispose()
})

test('A15: a line-only change redraws without placing again; a labels change places again', async () => {
  const fm = fakeAnnotator()
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { time: NOW - 30 * MIN })]) }, annotators: { 'bronos.fm': fm } })
  await inbox.saveSettings({ ...S.defaults(), rules: [{ id: 'fresh', enabled: true, group: 'now', when: [{ field: 'time', op: 'newerThan', value: 40 }] }, ...S.defaults().rules] })
  await inbox.first
  await settle()
  assert.equal(groupOf(ctx, 'm1'), 'now')
  // Later: the time rule would no longer hold, but a line arriving must not move the row.
  clock.t = NOW + 20 * MIN
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { line: 'first line' }))
  await settle()
  assert.equal(groupOf(ctx, 'm1'), 'now')
  assert.equal(rowOf(ctx, 'm1').line, 'first line')
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { line: 'second line' }))
  await settle()
  assert.equal(groupOf(ctx, 'm1'), 'now')
  assert.equal(rowOf(ctx, 'm1').line, 'second line')
  // A label: the rules run again for it, and now the time rule does not hold.
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { line: 'second line', labels: ['fyi'] }))
  await settle()
  assert.equal(groupOf(ctx, 'm1'), 'mail')
  inbox.dispose()
})

test('A17: a slow annotator does not hold the first paint; its lines fill in when it answers', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1')])
  const release = fm.hold()
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  assert.ok(rowOf(ctx, 'm1'), 'painted')
  assert.equal(rowOf(ctx, 'm1').line, undefined)
  release()
  await settle()
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants')
  inbox.dispose()
})

test('the refresh asks every annotator for its snapshot again', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  fm.annotations = [ann('m1')]
  ctx.clickAction('refresh')
  await settle()
  assert.equal(fm.calls.filter((c) => c[0] === 'snapshot').length, 2)
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants')
  inbox.dispose()
})

test('rule 4 in the host: refusals are counted on the settings page and warned at most once a minute', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1'), 'junk', { source: 'bronos.mail', id: 'm2', rev: 7 }])
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  for (let i = 0; i < 50; i++) ctx.emitAnnotate('bronos.fm', 'annotation', { source: 'bronos.mail', id: '', rev: 'r' })
  await settle()
  assert.equal(warns(ctx).filter((w) => /annotator bronos\.fm/.test(w)).length, 1, 'one warn for the whole burst')
  clock.t += WARN_EVERY_MS
  ctx.emitAnnotate('bronos.fm', 'annotation', null)
  await settle()
  assert.equal(warns(ctx).filter((w) => /annotator bronos\.fm/.test(w)).length, 2)
  const page = ctx.openSettingsPage()
  await page.send({ type: 'ready' })
  assert.deepEqual(page.last('settings').annotators, [{ pluginId: 'bronos.fm', label: 'Summary', count: 1, refused: 53 }])
  assert.equal(rowOf(ctx, 'm1').line, 'What m1 wants', 'the good one still shows')
  inbox.dispose()
})

test('A23: the budget drops the raw previews first and keeps the lines', async () => {
  const big = (id, o) =>
    item2(id, {
      title: `${id} ${'t'.repeat(290)}`,
      preview: 'p'.repeat(1000),
      labels: Array.from({ length: 20 }, (_, i) => `${'l'.repeat(36)}${i}`),
      actions: [{ id: 'open', label: 'Open' }, ...Array.from({ length: 7 }, (_, i) => ({ id: `a${i}`, label: 'x'.repeat(40) }))],
      ...o,
    })
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => big(`${prefix}${i}`, { time: NOW - i * MIN, read: i % 2 === 0 }))
  const feeds = { 'bronos.mail': many('m', 500), 'bronos.chat': many('c', 500), 'bronos.jira': many('j', 500) }
  const all = Object.entries(feeds).flatMap(([source, items]) => items.map((it) => ann(it.id, { source, line: 'w'.repeat(200), labels: ['needs-reply', 'a', 'b', 'c', 'd'] })))
  const fm = fakeAnnotator({ label: 'Summary' }, all)
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed(feeds['bronos.mail']), 'bronos.chat': fakeFeedV2(CHAT, feeds['bronos.chat']), 'bronos.jira': fakeFeedV2(JIRA, feeds['bronos.jira']) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  const s = ctx.lastState()
  assert.ok(JSON.stringify(s).length <= 800 * 1024)
  assert.match(s.limited, /too large to show in full/)
  const shown = s.groups.flatMap((g) => g.rows)
  assert.ok(shown.length > 0)
  assert.ok(shown.every((r) => r.preview === undefined && r.line === 'w'.repeat(200) && r.lineBy === 'bronos.fm'))
  assert.equal(ctx.logs.filter((l) => l[0] === 'error').length, 0)
  inbox.dispose()
})

test('A28: ccc inbox list shows a row\'s line under it, with who wrote it', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { line: 'Dana wants a confirmation' })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  const out = (await ctx.runCli(['list'])).stdout
  assert.match(out, /Item m1 .*\n {5}line: Dana wants a confirmation \(by bronos\.fm\)\n/)
  assert.equal((out.match(/line:/g) || []).length, 1, 'm2 has none')
  inbox.dispose()
})

// ---- the store (lib/annotations.js) ----

function store(o = {}) {
  const ctx = fakeCtx()
  for (const [id, a] of Object.entries(o.annotators || {})) ctx.addAnnotator(id, a)
  const changes = []
  const live = new Set(o.live || [])
  const t = { now: o.now ?? NOW }
  const s = createAnnotations(ctx.services.useAll('inbox-annotate'), { log: ctx.log, callMs: 200, now: () => t.now, isLive: (k) => live.has(k), onChange: (keys) => changes.push([...keys].sort()) })
  return { ctx, s, changes, live, t }
}
const mk = (id) => keyOf('bronos.mail', id)

test('store: events during a pending snapshot are applied after it, in order; an event before onChange joins its provider', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1', { line: 'from snapshot' })])
  const release = fm.hold()
  const { ctx, s } = store({ annotators: { 'bronos.fm': fm } })
  void s.start()
  await settle()
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1', { line: 'newer event' }))
  await settle()
  assert.deepEqual(s.at(mk('m1')), [], 'nothing applied while the snapshot is pending')
  release()
  await settle()
  assert.equal(s.at(mk('m1'))[0].annotation.line, 'newer event', 'the older snapshot never overwrites a newer event')
  // A provider that emits before the set's onChange announces it.
  const late = fakeAnnotator({ label: 'Late' }, [])
  ctx.addAnnotator('a.late', late)
  ctx.emitAnnotate('a.late', 'annotation', ann('m1', { line: 'late' }))
  await settle()
  assert.deepEqual(s.at(mk('m1')).map((x) => x.pluginId), ['a.late', 'bronos.fm'])
  assert.equal(late.calls.filter((c) => c[0] === 'snapshot').length, 1)
  s.dispose()
})

test('store: onChange names the changed keys; a repeat of the same annotation changes nothing', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [ann('m1'), ann('m2')])
  const { ctx, s, changes } = store({ annotators: { 'bronos.fm': fm } })
  await s.start()
  await settle()
  assert.ok(changes.some((c) => c.join() === [mk('m1'), mk('m2')].sort().join()))
  changes.length = 0
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m1'))
  await settle()
  assert.deepEqual(changes, [], 'same rev, line and labels')
  ctx.emitAnnotate('bronos.fm', 'sync', { annotations: [ann('m2'), ann('m3')] })
  await settle()
  assert.deepEqual(changes, [[mk('m1'), mk('m3')].sort()], 'old and new keys whose annotation differs')
  changes.length = 0
  ctx.removeAnnotator('bronos.fm')
  await settle()
  assert.deepEqual(changes, [[mk('m2'), mk('m3')].sort()])
  s.dispose()
})

test('rule 4, A18: the 5,001st annotation drops the oldest whose item Inbox does not hold, then the oldest held one', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, Array.from({ length: 5000 }, (_, i) => ann(`m${i}`)))
  const { ctx, s } = store({ annotators: { 'bronos.fm': fm }, live: [mk('m0'), mk('m1')] })
  await s.start()
  await settle()
  assert.equal(s.list()[0].count, 5000)
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m5000'))
  await settle()
  assert.equal(s.list()[0].count, 5000)
  assert.equal(s.at(mk('m0')).length, 1, 'held: Inbox shows its item')
  assert.equal(s.at(mk('m1')).length, 1)
  assert.equal(s.at(mk('m2')).length, 0, 'the oldest unmatched one went')
  assert.equal(s.at(mk('m5000')).length, 1)
  // An update re-inserts: m3 becomes the newest, so m4 is dropped next.
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m3', { line: 'updated' }))
  ctx.emitAnnotate('bronos.fm', 'annotation', ann('m5001'))
  await settle()
  assert.equal(s.at(mk('m3')).length, 1)
  assert.equal(s.at(mk('m4')).length, 0)
  assert.equal(s.list()[0].overCap, 2)
  s.dispose()
})

test('store: a snapshot over 5,000 keeps the first 5,000; a malformed sync keeps the set; a failed snapshot is an error line', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, Array.from({ length: 5003 }, (_, i) => ann(`m${i}`)))
  const { ctx, s } = store({ annotators: { 'bronos.fm': fm } })
  await s.start()
  await settle()
  assert.equal(s.list()[0].count, 5000)
  assert.equal(s.list()[0].overCap, 3)
  assert.equal(s.at(mk('m4999')).length, 1)
  assert.equal(s.at(mk('m5000')).length, 0)
  ctx.emitAnnotate('bronos.fm', 'sync', { items: [] })
  await settle()
  assert.equal(s.list()[0].count, 5000, 'a sync Inbox cannot read changes nothing')
  assert.equal(s.list()[0].refused, 1)
  fm.throwOn = 'snapshot'
  await s.refresh()
  assert.match(s.list()[0].error, /^Summary: snapshot broke/)
  assert.equal(s.list()[0].count, 5000, 'kept')
  s.dispose()
})

test('store: a describe that fails falls back to a name from the plugin id', async () => {
  const fm = fakeAnnotator({ label: 'Summary' }, [])
  fm.throwOn = 'describe'
  const { s } = store({ annotators: { 'bronos.fm': fm } })
  await s.start()
  await settle()
  assert.equal(s.label('bronos.fm'), 'fm')
  assert.equal(s.label('nobody'), null)
  s.dispose()
})
