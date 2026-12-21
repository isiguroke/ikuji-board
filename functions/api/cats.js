// Cloudflare Pages Function: POST /api/cats
// ボードで猫の世話（水換え・トイレ掃除など）を押したら、GitHub の cats.md のその行の「📅」を
// いまの日時（YYYY-MM-DD HH:MM）にしてコミットする。しくみは植物（plants.js の careHandler）と同じ。
//
// 送るもの（JSON）: { "action": "done", "line": 3, "name": "水換え" }
// 返すもの: { ok: true, cats: <読み直した世話> } か { error: { code } }
// ファイルのパスは CATS_GITHUB_PATH（既定 cats.md）。リポジトリ・トークンはタスクと同じ。

import { catsConfig, rememberCats } from './data.js';
import { careHandler } from './plants.js';

export const onRequestPost = careHandler({
  config: catsConfig, remember: rememberCats, key: 'cats', withTime: true,
  message: (name) => '猫: ' + name,
  done: /^猫: (?!.* を(?:追加|編集|取り消し)$)(.+)$/,
});
