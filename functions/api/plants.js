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

// opt: { config(env), remember(value), key: 返す JSON の名前, withTime: 時刻まで書くか, message(name) }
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
