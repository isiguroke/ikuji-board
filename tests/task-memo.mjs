import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTasks } from '../functions/api/data.js';
import { checkAdd, editTask, markDone, setWhoMany } from '../functions/api/tasks.js';

test('編集で分類・字下げ・他の行を保ち、古い内容からの上書きを防ぐ', () => {
  const lines = ['- [ ] 🔜 申請 妻 📅 2027-02-10 ⏳ 出生後', '  * [ ] 書類 夫', '- [ ] 予約'];
  const read = () => parseTasks(lines.join('\n'));
  const [parent, child] = read().items;
  const original = { ...parent, under: '' };
  const edit = checkAdd({ text: '申請', who: '夫', memo: '受取後', due: '2027-03-01', later: true });
  assert.ok(editTask(original, edit)(lines, read()).message);
  assert.equal(lines[0], '- [ ] 🔜 申請 夫 📅 2027-03-01 ⏳ 受取後');
  assert.equal(editTask(original, edit)(lines, read()).error.code, 'conflict');
  const sub = { ...child, under: '申請', memo: '', later: false };
  assert.equal(editTask(sub, checkAdd({text:'予約'}))(lines, read()).error.code, 'duplicate');
  assert.ok(editTask(sub, checkAdd({text:'記入', memo:'到着後'}))(lines, read()).message);
  assert.equal(lines[1], '  * [ ] 記入 ⏳ 到着後');
  assert.equal(lines[2], '- [ ] 予約');
});

test('買い物の期限だけ変更したとき、名前のリンクとメモを残す', () => {
  const lines = ['## 買い物', '- [ ] [ミルク](https://example.org) ⏳  残り1缶'];
  const before = parseTasks(lines.join('\n'));
  const old = { ...before.items[0], who:'', later:false, under:'' };
  const edit = checkAdd({text:'ミルク', due:'2027-01-01', memo:'残り1缶', group:'買い物'});
  assert.ok(editTask(old, edit)(lines, before).message);
  assert.equal(lines[1], '- [ ] [ミルク](https://example.org) 📅 2027-01-01 ⏳  残り1缶');
  assert.ok(checkAdd({text:'ミルク', memo:'改行\n別の行'}).error);
});

test('追加したカードに応じて分類を保存する', () => {
  const task = { text: '申請 夫', due: '2027-02-10' };
  assert.equal(checkAdd(task).line, '- [ ] 申請 夫 📅 2027-02-10');
  assert.equal(checkAdd({ ...task, later: true }).line, '- [ ] 🔜 申請 夫 📅 2027-02-10');
  assert.ok(checkAdd({ ...task, group: '買い物', later: true }).error);
});

test('「これから」への移動と復帰は名前・担当・期限・メモ・子の行を保つ', () => {
  const original = ['- [ ] 手続き 妻 📅 2027-01-20 ⏳ 書類が届いたら', '  - [ ] 確認 夫', '## 買い物', '- [ ] ミルク'];
  const lines = original.slice();
  const op = { line: 0, text: '手続き', who: '妻' };
  assert.ok(setWhoMany([{ ...op, later: true }])(lines).message);
  assert.equal(lines[0], original[0].replace('[ ] ', '[ ] 🔜 '));
  const [parent, child] = parseTasks(lines.join('\n')).items;
  assert.equal(parent.later, true);
  assert.equal(child.parent, parent.line);
  assert.ok(setWhoMany([{ ...op, who: '夫' }])(lines).message);
  assert.equal(lines[0], '- [ ] 🔜 手続き 夫 📅 2027-01-20 ⏳ 書類が届いたら');
  assert.ok(setWhoMany([{ ...op, later: false }])(lines).message);
  assert.deepEqual(lines, original);
  assert.ok(setWhoMany([{ line: 3, text: 'ミルク', who: '', later: true }])(lines).error);
});

test('並べ替えと分類を同時に変更してから完了できる', () => {
  const lines = ['- [ ] 申請 ⏳ 出生後', '- [ ] 🔜 予約'];
  assert.ok(setWhoMany([{ line: 0, text: '申請', who: '', later: true, after: '予約' }])(lines).message);
  assert.deepEqual(lines, ['- [ ] 🔜 予約', '- [ ] 🔜 申請 ⏳ 出生後']);
  assert.ok(markDone(1, '申請', '')(lines, parseTasks(lines.join('\n'))).message);
  assert.equal(lines[1], '- [x] 🔜 申請 ⏳ 出生後');
});

test('期限と条件メモはそれぞれ省略でき、担当は名前の末尾で読む', () => {
  for (const who of ['', '夫', '妻']) {
    for (const due of ['', '2027-01-20']) {
      for (const memo of ['', '出生後', '2027-02-01 に確認 ⏳ 夫']) {
        const line = '- [ ] 申請' + (who && ' ' + who) + (due && ' 📅 ' + due) + (memo && ' ⏳ ' + memo);
        const [it] = parseTasks(line).items;
        assert.equal(it.text, '申請');
        assert.equal(it.who, who || null);
        assert.equal(it.due, due || null);
        assert.equal(it.memo, memo || undefined);
      }
    }
  }
});

test('担当変更、親子の並べ替え、完了でメモの空白や日付も残る', () => {
  const suffix = ' ⏳  書類が届いたら  2027-01-05 妻  ';
  const child = '  - [ ] 記入 妻 📅 2027-01-20 ⏳ 出生後';
  const lines = ['- [ ] 提出 夫' + suffix, child, '- [ ] 予約'];
  const move = setWhoMany([{ line: 0, text: '提出', who: '妻', after: '予約' }]);
  assert.ok(move(lines).message);
  assert.deepEqual(lines, ['- [ ] 予約', '- [ ] 提出 妻' + suffix, child]);
  assert.ok(markDone(1, '提出', '')(lines, parseTasks(lines.join('\n'))).message);
  assert.deepEqual(lines, ['- [ ] 予約', '- [x] 提出 妻' + suffix, child.replace('[ ]', '[x]')]);
});

test('期限とメモがある行で担当を付け外しできる', () => {
  const tail = ' 📅 2027-02-10 ⏳ カードができたら';
  const lines = ['- [ ] 手続き' + tail];
  for (const who of ['夫', '妻', '']) {
    assert.ok(setWhoMany([{ line: 0, text: '手続き', who }])(lines).message);
    assert.equal(lines[0], '- [ ] 手続き' + (who && ' ' + who) + tail);
  }
});
