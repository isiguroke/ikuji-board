import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCare } from '../functions/api/data.js';
import { careChange } from '../functions/api/plants.js';

const plant = { action:'add', group:'室内', name:'パキラ', every:7, unit:'d', last:'2026-12-10', time:null };
const read = lines => parseCare(lines.join('\n'));

test('植物を置き場所の下に追加し、既存の行とコードブロックを保つ', () => {
  const lines = ['## 室内', '- ポトス 💧3', '', '## 屋外', '- ハーブ 💧2', ''];
  assert.ok(careChange(plant, 'plants')(lines, read(lines)).message);
  assert.equal(lines[2], '- パキラ 💧7 📅 2026-12-10');
  const original = read(lines).items[1];
  const edit = { ...plant, action:'edit', original, group:'玄関', every:10 };
  lines.push('```', '## 玄関', '```');
  assert.ok(careChange(edit, 'plants')(lines, read(lines)).message);
  assert.deepEqual(lines.slice(-2), ['## 玄関', '- パキラ 💧10 📅 2026-12-10']);
  assert.deepEqual(read(lines).items.map(x=>x.name), ['ポトス','ハーブ','パキラ']);
  assert.equal(careChange(edit, 'plants')(lines, read(lines)).error.code, 'conflict');
});

test('ねこの時間間隔、日時、間隔なしの変更を保存し、競合時は書き込まない', () => {
  const lines = ['## ハチ', ''];
  const cat = { ...plant, name:'トイレ掃除', group:'ハチ', unit:'h', every:12, time:'08:15' };
  assert.ok(careChange(cat, 'cats')(lines, read(lines)).message);
  assert.equal(lines[1], '- トイレ掃除 🔁12時間 📅 2026-12-10 08:15');
  const original = read(lines).items[0];
  const edit = { ...cat, action:'edit', original, name:'掃除', unit:null, every:null, time:null, last:null };
  lines[1] = lines[1].replace('08:15', '09:00');
  assert.equal(careChange(edit, 'cats')(lines, read(lines)).error.code, 'conflict');
  assert.ok(lines[1].endsWith('09:00'));
  edit.original = read(lines).items[0];
  assert.ok(careChange(edit, 'cats')(lines, read(lines)).message);
  assert.equal(lines[1], '- 掃除');
});

test('不正な間隔や日時、改行、同じ場所の重複は保存しない', () => {
  for (const bad of [{every:0},{every:1000},{every:1.5},{last:'2026-02-30'},{time:'24:00'},{group:'室内\n## 外'},{name:'A\n- B'}]) {
    assert.equal(careChange({...plant,...bad}, 'plants'), null);
  }
  const lines = ['## 室内', '- パキラ 💧3'];
  assert.equal(careChange(plant,'plants')(lines,read(lines)).error.code,'duplicate');
  assert.deepEqual(lines,['## 室内','- パキラ 💧3']);
});
