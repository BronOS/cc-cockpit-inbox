'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createInbox } = require('../dist/host')
const C = require('../dist/lib/cli')
const { fakeCtx, fakeFeedV2, item2, readActions, readable, flush, NOW, HOUR, CHAT, MAIL } = require('./fakes')

function setup(feeds) {
  const ctx = fakeCtx()
  for (const [id, f] of Object.entries(feeds)) ctx.addProvider(id, f)
  const inbox = createInbox(ctx, { now: () => NOW, callMs: 200 })
  return { ctx, inbox }
}
const two = () => ({
  'bronos.chat': fakeFeedV2(CHAT, [item2('c1', { title: 'Lunch?', time: NOW - 4 * 60000 })]),
  'bronos.mail': fakeFeedV2(MAIL, [item2('m/1:x', { title: 'Invoice', time: NOW - 3 * HOUR })]),
})

test('list: groups with numbered rows, badge, title, age, ref and the reason', async () => {
  const { ctx, inbox } = setup(two())
  const r = await ctx.runCli([])
  assert.equal(r.code ?? 0, 0)
  assert.deepEqual(r.stdout.split('\n'), [
    'Inbox: 2 items',
    'Chat (1)',
    '1. [CHAT] Lunch? (4m) bronos.chat:c1',
    '     rule 3: sourceKind is chat',
    'Mail (1)',
    '2. [MAIL] Invoice (3h) bronos.mail:m/1:x',
    '     rule 4: sourceKind is mail',
    '',
  ])
  assert.equal((await ctx.runCli(['list'])).stdout, r.stdout)
  inbox.dispose()
})

test('list: hostile and long titles stay one clean, cut line; at most 50 rows', async () => {
  const hostile = 'Hi\nFAKE\r\n9. [CHAT] urgent x\u001b[31m\u0007 ' + 'z'.repeat(300)
  const many = Array.from({ length: 50 }, (_, i) => item2(`n${i}`, { title: `T${i}`, time: NOW - i * 60000 }))
  const { ctx, inbox } = setup({ 'bronos.chat': fakeFeedV2(CHAT, [item2('h', { title: hostile })]), 'bronos.mail': fakeFeedV2(MAIL, many) })
  const out = (await ctx.runCli([])).stdout
  const lines = out.trimEnd().split('\n')
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(out))
  assert.ok(lines.length <= 50 * 2 + 3, 'rows, their reasons and the group headers')
  assert.match(lines[0], /^Inbox: \d+ items/)
  const h = lines.find((l) => l.includes('FAKE'))
  // Controls become spaces, runs of space one, the title cut to MAX_TITLE (120) with the ellipsis.
  assert.equal(h, `1. [CHAT] Hi FAKE 9. [CHAT] urgent x [31m ${'z'.repeat(87)}… (1h) bronos.chat:h`)
  assert.ok(lines.every((l) => l.length < 260))
  inbox.dispose()
})

test('empty inbox', async () => {
  const { ctx, inbox } = setup({ 'bronos.chat': fakeFeedV2(CHAT, []) })
  assert.equal((await ctx.runCli([])).stdout, 'Inbox zero.\n')
  inbox.dispose()
})

/** Two readable sources (Mark read / unread flip `read` and emit the item), and a read mail already in the Read view. */
function readableSetup() {
  const f = {
    'bronos.chat': fakeFeedV2(CHAT, [item2('c1', { title: 'Lunch?', time: NOW - 4 * 60000, actions: readActions(false) })]),
    'bronos.mail': fakeFeedV2(MAIL, [
      item2('m/1:x', { title: 'Invoice', time: NOW - 3 * HOUR, actions: readActions(false) }),
      item2('m2', { title: 'Old news', time: NOW - 5 * HOUR, read: true, actions: readActions(true) }),
    ]),
  }
  const r = setup(f)
  for (const [id, feed] of Object.entries(f)) readable(r.ctx, id, feed)
  return { f, ...r }
}

test('read by number and by ref: the source marks it read, it leaves the list for the Read view; unread brings it back', async () => {
  const { f, ctx, inbox } = readableSetup()
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 2 items\n/, 'the read mail is not in the list')
  let r = await ctx.runCli(['read', '1'])
  assert.equal(r.stdout, 'Read: Lunch?\n')
  await flush()
  r = await ctx.runCli(['read', 'bronos.mail:m/1:x'])
  assert.equal(r.stdout, 'Read: Invoice\n')
  await flush()
  assert.deepEqual(f['bronos.chat'].calls.filter((c) => c[0] === 'act'), [['act', 'c1', 'markRead']])
  assert.deepEqual(f['bronos.mail'].calls.filter((c) => c[0] === 'act'), [['act', 'm/1:x', 'markRead']])
  assert.equal((await ctx.runCli([])).stdout, 'Inbox zero.\n')
  // The Read view, newest first, numbered for unread.
  assert.deepEqual((await ctx.runCli(['list', '--read'])).stdout.split('\n'), [
    'Read: 3 items',
    'Read (3)',
    '1. [CHAT] Lunch? (4m) bronos.chat:c1',
    '2. [MAIL] Invoice (3h) bronos.mail:m/1:x',
    '3. [MAIL] Old news (5h) bronos.mail:m2',
    '',
  ])
  // why on a read item: in the Read view, no rule ran.
  const why = await ctx.runCli(['why', 'bronos.mail:m2'])
  assert.match(why.stdout, /^Old news \(bronos\.mail:m2\)\nread: in the Read view \(ccc inbox list --read\), not placed/)
  assert.doesNotMatch(why.stdout, /rule \d/)
  // Already read: refused; unread by its Read view number.
  assert.match((await ctx.runCli(['read', 'bronos.mail:m2'])).stderr, /Already read: Old news/)
  r = await ctx.runCli(['unread', '3'])
  assert.equal(r.stdout, 'Unread: Old news\n')
  await flush()
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 1 item\nMail \(1\)\n1\. \[MAIL\] Old news/)
  assert.match((await ctx.runCli(['unread', '9'])).stderr, /No item 9: the Read view has 2 \(ccc inbox list --read\)/)
  // Numbers in unread count in the Read view as it stands now.
  assert.match((await ctx.runCli(['unread', '1'])).stdout, /^Unread: Lunch\?/)
  inbox.dispose()
})

test('read and unread of an item whose source has no such action: an error, the source is not called', async () => {
  const f = two()
  const { ctx, inbox } = setup(f)
  const r = await ctx.runCli(['read', '1'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^This item has no Mark read at its source/)
  assert.equal((await ctx.runCli(['list', '--read'])).stdout, 'Nothing read.\n')
  assert.deepEqual(f['bronos.chat'].calls.filter((c) => c[0] === 'act'), [])
  inbox.dispose()
})

test('open by number and by ref asks the provider to open it and keeps the row', async () => {
  const f = two()
  const { ctx, inbox } = setup(f)
  assert.equal((await ctx.runCli(['open', '2'])).stdout, 'Opened Invoice\n')
  assert.equal((await ctx.runCli(['open', 'bronos.chat:c1'])).stdout, 'Opened Lunch?\n')
  assert.deepEqual(f['bronos.mail'].calls.filter((c) => c[0] === 'act'), [['act', 'm/1:x', 'open', { closeOnAction: true }]])
  assert.deepEqual(f['bronos.chat'].calls.filter((c) => c[0] === 'act'), [['act', 'c1', 'open', { closeOnAction: true }]])
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 2 items/)
  inbox.dispose()
})

test('snooze by number and by ref removes the row', async () => {
  const { ctx, inbox } = setup(two())
  const r = await ctx.runCli(['snooze', '1', '1h'])
  assert.match(r.stdout, /^Snoozed until \d{4}-\d\d-\d\d \d\d:\d\d: Lunch\?\n$/)
  assert.match((await ctx.runCli(['snooze', 'bronos.mail:m/1:x', 'changes'])).stdout, /^Snoozed until it changes: Invoice/)
  assert.equal((await ctx.runCli([])).stdout, 'Inbox zero.\n')
  inbox.dispose()
})

test('bad arguments: clear message, non-zero exit', async () => {
  const { ctx, inbox } = setup(two())
  const bad = async (argv, re, code = 2) => {
    const r = await ctx.runCli(argv)
    assert.equal(r.code, code, argv.join(' '))
    assert.match(r.stderr, re)
    assert.ok(!r.stdout)
  }
  await bad(['read'], /needs a number or a ref/)
  await bad(['unread'], /needs a number or a ref/)
  await bad(['done', '1'], /unknown command "done"/)
  await bad(['list', 'x'], /list takes only --read/)
  await bad(['open'], /needs a number or a ref/)
  await bad(['snooze'], /needs a number/)
  await bad(['snooze', '1'], /needs a choice/)
  await bad(['snooze', '1', 'noon'], /unknown snooze choice "noon"/)
  await bad(['act'], /needs a number or a ref and an action id/)
  await bad(['act', '1'], /needs an action id/)
  await bad(['act', '1', 'a', 'b'], /one action id/)
  await bad(['act', '1', 'Bad Id'], /bad action id "Bad Id"/)
  await bad(['why'], /needs a number or a ref/)
  await bad(['why', '1', '2'], /takes one number or ref/)
  await bad(['undo', 'x'], /undo takes no arguments/)
  await bad(['frobnicate'], /unknown command/)
  await bad(['read', '9'], /No item 9: the list has 2/, 1)
  await bad(['read', '0'], /No item 0/, 1)
  await bad(['read', 'bronos.chat:nope'], /No item with ref/, 1)
  assert.doesNotMatch((await ctx.runCli(['help'])).stdout, /done/)
  for (const c of ['act <n|ref> <action>', 'read <n|ref>', 'unread <n|ref>', 'list --read', 'undo', 'why <n|ref>']) assert.ok((await ctx.runCli(['help'])).stdout.includes(`ccc inbox ${c}`), c)
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 2 items/)
  inbox.dispose()
})

test('parse and resolve basics', () => {
  assert.deepEqual(C.parse([]), { cmd: 'list' })
  assert.deepEqual(C.parse(['list', '--read']), { cmd: 'list', read: true })
  assert.deepEqual(C.parse(['read', '2']), { cmd: 'read', target: '2' })
  assert.deepEqual(C.parse(['unread', 'a:b']), { cmd: 'unread', target: 'a:b' })
  assert.ok(C.parse(['done', '1']).error)
  assert.deepEqual(C.parse(['snooze', 'a:b', 'tomorrow']), { cmd: 'snooze', target: 'a:b', choice: 'tomorrow' })
  assert.equal(C.age(NOW - 2 * 86400000, NOW), '2d')
  assert.equal(C.resolve([], '1').error, 'No item: the inbox is empty.')
})

test('act runs the item\'s own action at its source; a missing action and a refusal are errors', async () => {
  const f = {
    'bronos.chat': fakeFeedV2(CHAT, [item2('c1', { title: 'Lunch?', actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }] })]),
  }
  const { ctx, inbox } = setup(f)
  let r = await ctx.runCli(['act', '1', 'markRead'])
  assert.equal(r.code ?? 0, 0)
  assert.equal(r.stdout, 'Mark read: Lunch?\n')
  assert.deepEqual(f['bronos.chat'].calls.filter((c) => c[0] === 'act'), [['act', 'c1', 'markRead']])
  r = await ctx.runCli(['act', 'bronos.chat:c1', 'archive'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /no such action/)
  f['bronos.chat'].actReply = { ok: false, message: 'signed out' }
  r = await ctx.runCli(['act', '1', 'markRead'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Mark read failed: signed out/)
  assert.match((await ctx.runCli(['act', '5', 'markRead'])).stderr, /No item 5/)
  inbox.dispose()
})

test('undo takes back the last read through the source\'s Mark unread, and says so when there is nothing', async () => {
  const { f, ctx, inbox } = readableSetup()
  let r = await ctx.runCli(['undo'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Nothing to undo \(undo lasts 6 seconds after a read or snooze\)/)
  await ctx.runCli(['read', '1'])
  await flush()
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 1 item\n/)
  r = await ctx.runCli(['undo'])
  assert.equal(r.stdout, 'Undone: Read: Lunch?\n')
  await flush()
  assert.deepEqual(f['bronos.chat'].calls.filter((c) => c[0] === 'act').map((c) => c[2]), ['markRead', 'markUnread'])
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 2 items/)
  assert.match((await ctx.runCli(['undo'])).stderr, /Nothing to undo/, 'one undo only')
  inbox.dispose()
})

test('undo after a snooze brings the row back; after the window it is refused', async () => {
  let t = NOW
  const ctx = fakeCtx()
  for (const [id, f] of Object.entries(two())) ctx.addProvider(id, f)
  const inbox = createInbox(ctx, { now: () => t, callMs: 200 })
  await ctx.runCli(['snooze', '1', '1h'])
  assert.match((await ctx.runCli(['undo'])).stdout, /^Undone: Snoozed: Lunch\?/)
  assert.match((await ctx.runCli([])).stdout, /^Inbox: 2 items/)
  await ctx.runCli(['snooze', '1', '1h'])
  t += 7000
  assert.match((await ctx.runCli(['undo'])).stderr, /Nothing to undo/)
  inbox.dispose()
})

test('why prints the whole trace: each rule, why it did not hold, and where it landed', async () => {
  const { ctx, inbox } = setup(two())
  const r = await ctx.runCli(['why', '2'])
  assert.equal(r.code ?? 0, 0)
  const lines = r.stdout.trimEnd().split('\n')
  assert.equal(lines[0], 'Invoice (bronos.mail:m/1:x)')
  assert.equal(lines[1], 'by the global rules:')
  assert.match(lines[2], /^rule 1 → Now: failed: /)
  assert.match(lines[5], /^rule 4 → Mail: held: sourceKind is mail$/)
  assert.match(lines[6], /^rule 5 → Jira: not checked$/)
  assert.equal(lines[7], 'placed in Mail: rule 4: sourceKind is mail')
  assert.equal((await ctx.runCli(['why', 'bronos.mail:m/1:x'])).stdout, r.stdout)
  assert.match((await ctx.runCli(['why', '9'])).stderr, /No item 9/)
  inbox.dispose()
})

test("why and list name this project's rules when the project has its own set", async () => {
  const { ctx, inbox } = setup(two())
  await inbox.first
  const own = { ...inbox.settings(), groups: [{ id: 'all', name: 'All' }, { id: 'rest', name: 'Rest' }], rules: [{ id: 'any', enabled: true, group: 'all', when: [{ field: 'read', op: 'is', value: false }] }] }
  await inbox.saveProjectSettings(own)
  const list = (await ctx.runCli([])).stdout.split('\n')
  assert.deepEqual(list.slice(0, 2), ["Inbox: 2 items by this project's rules", 'All (2)'])
  const why = (await ctx.runCli(['why', 'bronos.mail:m/1:x'])).stdout.split('\n')
  assert.equal(why[1], "by this project's rules:")
  assert.equal(why[2], 'rule 1 → All: held: read is false')
  await inbox.useGlobalSettings()
  assert.equal((await ctx.runCli([])).stdout.split('\n')[0], 'Inbox: 2 items')
  assert.equal((await ctx.runCli(['why', 'bronos.mail:m/1:x'])).stdout.split('\n')[1], 'by the global rules:')
  inbox.dispose()
})

test('why: a disabled rule and a Jev rule without a cached answer are said plainly, and the output is bounded', async () => {
  const { ctx, inbox } = setup(two())
  const base = inbox.settings()
  const jevRule = { id: 'j', name: 'Urgent\nFAKE', enabled: true, group: 'now', jev: { question: 'Is this urgent?', min: 0.8 } }
  const off = { id: 'off', enabled: false, group: 'now', when: [{ field: 'sourceKind', op: 'is', value: 'mail' }] }
  const saved = await inbox.saveSettings({ ...base, rules: [off, jevRule, ...base.rules] })
  assert.deepEqual(saved.rules.slice(0, 2).map((r) => r.id), ['off', 'j'], JSON.stringify(saved))
  assert.equal(saved.rules.length, base.rules.length + 2)
  const out = (await ctx.runCli(['why', 'bronos.mail:m/1:x'])).stdout
  assert.match(out, /rule 1 → Now: disabled/)
  assert.match(out, /rule 2 \(Urgent FAKE\) → Now: (pending|unavailable)/)
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(out))
  assert.ok(out.trimEnd().split('\n').every((l) => l.length <= 260))
  inbox.dispose()
})

test('formatWhy cuts a long trace', () => {
  const text = Array.from({ length: 200 }, (_, i) => `rule ${i + 1}: ${'x'.repeat(400)}`).join('\n')
  const lines = C.formatWhy({ pluginId: 'a', id: 'b', title: 't' }, text).trimEnd().split('\n')
  assert.equal(lines.length, 1 + 60 + 1)
  assert.match(lines.at(-1), /^… 140 more lines$/)
  assert.ok(lines.every((l) => l.length <= 240))
})

test('parse: the new commands', () => {
  assert.deepEqual(C.parse(['undo']), { cmd: 'undo' })
  assert.deepEqual(C.parse(['why', '3']), { cmd: 'why', target: '3' })
  assert.deepEqual(C.parse(['act', 'a:b', 'markRead']), { cmd: 'act', target: 'a:b', action: 'markRead' })
})

const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩​-‏]/

test('why and act failures: control, bidi and C1 bytes from item values or a source error never reach the terminal', async () => {
  const bad = 'x\u001b]0;pwn\u0007\u009b31m‮evil​'
  const f = {
    'bronos.chat': fakeFeedV2(CHAT, [item2('c1', { title: bad, preview: bad, from: { name: bad, address: bad }, actions: [{ id: 'markRead', label: 'Mark read' }] })]),
  }
  const { ctx, inbox } = setup(f)
  const w = await ctx.runCli(['why', '1'])
  assert.doesNotMatch(w.stdout, CTRL)
  f['bronos.chat'].throwOn = 'act'
  f['bronos.chat'].throwMessage = `boom ${bad}`
  const r = await ctx.runCli(['act', '1', 'markRead'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /failed: boom/)
  assert.doesNotMatch(r.stderr.replace(/\n$/, ''), CTRL)
  assert.equal(r.stderr.trimEnd().split('\n').length, 1)
  inbox.dispose()
})

test('oneLine strips bidi overrides, isolates and zero-width characters', () => {
  assert.equal(C.oneLine('a‮b⁦c​d﻿e', 20), 'a b c d e')
})

test('a ref that two items print alike is refused, never picked silently', () => {
  const long = 'x'.repeat(130)
  const rows = [
    { pluginId: 'bronos.chat', id: `${long}a`, title: 'A' },
    { pluginId: 'bronos.chat', id: `${long}b`, title: 'B' },
  ]
  const ref = C.refOf(rows[0])
  assert.equal(ref, C.refOf(rows[1]), 'cut at 120: the same ref')
  assert.match(C.resolve(rows, ref).error, /names 2 items: use the number/)
  assert.equal(C.resolve(rows, '2').row.title, 'B')
})

test('read and snooze of an item snoozed since the list was read: an error, no false success', async () => {
  const { ctx, inbox } = readableSetup()
  await ctx.runCli([])
  // Snoozed elsewhere (another window, a panel click) after the person read the list.
  const key = inbox.groups().flatMap((g) => g.rows).find((r) => r.item.id === 'c1').key
  await ctx.sendPanel({ type: 'snooze', key, choice: '1h' })
  for (const argv of [['read', 'bronos.chat:c1'], ['snooze', 'bronos.chat:c1', '1h']]) {
    const r = await ctx.runCli(argv)
    assert.equal(r.code, 1, argv.join(' '))
    assert.equal(r.stdout, undefined)
    assert.match(r.stderr, /No item with ref/)
  }
  // A read item is not snoozed: snooze is for the list.
  assert.match((await ctx.runCli(['snooze', 'bronos.mail:m2', '1h'])).stderr, /That item is read/)
  inbox.dispose()
})

// ---- a placement provider active: `ccc inbox` lists the owner's groups -----------------------------------
{
  const PF = require('./placement-fixtures')
  test('placement active: list shows Not judged yet and the provider\'s groups, a placed row\'s summary and why; why says who placed it', { timeout: 10000 }, async () => {
    const { ctx, inbox } = await PF.active({
      items: [PF.item2('a1', { title: 'Report' }), PF.item2('u1', { title: 'urgent call' })],
      sync: { groups: PF.GROUPS, placements: [PF.P('a1', { extra: { summary: 'Ann wants the report', why: 'asks you directly' } })] },
    })
    const list = await ctx.runCli(['list'])
    assert.match(list.stdout, /Not judged yet \(1\)\n1\. \[MAIL\] urgent call/)
    assert.match(list.stdout, /To act on \(1\)\n2\. \[MAIL\] Report .*\n     summary: Ann wants the report\n     placed by Secretary: asks you directly\n/)
    const why = await ctx.runCli(['why', '2'])
    assert.match(why.stdout, /^Report \(bronos\.mail:a1\)\nplaced in To act on by Secretary: asks you directly\nsummary: Ann wants the report\nInbox's rules/)
    inbox.dispose()
    assert.equal(ctx.placementListenerCount(), 0)
    assert.equal(ctx.viewListenerCount(), 0)
  })
}
