'use strict'
// The golden scenario: one scripted run of Inbox over fake feeds, an annotator and a Jev rule, recording every
// panel post, badge, header, `inbox` service answer and `new` event, and `ccc inbox` output. Recorded once from
// Inbox 0.5.0 (test/fixtures/golden-0.5.0.json); golden.test.js runs it again on today's code wherever placement is
// not active (no provider, a provider with no groups, an app without `ctx.views`) and wants the same bytes.

const { createInbox } = require('../dist/host')
const S = require('../dist/lib/settings')
const { keyOf } = require('../dist/lib/util')
const { fakeCtx, fakeFeedV2, fakeAnnotator, fakeJev, item2, flush, NOW, HOUR, CHAT, MAIL, JIRA } = require('./fakes')

const MIN = 60000

async function settle() {
  for (let i = 0; i < 20; i++) await flush()
}

/** Timers that never fire on their own (the scenario fires them when it wants). */
function manualTimers() {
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
    fire(maxMs = Infinity) {
      for (const [id, t] of [...list]) {
        if (t.ms > maxMs) continue
        list.delete(id)
        t.fn()
      }
    },
  }
}

/**
 * Runs the scenario on a fresh ctx (`fakeCtx(ctxOpts)`); `prepare(ctx)` may add what a variant needs (a placement
 * provider) before Inbox starts. Resolves the record: plain JSON.
 */
async function runScenario(ctxOpts = {}, prepare = () => {}) {
  const ctx = fakeCtx({ ...ctxOpts, jev: fakeJev((it) => (/deploy/i.test(it.title) ? 0.9 : 0.1)) })
  const clock = { t: NOW }
  const chat = fakeFeedV2(CHAT, [
    item2('c1', { time: NOW - HOUR, extra: { from: { name: 'Ann Example' }, to: 'group', place: { kind: 'channel', name: 'Ops' } } }),
    item2('c2', { time: NOW - 2 * MIN, extra: { mentionsMe: true, to: 'direct' } }),
  ])
  const mail = fakeFeedV2(MAIL, [
    item2('m1', { title: 'Deploy window tonight', preview: 'Can we move it?', actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }] }),
    item2('m2', { read: true, time: NOW - 3 * HOUR }),
    item2('m3', { time: NOW - 5 * MIN, labels: ['billing'] }),
  ])
  const jira = fakeFeedV2(JIRA, [item2('APP-1', { extra: { place: { kind: 'project', name: 'APP', status: 'In Progress' } } })])
  const fm = fakeAnnotator({ label: 'Summary' }, [
    { source: 'bronos.mail', id: 'm1', rev: 'm1-r1', line: 'Ann asks to move the deploy window.', labels: ['needs-reply'] },
    { source: 'bronos.chat', id: 'c1', rev: 'old-rev', line: 'stale line' },
  ])
  ctx.addProvider('bronos.chat', chat)
  ctx.addProvider('bronos.mail', mail)
  ctx.addProvider('bronos.jira', jira)
  ctx.addAnnotator('bronos.fm', fm)
  await prepare(ctx)
  const timers = manualTimers()
  const inbox = createInbox(ctx, { now: () => clock.t, callMs: 200, jevTimers: timers, timers })
  const out = { steps: [] }
  const mark = async (name) => {
    await settle()
    out.steps.push({ name, posts: ctx.posts.length, badges: ctx.badges.length })
  }
  await inbox.first
  await mark('first')
  // A rule set with a Jev question and a label rule, saved like the page saves it.
  await inbox.saveSettings({
    ...S.defaults(),
    groups: [{ id: 'now', name: 'Now', collapsed: false, badge: true }, { id: 'ops', name: 'Ops', collapsed: false, badge: false }, ...S.defaults().groups.filter((g) => g.id !== 'now')],
    rules: [
      { id: 'deploy', enabled: true, group: 'ops', when: [{ field: 'title', op: 'contains', value: 'deploy' }], jev: { question: 'Is this about a deploy?', min: 0.5 } },
      { id: 'reply', enabled: true, group: 'now', when: [{ field: 'labels', op: 'has', value: 'needs-reply' }] },
      ...S.defaults().rules,
    ],
  })
  await mark('rules')
  timers.fire()
  await mark('jev')
  clock.t = NOW + MIN
  ctx.emitFeed('bronos.chat', 'item', item2('c3', { time: NOW + MIN - 1000, title: 'Fresh question', extra: { mentionsMe: true } }))
  await mark('item')
  ctx.emitAnnotate('bronos.fm', 'annotation', { source: 'bronos.chat', id: 'c3', rev: 'c3-r1', line: 'Ann asks a fresh question.', labels: [] })
  await mark('line')
  timers.fire()
  await mark('fresh')
  await ctx.sendPanel({ type: 'hello' })
  await mark('hello')
  await ctx.sendPanel({ type: 'done', key: keyOf('bronos.mail', 'm3') })
  await mark('done')
  await ctx.sendPanel({ type: 'undo' })
  await mark('undo')
  await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.jira', 'APP-1'), choice: '1h' })
  await mark('snooze')
  await ctx.sendPanel({ type: 'search', query: 'deploy' })
  await mark('search')
  await ctx.sendPanel({ type: 'search', query: '' })
  await ctx.sendPanel({ type: 'groupOpen', id: 'rest', open: true })
  await mark('groupOpen')
  await ctx.sendPanel({ type: 'act', key: keyOf('bronos.mail', 'm1'), action: 'markRead' })
  await mark('act')
  mail.actReply = { ok: false, message: 'Gmail said no' }
  await ctx.sendPanel({ type: 'act', key: keyOf('bronos.mail', 'm1'), action: 'markRead' })
  await mark('act refused')
  ctx.emitFeed('bronos.mail', 'gone', { ids: ['m2'] })
  await mark('gone')
  clock.t = NOW + 2 * HOUR
  await inbox.tick()
  await mark('tick')
  out.groups = await ctx.provided.inbox.groups()
  out.cli = {
    list: await ctx.runCli(['list']),
    why: await ctx.runCli(['why', '1']),
  }
  out.posts = ctx.posts
  out.badges = ctx.badges
  out.headers = ctx.headers
  out.emitted = ctx.emitted
  out.notes = ctx.notes
  inbox.dispose()
  return JSON.parse(JSON.stringify(out))
}

module.exports = { runScenario }
