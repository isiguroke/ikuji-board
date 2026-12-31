import test from 'node:test';
import assert from 'node:assert/strict';
import { editedTimes } from '../functions/api/data.js';

const tz = 'Asia/Tokyo';

test('編集したあとの📅の日時を、やったことの時刻にして並べ直す', () => {
  const history = [
    { kind:'task', text:'買い物', at:'2026-12-31T03:00:00Z', sha:'a' },
    { kind:'cat', text:'トイレ掃除', at:'2026-12-31T02:00:00Z', sha:'b', edited:true },
  ];
  const cats = { items:[{ name:'トイレ掃除', last:'2026-12-31', time:'13:30' }] };
  const out = editedTimes(history, { cat:cats, plant:{ items:[] } }, tz);
  assert.deepEqual(out.map(x => [x.sha, x.at]), [['b', '2026-12-31T04:30:00.000Z'], ['a', '2026-12-31T03:00:00Z']]);
  assert.equal('edited' in out[0], false);
  assert.equal(history[1].at, '2026-12-31T02:00:00Z'); // キャッシュの一覧は書き換えない
});

test('時刻のない植物は日付だけ置き換え、同じ名前が2つなら変えない', () => {
  const plant = { kind:'plant', text:'パキラ', at:'2026-12-31T01:15:00Z', sha:'c', edited:true };
  const one = editedTimes([plant], { plant:{ items:[{ name:'パキラ', last:'2026-12-30', time:null }] } }, tz);
  assert.equal(one[0].at, '2026-12-30T01:15:00.000Z');
  const two = editedTimes([plant], { plant:{ items:[{ name:'パキラ', last:'2026-12-30' }, { name:'パキラ', last:'2026-12-29' }] } }, tz);
  assert.equal(two[0].at, plant.at);
});

test('編集していない済みはそのまま', () => {
  const it = { kind:'cat', text:'水換え', at:'2026-12-31T00:00:00Z', sha:'d' };
  assert.equal(editedTimes([it], { cat:{ items:[{ name:'水換え', last:'2026-12-25', time:'09:00' }] } }, tz)[0].at, it.at);
});
