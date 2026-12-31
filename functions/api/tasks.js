// Cloudflare Pages Function: POST /api/tasks
// ボードから GitHub の tasks.md を書き換えてコミットする。できるのは次の3つだけ。
//
// 1. 完了にする: { "action": "done", "line": 12, "text": "出生届を出す", "under": "" }
//    該当行を「- [ ]」から「- [x]」に書き換える。line はファイルの何行目か（/api/data が返したもの）、
//    text はそのときの表示の文字、under は子のときの親の文字（親・ふつうのタスクなら "" か省略）。
//    その行の文字が変わっていたら（エージェントが書き換えた直後など）、書き換えずに conflict を返す。
//    親なら、まだの子もまとめて「- [x]」にする。子で、それで親の子が全部済んだら、親も同じコミットで「- [x]」にする。
// 2. 追加する: { "action": "add", "text": "おしりふき", "group": "買い物", "due": "2026-12-20" }
//    tasks.md は、やることを見出しなしでファイルの頭から並べ、買い物だけ最後の「## 買い物」の下に置く。
//    group が "買い物" なら「## 買い物」の中の最後のタスクの次に、group がない（"" か省略）なら「## 買い物」より前の
//    最後のタスクの次に「- [ ] おしりふき 📅 2026-12-20」を1行足す（due は省略できる）。
//    「## 買い物」がないときは、買い物は足さず（group_not_found）、やることはファイルの最後のタスクの次に足す。
//    前の形（見出しが5つ）のファイルで group に見出しの名前を渡したときは、その見出しの中に足す。
//    同じ文字の「まだ」のタスクがあれば duplicate を返す。
// 3. 担当と並びを変える: { "action": "who", "changes": [{ "line": 12, "text": "子を健康保険に入れる", "who": "妻", "before": "保育園の書類を出す" }, ...] }
//    ボードでドラッグして落としたもの。ボードは、動かし終えてしばらくしてから、まとめて1回のコミットで送る
//    （行き来させてもコミットが増えないように）。changes は動かした順で、前から1つずつ当てる。
//    before があれば、そのタスク（字下げなし、名前で探す）の行の前へ、after があればそのタスクの子の後ろへ、
//    行を子ごと移す。どちらもなければ場所は変えない。
//    字下げなしのタスクの行の、名前の後ろの「 夫」「 妻」を書き換える（who が "" なら外す）。期限（📅）はそのまま残す。
//    子の行は変えない（子は親の欄に入るため）。## 買い物 のタスクは担当を変えず（who は "" だけ）、並びだけ変える。
//    完了にしたときは、戻すのに使う undo（済みにした行の番号と、書き換えたあとの行の中身）も返す。
//    under があれば（after とは一緒に使えない）、そのタスク（字下げなし、名前で探す）の子にする。
//    行を字下げして（「これから」の印は外す）、親の子の before（子の名前）の前か、子の最後へ移す。子を持つタスクは子にできない。
//    from があれば、動かすのはその親（名前）の子。under があれば別の親の子へ（同じ親なら子の中の並べ替え）、
//    なければ字下げを外してふつうのタスクにし（担当は who、分類は later）、before / after の場所か、元の親のすぐ後ろへ置く。
//    追加でも under を渡すと、その親の子の最後に「  - [ ] 名前」を足す。
//    追加と編集では place: { name, url } で場所を付けられる（url は Google マップのリンクだけ。どちらかだけでもよい。null なら外す）。
//    行には「 📍 [名前](リンク)」か「 📍 名前」と、⏳ のメモの前に書く。リンクだけなら、リンク先から場所の名前を調べて付ける。
// 4. 完了を戻す: { "action": "undone", "lines": [{ "line": 12, "raw": "- [x] 出生届を出す" }, ...] }
//    「完了にする」が返した undo をそのまま送る。行の中身が同じ「- [x]」の行を「- [ ]」に戻す。
//    行がずれていたら、同じ中身の行のうち元の行にいちばん近いものを使う。見つからなければ conflict。
// 5. やったことの一覧から戻す: { "action": "revert", "sha": "<完了にしたコミット>" }
//    そのコミットの前と後のファイルを比べ、「- [ ]」→「- [x]」にした行を、いまのファイルで「- [ ]」に戻す。
//    行が変わっていたら（もう戻した・書き換えた）conflict。メッセージは「タスク: ○○ を未完了に戻す（ボードから）」。
// 返すもの: { ok: true, tasks: <読み直したタスク> } か { error: { code } }
//
// 使う環境変数は /api/data と同じ（TASKS_GITHUB_*）。TASKS_GITHUB_TOKEN には、対象のリポジトリの
// Contents を「Read and write」にしたトークンが必要。

import { verifyAccess, tasksConfig, githubErrorCode, parseTasks, splitLines, splitTaskMemo, taskParts, mapUrl, placeText, LATER_PREFIX, rememberTasks, forgetHistory } from './data.js';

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
  // 場所のリンクを貼ったとき: 名前を調べて返すだけ（ファイルは書き換えない）
  if (body && body.action === 'place') {
    if (typeof body.url !== 'string' || !mapUrl(body.url)) return json({ error: { code: 'bad_place' } }, 400);
    return json({ name: await placeName(body.url) }, 200);
  }
  let change;
  if (body && body.action === 'done') {
    if (!Number.isInteger(body.line) || body.line < 0 || typeof body.text !== 'string' || (body.under != null && typeof body.under !== 'string')) return json({ error: { code: 'bad_request' } }, 400);
    change = markDone(body.line, body.text, body.under || '');
  } else if (body && body.action === 'undone') {
    const list = body.lines;
    if (!Array.isArray(list) || !list.length || list.length > 50 ||
        list.some((l) => !l || !Number.isInteger(l.line) || l.line < 0 || typeof l.raw !== 'string' || l.raw.length > 2000 || !DONE_LINE.test(l.raw))) return json({ error: { code: 'bad_request' } }, 400);
    change = markUndone(list);
  } else if (body && body.action === 'revert') {
    if (typeof body.sha !== 'string' || !/^[0-9a-f]{40}$/.test(body.sha)) return json({ error: { code: 'bad_request' } }, 400);
    const r = await revertPairs(cfg, body.sha, /^タスク: (.+?) を完了(?:、.+ も完了)?（ボードから）$/,
      (before, after) => after === before.replace(/^(\s*[-*+]\s+\[) \]/, '$1x]') && after !== before);
    if (r.error) return json(r, r.status || 409);
    change = applyPairs(r.pairs, 'タスク: ' + r.name + ' を未完了に戻す（ボードから）');
  } else if (body && body.action === 'who') {
    const list = Array.isArray(body.changes) ? body.changes : [body];
    const bad = (c) => !c || !Number.isInteger(c.line) || c.line < 0 || typeof c.text !== 'string' || ['', '夫', '妻'].indexOf(c.who) < 0 ||
      (c.later !== undefined && typeof c.later !== 'boolean') ||
      (c.before != null && typeof c.before !== 'string') || (c.after != null && typeof c.after !== 'string') || (c.before != null && c.after != null) ||
      (c.under != null && (typeof c.under !== 'string' || c.after != null)) || (c.from != null && typeof c.from !== 'string');
    if (!list.length || list.length > 30 || list.some(bad)) return json({ error: { code: 'bad_request' } }, 400);
    change = setWhoMany(list);
  } else if (body && body.action === 'edit') {
    const old = body.original;
    if (!old || !Number.isInteger(old.line) || typeof old.text !== 'string' || typeof old.under !== 'string' ||
        typeof body.memo !== 'string' || !['', '夫', '妻'].includes(body.who)) return json({ error: { code: 'bad_request' } }, 400);
    if (body.under != null && typeof body.under !== 'string') return json({ error: { code: 'bad_request' } }, 400);
    await fillPlaceName(body);
    const edit = checkAdd(body);
    if (edit.error) return json(edit, 400);
    if (body.place === undefined) delete edit.place; // 場所を知らない前の画面からの編集では、場所をそのまま残す
    change = editTask(old, edit, body.under);
  } else if (body && body.action === 'add') {
    if (body.under != null && (typeof body.under !== 'string' || body.group)) return json({ error: { code: 'bad_request' } }, 400);
    await fillPlaceName(body);
    const add = checkAdd(body.under ? { ...body, later: false } : body);
    if (add.error) return json(add, 400);
    change = addTask(body.under ? { ...add, under: body.under } : add);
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
    if (r.error) { await remember(before, cfg); return json({ error: r.error, [key]: before }, 409); }
    if (r.unchanged) { await remember(before, cfg); return json({ ok: true, [key]: before }, 200); }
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
        ...(file.sha ? { sha: file.sha } : {}),
        ...(cfg.branch ? { branch: cfg.branch } : {}),
      }),
    }).catch(() => null);
    if (res && res.ok) {
      const after = parse(text);
      await remember(after, cfg);
      const saved = await res.json().catch(() => null);
      await forgetHistory(cfg, saved?.commit?.sha); // やったことの一覧を作り直す
      return json({ ok: true, [key]: after, ...(r.extra || {}) }, 200);
    }
    if (res && (res.status === 409 || res.status === 422) && attempt === 0) continue; // sha が古い
    return json({ error: { code: res ? (res.status === 403 || res.status === 404 ? 'tasks_write_forbidden' : githubErrorCode(res.status)) : 'fetch_failed' } }, 502);
  }
  return json({ error: { code: 'conflict' } }, 409);
}

// 送られてきた行が、いまも同じ文字の「まだ」のタスクか確かめて、そのタスクを返す（なければ null）。
// 行がずれただけなら、同じ文字（子なら親も同じ）のタスクが1つだけあるときに限ってそちらを使う
function findItem(before, line, text, under) {
  const byLine = (n) => before.items.find((it) => it.line === n);
  const underOf = (it) => (it.parent != null ? (byLine(it.parent) || {}).text || '' : '');
  const item = byLine(line);
  if (item && item.text === text && underOf(item) === under) return item;
  const same = before.items.filter((it) => it.text === text && underOf(it) === under);
  return same.length === 1 ? same[0] : null;
}

// 完了にする: lines を書き換え、コミットメッセージを返す
export function markDone(line, text, under) {
  return (lines, before) => {
    const byLine = (n) => before.items.find((it) => it.line === n);
    const item = findItem(before, line, text, under);
    if (!item) return { error: { code: 'conflict' } };
    if (!check(lines, item.line)) return { error: { code: 'conflict' } };
    let message = 'タスク: ' + text.slice(0, 60) + ' を完了（ボードから）';
    const checked = [item.line];
    if (item.sub) {
      // 親: まだの子もまとめて済みに
      item.sub.forEach((n) => { if (check(lines, n)) checked.push(n); });
    } else if (item.parent != null) {
      // 子: これで親の子が全部済んだら、親も済みに
      const parent = byLine(item.parent);
      if (parent && parent.sub.every((n) => DONE_LINE.test(lines[n])) && check(lines, parent.line)) {
        checked.push(parent.line);
        message = 'タスク: ' + text.slice(0, 60) + ' を完了、' + parent.text.slice(0, 60) + ' も完了（ボードから）';
      }
    }
    // 戻すときに送ってもらう、済みにした行（番号と書き換えたあとの中身）
    return { message, extra: { undo: checked.map((n) => ({ line: n, raw: lines[n] })) } };
  };
}
// やったことの一覧から戻す: コミット（sha）の前と後のファイルを比べ、変わった行の組（前・後・何行目）を返す。
// pattern はそのコミットのメッセージ（ボードが書いたもの）、same(前, 後) は戻してよい変わり方か。name はメッセージから取った名前
export async function revertPairs(cfg, sha, pattern, same) {
  const m = /^(https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+)\/contents\//.exec(cfg.url);
  if (!m) return { error: { code: 'bad_repo' }, status: 400 };
  let commit;
  try {
    const res = await fetch(m[1] + '/commits/' + sha, { headers: { ...cfg.headers, accept: 'application/vnd.github+json' } });
    if (!res.ok) return { error: { code: githubErrorCode(res.status) }, status: 502 };
    commit = await res.json();
  } catch (e) { return { error: { code: 'fetch_failed' }, status: 502 }; }
  const message = ((commit.commit && commit.commit.message) || '').split('\n')[0];
  const hit = pattern.exec(message);
  const parent = commit.parents && commit.parents[0] && commit.parents[0].sha;
  if (!hit || !parent) return { error: { code: 'bad_request' }, status: 400 };
  const [before, after] = await Promise.all([readFile(cfg, parent), readFile(cfg, sha)]);
  if (before.error || after.error) return { error: (before.error || after.error), status: 502 };
  const a = splitLines(before.text), b = splitLines(after.text);
  if (a.length !== b.length) return { error: { code: 'bad_request' }, status: 400 };
  const pairs = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) pairs.push({ line: i, before: a[i], after: b[i] });
  if (!pairs.length || pairs.length > 50 || !pairs.every((p) => same(p.before, p.after))) return { error: { code: 'bad_request' }, status: 400 };
  return { pairs, name: hit[1] };
}
// いまのファイルで「後」の行（ずれていたら元の行にいちばん近いもの）を「前」に戻す。見つからなければ conflict
export function applyPairs(pairs, message) {
  return (lines) => {
    const used = new Set(), at = [];
    for (const p of pairs) {
      let n = lines[p.line] === p.after ? p.line : -1;
      if (n < 0) lines.forEach((x, i) => { if (x === p.after && !used.has(i) && (n < 0 || Math.abs(i - p.line) < Math.abs(n - p.line))) n = i; });
      if (n < 0 || used.has(n)) return { error: { code: 'conflict' } };
      used.add(n); at.push(n);
    }
    pairs.forEach((p, k) => { lines[at[k]] = p.before; });
    return { message };
  };
}
// 完了を戻す: 「- [x]」の行を「- [ ]」に戻す。行がずれていたら、同じ中身の行のうち元の行にいちばん近いものを使う
export function markUndone(list) {
  return (lines) => {
    const used = new Set();
    const targets = [];
    for (const l of list) {
      let at = lines[l.line] === l.raw && !used.has(l.line) ? l.line : -1;
      if (at < 0) {
        lines.forEach((x, i) => { if (x === l.raw && !used.has(i) && (at < 0 || Math.abs(i - l.line) < Math.abs(at - l.line))) at = i; });
      }
      if (at < 0) return { error: { code: 'conflict' } };
      used.add(at); targets.push(at);
    }
    targets.forEach((n) => { lines[n] = lines[n].replace(/^(\s*[-*+]\s+\[)[xX]\]/, '$1 ]'); });
    // 完了のときと同じ名前（期限・担当・メモを除いた文字）で書く。やったことの一覧で、どの完了を戻したか分かるように
    const body = list[0].raw.replace(ANY_TASK, '');
    const name = taskParts(body.startsWith(LATER_PREFIX) ? body.slice(LATER_PREFIX.length) : body).text || body;
    return { message: 'タスク: ' + name.slice(0, 60) + ' を未完了に戻す（ボードから）' };
  };
}
// 担当を変える: 名前の後ろの「 夫」「 妻」を書き換える。期限（📅 など）の位置と書き方はそのまま残す
const OPEN_LINE = /^([-*+]\s+\[ \]\s+)(.*)$/;
const DUE_IN = /(?:📅|期限[:：]?|due[:：]?)?\s*\d{4}-\d{2}-\d{2}/i;
const WHO_END = / (夫|妻)[ \t]*$/;
export function setWho(line, text, who, later) {
  return (lines, before) => {
    const item = findItem(before, line, text, '');
    if (!item || item.parent != null) return { error: { code: 'conflict' } };
    // 買い物は担当や「これから」に分けず、並べ替えだけ（担当なし・分類そのままのときだけ受け付ける）
    if (item.group === '買い物') return who === '' && (later === undefined || !!later === !!item.later) ? { unchanged: true } : { error: { code: 'bad_request' } };
    const nextLater = later === undefined ? !!item.later : later;
    const sameWho = (item.who || '') === who;
    if (sameWho && !!item.later === nextLater) return { unchanged: true };
    const m = OPEN_LINE.exec(lines[item.line] || ''); // 字下げなしの「まだ」の行だけ
    if (!m) return { error: { code: 'conflict' } };
    const { body, suffix } = splitTaskMemo(item.later ? m[2].slice(LATER_PREFIX.length) : m[2]);
    const d = DUE_IN.exec(body), add = who ? ' ' + who : '';
    let next;
    if (sameWho) next = body;
    else if (d) {
      // 「名前 夫 📅 日付」でも「名前 📅 日付 夫」でも、担当は名前のすぐ後ろ（期限の前）に置き直す
      const pre = body.slice(0, d.index).replace(WHO_END, '').replace(/[ \t]+$/, '');
      const post = body.slice(d.index + d[0].length).replace(WHO_END, '');
      // 期限が行の頭にある書き方（「期限: 日付 名前」）では、担当は行の最後に置く
      next = pre ? pre + add + ' ' + d[0].trim() + post : d[0].trim() + post.replace(/[ \t]+$/, '') + add;
    } else {
      next = body.replace(WHO_END, '').replace(/[ \t]+$/, '') + add;
    }
    next = (nextLater ? LATER_PREFIX : '') + next + suffix;
    // 名前・期限・条件メモを保ったまま、担当と分類が反映されたか確かめる
    const back = parseTasks('## ' + item.group + '\n' + m[1] + next).items[0];
    if (!back || back.text !== item.text || back.due !== item.due || back.memo !== item.memo || !!back.later !== nextLater || (back.who || '') !== who) return { error: { code: 'conflict' } };
    lines[item.line] = m[1] + next;
    if (!!item.later !== nextLater) return { message: 'タスク: ' + text.slice(0, 60) + ' を「' + (nextLater ? 'これから' : 'いまやる') + '」に移動', stageChanged: true };
    return { message: 'タスク: ' + text.slice(0, 60) + ' の担当を' + (who ? who + 'に' : '外す') + '（ボードから）' };
  };
}

// いくつかの担当・並びの変更を、1回のコミットにまとめる。どれか1つでも当てられなければ、どれも書き換えない
export function setWhoMany(list) {
  return (lines) => {
    const changed = [], nested = [];
    let message = '', moved = false, stageChanged = false;
    const original = lines.slice();
    for (const c of list) {
      if (c.from != null) {
        const k = moveChild(lines, c);
        if (k.error) return k;
        nested.push(c.text.slice(0, 30) + '→' + (c.under ? c.under.slice(0, 30) : '親から外す'));
        continue;
      }
      if (c.under != null) {
        const n = nestTask(lines, c);
        if (n.error) return n;
        nested.push(c.text.slice(0, 30) + '→' + c.under.slice(0, 30));
        continue;
      }
      // 前の変更で行がずれるので、1つごとに読み直す（見つけるのは名前で）
      const r = setWho(c.line, c.text, c.who, c.later)(lines, parseTasks(lines.join('\n')));
      if (r.error) return r;
      if (r.stageChanged) stageChanged = true;
      if (!r.unchanged) { changed.push(c); message = r.message; }
      if (c.before != null || c.after != null) {
        const m = moveTask(lines, c);
        if (m.error) return m;
        if (m.moved) moved = true;
      }
    }
    if (lines.join('\n') === original.join('\n')) return { unchanged: true };
    if (nested.length) return { message: 'タスク: 子にする（ボードから）: ' + nested.join('、') + (changed.length || moved ? ' ほか並べ替え' : '') };
    const whoList = changed.map((c) => c.text.slice(0, 30) + '→' + (c.who || 'なし')).join('、');
    if (stageChanged && changed.length > 1) message = 'タスク: 分類と並びを変更（ボードから）';
    else if (stageChanged) return { message };
    else if (moved) message = 'タスク: 並べ替え（ボードから）' + (changed.length ? ': ' + whoList : '');
    else if (changed.length > 1) message = 'タスク: 担当を変える（ボードから）: ' + whoList;
    return { message };
  };
}
// n 行目のタスクの親を付け替える。under が '' なら親から外し、元の親（とその子）のすぐ後ろへ字下げなしで置く。
// 親から外すときは、元の親の「これから」の印を引き継ぐ（同じカードに残す）
function moveUnder(lines, n, under) {
  const now = parseTasks(lines.join('\n'));
  const item = now.items.find((x) => x.line === n);
  const conflict = { error: { code: 'conflict' } };
  if (!item) return conflict;
  const from = item.parent != null ? now.items.find((x) => x.line === item.parent) : null;
  if (!under) {
    if (!from) return { moved: false };
    const m = /^\s*([-*+]\s+\[ \]\s+)(.*)$/.exec(lines[n] || '');
    if (!m) return conflict;
    lines.splice(n, 1);
    let at = Math.max(from.line, ...from.sub) + 1;
    if (at > n) at--;
    lines.splice(at, 0, m[1] + (from.later ? LATER_PREFIX : '') + m[2]);
    const back = parseTasks(lines.join('\n')).items.find((x) => x.line === at);
    return back && back.text === item.text && back.parent == null ? { moved: true } : conflict;
  }
  if (item.parent == null) return nestTask(lines, { line: n, text: item.text, under });
  // 子を別の親へ: いったん親から外してから、新しい親の子にする
  const r = moveUnder(lines, n, '');
  if (r.error) return r;
  const moved = parseTasks(lines.join('\n')).items.find((x) => x.parent == null && x.text === item.text);
  return moved ? nestTask(lines, { line: moved.line, text: item.text, under }) : conflict;
}
// タスクを、目印のタスク（under）の子にする: 行を字下げして、親の子の最後へ移す
function nestTask(lines, c) {
  const now = parseTasks(lines.join('\n'));
  const item = findItem(now, c.line, c.text, '');
  const parents = now.items.filter((it) => it.parent == null && it.text === c.under);
  if (!item || item.parent != null || parents.length !== 1) return { error: { code: 'conflict' } };
  const parent = parents[0];
  if (parent === item || item.sub.length || (parent.group === '買い物') !== (item.group === '買い物')) return { error: { code: 'bad_request' } };
  const m = OPEN_LINE.exec(lines[item.line] || '');
  if (!m) return { error: { code: 'conflict' } };
  const body = item.later ? m[2].slice(LATER_PREFIX.length) : m[2];
  lines.splice(item.line, 1);
  return putChild(lines, item.text, '- [ ] ' + body, c.under, c.before);
}
// 字下げした「- [ ] 本文」の行を、親（名前）の子の before（子の名前）の前か、子の最後に入れる
function putChild(lines, text, task, under, before) {
  const now = parseTasks(lines.join('\n'));
  const parents = now.items.filter((it) => it.parent == null && it.text === under);
  if (parents.length !== 1) return { error: { code: 'conflict' } };
  const parent = parents[0];
  let at = Math.max(parent.line, ...parent.sub) + 1;
  if (before != null) {
    const kid = now.items.find((x) => x.parent === parent.line && x.text === before);
    if (kid) at = kid.line;
  }
  lines.splice(at, 0, /^\s*/.exec(lines[parent.line])[0] + '  ' + task);
  const back = parseTasks(lines.join('\n')).items.find((x) => x.line === at);
  if (!back || back.text !== text || back.parent == null) return { error: { code: 'conflict' } };
  return { moved: true };
}
// 子を動かす（c.from が元の親の名前）: 別の親の子へ、同じ親の子の中で並べ替え、か、字下げを外してふつうのタスクに
function moveChild(lines, c) {
  const now = parseTasks(lines.join('\n'));
  const item = findItem(now, c.line, c.text, c.from);
  const conflict = { error: { code: 'conflict' } };
  if (!item || item.parent == null) return conflict;
  const old = now.items.find((x) => x.line === item.parent);
  const m = /^\s*([-*+]\s+\[ \]\s+)(.*)$/.exec(lines[item.line] || '');
  if (!m || !old) return conflict;
  if (c.under) {
    const to = now.items.find((x) => x.parent == null && x.text === c.under);
    if (!to || to.group === '買い物' || old.group === '買い物') return { error: { code: 'bad_request' } };
    lines.splice(item.line, 1);
    return putChild(lines, item.text, m[1] + m[2], c.under, c.before);
  }
  if (old.group === '買い物') return { error: { code: 'bad_request' } };
  lines.splice(item.line, 1);
  const later = c.later === undefined ? !!old.later : c.later;
  const after = parseTasks(lines.join('\n'));
  const tops = (name) => after.items.filter((x) => x.parent == null && x.text === name);
  const last = (it) => Math.max(it.line, ...it.sub) + 1;
  let at;
  if (c.before != null) { const a = tops(c.before); if (a.length !== 1) return conflict; at = a[0].line; }
  else { const a = tops(c.after != null ? c.after : c.from); if (a.length !== 1) return conflict; at = last(a[0]); }
  lines.splice(at, 0, m[1] + (later ? LATER_PREFIX : '') + m[2]);
  const r = setWho(at, item.text, c.who, later)(lines, parseTasks(lines.join('\n')));
  return r.error ? r : { moved: true };
}
// 行を子ごと、目印のタスクの前（before）か、目印の子の後ろ（after）へ移す。買い物とやることの間では移さない
function moveTask(lines, c) {
  const now = parseTasks(lines.join('\n'));
  const item = findItem(now, c.line, c.text, '');
  const mark = c.before != null ? c.before : c.after;
  const anchors = now.items.filter((it) => it.parent == null && it.text === mark);
  if (!item || item.parent != null || anchors.length !== 1) return { error: { code: 'conflict' } };
  const anchor = anchors[0];
  if (anchor === item) return { moved: false };
  if ((anchor.group === '買い物') !== (item.group === '買い物')) return { error: { code: 'bad_request' } };
  const last = (it) => Math.max(it.line, ...it.sub); // 済みの子も含めて、子の最後の行まで
  const start = item.line, count = last(item) - start + 1;
  const block = lines.splice(start, count);
  let at = c.before != null ? anchor.line : last(anchor) + 1;
  if (at > start) at -= count;
  lines.splice(at, 0, ...block);
  return { moved: at !== start };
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
  if (typeof body.text !== 'string' || (body.group != null && typeof body.group !== 'string')) return { error: { code: 'bad_request' } };
  const text = body.text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const group = (body.group || '').trim();
  if (!text) return { error: { code: 'empty_text' } };
  if ([...text].length > MAX_TEXT) return { error: { code: 'text_too_long' } };
  let due = null;
  if (body.due != null && body.due !== '') {
    const m = typeof body.due === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.due);
    const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return { error: { code: 'bad_due' } };
    due = body.due;
  }
  if ((body.later !== undefined && typeof body.later !== 'boolean') || (body.later && group)) return { error: { code: 'bad_request' } };
  if (body.who != null && !['', '夫', '妻'].includes(body.who)) return { error: { code: 'bad_request' } };
  if (body.memo != null && (typeof body.memo !== 'string' || /[\r\n]/.test(body.memo) || body.memo.length > 200)) return { error: { code: 'bad_memo' } };
  const memo = (body.memo || '').trim();
  const place = checkPlace(body.place);
  if (place && place.error) return place;
  const line = '- [ ] ' + (body.later ? LATER_PREFIX : '') + text + (body.who ? ' ' + body.who : '') +
    (due ? ' 📅 ' + due : '') + (place ? ' 📍 ' + placeText(place) : '') + (memo ? ' ⏳ ' + memo : '');
  // 足した行をボードが読むと同じ文字・同じ期限になるか（記号や日付が入っていると変わる）
  // 末尾の「 夫」「 妻」は担当として読まれるので、名前＋担当で比べる
  const back = parseTasks((group ? '## ' + group + '\n' : '') + line).items[0];
  if (!back || back.text + (back.who ? ' ' + back.who : '') !== text + (body.who ? ' ' + body.who : '') ||
      back.due !== due || (back.memo || '') !== memo || !samePlace(back.place, place)) return { error: { code: 'bad_text' } };
  return { text, name: back.text, group, due, line, memo, place, who: back.who };
}
function samePlace(a, b) { return (a ? placeText(a) : '') === (b ? placeText(b) : ''); }
// 送られてきた場所を確かめて { name, url } に整える（ないなら null）
function checkPlace(p) {
  if (p == null) return null;
  const bad = { error: { code: 'bad_place' } };
  if (typeof p !== 'object' || typeof p.name !== 'string' || typeof p.url !== 'string') return bad;
  const url = p.url ? mapUrl(p.url) : '';
  if (url === null) return bad;
  // 行の区切りやリンクの形を壊す文字は外す
  const name = [...p.name.replace(/[\u0000-\u001f\u007f\[\]📍⏳*`_~]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 60).join('').trim();
  return name || url ? { name: name || '地図', url } : null;
}
// リンクだけのときは、場所の名前を付ける。調べられなければ「地図」のまま
async function fillPlaceName(body) {
  const p = body.place;
  if (p && typeof p.url === 'string' && p.url && !(typeof p.name === 'string' && p.name.trim())) body.place = { url: p.url, name: await placeName(p.url) };
}
// Google マップのリンクから場所の名前を読む。短いリンクは転送先の URL を見る（転送先も Google マップのものだけ）
export async function placeName(link) {
  let url = mapUrl(link);
  for (let hop = 0; url && hop < 4; hop++) {
    const u = new URL(url), m = /^\/maps\/(?:place|search)\/([^/@]+)/.exec(u.pathname);
    let name = '';
    try { name = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : u.searchParams.get('q') || u.searchParams.get('query') || ''; } catch (e) {}
    name = name.trim();
    name = name.split(/[,、]?\s*(?:日本[,、]\s*)?〒/)[0].trim() || name; // 「名前, 〒000-0000 住所」なら名前だけ
    if (name) return /^[-+\d.,\s°'"NSEW]+$/.test(name) ? '' : name; // 緯度・経度だけなら名前とみなさない
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(4000) });
      const to = res.headers.get('location');
      url = to ? mapUrl(new URL(to, url).href) : null;
    } catch (e) { return ''; }
  }
  return '';
}

// 編集開始後に別の端末が変更した行は上書きしない。子の字下げと分類は元の行に従う。
// under（親の名前。'' なら親なし）を渡し、それが元の親と違えば、親も付け替える
export function editTask(old, edit, under) {
  return (lines, before) => {
    const it = findItem(before, old.line, old.text, old.under);
    const conflict = { error: { code: 'conflict' } };
    if (!it || it.group !== old.group || it.due !== old.due || (it.who || '') !== old.who ||
        (it.memo || '') !== old.memo || !!it.later !== old.later || (old.place !== undefined && !samePlace(it.place, old.place))) return conflict;
    if (it.text !== edit.name && before.items.some(x => x.text === edit.name)) return { error: { code: 'duplicate' } };
    const line = lines[it.line], prefix = ANY_TASK.exec(line)?.[0];
    if (!prefix) return conflict;
    const original = splitTaskMemo(line.slice(prefix.length + (it.later ? LATER_PREFIX.length : 0)));
    const place = edit.place === undefined ? it.place : edit.place;
    const suffix = edit.memo === (it.memo || '') && samePlace(place, it.place) ? original.suffix :
      (place ? ' 📍 ' + placeText(place) : '') + (edit.memo ? ' ⏳ ' + edit.memo : '');
    let body = original.body;
    if (it.text !== edit.name || it.who !== edit.who || it.due !== edit.due) {
      const rawName = body.replace(DUE_IN, ' ').replace(WHO_END, '').trim();
      body = (it.text === edit.name ? rawName : edit.name) + (edit.who ? ' ' + edit.who : '') +
        (edit.due ? ' 📅 ' + edit.due : '');
    }
    const next = prefix + (it.later ? LATER_PREFIX : '') + body + suffix;
    const reparent = under != null && under !== old.under;
    if (line === next && !reparent) return { unchanged: true };
    const copy = lines.slice();
    copy[it.line] = next;
    const back = parseTasks(copy.join('\n')).items.find(x => x.line === it.line);
    if (!back || back.text !== edit.name || back.who !== edit.who || back.due !== edit.due ||
        (back.memo || '') !== edit.memo || !samePlace(back.place, place) || back.parent !== it.parent || back.later !== it.later) return conflict;
    lines[it.line] = next;
    if (reparent) {
      const r = moveUnder(lines, it.line, under);
      if (r.error) return r;
    }
    return { message: 'タスク: ' + edit.name + ' を編集（ボードから）' + (reparent ? (under ? ': ' + under + ' の子に' : ': 親から外す') : '') };
  };
}

// 追加する: 見出しの中の最後のタスク（なければ見出し）の次の行に足す
export function addTask(add) {
  return (lines, before) => {
    if (before.items.some((it) => it.text === add.name)) return { error: { code: 'duplicate' } };
    if (add.under) {
      // 子として足す: 親（字下げなし・まだ・買い物でない）の子の最後
      const parents = before.items.filter((it) => it.parent == null && it.text === add.under && it.group !== '買い物');
      if (parents.length !== 1) return { error: { code: 'conflict' } };
      const parent = parents[0];
      const at = Math.max(parent.line, ...parent.sub) + 1;
      lines.splice(at, 0, /^\s*/.exec(lines[parent.line])[0] + '  ' + add.line);
      return { message: 'タスク: ' + add.text + ' を ' + parent.text + ' の子に追加（ボードから）' };
    }
    let head = -1, end = lines.length, inCode = false, shop = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) { inCode = !inCode; continue; }
      if (inCode) continue;
      const h = HEADING.exec(lines[i]);
      if (!h) continue;
      if (shop < 0 && h[1].trim() === '買い物') shop = i;
      if (!add.group) continue;
      if (head >= 0) { if (end === lines.length) end = i; continue; }
      if (h[1].trim() === add.group) head = i;
    }
    if (!add.group) {
      // やること: 「## 買い物」より前（なければファイル全体）の最後のタスク（子も含む）の次。タスクがなければ見出しの前
      head = -1; end = shop >= 0 ? shop : lines.length;
    } else if (head < 0) return { error: { code: 'group_not_found' } };
    let at = head + 1;
    for (let i = head + 1; i < end; i++) if (ANY_TASK.test(lines[i])) at = i + 1;
    // 見出しのすぐ前に足すときは、見出しとの間に空行を残す
    if (at < lines.length && HEADING.test(lines[at])) lines.splice(at, 0, add.line, '');
    else lines.splice(at, 0, add.line);
    return { message: 'タスク: ' + add.text + ' を追加（ボードから）' };
  };
}

async function readFile(cfg, at) {
  try {
    const ref = at || cfg.branch;
    const res = await fetch(cfg.url + (ref ? '?ref=' + encodeURIComponent(ref) : ''), { headers: { ...cfg.headers, accept: 'application/vnd.github+json' } });
    if (res.status === 404 && cfg.allowMissing && !at) return { text: '', sha: null }; // まだないファイルは、空から作る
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
