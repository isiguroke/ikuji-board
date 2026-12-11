// Cloudflare Pages Function: POST /api/plants
// ボードで植物を押したら、GitHub の plants.md のその行の「📅 YYYY-MM-DD」を今日の日付にしてコミットする。
//
// 送るもの（JSON）: { "action": "water", "line": 3, "name": "パキラ" }
//   line はファイルの何行目か（/api/data が返したもの）、name はそのときの表示の名前。
//   その行の名前が変わっていたら（エージェントが書き換えた直後など）、同じ名前の行が1つだけのときに限ってそちらを使う。
//   どちらでもなければ書き換えずに conflict を返す。📅がない行には「 📅 今日」を足す。
// 返すもの: { ok: true, plants: <読み直した植物> } か { error: { code } }
//
// 使う環境変数はタスクと同じ（TASKS_GITHUB_*）。ファイルのパスは PLANTS_GITHUB_PATH（既定 plants.md）。
// 今日の日付は TIME_ZONE（既定 Asia/Tokyo）で決める。

import { verifyAccess, plantsConfig, parsePlants, rememberPlants, todayIn, validTz } from './data.js';
import { commitFile, json } from './tasks.js';

const PLANT_LINE = /^(\s*[-*+]\s+)(.*)$/;
const DATE_MARK = /📅\s*\d{4}-\d{2}-\d{2}/;

export async function onRequestPost({ request, env }) {
  // ほかのサイトから送らせないよう、同じページからの JSON だけを受け付ける
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: { code: 'bad_origin' } }, 403);
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: { code: 'bad_request' } }, 400);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);

  const cfg = plantsConfig(env);
  if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
  if (cfg.error) return json(cfg, 503);

  const body = await request.json().catch(() => null);
  if (!body || body.action !== 'water' || !Number.isInteger(body.line) || body.line < 0 || typeof body.name !== 'string') {
    return json({ error: { code: 'bad_request' } }, 400);
  }
  const today = todayIn(validTz(env.TIME_ZONE) ? env.TIME_ZONE : 'Asia/Tokyo');

  return commitFile(cfg, (lines, before) => {
    // 送られてきた行が、いまも同じ名前の植物か確かめる
    let at = body.line;
    const item = before.items.find((it) => it.line === at);
    if (!item || item.name !== body.name) {
      const same = before.items.filter((it) => it.name === body.name);
      if (same.length !== 1) return { error: { code: 'conflict' } };
      at = same[0].line;
    }
    const m = PLANT_LINE.exec(lines[at]);
    if (!m) return { error: { code: 'conflict' } };
    if (before.items.find((it) => it.line === at).last === today) return { unchanged: true }; // もう今日あげてある
    const rest = DATE_MARK.test(m[2]) ? m[2].replace(DATE_MARK, '📅 ' + today) : m[2].replace(/\s+$/, '') + ' 📅 ' + today;
    lines[at] = m[1] + rest;
    return { message: '植物: ' + body.name.slice(0, 60) + 'に水やり' };
  }, parsePlants, rememberPlants, 'plants');
}
