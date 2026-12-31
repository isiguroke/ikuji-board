import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWiki, splitLines } from '../functions/api/data.js';
import { wikiChange, onRequestGet, onRequestPost } from '../functions/api/wiki.js';

// 本物と同じ確かめ方（Cloudflare Access の署名）を通すための、テスト用の鍵
const b64 = (x) => Buffer.from(x).toString('base64url');
async function access(team = 'team.test') {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name:'RSASSA-PKCS1-v1_5', modulusLength:2048, publicExponent:new Uint8Array([1, 0, 1]), hash:'SHA-256' }, true, ['sign', 'verify']);
  const head = b64(JSON.stringify({ alg:'RS256', kid:'k' })) + '.' + b64(JSON.stringify({ aud:['aud'], iss:'https://' + team, exp:Date.now() / 1000 + 600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(head));
  return { token:head + '.' + b64(sig), keys:[{ ...await crypto.subtle.exportKey('jwk', publicKey), kid:'k' }] };
}

const FILE = ['# 家のメモ', '', '## Wi-Fi', 'SSID: home', 'パスワード: abc', '', '## 宅配ボックス', '```', '## これは見出しではない', '```', '番号: 1234', ''];
const run = (lines, body) => wikiChange(body)(lines, parseWiki(lines.join('\n')));

test('「## 見出し」ごとにページにし、コードブロックの中は見出しにしない', () => {
  const { pages } = parseWiki(FILE.join('\n'));
  assert.deepEqual(pages.map(p => [p.title, p.body, p.line]), [
    ['Wi-Fi', 'SSID: home\nパスワード: abc', 2],
    ['宅配ボックス', '```\n## これは見出しではない\n```\n番号: 1234', 6],
  ]);
});

test('追加・編集・削除で、ほかのページを変えない', () => {
  const lines = FILE.slice();
  assert.ok(run(lines, { action:'add', title:'ゴミの日', body:'燃える: 月・木\r\n' }).message);
  assert.deepEqual(lines.slice(-4), ['', '## ゴミの日', '燃える: 月・木', '']);
  const wifi = parseWiki(lines.join('\n')).pages[0];
  assert.ok(run(lines, { action:'edit', original:wifi, title:'Wi-Fi', body:'SSID: home2' }).message);
  assert.deepEqual(lines.slice(0, 5), ['# 家のメモ', '', '## Wi-Fi', 'SSID: home2', '']);
  const box = parseWiki(lines.join('\n')).pages[1];
  const r = run(lines, { action:'delete', originals:[box] });
  assert.ok(r.message && r.removed > 0);
  assert.deepEqual(parseWiki(lines.join('\n')).pages.map(p => p.title), ['Wi-Fi', 'ゴミの日']);
  assert.equal(lines.join('\n').includes('\n\n\n'), false);
});

test('追加は after のページのすぐ下に、なければいちばん下に', () => {
  const titles = (lines) => parseWiki(lines.join('\n')).pages.map(p => p.title);
  for (const [after, want] of [['Wi-Fi', ['Wi-Fi', '新', '宅配ボックス']], ['宅配ボックス', ['Wi-Fi', '宅配ボックス', '新']], ['もうない', ['Wi-Fi', '宅配ボックス', '新']]]) {
    const lines = FILE.slice();
    run(lines, { action:'add', title:'新', body:'n', after });
    assert.deepEqual(titles(lines), want);
    assert.equal(lines.join('\n').includes('\n\n\n'), false);
  }
  const tight = ['## A', 'a', '## B', 'b'];
  run(tight, { action:'add', title:'新', body:'n', after:'B' });
  run(tight, { action:'add', title:'新2', body:'n', after:'A' });
  assert.deepEqual(tight, ['## A', 'a', '', '## 新2', 'n', '', '## B', 'b', '', '## 新', 'n', '']);
});

test('空のファイルには大見出しから作る', () => {
  const lines = splitLines('');
  run(lines, { action:'add', title:'Wi-Fi', body:'SSID: home' });
  assert.deepEqual(lines, ['# 家のメモ', '', '## Wi-Fi', 'SSID: home', '']);
});

test('書き換えられていたら conflict、同じ見出しや見出しになる行は保存しない', () => {
  const lines = FILE.slice();
  const wifi = parseWiki(lines.join('\n')).pages[0];
  lines[3] = 'SSID: other';
  assert.equal(run(lines, { action:'edit', original:wifi, title:'Wi-Fi', body:'x' }).error.code, 'conflict');
  assert.equal(run(lines, { action:'add', title:'宅配ボックス', body:'' }).error.code, 'wiki_duplicate');
  assert.equal(wikiChange({ action:'add', title:'A', body:'## B' }).error.code, 'wiki_bad_body');
  assert.equal(wikiChange({ action:'add', title:'A', body:'```' }).error.code, 'wiki_bad_body');
  assert.equal(wikiChange({ action:'add', title:' ', body:'' }).error.code, 'wiki_no_title');
  assert.equal(wikiChange({ action:'nope' }), null);
});

test('まとめて削除は1回で行い、1つでも変わっていればどれも消さない', () => {
  const make = () => ['# 家のメモ', '', '## A', 'a', '', '## B', 'b', '', '## C', 'c', ''];
  const [a, b, c] = parseWiki(make().join('\n')).pages;
  const lines = make();
  assert.equal(run(lines, { action:'delete', originals:[a, c] }).message, 'Wiki: A、C を削除（ボードから）');
  assert.deepEqual(lines, ['# 家のメモ', '', '## B', 'b', '']);
  const kept = make();
  assert.equal(run(kept, { action:'delete', originals:[a, { ...b, body:'x' }] }).error.code, 'conflict');
  assert.deepEqual(kept, make());
  const all = ['## A', 'a'];
  run(all, { action:'delete', originals:parseWiki(all.join('\n')).pages });
  assert.deepEqual(all, ['# 家のメモ', '']);
  assert.equal(wikiChange({ action:'delete', originals:[] }), null);
});

test('並べ替えは中身を変えず、顔ぶれが違っていれば conflict', () => {
  const make = () => ['# 家のメモ', '', '## A', 'a', '', '', '## B', '```', '## x', '```', '', '## C', 'c'];
  const lines = make(), old = parseWiki(lines.join('\n')).pages;
  assert.ok(run(lines, { action:'order', titles:['C', 'A', 'B'] }).message);
  assert.deepEqual(lines, ['# 家のメモ', '', '## C', 'c', '', '## A', 'a', '', '## B', '```', '## x', '```', '']);
  assert.deepEqual(parseWiki(lines.join('\n')).pages.map(p => [p.title, p.body]), [2, 0, 1].map(i => [old[i].title, old[i].body]));
  for (const titles of [['A', 'B'], ['A', 'B', 'D'], ['A', 'A', 'B'], ['A', 'B', 'C', 'C']]) {
    const kept = make();
    assert.equal(run(kept, { action:'order', titles }).error.code, 'conflict');
    assert.deepEqual(kept, make());
  }
  assert.equal(run(make(), { action:'order', titles:['A', 'B', 'C'] }).unchanged, true);
  assert.equal(wikiChange({ action:'order', titles:[] }), null);
});

test('消したページを、元の場所に中身を変えずに戻す', () => {
  const old = parseWiki(FILE.join('\n')).pages;
  // 先頭・いちばん下・コードの中に「## 」があるページ・1枚だけのとき
  for (const [i, before] of [[0, '宅配ボックス'], [1, undefined]]) {
    const lines = FILE.slice();
    run(lines, { action:'delete', originals:[old[i]] });
    assert.ok(run(lines, { action:'restore', title:old[i].title, body:old[i].body, before }).message);
    assert.deepEqual(lines, FILE);
  }
  const one = ['# 家のメモ', '', '## ' + 'あ'.repeat(60), 'a', ''], kept = one.slice(), page = parseWiki(one.join('\n')).pages[0];
  run(one, { action:'delete', originals:[page] });
  run(one, { action:'restore', title:page.title, body:page.body, before:'もうない' });
  assert.deepEqual(one, kept);
  assert.equal(run(one, { action:'restore', title:page.title, body:'x' }).error.code, 'wiki_duplicate');
  assert.equal(wikiChange({ action:'restore', title:'A', body:'a\n## B' }), null);
  assert.equal(wikiChange({ action:'restore', title:'A\n## B', body:'' }), null);
});

test('画像は wiki.md と同じ場所の wiki-images/ に置いて読む。おかしな名前・中身は GitHub に送らない', async (t) => {
  const real = globalThis.fetch, calls = [], { token, keys } = await access();
  t.after(() => { globalThis.fetch = real; });
  let status = 201;
  globalThis.fetch = async (url, o = {}) => { if (String(url).startsWith('https://team.test/')) return Response.json({ keys }); calls.push([o.method || 'GET', String(url), o.body]); return new Response(o.method === 'HEAD' ? null : 'x', { status: o.method === 'PUT' ? status : 200 }); };
  const env = { ACCESS_TEAM_DOMAIN:'team.test', ACCESS_AUD:'aud', TASKS_GITHUB_REPO:'a/b', WIKI_GITHUB_PATH:'home/wiki.md' }, name = '0123456789abcdef-16x12.jpg';
  const post = (body, ua = '') => onRequestPost({ env, request:new Request('https://x.test/api/wiki', { method:'POST', headers:{ 'content-type':'application/json', 'user-agent':ua, 'Cf-Access-Jwt-Assertion':token }, body:JSON.stringify({ action:'image', ...body }) }) });
  const get = (q, ua = '') => onRequestGet({ env, request:new Request('https://x.test/api/wiki?image=' + encodeURIComponent(q), { headers:{ 'user-agent':ua, 'Cf-Access-Jwt-Assertion':token } }) });
  assert.equal((await post({ name, data:'/9j/AAAA' })).status, 200);
  assert.equal(calls[0][0], 'PUT');
  assert.equal(calls[0][1], 'https://api.github.com/repos/a/b/contents/home/wiki-images/' + name);
  assert.equal(JSON.parse(calls[0][2]).content, '/9j/AAAA');
  status = 422; // もうある = 前に送れていた
  assert.equal((await post({ name, data:'/9j/AAAA' })).status, 200);
  const res = await get(name, 'AquosFamilyBoard/1'); // テレビでも見られる
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  calls.length = 0;
  for (const bad of [{ name:'../wiki.md', data:'/9j/AAAA' }, { name, data:'PHN2Zz4=' }, { name }]) assert.equal((await post(bad)).status, 400);
  assert.equal((await get('../wiki.md')).status, 400);
  assert.equal((await post({ name, data:'/9j/AAAA' }, 'AquosFamilyBoard/1')).status, 403); // テレビからは書けない
  assert.equal((await onRequestGet({ env, request:new Request('https://x.test/api/wiki?image=' + name) })).status, 401);
  assert.equal(calls.length, 0);
});

test('「テレビに出さない」ページは、テレビには送らない', async (t) => {
  const real = globalThis.fetch, { token, keys } = await access('team2.test');
  t.after(() => { globalThis.fetch = real; });
  // 鍵は1時間覚えられるので、前のテストと別のチーム名にする
  const team = 'team2.test', env = { ACCESS_TEAM_DOMAIN:team, ACCESS_AUD:'aud', TASKS_GITHUB_REPO:'a/b' };
  globalThis.fetch = async (url) => String(url).startsWith('https://' + team) ? Response.json({ keys }) : new Response('## Wi-Fi\nx\n\n## 口座情報\n<!-- テレビに出さない -->\n普通 123\n\n## 宅配ボックス\ny\n');
  const get = async (ua) => (await onRequestGet({ env, request:new Request('https://x.test/api/wiki', { headers:{ 'user-agent':ua, 'Cf-Access-Jwt-Assertion':token } }) })).text();
  const tv = await get('AquosFamilyBoard/1');
  assert.deepEqual(JSON.parse(tv).wiki.pages.map(p => p.title), ['Wi-Fi', '宅配ボックス']);
  assert.equal(tv.includes('123'), false);
  assert.equal(JSON.parse(await get('iPhone')).wiki.pages.length, 3);
});

test('「テレビに出さない」は見出しの下の1行に書き、中身には混ぜない', () => {
  const lines = FILE.slice(), pages = () => parseWiki(lines.join('\n')).pages;
  const wifi = pages()[0];
  assert.ok(run(lines, { action:'edit', original:wifi, title:wifi.title, body:wifi.body, tv:false }).message);
  assert.deepEqual(lines.slice(2, 5), ['## Wi-Fi', '<!-- テレビに出さない -->', 'SSID: home']);
  const off = pages()[0];
  assert.deepEqual([off.tv, off.body, pages()[1].tv], [false, wifi.body, true]);
  // tv を知らない古い画面からの編集で、テレビに出るようになってしまわない
  assert.equal(run(lines, { action:'edit', original:{ line:off.line, title:off.title, body:off.body }, title:off.title, body:'x' }).error.code, 'conflict');
  assert.equal(run(lines, { action:'edit', original:off, title:off.title, body:off.body, tv:false }).unchanged, true);
  // 並べ替え・削除して戻しても、そのまま
  run(lines, { action:'order', titles:['宅配ボックス', 'Wi-Fi'] });
  assert.equal(pages()[1].tv, false);
  const kept = lines.slice();
  run(lines, { action:'delete', originals:[pages()[1]] });
  assert.ok(run(lines, { action:'restore', title:off.title, body:off.body, tv:false }).message);
  assert.deepEqual(lines, kept);
  run(lines, { action:'edit', original:pages()[1], title:off.title, body:off.body, tv:true });
  assert.equal(lines.join('\n').includes('テレビに出さない'), false);
  run(lines, { action:'add', title:'空', body:'', tv:false });
  assert.deepEqual([pages()[2].tv, pages()[2].body], [false, '']);
});
