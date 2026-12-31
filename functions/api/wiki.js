// Cloudflare Pages Function: GET / POST /api/wiki
// 家のメモ（Wiki タブ）。GitHub の wiki.md を、「## 見出し」ごとのページとして読み書きする（形は data.js の parseWiki）。
// Wi-Fi のパスワードなども入るので、/api/data には混ぜず、Wiki タブを開いたときだけ読む。テレビ（AQUOS のアプリ）からは読むだけで、書き込みは受け付けない。
//
// GET: { wiki: { pages: [{ title, body, tv, line, next }] } }（ファイルがまだなければ pages は空）
// POST（JSON）:
//   追加: { "action": "add", "title": "Wi-Fi", "body": "SSID: home\nパスワード: ...", "after": "宅配ボックス" }（after のすぐ下に足す。なければいちばん下）
//   編集: { "action": "edit", "original": { "line": 3, "title": "Wi-Fi", "body": "..." }, "title": "...", "body": "..." }
//   削除: { "action": "delete", "originals": [{ "line": 3, "title": "Wi-Fi", "body": "..." }, ...] }（まとめて1つのコミットで消す）
//   並べ替え: { "action": "order", "titles": ["宅配ボックス", "Wi-Fi", ...] }（全ページの見出しを、新しい順に）
//   元に戻す: { "action": "restore", "title": "Wi-Fi", "body": "...", "before": "宅配ボックス" }（消したページを before の手前に戻す。なければいちばん下）
//   画像: { "action": "image", "name": "0123456789abcdef-1600x1200.jpg", "data": "（JPEG の base64）" }
//     wiki.md と同じ場所の wiki-images/ に置く。本文には ![](wiki-images/名前) と書く。GET /api/wiki?image=名前 で読む
//   追加・編集・元に戻すには "tv": false を付けられる（テレビに出さない。original にも読んだときの tv を入れる）
//   original は読んだときのページ。編集を始めたあとにほかの端末で書き換えられていたら、上書きせずに conflict を返す。
// 返すもの: { ok: true, wiki } か { error: { code }, wiki? }
//
// リポジトリ・ブランチ・トークンはタスクと同じ（TASKS_GITHUB_*）。ファイルのパスは WIKI_GITHUB_PATH（既定 wiki.md）。

import { verifyAccess, wikiConfig, parseWiki, WIKI_TV_OFF } from './data.js';
import { commitFile, json } from './tasks.js';

const MAX_TITLE = 40, MAX_BODY = 5000, MAX_DELETE = 100, MAX_ORDER = 500, MAX_RESTORE = 100000, MAX_IMAGE = 4 * 1024 * 1024;
const IMAGE_NAME = /^[a-z0-9]{6,24}-[1-9]\d{0,3}x[1-9]\d{0,3}\.jpg$/; // index.html の WIKI_IMAGE と同じ
const remember = async () => {}; // 読むたびに GitHub から読み直すので、覚えておかない

function fromTv(request) { return (request.headers.get('user-agent') || '').includes('AquosFamilyBoard/'); }

export async function onRequestGet({ request, env }) {
  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);
  const cfg = wikiConfig(env);
  if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
  if (cfg.error) return json(cfg, 503);
  const image = new URL(request.url).searchParams.get('image');
  if (image !== null) return readImage(cfg, image);
  try {
    const res = await fetch(cfg.url + (cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : ''), { headers: { ...cfg.headers, accept: 'application/vnd.github.raw+json' } });
    if (res.status === 404) return json({ wiki: parseWiki('') }, 200);
    if (!res.ok) return json({ error: { code: res.status === 401 || res.status === 403 ? 'tasks_forbidden' : 'http_' + res.status } }, 502);
    const wiki = parseWiki(await res.text());
    if (fromTv(request)) wiki.pages = wiki.pages.filter((p) => p.tv); // テレビに出さないページは、中身ごと送らない
    return json({ wiki }, 200);
  } catch (e) {
    return json({ error: { code: 'fetch_failed' } }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  // ほかのサイトから送らせないよう、同じページからの JSON だけを受け付ける
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: { code: 'bad_origin' } }, 403);
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: { code: 'bad_request' } }, 400);
  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);
  if (fromTv(request)) return json({ error: { code: 'wiki_tv' } }, 403);
  const cfg = wikiConfig(env);
  if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
  if (cfg.error) return json(cfg, 503);

  const body = await request.json().catch(() => null);
  if (body && body.action === 'image') return saveImage(cfg, body);
  const change = wikiChange(body);
  if (!change || change.error) return json({ error: change ? change.error : { code: 'bad_request' } }, 400);
  return commitFile(cfg, change, parseWiki, remember, 'wiki');
}

function imageUrl(cfg, name) { return cfg.url.replace(/[^/]+$/, 'wiki-images/' + name); }
async function readImage(cfg, name) {
  if (!IMAGE_NAME.test(name)) return json({ error: { code: 'bad_request' } }, 400);
  try {
    const res = await fetch(imageUrl(cfg, name) + (cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : ''), { headers: { ...cfg.headers, accept: 'application/vnd.github.raw+json' } });
    if (!res.ok) return json({ error: { code: 'http_' + res.status } }, res.status === 404 ? 404 : 502);
    // 同じ名前の中身は変わらないので、その端末には覚えさせておく
    return new Response(res.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex' } });
  } catch (e) {
    return json({ error: { code: 'fetch_failed' } }, 502);
  }
}
// 画像を1枚コミットする。名前は端末がでたらめに決めたものなので、もうあれば前に送れていたとみなす（返事だけ届かなかったとき）
async function saveImage(cfg, { name, data }) {
  if (typeof name !== 'string' || !IMAGE_NAME.test(name) || typeof data !== 'string' || data.length > MAX_IMAGE
    || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(data)) return json({ error: { code: 'wiki_bad_image' } }, 400);
  const url = imageUrl(cfg, name);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...cfg.headers, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Wiki: 画像を追加（ボードから）', content: data, ...(cfg.branch ? { branch: cfg.branch } : {}) }),
    }).catch(() => null);
    if (res && res.ok) return json({ ok: true }, 200);
    if (res && res.status === 422) {
      const old = await fetch(url + (cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : ''), { method: 'HEAD', headers: cfg.headers }).catch(() => null);
      if (old && old.ok) return json({ ok: true }, 200);
    }
    if (res && res.status === 409 && attempt === 0) continue; // ほかの書き込みと重なった
    return json({ error: { code: !res ? 'fetch_failed' : res.status === 403 || res.status === 404 ? 'tasks_write_forbidden' : 'http_' + res.status } }, 502);
  }
}

// 見出しと中身を確かめて、整えたものを返す（だめなら { error }）
export function wikiPage(title, body) {
  if (typeof title !== 'string' || typeof body !== 'string') return { error: { code: 'bad_request' } };
  title = title.replace(/\s+/g, ' ').trim();
  if (!title) return { error: { code: 'wiki_no_title' } };
  if (title.length > MAX_TITLE) return { error: { code: 'wiki_title_long' } };
  if (/^#/.test(title)) return { error: { code: 'wiki_bad_title' } };
  const rows = body.replace(/\r\n?/g, '\n').split('\n').map((r) => r.replace(/\s+$/, ''));
  while (rows.length && !rows[0]) rows.shift();
  while (rows.length && !rows[rows.length - 1]) rows.pop();
  body = rows.join('\n');
  if (body.length > MAX_BODY) return { error: { code: 'wiki_body_long' } };
  // 中身の「# 」「## 」は次のページの見出しになってしまうので書かせない。コードブロックは閉じていること
  if (rows.some((r) => /^#{1,2}\s/.test(r))) return { error: { code: 'wiki_bad_body' } };
  if (rows.filter((r) => /^\s*(```|~~~)/.test(r)).length % 2) return { error: { code: 'wiki_bad_body' } };
  return { title, body };
}

// ページ → ファイルの行
function pageLines(title, body, tv) {
  return ['## ' + title].concat(tv === false ? WIKI_TV_OFF : [], body ? body.split('\n') : []);
}

// 読んだときのページ（original）が、いまのファイルのどれか。行がずれただけなら、同じ見出し・中身のものが1つだけのときに使う
function findPage(before, original) {
  if (!original || typeof original !== 'object') return null;
  const same = (p) => p.title === original.title && p.body === original.body && p.tv === (original.tv !== false);
  const byLine = before.pages.find((p) => p.line === original.line);
  if (byLine && same(byLine)) return byLine;
  const all = before.pages.filter(same);
  return all.length === 1 ? all[0] : null;
}

// まとめて消す。1つでも変わっていたら、どれも消さずに conflict
function wikiDelete(originals) {
  if (!Array.isArray(originals) || !originals.length || originals.length > MAX_DELETE) return null;
  return (lines, before) => {
    const olds = originals.map((o) => findPage(before, o));
    if (olds.includes(null) || new Set(olds).size !== olds.length) return { error: { code: 'conflict' } };
    const count = lines.length;
    // 行がずれないよう、下のページから消す
    for (const old of olds.slice().sort((a, b) => b.line - a.line)) lines.splice(old.line, old.next - old.line);
    if (!lines.some((r) => r.trim())) lines.splice(0, lines.length, '# 家のメモ', ''); // 全部消しても空のファイルにはしない
    const names = olds.map((p) => p.title);
    return {
      message: 'Wiki: ' + names.slice(0, 3).join('、') + (names.length > 3 ? ' など' + names.length + '件' : '') + ' を削除（ボードから）',
      removed: Math.max(0, count - lines.length),
    };
  };
}

// 並べ替える。見出しの顔ぶれがいまのファイルと違っていたら（ほかの端末で足した・消したなど）conflict
function wikiOrder(titles) {
  if (!Array.isArray(titles) || !titles.length || titles.length > MAX_ORDER || titles.some((t) => typeof t !== 'string')) return null;
  return (lines, before) => {
    const pages = before.pages, sorted = titles.map((t) => pages.find((p) => p.title === t));
    if (sorted.includes(undefined) || sorted.length !== pages.length || new Set(sorted).size !== pages.length) return { error: { code: 'conflict' } };
    if (sorted.every((p, i) => p === pages[i])) return { unchanged: true };
    const count = lines.length;
    const blocks = sorted.map((p) => {
      const block = lines.slice(p.line, p.next);
      while (block.length > 1 && !block[block.length - 1].trim()) block.pop();
      return block.concat('');
    });
    // ページのあった場所に、下から順に入れ直す（ページの外の行は動かさない）
    for (let i = pages.length - 1; i >= 0; i--) lines.splice(pages[i].line, pages[i].next - pages[i].line, ...blocks[i]);
    return { message: 'Wiki: 並べ替え（ボードから）', removed: Math.max(0, count - lines.length) };
  };
}

// いちばん下に足す。ファイルが空なら大見出しから
function appendPage(lines, block) {
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) lines.push('# 家のメモ');
  lines.push('', ...block, '');
}

// 消したページを戻す。手で書いたページ（長い見出しや、コードの中の「## 」など）も戻せるよう、
// 書き込みの決まり（wikiPage）ではなく、読み直して同じ1ページになるかだけを確かめる
function wikiRestore({ title, body, tv, before: next }) {
  if (typeof title !== 'string' || typeof body !== 'string' || title.length + body.length > MAX_RESTORE) return null;
  const block = pageLines(title, body, tv);
  const pages = parseWiki(block.join('\n')).pages;
  if (pages.length !== 1 || pages[0].title !== title || pages[0].body !== body || pages[0].tv !== (tv !== false)) return null;
  return (lines, before) => {
    if (before.pages.some((p) => p.title === title)) return { error: { code: 'wiki_duplicate' } };
    const at = before.pages.find((p) => p.title === next);
    if (at) lines.splice(at.line, 0, ...block, '');
    else appendPage(lines, block);
    return { message: 'Wiki: ' + title + ' を元に戻す（ボードから）' };
  };
}

export function wikiChange(body) {
  if (!body || !['add', 'edit', 'delete', 'order', 'restore'].includes(body.action)) return null;
  if (body.action === 'order') return wikiOrder(body.titles);
  if (body.action === 'delete') return wikiDelete(body.originals);
  if (body.action === 'restore') return wikiRestore(body);
  const page = wikiPage(body.title, body.body);
  if (page.error) return page;
  const tv = body.tv !== false, block = pageLines(page.title, page.body, tv);
  return (lines, before) => {
    const old = body.action === 'add' ? null : findPage(before, body.original);
    if (body.action !== 'add' && !old) return { error: { code: 'conflict' } };
    if (before.pages.some((p) => p !== old && p.title === page.title)) return { error: { code: 'wiki_duplicate' } };
    if (old && old.title === page.title && old.body === page.body && old.tv === tv) return { unchanged: true };
    const count = lines.length;
    if (!old) {
      const at = before.pages.find((p) => p.title === body.after);
      if (at) lines.splice(at.next, 0, ...(lines[at.next - 1].trim() ? [''] : []), ...block, '');
      else appendPage(lines, block);
      return { message: 'Wiki: ' + page.title + ' を追加（ボードから）' };
    }
    // 見出しから次の見出しの手前まで（ページのあとの空行は残す）を置き換える
    let end = old.next;
    while (end > old.line + 1 && !lines[end - 1].trim()) end--;
    lines.splice(old.line, end - old.line, ...block);
    return {
      message: 'Wiki: ' + old.title + ' を編集（ボードから）',
      removed: Math.max(0, count - lines.length),
    };
  };
}
