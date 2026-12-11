// Cloudflare Pages Function: POST /api/litter
// ボードで「トイレ」を押したら、GitHub の cat-litter.md の見出し（## ハチ）の下に、いまの時刻の行
// 「- YYYY-MM-DD HH:MM」を足してコミットする（メッセージ「猫: トイレ掃除」）。
// そのとき、15日より前の行は消す。同じ分の行がもうあれば足さない。
//
// 送るもの（JSON）: { "action": "add" }
// 返すもの: { ok: true, litter: <読み直したトイレ掃除の記録> } か { error: { code } }
// ファイルのパスは LITTER_GITHUB_PATH（既定 cat-litter.md）。リポジトリ・トークンはタスクと同じ。
// 時刻は TIME_ZONE（既定 Asia/Tokyo）で決める。

import { verifyAccess, litterConfig, parseLitter, rememberLitter, nowIn, validTz, LITTER_LINE } from './data.js';
import { commitFile, json } from './tasks.js';

const HEADING = /^#{1,6}\s+/;
const KEEP_DAYS = 15;

export async function onRequestPost({ request, env }) {
  // ほかのサイトから送らせないよう、同じページからの JSON だけを受け付ける
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: { code: 'bad_origin' } }, 403);
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: { code: 'bad_request' } }, 400);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);

  const cfg = litterConfig(env);
  if (!cfg) return json({ error: { code: 'tasks_not_configured' } }, 503);
  if (cfg.error) return json(cfg, 503);

  const body = await request.json().catch(() => null);
  if (!body || body.action !== 'add') return json({ error: { code: 'bad_request' } }, 400);

  const now = nowIn(validTz(env.TIME_ZONE) ? env.TIME_ZONE : 'Asia/Tokyo');
  const stamp = now.date + ' ' + now.time;
  const cutoff = addDays(now.date, -KEEP_DAYS);

  return commitFile(cfg, (lines) => addLine(lines, stamp, cutoff), parseLitter, rememberLitter, 'litter');
}

// lines を書き換える。最初の見出し（## ハチ）の中だけを見る。見出しがなければ「## ハチ」を作る
export function addLine(lines, stamp, cutoff) {
  let head = -1, end = lines.length, inCode = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { inCode = !inCode; continue; }
    if (inCode || !HEADING.test(lines[i])) continue;
    if (head >= 0) { end = i; break; }
    head = i;
  }
  if (head < 0) {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) lines.push('');
    lines.push('## ハチ', '- ' + stamp, '');
    return { message: '猫: トイレ掃除' };
  }
  // 見出しの中の記録の行
  const rows = [];
  for (let i = head + 1; i < end; i++) { const m = LITTER_LINE.exec(lines[i]); if (m) rows.push({ i, date: m[1], stamp: m[1] + ' ' + m[2] }); }
  if (rows.length && rows[rows.length - 1].stamp === stamp) return { unchanged: true }; // 同じ分にもう押してある
  // 15日より前の行を消す（後ろから消して、行番号をずらさない）
  const old = rows.filter((r) => r.date < cutoff);
  for (let k = old.length - 1; k >= 0; k--) lines.splice(old[k].i, 1);
  const keep = rows.filter((r) => r.date >= cutoff);
  const at = keep.length ? keep[keep.length - 1].i - old.filter((r) => r.i < keep[keep.length - 1].i).length + 1 : head + 1;
  lines.splice(at, 0, '- ' + stamp);
  return { message: '猫: トイレ掃除', removed: old.length };
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.getUTCFullYear() + '-' + String(t.getUTCMonth() + 1).padStart(2, '0') + '-' + String(t.getUTCDate()).padStart(2, '0');
}
