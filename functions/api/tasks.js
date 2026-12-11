// Cloudflare Pages Function: POST /api/tasks
// ボードからタスクを完了にする。GitHub の tasks.md の該当行を「- [ ]」から「- [x]」に書き換えてコミットする。
//
// 送るもの（JSON）: { "action": "done", "line": 12, "text": "出生届を出す" }
//   line はファイルの何行目か（/api/data が返したもの）、text はそのときの表示の文字。
//   その行の文字が変わっていたら（エージェントが書き換えた直後など）、書き換えずに conflict を返す。
// 返すもの: { ok: true, tasks: <読み直したタスク> } か { error: { code } }
//
// 使う環境変数は /api/data と同じ（TASKS_GITHUB_*）。TASKS_GITHUB_TOKEN には、対象のリポジトリの
// Contents を「Read and write」にしたトークンが必要。

import { verifyAccess, tasksConfig, githubErrorCode, parseTasks, splitLines, rememberTasks } from './data.js';

const TASK_LINE = /^(\s*[-*+]\s+\[) (\]\s+.*)$/;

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
  if (!body || body.action !== 'done' || !Number.isInteger(body.line) || body.line < 0 || typeof body.text !== 'string') {
    return json({ error: { code: 'bad_request' } }, 400);
  }

  // ほかで同時に書き換えられたとき（sha が合わない）は、読み直して1回だけやり直す
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await readFile(cfg);
    if (file.error) return json(file, 502);
    const lines = splitLines(file.text);
    const before = parseTasks(file.text);
    // 送られてきた行が、いまも同じ文字の「まだ」のタスクか確かめる
    const item = before.items.find((it) => it.line === body.line);
    if (!item || item.text !== body.text) {
      // 行がずれただけなら、同じ文字のタスクが1つだけあるときに限ってそちらを使う
      const same = before.items.filter((it) => it.text === body.text);
      if (same.length !== 1) { rememberTasks(before); return json({ error: { code: 'conflict' }, tasks: before }, 409); }
      body.line = same[0].line;
    }
    const m = TASK_LINE.exec(lines[body.line]);
    if (!m) { rememberTasks(before); return json({ error: { code: 'conflict' }, tasks: before }, 409); }
    lines[body.line] = m[1] + 'x' + m[2];
    const eol = /\r\n/.test(file.text) ? '\r\n' : '\n';
    const text = lines.join(eol);
    const res = await fetch(cfg.url, {
      method: 'PUT',
      headers: { ...cfg.headers, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'タスク: ' + body.text.slice(0, 60) + ' を完了（ボードから）',
        content: b64encode(text),
        sha: file.sha,
        ...(cfg.branch ? { branch: cfg.branch } : {}),
      }),
    }).catch(() => null);
    if (res && res.ok) {
      const after = parseTasks(text);
      rememberTasks(after);
      return json({ ok: true, tasks: after }, 200);
    }
    if (res && (res.status === 409 || res.status === 422) && attempt === 0) continue; // sha が古い
    return json({ error: { code: res ? (res.status === 403 || res.status === 404 ? 'tasks_write_forbidden' : githubErrorCode(res.status)) : 'fetch_failed' } }, 502);
  }
  return json({ error: { code: 'conflict' } }, 409);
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

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, private', 'x-content-type-options': 'nosniff' },
  });
}
