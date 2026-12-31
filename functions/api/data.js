// Cloudflare Pages Function: GET /api/data
// ぴよログのデータフィードと Google カレンダー（iCal 形式の非公開アドレス）を代わりに取りに行き、まとめて返す。
// フィードURL・カレンダーURLは Cloudflare の環境変数（シークレット）にだけ置き、ブラウザには渡さない。
//
// 環境変数
//   PIYOLOG_FEED_URL    ぴよログのデータフィードURL（必須）
//   CALENDAR_ICS_URL    Google カレンダーの「iCal 形式の非公開アドレス」。複数なら改行かスペースで区切る（任意）
//   BIRTHDAY            誕生日 YYYY-MM-DD（任意。生後○日目の表示に使う。下の Git から読めないときに使う）
//   BIRTHDAY_GITHUB_REPO  誕生日を書いたファイルのある GitHub リポジトリ 例: owner/family（任意）
//   BIRTHDAY_GITHUB_PATH  そのファイルのパス（任意。既定 docs/child-1/README.md）。「生年月日」の行の日付を読む
//   BIRTHDAY_GITHUB_TOKEN そのリポジトリを読むだけのトークン（Contents を Read-only に。任意）
//   ACCESS_TEAM_DOMAIN  Cloudflare Access のチームドメイン 例: example.cloudflareaccess.com（必須）
//   ACCESS_AUD          Access アプリケーションの AUD タグ（必須）
//   TIME_ZONE           予定の日付の区切りに使うタイムゾーン（任意。既定 Asia/Tokyo）
//   TASKS_GITHUB_REPO   タスクを書いた Markdown を置く GitHub リポジトリ 例: owner/repo（任意。ダッシュボードのタスク）
//   TASKS_GITHUB_PATH   そのファイルのパス（任意。既定 tasks.md）
//   TASKS_GITHUB_BRANCH 読むブランチ（任意。既定はリポジトリの既定ブランチ）
//   TASKS_GITHUB_TOKEN  非公開リポジトリを読むためのトークン。ボードから書き換えるなら Contents を Read and write に（任意）
//   PLANTS_GITHUB_PATH  植物の水やりのファイルのパス（任意。既定 plants.md。リポジトリ・ブランチ・トークンはタスクと同じ）
//   CATS_GITHUB_PATH    猫の世話のファイルのパス（任意。既定 cats.md。リポジトリ・ブランチ・トークンはタスクと同じ）
//   FOOD_GITHUB_PATH    猫の食べたフードの量のファイルのパス（任意。既定 cat-food.md。読むだけ）
//   WIKI_GITHUB_PATH    家のメモ（Wiki タブ）のファイルのパス（任意。既定 wiki.md。/api/wiki が読み書きする）
//   WEATHER_LAT / WEATHER_LON  天気を出す場所の緯度・経度（任意。ダッシュボードの天気。予報は Open-Meteo、いまの気温と雨は気象庁のアメダス）
//   AMEDAS_STATION      いまの気温と雨に使うアメダスの観測所の番号（任意。既定は WEATHER_LAT/LON にいちばん近い観測所）
//
// Cloudflare Access のログインを通ったリクエストかどうかを、ここでも署名付きトークンで確かめる。
// Access の設定が漏れていても、ログインしていない人にデータを返さないため。

const PIYOLOG_RE = /^https:\/\/feed\.piyolog\.com\/v1\/feed\/(24h|3d|7d|28d)\/[^\/\s?#]+\/[^\/\s?#]+\/?$/;
const PIYOLOG_TTL = 60 * 1000;       // ぴよログは1分に1回まで（フィードの利用ルール）
const CALENDAR_TTL = 5 * 60 * 1000;  // カレンダーは5分に1回
const MAX_EVENTS = 20;
const TASKS_TTL = 60 * 1000;          // タスクは1分に1回
const WEATHER_TTL = 15 * 60 * 1000;   // 天気は15分に1回
const MAX_TASKS = 100;
const DAY = 86400000;

// 同じ実行環境が続くあいだだけ使う、メモリ上のキャッシュ
const memo = { amedas: null, amedasTable: null, weather: null, birthday: null, certs: null, daily: null, shared: {} };

export async function onRequestGet({ request, env }) {
  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: { code: auth.code } }, auth.status);

  const query = new URL(request.url).searchParams;
  if (query.has('revision')) return json({ revision: await boardRevision(env) }, 200);
  const fresh = query.has('changed');
  const tz = validTz(env.TIME_ZONE) ? env.TIME_ZONE : 'Asia/Tokyo';
  const pmeta = {}; // ぴよログを取りに行った時刻（at）が入る。画面の更新ボタンが、次に取りに行ける時刻を知るのに使う
  let [piyolog, calendar, tasks, plants, cats, food, weather, gitBirthday, daily, history] = await Promise.all([getPiyolog(env, pmeta), getCalendar(env, tz), getTasks(env, fresh), getPlants(env, fresh), getCats(env, fresh), getFood(env), getWeather(env, tz), getBirthday(env), getDaily(env, todayIn(tz)), getHistory(env, fresh)]);
  // やったことのタスクに、tasks.md の済みの行の担当を付ける（コミットのメッセージには担当がないため）
  const whoOf = (tasks && tasks.doneWho) || {};
  if (Array.isArray(history)) history.forEach((it) => { if (it.kind === 'task' && whoOf[it.text]) it.who = whoOf[it.text]; });
  history = editedTimes(history, { plant: plants, cat: cats }, tz);
  const birthday = gitBirthday || (/^\d{4}-\d{2}-\d{2}$/.test(env.BIRTHDAY || '') ? env.BIRTHDAY : null);
  return json({ piyolog, piyolog_at: pmeta.at ? new Date(pmeta.at).toISOString() : null, calendar, tasks, plants, cats, food, weather, birthday, daily, history, generated_at: new Date().toISOString() }, 200);
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, private',
      'x-content-type-options': 'nosniff',
    },
  });
}

/* ---------- 誕生日（家族の記録のリポジトリにある「生年月日」の行） ---------- */
// 例: 「| 生年月日 | 2026-11-20 |」「生年月日: 2026年11月20日」。読めた日付だけを返し、ファイルの他の中身は返さない。
// 読めないとき（未設定・未記入・権限なし）は null。そのときは BIRTHDAY を使う
const BIRTHDAY_TTL = 60 * 60 * 1000; // 1時間に1回
async function getBirthday(env) {
  const repo = (env.BIRTHDAY_GITHUB_REPO || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  const path = (env.BIRTHDAY_GITHUB_PATH || 'docs/child-1/README.md').trim().replace(/^\/+/, '');
  if (!path || path.split('/').some((p) => !p || p === '..')) return null;
  const hit = memo.birthday;
  if (hit && Date.now() - hit.at < BIRTHDAY_TTL) return hit.value;
  let value = null;
  try {
    const body = await familyFile(env, repo, path);
    if (body) value = parseBirthday(body);
  } catch (e) { /* 読めなければ BIRTHDAY を使う */ }
  memo.birthday = { at: Date.now(), value };
  return value;
}
async function familyFile(env, repo, path) {
  const headers = { 'user-agent': 'ikuji-board', 'x-github-api-version': '2022-11-28', accept: 'application/vnd.github.raw+json' };
  const token = (env.BIRTHDAY_GITHUB_TOKEN || '').trim();
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch('https://api.github.com/repos/' + repo + '/contents/' + path.split('/').map(encodeURIComponent).join('/'), { headers });
  return res.ok ? res.text() : null;
}

export function parseDaily(body) {
  const rows = [];
  for (const line of body.split('\n')) {
    const [, date, , feeds, sleep, , pee, poop] = line.split('|').map(x => x.trim());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d+$/.test(pee) || !/^\d+$/.test(poop)) continue;
    const formula = feeds.match(/(?:^|、)ミルク\s+(\d+)(?:（(\d+)ml）)?/);
    const breast = feeds.match(/(?:^|、)母乳\s+(\d+)/);
    const expressed = feeds.match(/(?:^|、)搾母乳\s+(\d+)(?:（(\d+)ml）)?/);
    const duration = sleep.match(/^(\d+)時間(\d+)分/);
    rows.push({ date, ml: Number(formula?.[2] || 0), formula: Number(formula?.[1] || 0),
      breast: Number(breast?.[1] || 0), expressed: Number(expressed?.[1] || 0), expressedMl: Number(expressed?.[2] || 0),
      sleep: duration ? Number(duration[1]) * 60 + Number(duration[2]) : null,
      pee: Number(pee), poop: Number(poop) });
  }
  return rows;
}

export async function getDaily(env, today) {
  const repo = (env.BIRTHDAY_GITHUB_REPO || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return [];
  const first = new Date(Date.parse(today) - 6 * DAY).toISOString().slice(0, 10);
  const key = repo + today;
  if (memo.daily?.key === key && Date.now() - memo.daily.at < 10 * 60000) return memo.daily.rows;
  const months = [...new Set([first.slice(0, 7), today.slice(0, 7)])];
  const files = await Promise.all(months.map(async month => {
    try {
      const body = await familyFile(env, repo, 'piyolog/daily/' + month + '.md');
      return body ? parseDaily(body) : [];
    } catch { return []; }
  }));
  const rows = files.flat().filter(row => row.date >= first && row.date <= today);
  memo.daily = { key, at: Date.now(), rows };
  return rows;
}

export function parseBirthday(text) {
  for (const line of splitLines(text)) {
    if (line.indexOf('生年月日') < 0) continue;
    const m = /(\d{4})\s*[-\/年.]\s*(\d{1,2})\s*[-\/月.]\s*(\d{1,2})/.exec(line);
    if (!m) continue;
    const s = m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    const d = new Date(s + 'T00:00:00Z');
    if (!isNaN(d) && d.toISOString().slice(0, 10) === s) return s;
  }
  return null;
}

/* ---------- ぴよログ ---------- */
async function getPiyolog(env, meta) {
  const url = (env.PIYOLOG_FEED_URL || '').trim();
  if (!url) return { error: { code: 'not_configured' } };
  if (!PIYOLOG_RE.test(url)) return { error: { code: 'bad_feed_url' } };
  // 実行単位が複数あっても1分に1回になるよう、共有の置き場所で数える。失敗も覚えておき、連続で問い合わせない
  return refresh(await sharedStore('piyolog', url), PIYOLOG_TTL, meta, async () => {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      const body = await res.json().catch(() => null);
      if (res.ok && body && Array.isArray(body.records)) return body;
      return { error: { code: (body && body.error && body.error.code) || 'http_' + res.status } };
    } catch (e) {
      return { error: { code: 'fetch_failed' } };
    }
  });
}

/* ---------- カレンダー ---------- */
// Cloudflare は実行単位（isolate）をいくつも並べて動かすので、メモリの memo だけだと
// 「変更のあとに読んだ単位」と「変更の前に読んだ単位」が交互に答え、表示が新旧で行き来する。
// そこで、読んだ iCal を Cache API（同じデータセンターの実行単位で共有）に置き、どの単位も同じ中身を使う。
// また Google の非公開アドレスは、しばらく古い中身を返すことがあるので、受け取った中身の
// LAST-MODIFIED の最大が、置いてある中身より古ければ、古い返事とみなして置いてある方を使い続ける
// （置いてから STALE_GUARD を過ぎたら、予定を消したときのために新しい方を受け入れる）。
const STALE_GUARD = 30 * 60 * 1000;
const CAL_KEEP = 24 * 60 * 60; // Cache API に置いておく長さ（秒）。新しさは at で自分で見る

async function getCalendar(env, tz) {
  const urls = (env.CALENDAR_ICS_URL || '').split(/[\s,]+/).filter(Boolean);
  if (!urls.length) return null; // 未設定なら画面に予定の欄を出さない
  const now = Date.now();
  // 今日の0時から、あしたの0時まで
  const today = startOfDay(now, tz);
  const from = today, to = addDaysMs(today, 1, tz);
  let events = [], failed = 0;
  await Promise.all(urls.map(async (u) => {
    try {
      if (!/^https:\/\//.test(u)) throw new Error('bad url');
      const text = await icsText(u, now);
      events = events.concat(eventsBetween(text, from, to, tz));
    } catch (e) {
      failed++;
    }
  }));
  events.sort((a, b) => a.start - b.start || (b.allDay ? 1 : 0) - (a.allDay ? 1 : 0));
  return failed === urls.length
    ? { error: { code: 'fetch_failed' } }
    : { from, to, events: events.slice(0, MAX_EVENTS), partial: failed > 0 };
}

// 1つのアドレスの iCal の中身。置いてある中身が CALENDAR_TTL より新しければそれを使い、古ければ読み直す
async function icsText(url, now) {
  const store = await calStore(url);
  const kept = await store.get();
  if (kept && now - kept.checked < CALENDAR_TTL) return kept.text;
  let text;
  try {
    const res = await fetch(url, { headers: { accept: 'text/calendar' } });
    if (!res.ok) throw new Error('http ' + res.status);
    text = await res.text();
    if (text.indexOf('BEGIN:VCALENDAR') < 0) throw new Error('not ics');
  } catch (e) {
    if (kept) return kept.text; // 読めなかったときは、前に読めた中身で出す
    throw e;
  }
  const stamp = icsStamp(text);
  if (kept && stamp < kept.stamp && now - kept.stored < STALE_GUARD) {
    // 置いてある中身より古い返事。置いてある方を使い続け、CALENDAR_TTL たったらまた読む
    await store.put({ text: kept.text, stamp: kept.stamp, stored: kept.stored, checked: now });
    return kept.text;
  }
  await store.put({ text, stamp, stored: now, checked: now });
  return text;
}

// 中身の新しさの目安: VEVENT の LAST-MODIFIED のうち、いちばん新しいもの（UTC の YYYYMMDDTHHMMSSZ。文字の順で比べられる）
export function icsStamp(text) {
  let max = '';
  const re = /^LAST-MODIFIED(?:;[^:\r\n]*)?:(\d{8}T\d{6}Z?)\s*$/gm;
  let m;
  while ((m = re.exec(text))) if (m[1] > max) max = m[1];
  return max;
}

function calStore(url) { return sharedStore('calendar', url, (v) => typeof v.text === 'string'); }

// 実行単位をまたいで共有する置き場所。Cache API（同じデータセンターの実行単位で共有）と、この実行単位のメモリの両方に置き、
// 読むときは新しいほう（checked か at が大きいほう）を使う。Cache API が使えない・置けないときもメモリで動く。
// キーには名前とアドレスのハッシュを使う（非公開アドレスをキャッシュのキーに出さない）
async function sharedStore(name, id, ok = () => true) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const local = (memo.shared = memo.shared || {}), slot = name + '/' + hex;
  const cache = typeof caches !== 'undefined' && caches.default;
  const key = cache ? new Request('https://ikuji-board.cache/' + slot) : null;
  const age = (v) => (v ? v.checked || v.at || 0 : -1);
  return {
    async get() {
      let shared = null;
      if (cache) {
        try {
          const res = await cache.match(key);
          const v = res ? await res.json() : null;
          if (v && ok(v)) shared = v;
        } catch (e) { /* 読めなければメモリのほう */ }
      }
      const mine = local[slot] || null;
      return age(shared) >= age(mine) ? shared : mine;
    },
    async put(v) {
      local[slot] = v;
      if (!cache) return;
      try {
        await cache.put(key, new Response(JSON.stringify(v), {
          headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + CAL_KEEP },
        }));
      } catch (e) { /* 置けなくても表示はできる */ }
    },
  };
}

// 読み直すあいだにボードから書き込まれた（置いてある方が読み始めより新しい）ときは、読んだ古い中身で上書きしない
// meta があれば、返す値を取りに行った時刻を meta.at に入れる
async function refresh(store, ttl, meta, load) {
  const hit = await store.get();
  if (hit && Date.now() - hit.at < ttl) { if (meta) meta.at = hit.at; return hit.value; }
  const started = Date.now();
  const value = await load();
  const latest = await store.get();
  if (latest && latest.at > started) { if (meta) meta.at = latest.at; return latest.value; }
  await store.put({ at: started, value });
  if (meta) meta.at = started;
  return value;
}

/* ---------- タスク（GitHub のリポジトリにある Markdown のチェックリスト） ---------- */
// 例:
//   ## 買い物
//   - [ ] おむつ（新生児用） 📅 2026-12-15
//   - [x] ミルク缶
//   - [ ] 内祝いを送る 妻
//     - [ ] 住所を集める
//     - [x] 品物を選ぶ
// 「- [ ]」「- [x]」の行だけを読む。行の中の YYYY-MM-DD は期限とみなす。「##」などの見出しはグループ名にする。
// 半角スペース2つ以上で字下げした行は、直前の字下げなしのタスクの子（1段まで。もっと深くても同じ親の子にする）。
// 名前の末尾の「 夫」「 妻」（半角スペース＋1字）は担当として名前から分ける。
// タスクのファイルの場所と、GitHub に送るヘッダー。未設定なら null、形が違えば { error }
export function tasksConfig(env) { return githubFileConfig(env, env.TASKS_GITHUB_PATH || 'tasks.md'); }
// 植物の水やりのファイル。タスクと同じリポジトリ・ブランチ・トークンを使う
export function plantsConfig(env) { return githubFileConfig(env, env.PLANTS_GITHUB_PATH || 'plants.md'); }
// 猫の世話のファイル。これもタスクと同じリポジトリ
export function catsConfig(env) { return githubFileConfig(env, env.CATS_GITHUB_PATH || 'cats.md'); }
// 猫の食べたフードの量のファイル（Claude Duet が書く。ボードは読むだけ）
export function foodConfig(env) { return githubFileConfig(env, env.FOOD_GITHUB_PATH || 'cat-food.md'); }
// 家のメモ（Wiki タブ）のファイル。まだなければ、最初に保存したときに作る
export function wikiConfig(env) {
  const cfg = githubFileConfig(env, env.WIKI_GITHUB_PATH || 'wiki.md');
  return cfg && !cfg.error ? { ...cfg, allowMissing: true } : cfg;
}
function githubFileConfig(env, filePath) {
  const repo = (env.TASKS_GITHUB_REPO || '').trim();
  if (!repo) return null; // 未設定なら画面に「設定すると出ます」とだけ出す
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: { code: 'bad_repo' } };
  const path = String(filePath).trim().replace(/^\/+/, '');
  if (!path || path.split('/').some((p) => !p || p === '..')) return { error: { code: 'bad_path' } };
  const branch = (env.TASKS_GITHUB_BRANCH || '').trim();
  const url = 'https://api.github.com/repos/' + repo + '/contents/' + path.split('/').map(encodeURIComponent).join('/');
  const headers = { 'user-agent': 'ikuji-board', 'x-github-api-version': '2022-11-28' };
  const token = (env.TASKS_GITHUB_TOKEN || '').trim();
  if (token) headers.authorization = 'Bearer ' + token;
  return { url, branch, headers };
}
export function githubErrorCode(status) {
  return status === 404 ? 'tasks_not_found' : status === 401 || status === 403 ? 'tasks_forbidden' : 'http_' + status;
}
// 完了にしたあとなど、読み直した結果を、どの実行単位からもすぐ返せるように共有の置き場所に覚え直す
function fileStore(key, cfg) { return sharedStore(key, cfg.url + '#' + (cfg.branch || '')); }
async function remember(key, cfg, value) { await (await fileStore(key, cfg)).put({ at: Date.now(), value }); }
export function rememberTasks(value, cfg) { return remember('tasks', cfg, value); }
export function rememberPlants(value, cfg) { return remember('plants', cfg, value); }
export function rememberCats(value, cfg) { return remember('cats', cfg, value); }

/* ---------- 家のメモ（wiki.md） ---------- */
// 例:
//   # 家のメモ
//   ## Wi-Fi
//   SSID: home-5g
//   パスワード: abcd1234
//   ## レシピ
//   [Notion のレシピ一覧](https://www.notion.so/...)
// 「## 見出し」1つが1枚のページ（カード）。中身は次の見出しまでの行そのまま。「# 」の大見出しと、最初の「## 」より前は読まない。
// コードブロックの中の「## 」は見出しにしない。
// 返すもの: { pages: [{ title, body, line: 見出しの行, next: 次の見出しの行（なければ行数） }] }
// 見出しのすぐ下に WIKI_TV_OFF の行があるページは、テレビに出さない（tv: false）。この行は中身（body）には入れない
export const WIKI_TV_OFF = '<!-- テレビに出さない -->';
export function parseWiki(text) {
  const lines = splitLines(text || '');
  const pages = [];
  let cur = null, inCode = false;
  const close = (i) => {
    if (!cur) return;
    const body = cur.rows;
    const trim = () => { while (body.length && !body[0].trim()) body.shift(); };
    trim();
    const tv = !(body.length && body[0].trim() === WIKI_TV_OFF);
    if (!tv) { body.shift(); trim(); }
    while (body.length && !body[body.length - 1].trim()) body.pop();
    pages.push({ title: cur.title, body: body.join('\n'), tv, line: cur.line, next: i });
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) inCode = !inCode;
    else if (!inCode) {
      const h = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(line);
      if (h) {
        close(i);
        if (h[1] === '##') cur = { title: h[2], line: i, rows: [] };
        continue;
      }
    }
    if (cur) cur.rows.push(line);
  }
  close(lines.length);
  return { pages };
}

function getTasks(env, fresh) { return getGithubFile(tasksConfig(env), 'tasks', parseTasks, fresh); }
function getPlants(env, fresh) { return getGithubFile(plantsConfig(env), 'plants', parseCare, fresh); }
function getCats(env, fresh) { return getGithubFile(catsConfig(env), 'cats', parseCare, fresh); }
function getFood(env) { return getGithubFile(foodConfig(env), 'food', parseFood); }

/* ---------- やったこと（ボードで済みにした記録） ---------- */
// ボードが書いたコミット（tasks.md・plants.md・cats.md）のメッセージから、済みにしたものを新しい順に並べる。
// 「元に戻す」のコミット（未完了に戻す・取り消し）があれば、それより前の同じものの済みを1つ消す。
// 返すもの: [{ kind: 'task' | 'plant' | 'cat', text, at: ISO, sha }]（ファイルごとに直近40コミットまで）
const HISTORY_TTL = 60 * 1000;
const HISTORY_RULES = {
  task: { done: /^タスク: (.+?) を完了(?:、.+ も完了)?（ボードから）$/, undo: /^タスク: (.+?) を未完了に戻す（ボードから）$/ },
  plant: { done: /^植物: (.+)に水やり$/, undo: /^植物: (.+)に水やり を取り消し$/, edit: /^植物: (.+) を編集$/ },
  cat: { done: /^猫: (.+)$/, undo: /^猫: (.+) を取り消し$/, edit: /^猫: (.+) を編集$/, skip: / を(?:追加|編集|取り消し)$/ },
};
function historyStore(cfg) { return sharedStore('history', cfg.url.replace(/\/contents\/.*$/, '') + '#' + (cfg.branch || '')); }
// ボードから書き込んだら、次に読むときに作り直す（共有の置き場所の時刻を 0 にする）
// 保存直後は共有キャッシュ、別拠点の変更は最新コミットで検知する。
function revisionStore(cfg) {
  return sharedStore('revision', cfg.url.split('/contents/')[0] + '#' + (cfg.branch || ''));
}
export async function forgetHistory(cfg, revision) {
  if (!cfg || !cfg.url) return;
  await (await historyStore(cfg)).put({ at: 0, value: null });
  await (await revisionStore(cfg)).put({ at: Date.now(), checked: Date.now(), value: revision || crypto.randomUUID() });
}
export async function boardRevision(env) {
  const cfg = tasksConfig(env);
  if (!cfg || cfg.error) return null;
  const store = await revisionStore(cfg);
  const hit = await store.get(), now = Date.now();
  if (hit && now - hit.checked < 12000) return hit.value;
  if (!cfg.headers.authorization) return hit?.value || null;
  const url = cfg.url.split('/contents/')[0] + '/commits?per_page=1' +
    (cfg.branch ? '&sha=' + encodeURIComponent(cfg.branch) : '');
  let value = hit?.value || null;
  try {
    const res = await fetch(url, { headers: cfg.headers, signal: AbortSignal.timeout(5000) });
    if (res.ok) value = (await res.json())[0]?.sha || value;
  } catch { /* 通常の定期更新は続ける */ }
  const latest = await store.get();
  if (latest && latest.checked > now) return latest.value;
  await store.put({ at: now, checked: now, value });
  return value;
}
export async function getHistory(env, fresh = false) {
  const files = { task: tasksConfig(env), plant: plantsConfig(env), cat: catsConfig(env) };
  if (!files.task || files.task.error) return null;
  return refresh(await historyStore(files.task), fresh ? 0 : HISTORY_TTL, null, async () => {
    const lists = await Promise.all(Object.keys(files).map(async (kind) => {
      const cfg = files[kind];
      if (!cfg || cfg.error) return [];
      const m = /^(https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+)\/contents\/(.+)$/.exec(cfg.url);
      if (!m) return [];
      const url = m[1] + '/commits?per_page=40&path=' + m[2] + (cfg.branch ? '&sha=' + encodeURIComponent(cfg.branch) : '');
      try {
        const res = await fetch(url, { headers: { ...cfg.headers, accept: 'application/vnd.github+json' } });
        const body = res.ok ? await res.json() : null;
        return Array.isArray(body) ? body.map((c) => ({ kind, sha: c.sha, at: c.commit && c.commit.committer && c.commit.committer.date, message: ((c.commit && c.commit.message) || '').split('\n')[0] })) : [];
      } catch (e) { return []; }
    }));
    const all = [].concat(...lists).filter((c) => c.sha && c.at).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    // edited: 済みにしたあと、同じものを編集した（📅を直したかもしれない）。いちばん新しい済みにだけ付ける
    const undone = {}, edits = {}, seen = {}, items = [];
    for (const c of all) {
      const rule = HISTORY_RULES[c.kind];
      const u = rule.undo.exec(c.message);
      if (u) { const k = c.kind + '\t' + u[1]; undone[k] = (undone[k] || 0) + 1; continue; }
      const e = rule.edit && rule.edit.exec(c.message);
      if (e) { edits[c.kind + '\t' + e[1]] = true; continue; }
      if (rule.skip && rule.skip.test(c.message)) continue;
      const d = rule.done.exec(c.message);
      if (!d) continue;
      const k = c.kind + '\t' + d[1];
      if (undone[k]) { undone[k]--; continue; }
      const it = { kind: c.kind, text: d[1], at: c.at, sha: c.sha };
      if (edits[k] && !seen[k]) it.edited = true;
      seen[k] = true;
      items.push(it);
    }
    return items;
  });
}
// 済みにしたあとで編集したものは、いまの📅の日時をやったことの時刻にする（編集で直した時刻を出す）。
// 📅に時刻がなければ（植物）、日付だけ置き換えて時刻は済みにしたときのまま。同じ名前が2つ以上あれば分からないので変えない
export function editedTimes(history, lists, tz) {
  if (!Array.isArray(history)) return history;
  let moved = false;
  history = history.map(({ edited, ...it }) => {
    if (edited) moved = retime(it) || moved;
    return it;
  });
  if (moved) history.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return history;
  function retime(it) {
    const items = (lists[it.kind] && lists[it.kind].items) || [];
    const same = items.filter((p) => p.name === it.text);
    if (same.length !== 1 || !same[0].last) return false;
    const [y, mo, d] = same[0].last.split('-').map(Number);
    const was = new Date(wallClock(Date.parse(it.at), tz));
    const [h, mi] = same[0].time ? same[0].time.split(':').map(Number) : [was.getUTCHours(), was.getUTCMinutes()];
    const s = same[0].time ? 0 : was.getUTCSeconds();
    const at = new Date(zoned({ y, mo: mo - 1, d, h, mi, s }, tz)).toISOString();
    if (at === it.at) return false;
    it.at = at;
    return true;
  }
}
async function getGithubFile(cfg, key, parse, fresh = false) {
  if (!cfg || cfg.error) return cfg;
  return refresh(await fileStore(key, cfg), fresh ? 0 : TASKS_TTL, null, async () => {
    try {
      const res = await fetch(cfg.url + (cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : ''), { headers: { ...cfg.headers, accept: 'application/vnd.github.raw+json' } });
      if (res.ok) return parse(await res.text());
      return { error: { code: githubErrorCode(res.status) } };
    } catch (e) {
      return { error: { code: 'fetch_failed' } };
    }
  });
}

/* ---------- 植物の水やり（plants.md）と猫の世話（cats.md）。どちらも同じリポジトリ ---------- */
// 例:
//   ## 室内
//   - パキラ 💧21 📅 2026-12-11
//   ## ハチ
//   - トイレ掃除 🔁12時間 📅 2026-12-11 08:30
// 1行1つ。💧N / 🔁N日 は何日おきか、🔁N時間 は何時間おきか。📅は最後にした日（時刻つきでもよい。なければ「今やる」）。
// 間隔の書いていない行は「前回からどれだけたったか」だけを出す。見出しは置き場所・猫の名前。
// 返す1件: { name, every, unit: 'd' | 'h' | null, last: 'YYYY-MM-DD' | null, time: 'HH:MM' | null, group, line }
export function parseCare(text, headings = null) {
  const items = [];
  let group = '', inCode = false;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { group = plain(h[1]); if (headings) headings.push({ group, line:i }); continue; }
    const m = /^\s*[-*+]\s+(?!\[[ xX]\]\s)(.*)$/.exec(line);
    if (!m) continue;
    const p = careParts(m[1]);
    if (p.name && items.length < MAX_TASKS) items.push({ ...p, group, line: i });
  }
  return { items };
}
export const parsePlants = parseCare;

/* ---------- 猫の食べたフードの量（cat-food.md。Claude Duet が1日1行足す） ---------- */
// 例:
//   ## ハチ
//   - 2026-12-11 45g
// 見出しは猫の名前。1行1日で、日付と量（g）。同じ日が2行あれば後の行を使う。ボードは猫タブのグラフに出すだけで、書き換えない。
// 返すもの: { cats: [{ name, days: [{ date, g }] }] }（日付の古い順、猫ごとに直近 MAX_FOOD_DAYS 日まで）
const MAX_FOOD_DAYS = 60;
export function parseFood(text) {
  const cats = [];
  let cur = null, inCode = false;
  for (const line of splitLines(text)) {
    if (/^\s*(```|~~~)/.test(line)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { cur = { name: plain(h[1]), map: {} }; cats.push(cur); continue; }
    const m = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (!m) continue;
    const body = m[1].replace(/[０-９．ｇ－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)); // 全角の数字・記号を半角に
    const d = /(\d{4}-\d{2}-\d{2})/.exec(body);
    const g = /(\d+(?:\.\d+)?)\s*(?:g|グラム)/i.exec(d ? body.replace(d[1], '') : body);
    if (!d || !g) continue;
    if (!cur) { cur = { name: '', map: {} }; cats.push(cur); }
    cur.map[d[1]] = +g[1];
  }
  return { cats: cats.map((c) => ({ name: c.name, days: Object.keys(c.map).sort().slice(-MAX_FOOD_DAYS).map((date) => ({ date, g: c.map[date] })) })) };
}
// 「📅 YYYY-MM-DD」か「📅 YYYY-MM-DD HH:MM」
export const CARE_DATE = /📅\s*(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?/;
// 1行の中身（「- 」のあと）→ 名前・間隔・最後にした日時
export function careParts(body) {
  let every = null, unit = null, last = null, time = null;
  const e = /(?:💧\s*(\d{1,3})|🔁\s*(\d{1,3})\s*(日|時間|d|h)?)/.exec(body);
  if (e) {
    every = +(e[1] || e[2]);
    unit = e[3] === '時間' || e[3] === 'h' ? 'h' : 'd';
    if (!every) { every = null; unit = null; }
    body = body.slice(0, e.index) + ' ' + body.slice(e.index + e[0].length);
  }
  const d = CARE_DATE.exec(body);
  if (d) {
    last = d[1];
    if (d[2] && +d[2] < 24 && +d[3] < 60) time = d[2].padStart(2, '0') + ':' + d[3];
    body = body.slice(0, d.index) + ' ' + body.slice(d.index + d[0].length);
  }
  return { name: plain(body), every, unit, last, time };
}
// その土地の今日の日付 YYYY-MM-DD と、いまの時刻 HH:MM
export function nowIn(tz) {
  const d = new Date(wallClock(Date.now(), tz));
  const p = (n) => String(n).padStart(2, '0');
  return { date: d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()), time: p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) };
}
export function todayIn(tz) { return nowIn(tz).date; }

// 返す1件: { text, due, group, line, who: '夫' | '妻' | null }。
// 親には sub（子の行番号。済みの子も含む）、子には parent（親の行番号）がつく。子は親のすぐ後ろに並ぶ。
// 済みの親の子は、まだでも出さない。done は「- [x]」の行の数（子も数える）
export function parseTasks(text) {
  const items = [];
  // 済みの行の担当（名前 → '夫' / '妻'）。やったことの一覧に担当のアイコンを付けるのに使う。子に担当がなければ親の担当
  const doneWho = {};
  let group = '', done = 0, inCode = false;
  let top = null; // いまの字下げなしのタスク: { item（まだなら）, done, who }
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { inCode = !inCode; top = null; continue; }
    if (inCode) continue;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { group = plain(h[1]); top = null; continue; }
    const m = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    const child = !!m && top && TASK_INDENT.test(m[1]);
    if (!m) {
      if (line.trim() && !TASK_INDENT.test(line)) top = null; // 字下げなしの地の文で、親の続きは終わり
      continue;
    }
    const isDone = m[2] !== ' ';
    if (isDone) done++;
    const own = taskParts(!child && m[3].startsWith(LATER_PREFIX) ? m[3].slice(LATER_PREFIX.length) : m[3]);
    const who = own.who || (child ? top.who : '') || '';
    if (isDone && own.text && who) doneWho[own.text] = who;
    if (child) {
      if (top.item) top.item.sub.push(i);
      if (isDone || !top.item) continue;
    } else {
      top = { item: null, who: own.who || '' };
      if (isDone) continue;
    }
    const later = !child && group !== '買い物' && m[3].startsWith(LATER_PREFIX);
    const p = taskParts(later ? m[3].slice(LATER_PREFIX.length) : m[3]);
    if (!p.text || items.length >= MAX_TASKS) continue;
    // line はファイルの何行目か（0から）。ボードから完了にするとき、どの行かを確かめるのに使う
    const it = { text: p.text, due: p.due, group, line: i, who: p.who };
    if (p.memo) it.memo = p.memo;
    if (p.place) it.place = p.place;
    if (later) it.later = true;
    if (child) it.parent = top.item.line;
    else { it.sub = []; top.item = it; }
    items.push(it);
  }
  return { items, done, doneWho };
}
// 子の行の字下げ（半角スペース2つ以上か、タブ）
const TASK_INDENT = /^(?: {2,}|\t)/;
export const LATER_PREFIX = '🔜 ';
// 書き戻し用に、区切りと空白を含む元の文字列を残す。
// suffix は「 📍 場所」と「 ⏳ 条件メモ」（この順。どちらも省略できる）。メモの中の 📍 は場所として読まない
export function splitTaskMemo(body) {
  const m = body.indexOf(' ⏳ '), head = m < 0 ? body : body.slice(0, m), p = head.indexOf(' 📍 ');
  const at = p >= 0 ? p : m;
  return { body: at < 0 ? body : body.slice(0, at), suffix: at < 0 ? '' : body.slice(at),
    place: p < 0 ? '' : head.slice(p + ' 📍 '.length).trim(), memo: m < 0 ? '' : body.slice(m + ' ⏳ '.length).trim() };
}
// Google マップのリンクだけを受け付ける（それ以外なら null）。Markdown のリンクに入れられる形にして返す
export function mapUrl(s) {
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.port) return null;
  const h = u.hostname, maps = /^\/maps(\/|$)/.test(u.pathname);
  const ok = h === 'maps.app.goo.gl' || (h === 'goo.gl' && maps) || /^maps\.google\.(com|co\.jp)$/.test(h) || (/^(www\.)?google\.(com|co\.jp)$/.test(h) && maps);
  const href = u.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return ok && href.length <= 1500 ? href : null;
}
// 📍 の中身 → { name, url }。「[名前](リンク)」・リンクだけ・名前だけのどれでもよい。空なら null
export function parsePlace(s) {
  if (!s) return null;
  const m = /^\[([^\]]*)\]\(([^)\s]+)\)$/.exec(s);
  const url = mapUrl(m ? m[2] : s);
  const name = plain(m ? m[1] : url ? '' : s);
  return name || url ? { name: name || '地図', url: url || '' } : null;
}
export function placeText(p) { return p.url ? '[' + p.name + '](' + p.url + ')' : p.name; }

// メモ内の日付や「夫」「妻」は、期限や担当として読まない。
export function taskParts(body) {
  const parts = splitTaskMemo(body);
  body = parts.body;
  let due = null;
  const d = /(?:📅|期限[:：]?|due[:：]?)?\s*(\d{4})-(\d{2})-(\d{2})/i.exec(body);
  if (d) { due = d[1] + '-' + d[2] + '-' + d[3]; body = body.slice(0, d.index) + ' ' + body.slice(d.index + d[0].length); }
  let who = null;
  const w = / (夫|妻)[ \t]*$/.exec(body);
  if (w) { who = w[1]; body = body.slice(0, w.index); }
  return { text: plain(body), due, who, memo: parts.memo, place: parsePlace(parts.place) };
}

export function splitLines(text) { return text.split(/\r\n|\n|\r/); }

// Markdown の飾りを外す: [文字](URL) → 文字、**太字** → 太字、`コード` → コード
function plain(s) {
  return s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|`)/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/* ---------- 天気（Open-Meteo。APIキーは不要） ---------- */
async function getWeather(env, tz) {
  const lat = parseFloat(env.WEATHER_LAT), lon = parseFloat(env.WEATHER_LON);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return { error: { code: 'bad_location' } };
  const hit = memo.weather;
  const forecast = hit && Date.now() - hit.at < WEATHER_TTL ? hit.value : await getForecast(lat, lon, tz);
  if (forecast.error) return forecast;
  // いまの気温と雨は、アメダスの観測で置き換える（読めなければ予報のまま）
  const obs = await getAmedas(env, lat, lon);
  if (!obs) return forecast;
  return Object.assign({}, forecast, { now: withObs(forecast.now, obs) });
}

// 雲の量（%）がこれ以上なら、予報が晴れ・晴れ時々くもりでも、くもりのアイコンにする
// （気象庁の決まりでは雲が8割までは「晴れ」だが、6〜7割の空はくもりに見えるため）
const CLOUDY = 60;
const SUNNY = (c) => c >= 0 && c <= 2;
export function cloudy(code, cover) { return SUNNY(code) && typeof cover === 'number' && cover >= CLOUDY ? 3 : code; }


// 予報のモデル。日本の既定（気象庁のモデル）は雨や雲を早く切り上げやすかったので、ECMWF（ヨーロッパ中期予報センター）の
// 9km のモデルを使う。読めないときは Open-Meteo の既定のモデルで読み直す
const FORECAST_MODELS = ['ecmwf_ifs', ''];
async function getForecast(lat, lon, tz) {
  let value = { error: { code: 'fetch_failed' } };
  for (const model of FORECAST_MODELS) {
    value = await readForecast(lat, lon, tz, model);
    if (!value.error) break;
  }
  memo.weather = { at: Date.now(), value };
  return value;
}

async function readForecast(lat, lon, tz, model) {
  const q = new URLSearchParams({
    latitude: lat.toFixed(3), longitude: lon.toFixed(3), timezone: tz, timeformat: 'unixtime', forecast_days: '3', // 夜でも24時間先まで出せるように
    current: 'temperature_2m,weather_code,cloud_cover,is_day',
    hourly: 'temperature_2m,weather_code,cloud_cover,precipitation_probability,is_day',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
  });
  if (model) q.set('models', model);
  let value;
  try {
    const res = await fetch('https://api.open-meteo.com/v1/forecast?' + q, { headers: { accept: 'application/json' } });
    const b = await res.json().catch(() => null);
    if (!res.ok || !b || !b.current || !b.hourly || !b.daily || b.current.weather_code == null) throw new Error('http ' + res.status);
    const H = b.hourly, D = b.daily;
    value = {
      now: { temp: b.current.temperature_2m, code: cloudy(b.current.weather_code, b.current.cloud_cover), day: b.current.is_day === 1 },
      hours: H.time.map((t, i) => ({ t: t * 1000, temp: H.temperature_2m[i], code: cloudy(H.weather_code[i], H.cloud_cover ? H.cloud_cover[i] : null), pop: H.precipitation_probability[i], day: H.is_day[i] === 1 })),
      days: D.time.map((t, i) => ({ t: t * 1000, code: D.weather_code[i], max: D.temperature_2m_max[i], min: D.temperature_2m_min[i], pop: D.precipitation_probability_max[i] })),
    };
  } catch (e) {
    value = { error: { code: 'fetch_failed' } };
  }
  return value;
}

/* ---------- アメダス（気象庁の観測。いまの気温と、雨が降っているか） ---------- */
// 出典：気象庁ホームページ（https://www.jma.go.jp/bosai/amedas/）。観測の値で予報のいまの気温と天気を置き換えて（加工して）出す。
// 気温は、気温を測っているいちばん近い観測所。雨は、雨を測っている近くの観測所（15km 以内で近い順に2か所まで）のどれかで、
// 直近30分の10分間降水量に 0 より大きい値があれば「降っている」とみなす（雨量計は 0.5mm きざみなので、霧雨は数回に1回しか出ない）。
// 観測が40分より古いときや読めないときは使わない（予報のまま）。
const AMEDAS = 'https://www.jma.go.jp/bosai/amedas/';
const AMEDAS_TTL = 5 * 60 * 1000;          // 観測は10分ごとに出るので、5分に1回読む
const AMEDAS_TABLE_TTL = 24 * 60 * 60 * 1000; // 観測所の一覧は1日に1回
const AMEDAS_STALE = 40 * 60 * 1000;
const RAIN_WINDOW = 30 * 60 * 1000;

async function getAmedas(env, lat, lon) {
  const hit = memo.amedas;
  if (hit && Date.now() - hit.at < AMEDAS_TTL) return hit.value;
  let value = null;
  try {
    const st = await amedasStations(env, lat, lon);
    if (st) {
      const t = await (await fetch(AMEDAS + 'data/latest_time.txt')).text();
      const latest = Date.parse(t.trim());
      if (!isFinite(latest)) throw new Error('bad time');
      const ids = [...new Set([st.temp && st.temp.id, ...st.rain.map((r) => r.id)].filter(Boolean))];
      const data = {};
      await Promise.all(ids.map(async (id) => { data[id] = await amedasPoint(id, latest); }));
      value = amedasNow(st, data, latest, Date.now());
    }
  } catch (e) { value = null; }
  memo.amedas = { at: Date.now(), value };
  return value;
}

// 観測所の一覧から、気温と雨に使う観測所を選ぶ
async function amedasStations(env, lat, lon) {
  const hit = memo.amedasTable;
  let table = hit && Date.now() - hit.at < AMEDAS_TABLE_TTL ? hit.value : null;
  if (!table) {
    const res = await fetch(AMEDAS + 'const/amedastable.json');
    if (!res.ok) throw new Error('http ' + res.status);
    table = await res.json();
    memo.amedasTable = { at: Date.now(), value: table };
  }
  return pickStations(table, lat, lon, (env.AMEDAS_STATION || '').trim());
}

export function pickStations(table, lat, lon, fixed) {
  const deg = (v) => (Array.isArray(v) ? v[0] + v[1] / 60 : NaN);
  const list = Object.keys(table).map((id) => {
    const v = table[id], la = deg(v.lat), lo = deg(v.lon);
    const km = Math.hypot((la - lat) * 111, (lo - lon) * 111 * Math.cos(lat * Math.PI / 180));
    const el = String(v.elems || '');
    return { id, name: String(v.kjName || id).slice(0, 20), km, temp: el[0] === '1', rain: el[1] === '1' };
  }).filter((x) => isFinite(x.km)).sort((a, b) => a.km - b.km);
  const own = fixed && list.find((x) => x.id === fixed);
  const temp = own && own.temp ? own : list.find((x) => x.temp) || null;
  let rain = own && own.rain ? [own] : list.filter((x) => x.rain && x.km <= 15).slice(0, 2);
  if (!rain.length) rain = list.filter((x) => x.rain).slice(0, 1);
  return temp || rain.length ? { temp, rain } : null;
}

// 観測所1つの、いちばん新しい3時間分のファイル（とその前のファイル）を読む。キーは YYYYMMDDHHMMSS（日本時間）
async function amedasPoint(id, latest) {
  if (!/^\d{5}$/.test(id)) return {};
  const out = {};
  for (const t of [latest, latest - 3 * 3600000]) {
    const j = new Date(t + 9 * 3600000); // 日本時間
    const ymd = j.toISOString().slice(0, 10).replace(/-/g, '');
    const h3 = String(Math.floor(j.getUTCHours() / 3) * 3).padStart(2, '0');
    try {
      const res = await fetch(AMEDAS + 'data/point/' + id + '/' + ymd + '_' + h3 + '.json');
      if (res.ok) Object.assign(out, await res.json());
    } catch (e) { /* 読めない分は使わない */ }
    if (Object.keys(out).length >= 3) break; // 直近30分が入っていれば前のファイルは読まない
  }
  return out;
}

const jstKeyToMs = (k) => Date.UTC(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8), +k.slice(8, 10), +k.slice(10, 12)) - 9 * 3600000;
const good = (v) => Array.isArray(v) && typeof v[0] === 'number' && v[1] === 0; // 品質の印が 0（正常）のものだけ

// 観測から、いまの気温と雨を決める
export function amedasNow(st, data, latest, now) {
  if (now - latest > AMEDAS_STALE) return null;
  const out = { time: latest, temp: null, tempAt: '', rain: null, rainAt: [] };
  if (st.temp) {
    const rows = data[st.temp.id] || {};
    const k = Object.keys(rows).filter((k) => good(rows[k].temp) && now - jstKeyToMs(k) <= AMEDAS_STALE).sort().pop();
    if (k) { out.temp = rows[k].temp[0]; out.tempAt = st.temp.name; out.time = jstKeyToMs(k); }
  }
  let seen = false;
  for (const r of st.rain) {
    const rows = data[r.id] || {};
    const ks = Object.keys(rows).filter((k) => good(rows[k].precipitation10m) && latest - jstKeyToMs(k) < RAIN_WINDOW);
    if (!ks.length) continue;
    seen = true;
    out.rainAt.push(r.name);
    if (ks.some((k) => rows[k].precipitation10m[0] > 0)) out.rain = true;
  }
  if (seen && out.rain !== true) out.rain = false;
  return out.temp == null && out.rain == null ? null : out;
}

// 予報のいまの値に、観測を重ねる。降っているのに予報が降水なしなら雨（寒ければ雪）、降っていないのに予報が降水ありならくもりにする
const WET = (c) => (c >= 51 && c <= 67) || (c >= 71 && c <= 77) || (c >= 80 && c <= 86) || c >= 95;
export function withObs(now, obs) {
  const n = Object.assign({}, now);
  if (typeof obs.temp === 'number') n.temp = obs.temp;
  if (obs.rain === true && !WET(n.code)) n.code = typeof n.temp === 'number' && n.temp <= 1 ? 71 : 61;
  if (obs.rain === false && WET(n.code)) n.code = 3;
  n.obs = { time: obs.time, temp: obs.tempAt || '', rain: obs.rainAt };
  return n;
}

/* ---------- iCalendar の読み取り（Google カレンダーの出力に必要な範囲） ---------- */
export function eventsBetween(text, from, to, tz) {
  // parseVevents はタイムゾーンに依存しない部分だけを読み、finalize でミリ秒の時刻にする
  const vevents = finalize(parseVevents(text), tz);
  // 繰り返し予定のうち、1回だけ変更・削除された回（RECURRENCE-ID）
  const overridden = new Map();
  for (const ev of vevents) {
    if (ev.recurrenceId == null) continue;
    if (!overridden.has(ev.uid)) overridden.set(ev.uid, new Set());
    overridden.get(ev.uid).add(ev.recurrenceId);
  }
  const out = [];
  for (const ev of vevents) {
    if (ev.start == null) continue;
    const cancelled = ev.status === 'CANCELLED';
    if (ev.rrule && ev.recurrenceId == null) {
      const skip = new Set(ev.exdates);
      const ov = overridden.get(ev.uid);
      if (ov) for (const t of ov) skip.add(t);
      if (cancelled) continue;
      for (const s of expand(ev, from, to, tz)) {
        if (skip.has(s)) continue;
        out.push(toItem(ev, s, s + ev.duration));
      }
    } else if (!cancelled) {
      const s = ev.start, e = s + ev.duration;
      if (s < to && Math.max(e, s + 1) > from) out.push(toItem(ev, s, e));
    }
  }
  return out;
}

function toItem(ev, s, e) {
  return { start: s, end: e, allDay: ev.allDay, title: ev.title || '（タイトルなし）' };
}

function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

function parseLine(line) {
  // NAME;PARAM=VAL;PARAM="a:b":VALUE  — 引用符の中の : ; は区切りとみなさない
  let q = false, i = 0, colon = -1;
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') q = !q;
    else if (ch === ':' && !q) { colon = i; break; }
  }
  if (colon < 0) return null;
  const head = line.slice(0, colon), value = line.slice(colon + 1);
  const parts = [];
  let cur = ''; q = false;
  for (const ch of head) {
    if (ch === '"') q = !q;
    if (ch === ';' && !q) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  const params = {};
  for (const p of parts.slice(1)) {
    const k = p.indexOf('=');
    if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1).replace(/^"|"$/g, '');
  }
  return { name: parts[0].toUpperCase(), params, value };
}

function unescapeText(s) {
  return s.replace(/\\([\\;,nN])/g, (m, c) => (c === 'n' || c === 'N' ? ' ' : c)).trim();
}

function parseVevents(text) {
  const lines = unfold(text);
  const list = [];
  let cur = null, depth = 0;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; depth = 0; continue; }
    if (!cur) continue;
    if (line === 'END:VEVENT') { list.push(cur); cur = null; continue; }
    if (line.startsWith('BEGIN:')) { depth++; continue; } // VALARM などは読み飛ばす
    if (line.startsWith('END:')) { depth--; continue; }
    if (depth > 0) continue;
    const p = parseLine(line);
    if (!p) continue;
    switch (p.name) {
      case 'UID': cur.uid = p.value; break;
      case 'SUMMARY': cur.title = unescapeText(p.value).slice(0, 120); break;
      case 'STATUS': cur.status = p.value.toUpperCase(); break;
      case 'DTSTART': cur.dtstart = parseDate(p.value, p.params); break;
      case 'DTEND': cur.dtend = parseDate(p.value, p.params); break;
      case 'DURATION': cur.durationText = p.value; break;
      case 'RRULE': cur.rrule = parseRrule(p.value); break;
      case 'EXDATE': for (const v of p.value.split(',')) { const d = parseDate(v, p.params); if (d) cur.exdates.push(d); } break;
      case 'RECURRENCE-ID': cur.recurrenceIdRaw = parseDate(p.value, p.params); break;
    }
  }
  return list;
}

function parseDate(value, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const allDay = !m[4] || (params && params.VALUE === 'DATE');
  return {
    allDay,
    c: { y: +m[1], mo: +m[2] - 1, d: +m[3], h: allDay ? 0 : +m[4], mi: allDay ? 0 : +m[5], s: allDay ? 0 : +(m[6] || 0) },
    utc: !!m[7],
    tz: params && params.TZID ? params.TZID : null,
  };
}

function parseRrule(v) {
  const r = {};
  for (const kv of v.split(';')) {
    const [k, val] = kv.split('=');
    if (k && val != null) r[k.toUpperCase()] = val;
  }
  return {
    freq: (r.FREQ || '').toUpperCase(),
    interval: Math.max(1, parseInt(r.INTERVAL || '1', 10) || 1),
    count: r.COUNT ? parseInt(r.COUNT, 10) : null,
    untilRaw: r.UNTIL ? parseDate(r.UNTIL, null) : null,
    byday: r.BYDAY ? r.BYDAY.split(',').map(parseByday).filter(Boolean) : null,
    bymonthday: r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map((x) => parseInt(x, 10)).filter((x) => x) : null,
    bymonth: r.BYMONTH ? r.BYMONTH.split(',').map((x) => parseInt(x, 10) - 1).filter((x) => x >= 0 && x < 12) : null,
  };
}

const WEEKDAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
function parseByday(s) {
  const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(s.trim().toUpperCase());
  return m ? { n: m[1] ? parseInt(m[1], 10) : 0, wd: WEEKDAYS[m[2]] } : null;
}

/* ---------- 時刻の変換 ---------- */
const fmtCache = new Map();
export function validTz(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
}
function wallClock(ms, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    fmtCache.set(tz, f);
  }
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
}
function offset(ms, tz) { return wallClock(ms, tz) - ms; }
// その土地の壁時計の時刻 → UTC のミリ秒
function zoned(c, tz) {
  const guess = Date.UTC(c.y, c.mo, c.d, c.h, c.mi, c.s);
  const o1 = offset(guess, tz);
  const u = guess - o1;
  const o2 = offset(u, tz);
  return o1 === o2 ? u : guess - o2;
}
function compsOf(ms, tz) {
  const d = new Date(wallClock(ms, tz));
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: 0, mi: 0, s: 0 };
}
function startOfDay(ms, tz) { return zoned(compsOf(ms, tz), tz); }
function addDaysMs(dayStartMs, n, tz) {
  const c = compsOf(dayStartMs + 12 * 3600000, tz);
  return zoned(addDays(c, n), tz);
}
function addDays(c, n) {
  const d = new Date(Date.UTC(c.y, c.mo, c.d + n));
  return { ...c, y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate() };
}
// 予定の時刻（終日・UTC・タイムゾーン付き・タイムゾーンなし）をミリ秒に
function makeToMs(dv, tz) {
  if (dv.allDay) return (c) => zoned({ ...c, h: 0, mi: 0, s: 0 }, tz);
  if (dv.utc) return (c) => Date.UTC(c.y, c.mo, c.d, c.h, c.mi, c.s);
  const z = validTz(dv.tz) ? dv.tz : tz;
  return (c) => zoned(c, z);
}
function dvToMs(dv, tz) { return dv ? makeToMs(dv, tz)(dv.c) : null; }

function parseDuration(s) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec((s || '').trim());
  if (!m) return null;
  const v = ((+m[2] || 0) * 7 + (+m[3] || 0)) * DAY + (+m[4] || 0) * 3600000 + (+m[5] || 0) * 60000 + (+m[6] || 0) * 1000;
  return m[1] === '-' ? -v : v;
}

// parseVevents の結果に、ミリ秒の時刻を付ける
function finalize(list, tz) {
  for (const ev of list) {
    if (!ev.dtstart) { ev.start = null; continue; }
    ev.allDay = ev.dtstart.allDay;
    ev.toMs = makeToMs(ev.dtstart, tz);
    ev.start = ev.toMs(ev.dtstart.c);
    let end = ev.dtend ? dvToMs(ev.dtend, tz) : null;
    if (end == null && ev.durationText) { const d = parseDuration(ev.durationText); if (d != null) end = ev.start + d; }
    if (end == null) end = ev.allDay ? ev.start + DAY : ev.start;
    ev.duration = Math.max(0, end - ev.start);
    ev.exdates = ev.exdates.map((d) => dvToMs(d, tz));
    ev.recurrenceId = ev.recurrenceIdRaw ? dvToMs(ev.recurrenceIdRaw, tz) : null;
    if (ev.rrule) ev.rrule.until = ev.rrule.untilRaw ? dvToMs(ev.rrule.untilRaw, tz) : null;
  }
  return list;
}

/* ---------- 繰り返しの展開 ---------- */
// from〜to に重なる回の開始時刻（ミリ秒）を返す
function expand(ev, from, to, tz) {
  const r = ev.rrule, base = ev.dtstart.c, out = [];
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.freq)) {
    // 対応していない繰り返し（毎時など）は、最初の回だけ扱う
    if (ev.start < to && ev.start + Math.max(ev.duration, 1) > from) out.push(ev.start);
    return out;
  }
  const baseDay = Date.UTC(base.y, base.mo, base.d) / DAY;
  const fromComps = compsOf(from - ev.duration - DAY, tz);
  const fromDay = Date.UTC(fromComps.y, fromComps.mo, fromComps.d) / DAY;
  // COUNT がなければ、表示する期間の少し手前まで一気に進める
  let n0 = 0;
  if (r.count == null) {
    if (r.freq === 'DAILY') n0 = Math.floor((fromDay - baseDay) / r.interval) - 1;
    else if (r.freq === 'WEEKLY') n0 = Math.floor((fromDay - baseDay) / (7 * r.interval)) - 1;
    else if (r.freq === 'MONTHLY') n0 = Math.floor(((fromComps.y - base.y) * 12 + fromComps.mo - base.mo) / r.interval) - 1;
    else n0 = Math.floor((fromComps.y - base.y) / r.interval) - 1;
    n0 = Math.max(0, n0);
  }
  const limit = r.count != null ? Math.min(r.count, 5000) : Infinity;
  let produced = 0;
  for (let n = n0, guard = 0; guard < 3000; n++, guard++) {
    const days = candidates(r, base, n);
    let past = false;
    for (const c of days) {
      const dayMs = Date.UTC(c.y, c.mo, c.d);
      if (dayMs < Date.UTC(base.y, base.mo, base.d)) continue; // DTSTART より前は数えない
      const s = ev.toMs({ ...c, h: base.h, mi: base.mi, s: base.s });
      if (r.until != null && s > r.until) return out;
      if (produced >= limit) return out;
      produced++;
      if (s >= to) { past = true; break; }
      if (s + Math.max(ev.duration, 1) > from) out.push(s);
    }
    if (past) return out;
  }
  return out;
}

function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo + 1, 0)).getUTCDate(); }

// n 回目の周期に入る日付（年・月・日）を、日付順に返す
function candidates(r, base, n) {
  const res = [];
  if (r.freq === 'DAILY') {
    res.push(addDays(base, n * r.interval));
  } else if (r.freq === 'WEEKLY') {
    const wdBase = new Date(Date.UTC(base.y, base.mo, base.d)).getUTCDay();
    const monday = addDays(base, -((wdBase + 6) % 7) + n * 7 * r.interval);
    const wds = (r.byday && r.byday.length ? r.byday.map((b) => b.wd) : [wdBase])
      .map((wd) => (wd + 6) % 7).sort((a, b) => a - b);
    for (const off of [...new Set(wds)]) res.push(addDays(monday, off));
  } else if (r.freq === 'MONTHLY') {
    const t = base.mo + n * r.interval;
    const y = base.y + Math.floor(t / 12), mo = ((t % 12) + 12) % 12;
    res.push(...monthDays(r, y, mo, base));
  } else if (r.freq === 'YEARLY') {
    const y = base.y + n * r.interval;
    const months = r.bymonth && r.bymonth.length ? r.bymonth : [base.mo];
    for (const mo of [...months].sort((a, b) => a - b)) {
      if (r.byday && r.byday.length) res.push(...monthDays(r, y, mo, base));
      else res.push(...monthDays({ bymonthday: r.bymonthday }, y, mo, base));
    }
  }
  return res;
}

function monthDays(r, y, mo, base) {
  const dim = daysInMonth(y, mo), days = new Set();
  if (r.byday && r.byday.length) {
    for (const b of r.byday) {
      const first = new Date(Date.UTC(y, mo, 1)).getUTCDay();
      const all = [];
      for (let d = 1 + ((b.wd - first + 7) % 7); d <= dim; d += 7) all.push(d);
      if (b.n === 0) all.forEach((d) => days.add(d));
      else { const d = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]; if (d) days.add(d); }
    }
    // BYDAY と BYMONTHDAY が両方あるときは、両方に当てはまる日だけ（「火曜で、1〜6日か14〜20日」など）
    if (r.bymonthday && r.bymonthday.length) {
      const ok = new Set(r.bymonthday.map((md) => (md > 0 ? md : dim + md + 1)));
      for (const d of [...days]) if (!ok.has(d)) days.delete(d);
    }
  } else {
    const list = r.bymonthday && r.bymonthday.length ? r.bymonthday : [base.d];
    for (const md of list) {
      const d = md > 0 ? md : dim + md + 1;
      if (d >= 1 && d <= dim) days.add(d); // 存在しない日（2月30日など）は飛ばす
    }
  }
  return [...days].sort((a, b) => a - b).map((d) => ({ y, mo, d, h: 0, mi: 0, s: 0 }));
}

/* ---------- Cloudflare Access のトークン確認 ---------- */
export async function verifyAccess(request, env) {
  const team = (env.ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const aud = (env.ACCESS_AUD || '').trim();
  if (!team || !aud) return { ok: false, status: 503, code: 'access_not_configured' };
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return { ok: false, status: 401, code: 'login_required' };
  try {
    const [h, p, sig] = token.split('.');
    const header = JSON.parse(b64urlText(h));
    const payload = JSON.parse(b64urlText(p));
    if (header.alg !== 'RS256') throw new Error('alg');
    const key = await accessKey(team, header.kid);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(sig), new TextEncoder().encode(h + '.' + p));
    if (!ok) throw new Error('sig');
    const now = Math.floor(Date.now() / 1000);
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new Error('aud');
    if (!(payload.exp > now)) throw new Error('exp');
    if (payload.nbf && payload.nbf > now + 60) throw new Error('nbf');
    if (payload.iss !== 'https://' + team) throw new Error('iss');
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 403, code: 'login_invalid' };
  }
}

async function accessKey(team, kid) {
  let c = memo.certs;
  if (!c || c.team !== team || Date.now() - c.at > 3600000 || !c.keys.has(kid)) {
    const res = await fetch('https://' + team + '/cdn-cgi/access/certs');
    if (!res.ok) throw new Error('certs');
    const body = await res.json();
    const keys = new Map();
    for (const jwk of body.keys || []) {
      keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    c = memo.certs = { team, at: Date.now(), keys };
  }
  const key = c.keys.get(kid);
  if (!key) throw new Error('kid');
  return key;
}

function b64urlBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
function b64urlText(s) { return new TextDecoder().decode(b64urlBytes(s)); }
