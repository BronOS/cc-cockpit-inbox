'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { search } = require('../dist/lib/search')

const item = (id, o = {}) => ({ source: 'bronos.mail', id, title: `T ${id}`, preview: '', ...o })
const ids = (r) => r.map((x) => x.id)

test('matches each field, case-insensitively', () => {
  const items = [
    item('t', { title: 'Quarterly Report' }),
    item('p', { preview: 'see the INVOICE attached' }),
    item('fn', { from: { name: 'Ada Lovelace' } }),
    item('fa', { from: { address: 'lead@example.com' } }),
    item('pk', { place: { kind: 'space', name: 'Platform Team', status: 'Open' } }),
    item('l', { labels: ['Urgent', 'billing'] }),
    item('none'),
  ]
  assert.deepEqual(ids(search('REPORT', items)), ['t'])
  assert.deepEqual(ids(search('invoice', items)), ['p'])
  assert.deepEqual(ids(search('lovelace', items)), ['fn'])
  assert.deepEqual(ids(search('@example.com', items)), ['fa'])
  assert.deepEqual(ids(search('platform', items)), ['pk'])
  assert.deepEqual(ids(search('open', items)), ['pk'])
  assert.deepEqual(ids(search('urgent', items)), ['l'])
})

test('empty or blank query matches nothing; no regex', () => {
  assert.deepEqual(search('', [item('a')]), [])
  assert.deepEqual(search('   ', [item('a')]), [])
  assert.deepEqual(search('.*', [item('a', { title: 'abc' })]), [])
})

test('read items are found too, in the order given; no Done any more', () => {
  const items = [item('a', { title: 'Plan review', read: true }), item('b', { title: 'Plan other', read: false })]
  const r = search('plan', items)
  assert.deepEqual(r.map((x) => [x.id, x.item.read]), [['a', true], ['b', false]])
  assert.equal('done' in r[0], false)
})

test('an annotator line on the merged item is searched (the host sets it only while it is current)', () => {
  const { search: run } = require('../dist/lib/search')
  const items = [
    { source: 'p.mail', id: 'a', title: 'Re: keys', preview: 'Hi', labels: ['needs-reply'], line: 'Dana wants a confirmation' },
    { source: 'p.mail', id: 'b', title: 'Other', preview: 'Hi', labels: [] },
  ]
  assert.deepEqual(run('confirmation', items).map((h) => h.id), ['a'])
  assert.deepEqual(run('needs-reply', items).map((h) => h.id), ['a'])
  assert.deepEqual(run('hi', items).map((h) => h.id), ['a', 'b'], 'the preview is still searched')
})
