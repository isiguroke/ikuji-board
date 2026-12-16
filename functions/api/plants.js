// Cloudflare Pages Function: POST /api/plants
// ボードで植物を押したら、GitHub の plants.md のその行の「📅 YYYY-MM-DD」を今日の日付にしてコミットする。
//
// 送るもの（JSON）: { "action": "done", "line": 3, "name": "パキラ" }
//   line はファイルの何行目か（/api/data が返したもの）、name はそのときの表示の名前。
//   その行の名前が変わっていたら（エージェントが書き換えた直後など）、同じ名前の行が1つだけのときに限ってそちらを使う。
//   どちらでもなければ書き換えずに conflict を返す。📅がない行には「 📅 今日」を足す。
// 返すもの: { ok: true, plants: <読み直した植物> } か { error: { code } }
//
// 使う環境変数はタスクと同じ（TASKS_GITHUB_*）。ファイルのパスは PLANTS_GITHUB_PATH（既定 plants.md）。
// 今日の日付は TIME_ZONE（既定 Asia/Tokyo）で決める。
// 猫の世話（cats.js）も、この careHandler で同じように書き換える（そちらは時刻まで書く）。

import { verifyAccess, plantsConfig, parseCare, rememberPlants, nowIn, validTz, CARE_DATE } from './data.js';
import { commitFile, json } from './tasks.js';

const CARE_LINE = /^(\s*[-*+]\s+)(.*)$/;

export const onRequestPost = careHandler({
  config: plantsConfig, remember: rememberPlants, key: 'plants', withTime: false,
  message: (name) => '植物: ' + name + 'に水やり',
});

// opt: { config(env), remember(value, cfg), key: 返す JSON の名前, withTime: 時刻まで書くか, message(name) }
export function careHandler(opt) {
  return async ({ request, env }) => {
    // ほかのサイトから送らせないよう、同じページからの JSON だけを受け付ける
    const origin = request.headers.get('origin');
    if (origin && origin !== new URL(request.url).origin) return json({ error: { code: 'bad_origin' } }, 403);
    if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: { code: 'bad_request' } }, 400);

    const auth = await verifyAccess(request, env);
    if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);

    const cfg = opt.config(env);
    if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
    if (cfg.error) return json(cfg, 503);

    const body = await request.json().catch(() => null);
    if (body && (body.action === 'add' || body.action === 'edit')) {
      const change = careChange(body, opt.key);
      if (!change) return json({ error: { code: 'bad_request' } }, 400);
      return commitFile(cfg, change, parseCare, opt.remember, opt.key);
    }
    // 植物の最初の版は action: 'water' を送っていた。古い画面が残っていても動くように受け付ける
    if (!body || (body.action !== 'done' && body.action !== 'water') || !Number.isInteger(body.line) || body.line < 0 || typeof body.name !== 'string') {
      return json({ error: { code: 'bad_request' } }, 400);
    }
    const now = nowIn(validTz(env.TIME_ZONE) ? env.TIME_ZONE : 'Asia/Tokyo');
    const stamp = opt.withTime ? now.date + ' ' + now.time : now.date;

    return commitFile(cfg, (lines, before) => {
      // 送られてきた行が、いまも同じ名前か確かめる
      let at = body.line;
      const item = before.items.find((it) => it.line === at);
      if (!item || item.name !== body.name) {
        const same = before.items.filter((it) => it.name === body.name);
        if (same.length !== 1) return { error: { code: 'conflict' } };
        at = same[0].line;
      }
      const m = CARE_LINE.exec(lines[at]);
      if (!m) return { error: { code: 'conflict' } };
      const cur = before.items.find((it) => it.line === at);      // もう記録してある（植物は同じ日、猫は同じ分）なら書き換えない
      if (cur.last === now.date && (!opt.withTime || cur.time === now.time)) return { unchanged: true };
      const rest = CARE_DATE.test(m[2]) ? m[2].replace(CARE_DATE, '📅 ' + stamp) : m[2].replace(/\s+$/, '') + ' 📅 ' + stamp;
      lines[at] = m[1] + rest;
      return { message: opt.message(body.name.slice(0, 60)) };
    }, parseCare, opt.remember, opt.key);
  };
}

// 名前・間隔・前回の記録を1行にまとめる。表示先は前回の日時と間隔から決まる。
export function careChange(body, kind) {
  const { name, group, unit, every, last, time, original } = body;
  const editing = body.action === 'edit';
  const clean = s => typeof s === 'string' && s === s.trim() && s.length <= 200 && !/[\u0000-\u001f\u007f]/.test(s);
  if (!clean(name) || !name || !clean(group) || (editing && (!original || !Number.isInteger(original.line)))) return null;
  if (unit === null ? every !== null : (!['d','h'].includes(unit) || !Number.isInteger(every) || every < 1 || every > 999)) return null;
  if (last !== null && (typeof last !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(last) ||
      !Number.isFinite(Date.parse(last)) || new Date(last).toISOString().slice(0,10) !== last)) return null;
  if (time !== null && (!last || typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) return null;
  const interval = !unit ? '' : kind === 'plants' && unit === 'd' ? ' 💧' + every : ' 🔁' + every + (unit === 'h' ? '時間' : '日');
  const stamp = last ? ' 📅 ' + last + (time ? ' ' + time : '') : '';
  const fields = ['name', 'group', 'unit', 'every', 'last', 'time'];
  const matches = (item, expected) => item && fields.every(key => item[key] === expected[key]);
  return (lines, before) => {
    const old = editing && before.items.find(it => it.line === original.line);
    if (editing && !matches(old, original)) return { error: { code:'conflict' } };
    if (editing && matches(old, body)) return { unchanged:true };
    if (before.items.some(it => it !== old && it.group === group && it.name === name)) return { error: { code:'duplicate' } };
    const copy = lines.slice();
    const prefix = old ? CARE_LINE.exec(lines[old.line])[1] : '- ';
    let at;
    if (old && old.group === group) at = old.line;
    else {
      if (old) copy.splice(old.line, 1);
      const headings = [];
      parseCare(copy.join('\n'), headings);
      const pos = headings.findIndex(h => h.group === group);
      if (group && pos < 0) {
        if (copy.length && copy[copy.length-1].trim()) copy.push('');
        copy.push('## ' + group);
        at = copy.length;
      } else {
        at = headings[pos+1]?.line ?? copy.length;
        while (at > 0 && !copy[at-1].trim()) at--;
      }
      copy.splice(at, 0, '');
    }
    copy[at] = prefix + name + interval + stamp;
    const after = parseCare(copy.join('\n'));
    if (after.items.length !== before.items.length + (editing ? 0 : 1) ||
        !matches(after.items.find(it => it.line === at), body)) return { error: { code:'bad_care' } };
    lines.splice(0, lines.length, ...copy);
    return { message: (kind === 'plants' ? '植物' : '猫') + ': ' + name + (editing ? ' を編集' : ' を追加') };
  };
}
