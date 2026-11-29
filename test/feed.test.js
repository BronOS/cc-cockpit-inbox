'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { CAPS, describeOf, itemOf, syncOf, goneOf, featuresOf, actReplyOf } = require('../dist/lib/feed')
const { NOW } = require('./fakes')

test('describeOf keeps a good answer and falls back on junk', () => {
  assert.deepEqual(describeOf({ label: 'Chat', badge: 'chat', color: 'green', kind: 'chat' }, 'bronos.chat'), { label: 'Chat', badge: 'CHAT', color: 'green', kind: 'chat' })
  assert.deepEqual(describeOf(null, 'acme.forge'), { label: 'forge', badge: 'FEED', color: 'grey', kind: 'other' })
  const odd = describeOf({ label: 'x'.repeat(100), badge: 'TOOLONG', color: 'url(javascript:1)', kind: 'weird' }, 'p')
  assert.equal(odd.label.length, CAPS.label)
  assert.equal(odd.badge.length, CAPS.badge)
  assert.equal(odd.color, 'grey')
  assert.equal(odd.kind, 'other')
})

test('features', () => {
  assert.deepEqual([...featuresOf(['markRead', 'other', 5, '', 'markRead', 'a\nb'])], ['markRead', 'other', 'a b'])
  assert.equal(featuresOf(Array.from({ length: 100 }, (_, i) => `f${i}`)).size, 32)
  assert.equal([...featuresOf(['x'.repeat(100)])][0].length, CAPS.labelLen)
  assert.deepEqual([...featuresOf('x')], [])
})

const v2 = (id, extra = {}) => ({ id, rev: 'r1', title: `title ${id}`, time: NOW, read: false, actions: [{ id: 'open', label: 'Open' }], ...extra })

test('describeOf: scope is cut to 120 and left out when absent or not a string', () => {
  assert.equal(describeOf({ label: 'Mail', scope: 'unread + read of the last 14 days' }, 'p').scope, 'unread + read of the last 14 days')
  assert.equal(describeOf({ label: 'Mail', scope: 'x'.repeat(300) }, 'p').scope.length, CAPS.scope)
  assert.equal('scope' in describeOf({ label: 'Mail', scope: 5 }, 'p'), false)
})

test('itemOf keeps a full valid item', () => {
  const { item, refused } = itemOf(v2('a', { preview: 'p', from: { name: 'N', address: 'n@example.com' }, to: 'direct', mentionsMe: true, place: { kind: 'project', name: 'APP', status: 'Open' }, labels: ['assigned'], read: true }))
  assert.equal(refused, 0)
  assert.deepEqual(item, { id: 'a', rev: 'r1', title: 'title a', time: NOW, mentionsMe: true, read: true, preview: 'p', from: { name: 'N', address: 'n@example.com' }, to: 'direct', place: { kind: 'project', name: 'APP', status: 'Open' }, labels: ['assigned'], actions: [{ id: 'open', label: 'Open' }] })
})

test('itemOf: titles and previews are cut and flattened to one line; names and places are cut', () => {
  const { item } = itemOf(v2('a', { title: `a\n\n  b\t${'x'.repeat(400)}`, preview: `${'y '.repeat(800)}`, from: { name: 'n'.repeat(500), address: 'a'.repeat(500) }, place: { kind: 'channel', name: 'c'.repeat(500), status: 's'.repeat(500) } }))
  assert.equal(item.title.length, CAPS.title)
  assert.ok(item.title.startsWith('a b '))
  assert.equal(item.preview.length, CAPS.preview)
  assert.equal(item.from.name.length, CAPS.name)
  assert.equal(item.from.address.length, CAPS.address)
  assert.equal(item.place.name.length, CAPS.name)
  assert.equal(item.place.status.length, CAPS.placeStatus)
})

test('itemOf: bad or missing id, rev, title or time refuses the item', () => {
  for (const bad of [null, 5, [], {}, v2('a', { id: '' }), v2('a', { id: 'x'.repeat(201) }), v2('a', { id: 'a\nb' }), v2('a', { id: 7 }), v2('a', { rev: '' }), v2('a', { rev: undefined }), v2('a', { title: '  ' }), v2('a', { title: 3 }), v2('a', { time: 0 }), v2('a', { time: -1 }), v2('a', { time: NaN }), v2('a', { time: Infinity }), v2('a', { time: '5' })]) {
    assert.deepEqual(itemOf(bad), { item: null, refused: 1 })
  }
  assert.equal(itemOf(v2('a', { id: 'x'.repeat(200) })).refused, 0)
  assert.equal(itemOf(v2('a', { rev: 'r'.repeat(300) })).item.rev.length, CAPS.rev)
})

test('itemOf: read is boolean or null; optional fields of the wrong type are left out; unknown fields dropped', () => {
  assert.equal(itemOf(v2('a', { read: 'yes' })).item.read, null)
  assert.equal(itemOf(v2('a', { read: null })).item.read, null)
  const { item } = itemOf(v2('a', { to: 'everyone', mentionsMe: 'yes', from: 5, place: { kind: 'planet', name: 'x' }, preview: 7, level: 'urgent', extra: { a: 1 } }))
  assert.equal(item.to, undefined)
  assert.equal(item.mentionsMe, false)
  assert.equal(item.from, undefined)
  assert.equal(item.place, undefined)
  assert.equal(item.preview, undefined)
  assert.equal('level' in item, false)
  assert.equal('extra' in item, false)
})

test('itemOf: labels are capped at 20, compared case-insensitively, one line each', () => {
  const labels = ['Alert', 'alert', 'x'.repeat(100), '', 5, ...Array.from({ length: 40 }, (_, i) => `l${i}`)]
  const { item } = itemOf(v2('a', { labels }))
  assert.equal(item.labels.length, CAPS.labels)
  assert.equal(item.labels[0], 'Alert')
  assert.equal(item.labels[1].length, CAPS.labelLen)
  assert.equal(item.labels.filter((l) => l.toLowerCase() === 'alert').length, 1)
  assert.deepEqual(itemOf(v2('a', { labels: 'alert' })).item.labels, [])
})

test('itemOf: actions are capped at 8, ids match the pattern, labels 1-40, duplicates dropped', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `act${i}`, label: `Act ${i}` }))
  assert.equal(itemOf(v2('a', { actions: many })).item.actions.length, CAPS.actions)
  const { item } = itemOf(v2('a', { actions: [{ id: 'Open', label: 'x' }, { id: '1a', label: 'x' }, { id: 'a_b', label: 'x' }, { id: 'a'.repeat(41), label: 'x' }, { id: 'ok-1', label: '' }, { id: 'ok-2', label: 'y'.repeat(80) }, { id: 'ok-2', label: 'dup' }, { id: 'markRead', label: 'Read' }, null, 'open'] }))
  assert.deepEqual(item.actions.map((a) => a.id), ['ok-2', 'markRead'])
  assert.equal(item.actions[0].label.length, CAPS.actionLabel)
  assert.deepEqual(itemOf(v2('a', { actions: undefined })).item.actions, [])
})

test('itemOf: prototype keys never reach the result', () => {
  const raw = JSON.parse('{"id":"p","rev":"r","title":"t","time":5,"__proto__":{"to":"cc"},"constructor":"x","from":{"__proto__":{"name":"evil"}},"labels":["__proto__","constructor"],"actions":[{"id":"open","label":"Open","__proto__":{"x":1}}]}')
  const { item } = itemOf(raw)
  assert.equal(item.to, undefined)
  assert.equal(item.from, undefined)
  assert.equal(Object.getPrototypeOf(item), Object.prototype)
  assert.equal(({}).to, undefined)
  assert.deepEqual(item.labels, ['__proto__', 'constructor'])
  assert.deepEqual(item.actions, [{ id: 'open', label: 'Open' }])
})

test('syncOf: items, state, message and asOf; unknown state reads ok; message cut', () => {
  const r = syncOf({ items: [v2('a'), v2('b')], state: 'signedOut', message: 'm'.repeat(500), asOf: NOW })
  assert.deepEqual(r.items.map((i) => i.id), ['a', 'b'])
  assert.equal(r.state, 'signedOut')
  assert.equal(r.message.length, CAPS.message)
  assert.equal(r.asOf, NOW)
  assert.equal(r.refused, 0)
  assert.equal(r.overCap, 0)
  assert.equal(syncOf({ items: [], state: 'weird' }).state, 'ok')
  assert.equal(syncOf({ items: [] }).asOf, null)
  assert.equal('message' in syncOf({ items: [] }), false)
})

test('syncOf: a malformed answer is a source error with no items', () => {
  for (const bad of [null, 'junk', 5, [], {}, { items: 'no' }, { items: {} }]) {
    const r = syncOf(bad)
    assert.equal(r.state, 'error')
    assert.deepEqual(r.items, [])
    assert.ok(r.message)
  }
})

test('syncOf: refused items and duplicate ids are counted; the first duplicate wins', () => {
  const r = syncOf({ items: [v2('a', { title: 'first' }), v2('a', { title: 'second' }), null, { id: 'b' }, v2('c')] })
  assert.deepEqual(r.items.map((i) => i.title), ['first', 'title c'])
  assert.equal(r.refused, 3)
})

test('syncOf: past 1000 items the newest by time stay and the rest are counted', () => {
  const items = Array.from({ length: 1005 }, (_, i) => v2(`i${i}`, { time: 1000 + i }))
  const r = syncOf({ items })
  assert.equal(r.items.length, CAPS.perSource)
  assert.equal(r.overCap, 5)
  assert.equal(Math.min(...r.items.map((i) => i.time)), 1005)
  assert.equal(r.items[0].id, 'i1004')
})

test('syncOf: a huge array is bounded, not fully parsed', () => {
  const items = Array.from({ length: 5000 }, (_, i) => v2(`i${i}`, { time: 1 + i }))
  const r = syncOf({ items })
  assert.equal(r.items.length, CAPS.perSource)
  assert.equal(r.overCap, 4000)
})

test('syncOf: prototype keys in the answer and items do not leak', () => {
  const r = syncOf(JSON.parse('{"items":[{"id":"a","rev":"r","title":"t","time":5,"__proto__":{"read":true}}],"__proto__":{"state":"error"},"constructor":{}}'))
  assert.equal(r.state, 'ok')
  assert.equal(r.items[0].read, null)
  assert.deepEqual(syncOf(JSON.parse('{"__proto__":{"items":[]}}')).state, 'error')
})

test('goneOf: ids are validated, deduplicated and capped at 500, with counts', () => {
  assert.deepEqual(goneOf({ ids: ['a', 'b', 'a'] }), { ids: ['a', 'b'], refused: 0, overCap: 0 })
  assert.deepEqual(goneOf({ ids: ['a', '', 5, 'x\ny', 'x'.repeat(201), null] }), { ids: ['a'], refused: 5, overCap: 0 })
  const many = goneOf({ ids: Array.from({ length: 520 }, (_, i) => `i${i}`) })
  assert.equal(many.ids.length, CAPS.gone)
  assert.equal(many.overCap, 20)
  for (const bad of [null, 'a', 5, {}, { ids: 'a' }]) assert.deepEqual(goneOf(bad), { ids: [], refused: 1, overCap: 0 })
  assert.deepEqual(goneOf(JSON.parse('{"__proto__":{"ids":["a"]}}')).ids, [])
})

test('goneOf: empty list refused, over-cap counts only valid unique ids, scan is bounded', () => {
  assert.deepEqual(goneOf({ ids: [] }), { ids: [], refused: 1, overCap: 0 })
  const mixed = goneOf({ ids: [...Array.from({ length: 500 }, (_, i) => `i${i}`), '', 5, 'i0', 'i499', 'extra'] })
  assert.equal(mixed.ids.length, 500)
  assert.deepEqual([mixed.refused, mixed.overCap], [2, 1])
  const huge = goneOf({ ids: Array.from({ length: 5000 }, (_, i) => `i${i % 600}`) })
  assert.equal(huge.ids.length, 500)
  assert.equal(huge.overCap, 100)
  assert.equal(huge.refused, 3000)
})

test('actReplyOf: ok, failure message capped to one line of 300, junk is a failure', () => {
  assert.deepEqual(actReplyOf({ ok: true, extra: 1 }), { ok: true })
  assert.deepEqual(actReplyOf({ ok: false }), { ok: false })
  const r = actReplyOf({ ok: false, message: `a\nb${'x'.repeat(400)}` })
  assert.equal(r.ok, false)
  assert.equal(r.message.length, CAPS.message)
  assert.ok(!r.message.includes('\n'))
  for (const bad of [null, 'ok', { ok: 'yes' }, [], {}]) assert.equal(actReplyOf(bad).ok, false)
})

// ---- the annotate contract (inbox-annotate v1) ----

const { ANN_CAPS, labelsOf, annotatorDescOf, annotationOf, annotationsOf, clearedOf } = require('../dist/lib/feed')
const good = (o = {}) => ({ source: 'bronos.mail', id: 'm1', rev: 'r1', line: 'Dana wants a confirmation', labels: ['needs-reply'], ...o })

test('annotationOf: a good one; unknown fields dropped, who annotated is never read from the data', () => {
  assert.deepEqual(annotationOf({ ...good(), annotator: 'a.first', pluginId: 'a.first', html: '<b>x</b>' }), {
    annotation: { source: 'bronos.mail', id: 'm1', rev: 'r1', line: 'Dana wants a confirmation', labels: ['needs-reply'] },
    refused: 0,
  })
  // No line: labels only. No labels: an empty list.
  assert.deepEqual(annotationOf(good({ line: undefined, labels: undefined })).annotation, { source: 'bronos.mail', id: 'm1', rev: 'r1', labels: [] })
})

test('rule 4: annotationOf cuts strings at their caps and refuses a bad key, a non-object and a non-string rev whole', () => {
  const long = annotationOf(good({ line: `a\n\tb ${'x'.repeat(500)}` })).annotation
  assert.equal(long.line.length, ANN_CAPS.line)
  assert.ok(long.line.startsWith('a b x') && long.line.endsWith('…'), 'one line, cut at the end')
  assert.deepEqual(annotationOf(good({ labels: ['a', 'b', 'c', 'd', 'e', 'f'] })).annotation.labels, ['a', 'b', 'c', 'd', 'e'], 'at most 5')
  assert.deepEqual(annotationOf(good({ labels: ['A', 'a', 7, '', 'x'.repeat(60)] })).annotation.labels, ['A', `${'x'.repeat(CAPS.labelLen - 1)}…`], 'as source labels')
  const bel = String.fromCharCode(7)
  for (const bad of [null, 'x', [], 5, good({ id: '' }), good({ id: `a${bel}b` }), good({ id: 'x'.repeat(CAPS.id + 1) }), good({ source: 7 }), good({ rev: 7 }), good({ rev: '   ' }), good({ rev: undefined })]) {
    assert.deepEqual(annotationOf(bad), { annotation: null, refused: 1 }, JSON.stringify(bad))
  }
})

test('rule 4: hostile prototype keys reach nothing', () => {
  const raw = JSON.parse('{"source":"bronos.mail","id":"m1","rev":"r1","__proto__":{"line":"injected","labels":["x"]},"constructor":{"prototype":{"polluted":true}}}')
  assert.deepEqual(annotationOf(raw).annotation, { source: 'bronos.mail', id: 'm1', rev: 'r1', labels: [] })
  const inherited = Object.create({ line: 'from the prototype', labels: ['p'] })
  Object.assign(inherited, { source: 'bronos.mail', id: 'm1', rev: 'r1' })
  assert.deepEqual(annotationOf(inherited).annotation, { source: 'bronos.mail', id: 'm1', rev: 'r1', labels: [] }, 'own properties only')
  assert.equal({}.polluted, undefined)
})

test('the rev is read as the item rev is, so an exact echo always compares equal', () => {
  const rev = `a  b\t${'x'.repeat(150)}`
  assert.equal(annotationOf(good({ rev })).annotation.rev, itemOf({ id: 'm1', rev, title: 't', time: NOW, actions: [] }).item.rev)
})

test('annotationsOf: the first of a duplicate key wins, past 5,000 counted, junk refused, a malformed answer is null', () => {
  const s = annotationsOf({ annotations: [good(), good({ line: 'second' }), 'junk', good({ id: 'm2' })] })
  assert.deepEqual(s.annotations.map((a) => [a.id, a.line]), [['m1', 'Dana wants a confirmation'], ['m2', 'Dana wants a confirmation']])
  assert.equal(s.refused, 2)
  assert.equal(s.overCap, 0)
  const big = annotationsOf({ annotations: Array.from({ length: ANN_CAPS.held + 3 }, (_, i) => good({ id: `m${i}` })) })
  assert.equal(big.annotations.length, ANN_CAPS.held)
  assert.equal(big.annotations.at(-1).id, `m${ANN_CAPS.held - 1}`, 'the first 5,000 stay')
  assert.equal(big.overCap, 3)
  for (const bad of [null, [], { annotations: 'x' }, { items: [] }]) assert.equal(annotationsOf(bad).annotations, null)
  assert.deepEqual(annotationsOf({ annotations: [] }), { annotations: [], refused: 0, overCap: 0 }, 'an empty set is a real answer (Paused)')
})

test('clearedOf: 1-500 keys, bad ones refused, duplicates folded', () => {
  const k = (id, source = 'bronos.mail') => ({ source, id })
  assert.deepEqual(clearedOf({ keys: [k('m1'), k('m1'), k(''), 'x', k('m2', 5)] }), { keys: [k('m1')], refused: 3, overCap: 0 })
  assert.deepEqual(clearedOf({ keys: [] }), { keys: [], refused: 1, overCap: 0 })
  assert.deepEqual(clearedOf(null), { keys: [], refused: 1, overCap: 0 })
  const many = clearedOf({ keys: Array.from({ length: 502 }, (_, i) => k(`m${i}`)) })
  assert.equal(many.keys.length, ANN_CAPS.cleared)
  assert.equal(many.overCap, 2)
})

test('annotatorDescOf: a label 1-24, else a name from the plugin id; labelsOf takes a cap', () => {
  assert.deepEqual(annotatorDescOf({ label: 'Summary', badge: 'x' }, 'bronos.fm'), { label: 'Summary' })
  assert.deepEqual(annotatorDescOf({ label: '' }, 'bronos.fm'), { label: 'fm' })
  assert.deepEqual(annotatorDescOf(null, 'bronos.fm'), { label: 'fm' })
  assert.equal(annotatorDescOf({ label: 'x'.repeat(40) }, 'p').label.length, CAPS.label)
  assert.equal(labelsOf(Array.from({ length: 30 }, (_, i) => `l${i}`)).length, CAPS.labels, 'the feed default stays 20')
  assert.equal(labelsOf(Array.from({ length: 30 }, (_, i) => `l${i}`), ANN_CAPS.merged).length, 25)
})
