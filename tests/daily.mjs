import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDaily, getDaily } from '../functions/api/data.js';

test('ミルク量に母乳や搾母乳を含めず、睡眠を分に変換する', () => {
  assert.deepEqual(parseDaily([
    '| 日付 | 授乳回数 | 内訳 | 睡眠 | おむつ | おしっこ | うんち | ほか |',
    '| 2026-12-01 | 2 | 母乳 1（30ml）、ミルク 1（80ml）、搾母乳 2（60ml） | 12時間05分（4） | 7 | 6 | 2 | メモ |',
    '| 2026-12-02 | 1 | 母乳 1 | — | 1 | 1 | 0 | — |',
  ].join('\n')), [
    {date:'2026-12-01', ml:80, formula:1, breast:1, expressed:2, expressedMl:60, sleep:725, pee:6, poop:2},
    {date:'2026-12-02', ml:0, formula:0, breast:1, expressed:0, expressedMl:0, sleep:null, pee:1, poop:0},
  ]);
});

test('月をまたぐ7日間だけを返す', async t => {
  const row = date => '| ' + date + ' | 0 | — | — | 1 | 1 | 0 | — |';
  t.mock.method(globalThis, 'fetch', async url => new Response(
    (url.endsWith('2026-11.md') ? ['2026-11-25','2026-11-26'] : ['2026-12-02','2026-12-03']).map(row).join('\n')
  ));
  const rows = await getDaily({BIRTHDAY_GITHUB_REPO:'sample/family'}, '2026-12-02');
  assert.deepEqual(rows.map(r => r.date), ['2026-11-26','2026-12-02']);
});
