import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsBetween, parseTasks, splitLines } from '../functions/api/data.js';
import { setWhoMany } from '../functions/api/tasks.js';

test('BYDAY と BYMONTHDAY が両方ある繰り返しは、両方に当てはまる日だけ', () => {
  // 小型不燃ごみ（第1・第3水曜）の前の晩: 火曜で、1〜6日・14〜20日・月末
  const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', 'SUMMARY:明日のごみ：小型不燃ごみ',
    'DTSTART:20261215T145900Z', 'DTEND:20261215T150000Z',
    'RRULE:FREQ=MONTHLY;BYDAY=TU;BYMONTHDAY=1,2,3,4,5,6,14,15,16,17,18,19,20,-1',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const from = Date.parse('2026-12-14T00:00:00+09:00'), to = Date.parse('2027-02-01T00:00:00+09:00');
  const days = eventsBetween(ics, from, to, 'Asia/Tokyo')
    .map((e) => new Date(e.start + 9 * 3600000).toISOString().slice(0, 10));
  assert.deepEqual(days, ['2026-12-15', '2027-01-05', '2027-01-19']);
});

test('買い物は、担当を変えずに並べ替えられる', () => {
  const lines = splitLines('- [ ] 洗濯\n\n## 買い物\n- [ ] 牛乳\n- [ ] 卵\n- [ ] パン\n');
  const t = parseTasks(lines.join('\n'));
  const pan = t.items.find((x) => x.text === 'パン');
  const r = setWhoMany([{ line: pan.line, text: 'パン', who: '', before: '牛乳' }])(lines);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(lines.slice(3, 6), ['- [ ] パン', '- [ ] 牛乳', '- [ ] 卵']);
  // 担当を付けたり、やることの間へ移したりはできない
  const l2 = splitLines('- [ ] 洗濯\n\n## 買い物\n- [ ] 牛乳\n');
  assert.ok(setWhoMany([{ line: 3, text: '牛乳', who: '夫' }])(l2).error);
  assert.ok(setWhoMany([{ line: 3, text: '牛乳', who: '', before: '洗濯' }])(l2).error);
});

test('タスクを別のタスクの子にする', async () => {
  const { setWhoMany, addTask, checkAdd } = await import('../functions/api/tasks.js');
  const lines = splitLines('- [ ] 保育園の申し込み\n  - [ ] 就労証明書\n- [ ] 🔜 書類を出す 妻 📅 2026-12-30\n- [ ] 洗濯\n\n## 買い物\n- [ ] 牛乳\n');
  const r = setWhoMany([{ line: 2, text: '書類を出す', who: '妻', under: '保育園の申し込み' }])(lines);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(lines.slice(0, 4), ['- [ ] 保育園の申し込み', '  - [ ] 就労証明書', '  - [ ] 書類を出す 妻 📅 2026-12-30', '- [ ] 洗濯']);
  // 子を持つタスク・買い物との間は子にできない
  assert.ok(setWhoMany([{ line: 0, text: '保育園の申し込み', who: '', under: '洗濯' }])(lines.slice()).error);
  assert.ok(setWhoMany([{ line: 3, text: '洗濯', who: '', under: '牛乳' }])(lines.slice()).error);
  // 追加でも子にできる
  const add = checkAdd({ text: '印鑑', later: false });
  const l2 = lines.slice();
  const a = addTask({ ...add, under: '保育園の申し込み' })(l2, parseTasks(l2.join('\n')));
  assert.ok(!a.error, JSON.stringify(a));
  assert.equal(l2[3], '  - [ ] 印鑑');
  assert.equal(parseTasks(l2.join('\n')).items.find((x) => x.text === '印鑑').parent, 0);
});

test('編集で親を付け替える・外す', async () => {
  const { editTask, checkAdd } = await import('../functions/api/tasks.js');
  const src = '- [ ] 🔜 申し込み\n  - [ ] 証明書 夫\n- [ ] 洗濯\n- [ ] 掃除\n';
  const run = (lines, old, under) => editTask(old, checkAdd({ text: old.text, who: old.who, memo: '' }), under)(lines, parseTasks(lines.join('\n')));
  // 子を親から外す: 元の親の後ろへ、「これから」の印を引き継いで
  let l = splitLines(src);
  let r = run(l, { line: 1, text: '証明書', group: '', under: '申し込み', who: '夫', due: null, memo: '', later: false }, '');
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 3), ['- [ ] 🔜 申し込み', '- [ ] 🔜 証明書 夫', '- [ ] 洗濯']);
  // ふつうのタスクを子にする
  l = splitLines(src);
  r = run(l, { line: 3, text: '掃除', group: '', under: '', who: '', due: null, memo: '', later: false }, '洗濯');
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(2, 4), ['- [ ] 洗濯', '  - [ ] 掃除']);
  // 子を別の親へ
  l = splitLines(src);
  r = run(l, { line: 1, text: '証明書', group: '', under: '申し込み', who: '夫', due: null, memo: '', later: false }, '掃除');
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 4), ['- [ ] 🔜 申し込み', '- [ ] 洗濯', '- [ ] 掃除', '  - [ ] 証明書 夫']);
});

test('子をドラッグで動かす（別の親へ・子の中で並べ替え・親から外す）', () => {
  const src = '- [ ] 申し込み\n  - [ ] 証明書 夫\n  - [ ] 印鑑\n- [ ] 洗濯\n- [ ] 掃除\n';
  let l = splitLines(src);
  let r = setWhoMany([{ line: 2, text: '印鑑', who: '', from: '申し込み', under: '申し込み', before: '証明書' }])(l);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 3), ['- [ ] 申し込み', '  - [ ] 印鑑', '  - [ ] 証明書 夫']);
  l = splitLines(src);
  r = setWhoMany([{ line: 1, text: '証明書', who: '夫', from: '申し込み', under: '掃除' }])(l);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 5), ['- [ ] 申し込み', '  - [ ] 印鑑', '- [ ] 洗濯', '- [ ] 掃除', '  - [ ] 証明書 夫']);
  l = splitLines(src);
  r = setWhoMany([{ line: 1, text: '証明書', who: '妻', later: true, from: '申し込み', before: '掃除' }])(l);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 5), ['- [ ] 申し込み', '  - [ ] 印鑑', '- [ ] 洗濯', '- [ ] 🔜 証明書 妻', '- [ ] 掃除']);
  l = splitLines(src);
  r = setWhoMany([{ line: 2, text: '印鑑', who: '', later: false, from: '申し込み' }])(l);
  assert.ok(!r.error, JSON.stringify(r));
  assert.deepEqual(l.slice(0, 4), ['- [ ] 申し込み', '  - [ ] 証明書 夫', '- [ ] 印鑑', '- [ ] 洗濯']);
});

test('場所（📍）を読み書きする', async (t) => {
  const { editTask, checkAdd, placeName } = await import('../functions/api/tasks.js');
  const { mapUrl } = await import('../functions/api/data.js');
  const one = (x) => parseTasks(x).items[0];
  const url = 'https://www.google.com/maps/place/A/data=!3d2024-01-01%28x%29';
  assert.deepEqual(one('- [ ] 健診 夫 📅 2027-01-20 📍 [駅前](' + url + ') ⏳ 手帳 📍 x'),
    { text: '健診', due: '2027-01-20', group: '', line: 0, who: '夫', memo: '手帳 📍 x', place: { name: '駅前', url }, sub: [] });
  assert.deepEqual(one('- [ ] 健診 📍 駅前').place, { name: '駅前', url: '' });
  assert.equal(one('- [ ] 健診 📍 [罠](https://evil.example/)').place.url, '');
  for (const bad of ['javascript:alert(1)', 'http://maps.app.goo.gl/x', 'https://maps.app.goo.gl.evil.example/x', 'https://www.google.com/url?q=x', 'https://a@maps.app.goo.gl/x']) assert.equal(mapUrl(bad), null);
  assert.equal(mapUrl('https://www.google.com/maps/place/(A)'), 'https://www.google.com/maps/place/%28A%29');

  // 編集: 付ける・残す（場所を知らない画面）・外す・ほかで変わっていたら conflict
  const old = { line: 0, text: '健診', group: '', under: '', who: '', due: null, memo: '手帳', later: false };
  const run = (src, o, body, keep) => { const l = [src], e = checkAdd({ text: '健診', who: '', memo: '手帳', ...body }); if (keep) delete e.place; const r = editTask(o, e)(l, parseTasks(src)); return r.error ? r.error.code : l[0]; };
  assert.equal(run('- [ ] 健診 ⏳ 手帳', { ...old, place: null }, { place: { name: '駅前', url } }), '- [ ] 健診 📍 [駅前](' + url + ') ⏳ 手帳');
  assert.equal(run('- [ ] 健診 📍 駅前 ⏳ 手帳', old, { memo: 'カード' }, true), '- [ ] 健診 📍 駅前 ⏳ カード');
  assert.equal(run('- [ ] 健診 📍 駅前 ⏳ 手帳', { ...old, place: { name: '駅前', url: '' } }, { place: null }), '- [ ] 健診 ⏳ 手帳');
  assert.equal(run('- [ ] 健診 📍 駅裏 ⏳ 手帳', { ...old, place: { name: '駅前', url: '' } }, { place: null }), 'conflict');
  assert.equal(checkAdd({ text: 'a', place: { name: '', url: 'https://evil.example/' } }).error.code, 'bad_place');
  // 担当を変えても、場所は残る
  const l = ['- [ ] 健診 📍 駅前'];
  assert.ok(!setWhoMany([{ line: 0, text: '健診', who: '妻' }])(l).error);
  assert.equal(l[0], '- [ ] 健診 妻 📍 駅前');

  // 短いリンクから名前を調べる。Google マップ以外へは転送を追わない
  const seen = [];
  let to = 'https://www.google.com/maps/place/%E9%A7%85%E5%89%8D+%E5%8C%BB%E9%99%A2/@35,135';
  t.mock.method(globalThis, 'fetch', async (u) => { seen.push(u); return new Response(null, { status: 302, headers: { location: to } }); });
  assert.equal(await placeName('https://maps.app.goo.gl/abc'), '駅前 医院');
  assert.equal(await placeName('https://www.google.com/maps?q=' + encodeURIComponent('駅前医院, 〒100-0001 東京都')), '駅前医院');
  to = 'https://evil.example/maps/place/x';
  assert.equal(await placeName('https://maps.app.goo.gl/abc'), '');
  assert.deepEqual(seen, ['https://maps.app.goo.gl/abc', 'https://maps.app.goo.gl/abc']);
});
