// Cloudflare Pages Function: POST /api/tasks
// ボードから GitHub の tasks.md を書き換えてコミットする。できるのは次の2つだけ。
//
// 1. 完了にする: { "action": "done", "line": 12, "text": "出生届を出す", "under": "" }
//    該当行を「- [ ]」から「- [x]」に書き換える。line はファイルの何行目か（/api/data が返したもの）、
//    text はそのときの表示の文字、under は子のときの親の文字（親・ふつうのタスクなら "" か省略）。
//    その行の文字が変わっていたら（エージェントが書き換えた直後など）、書き換えずに conflict を返す。
//    親なら、まだの子もまとめて「- [x]」にする。子で、それで親の子が全部済んだら、親も同じコミットで「- [x]」にする。
// 2. 追加する: { "action": "add", "text": "おしりふき", "group": "買い物", "due": "2026-12-20" }
//    「## 買い物」の見出しの中の最後のタスクの次に「- [ ] おしりふき 📅 2026-12-20」を1行足す（due は省略できる）。
//    見出しがなければ足さない（見出しはファイルの決まりで5つに固定）。同じ文字の「まだ」のタスクがあれば duplicate を返す。
// 返すもの: { ok: true, tasks: <読み直したタスク> } か { error: { code } }
//
// 使う環境変数は /api/data と同じ（TASKS_GITHUB_*）。TASKS_GITHUB_TOKEN には、対象のリポジトリの
// Contents を「Read and write」にしたトークンが必要。

import { verifyAccess, tasksConfig, githubErrorCode, parseTasks, splitLines, rememberTasks } from './data.js';

const TASK_LINE = /^(\s*[-*+]\s+\[) (\]\s+.*)$/;
const ANY_TASK = /^\s*[-*+]\s+\[[ xX]\]\s+/;
const DONE_LINE = /^\s*[-*+]\s+\[[xX]\]\s+/;
const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const MAX_TEXT = 40;

export async function onRequestPost({ request, env }) {
  // ほかのサイトから送らせないよう、同じページからの JSON だけを受け付ける
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: { code: 'bad_origin' } }, 403);
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: { code: 'bad_request' } }, 400);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);

  const cfg = tasksConfig(env);
  if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
  if (cfg.error) return json(cfg, 503);

  const body = await request.json().catch(() => null);
  let change;
  if (body && body.action === 'done') {
    if (!Number.isInteger(body.line) || body.line < 0 || typeof body.text !== 'string' || (body.under != null && typeof body.under !== 'string')) return json({ error: { code: 'bad_request' } }, 400);
    change = markDone(body.line, body.text, body.under || '');
  } else if (body && body.action === 'add') {
    const add = checkAdd(body);
    if (add.error) return json(add, 400);
    change = addTask(add);
  } else {
    return json({ error: { code: 'bad_request' } }, 400);
  }
  return commitFile(cfg, change, parseTasks, rememberTasks, 'tasks');
}

// 変更を当てて GitHub にコミットする。ほかで同時に書き換えられたとき（sha が合わない）は、読み直して1回だけやり直す。
// change(lines, parsed) は lines を書き換えて { message } を返す（変えないなら { error } か { unchanged: true }）。
// わざと行を消すとき（トイレ掃除の古い行）は { message, removed: 消した行数 } を返す。
// 植物の水やり（plants.js）でも使う。key は返す JSON の名前（tasks / plants）
export async function commitFile(cfg, change, parse, remember, key) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await readFile(cfg);
    if (file.error) return json(file, 502);
    const before = parse(file.text);
    const lines = splitLines(file.text);
    const r = change(lines, before);
    if (r.error) { remember(before); return json({ error: r.error, [key]: before }, 409); }
    if (r.unchanged) { remember(before); return json({ ok: true, [key]: before }, 200); }
    const eol = /\r\n/.test(file.text) ? '\r\n' : '\n';
    const text = lines.join(eol);
    // 書き換えで行が消えたり空になったりしていないか、念のため確かめる
    if (!text.trim() || lines.length < splitLines(file.text).length - (r.removed || 0)) return json({ error: { code: 'internal' } }, 500);
    const res = await fetch(cfg.url, {
      method: 'PUT',
      headers: { ...cfg.headers, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({
        message: r.message,
        content: b64encode(text),
        sha: file.sha,
        ...(cfg.branch ? { branch: cfg.branch } : {}),
      }),
    }).catch(() => null);
    if (res && res.ok) {
      const after = parse(text);
      remember(after);
      return json({ ok: true, [key]: after }, 200);
    }
    if (res && (res.status === 409 || res.status === 422) && attempt === 0) continue; // sha が古い
    return json({ error: { code: res ? (res.status === 403 || res.status === 404 ? 'tasks_write_forbidden' : githubErrorCode(res.status)) : 'fetch_failed' } }, 502);
  }
  return json({ error: { code: 'conflict' } }, 409);
}

// 完了にする: lines を書き換え、コミットメッセージを返す
export function markDone(line, text, under) {
  return (lines, before) => {
    const byLine = (n) => before.items.find((it) => it.line === n);
    const underOf = (it) => (it.parent != null ? (byLine(it.parent) || {}).text || '' : '');
    // 送られてきた行が、いまも同じ文字の「まだ」のタスクか確かめる
    let item = byLine(line);
    if (!item || item.text !== text || underOf(item) !== under) {
      // 行がずれただけなら、同じ文字（子なら親も同じ）のタスクが1つだけあるときに限ってそちらを使う
      const same = before.items.filter((it) => it.text === text && underOf(it) === under);
      if (same.length !== 1) return { error: { code: 'conflict' } };
      item = same[0];
    }
    if (!check(lines, item.line)) return { error: { code: 'conflict' } };
    let message = 'タスク: ' + text.slice(0, 60) + ' を完了（ボードから）';
    if (item.sub) {
      // 親: まだの子もまとめて済みに
      item.sub.forEach((n) => check(lines, n));
    } else if (item.parent != null) {
      // 子: これで親の子が全部済んだら、親も済みに
      const parent = byLine(item.parent);
      if (parent && parent.sub.every((n) => DONE_LINE.test(lines[n])) && check(lines, parent.line)) {
        message = 'タスク: ' + text.slice(0, 60) + ' を完了、' + parent.text.slice(0, 60) + ' も完了（ボードから）';
      }
    }
    return { message };
  };
}
// その行の「- [ ]」を「- [x]」にする。まだのタスクの行でなければ何もしないで false
function check(lines, n) {
  const m = TASK_LINE.exec(lines[n] || '');
  if (!m) return false;
  lines[n] = m[1] + 'x' + m[2];
  return true;
}

// 追加する内容を確かめて整える
export function checkAdd(body) {
  if (typeof body.text !== 'string' || typeof body.group !== 'string') return { error: { code: 'bad_request' } };
  const text = body.text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const group = body.group.trim();
  if (!text) return { error: { code: 'empty_text' } };
  if ([...text].length > MAX_TEXT) return { error: { code: 'text_too_long' } };
  let due = null;
  if (body.due != null && body.due !== '') {
    const m = typeof body.due === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.due);
    const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return { error: { code: 'bad_due' } };
    due = body.due;
  }
  const line = '- [ ] ' + text + (due ? ' 📅 ' + due : '');
  // 足した行をボードが読むと同じ文字・同じ期限になるか（記号や日付が入っていると変わる）
  // 末尾の「 夫」「 妻」は担当として読まれるので、名前＋担当で比べる
  const back = parseTasks('## ' + group + '\n' + line).items[0];
  if (!back || back.text + (back.who ? ' ' + back.who : '') !== text || back.due !== due) return { error: { code: 'bad_text' } };
  return { text, name: back.text, group, due, line };
}

// 追加する: 見出しの中の最後のタスク（なければ見出し）の次の行に足す
export function addTask(add) {
  return (lines, before) => {
    if (before.items.some((it) => it.text === add.name)) return { error: { code: 'duplicate' } };
    let head = -1, end = lines.length, inCode = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) { inCode = !inCode; continue; }
      if (inCode) continue;
      const h = HEADING.exec(lines[i]);
      if (!h) continue;
      if (head >= 0) { end = i; break; }
      if (h[1].trim() === add.group) head = i;
    }
    if (head < 0) return { error: { code: 'group_not_found' } };
    let at = head + 1;
    for (let i = head + 1; i < end; i++) if (ANY_TASK.test(lines[i])) at = i + 1;
    lines.splice(at, 0, add.line);
    return { message: 'タスク: ' + add.text + ' を追加（ボードから）' };
  };
}

async function readFile(cfg) {
  try {
    const res = await fetch(cfg.url + (cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : ''), { headers: { ...cfg.headers, accept: 'application/vnd.github+json' } });
    if (!res.ok) return { error: { code: githubErrorCode(res.status) } };
    const j = await res.json();
    if (typeof j.content !== 'string' || !j.sha) return { error: { code: 'tasks_not_found' } };
    return { text: b64decode(j.content), sha: j.sha };
  } catch (e) {
    return { error: { code: 'fetch_failed' } };
  }
}

// UTF-8 の文字列 ⇔ base64（GitHub の contents API の形）
function b64decode(s) {
  const bin = atob(s.replace(/\s+/g, ''));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(u);
}
function b64encode(text) {
  const u = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, private', 'x-content-type-options': 'nosniff' },
  });
}
