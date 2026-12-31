import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toDoc, toText } from '../editor/format.js';

// index.html の読み方（カードの表示と同じもの）をそのまま使う
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const src = html.slice(html.indexOf('var WIKI_INLINE'), html.indexOf('// wiki:end'));
const { wikiBlocks, wikiTokens } = new Function(src + '\nreturn { wikiBlocks, wikiTokens };')();
const trip = (text) => toText(toDoc(wikiBlocks(text), wikiTokens));
const p = (...content) => ({ type: 'paragraph', content });
const t = (text, ...marks) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
const link = (href) => ({ type: 'link', attrs: { href } });

test('エディタで開いて書き出しても、中身が変わらない', () => {
  for (const text of [
    '', 'ひとこと', 'SSID: home-5g\nパスワード: demo-pass-1234\n\nゲスト用は「home-guest」（パスワードなし）',
    '暗証番号: 0000\n- 使ったら番号を戻す\n- 大きい荷物は管理人室',
    '[Notion のレシピ一覧](https://www.notion.so/)\n\n### よく作る\n- おかゆ\n- **照り焼き** とごはん',
    '説明: https://example.com/a?b=1\nhttps://example.com\n次の行', '| 表 | は |\n|---|---|\n| 字の | まま |',
    '```\n## 見出しではない\n\n  字下げ\n```', '- a\n\n- b',
    '図\n![](wiki-images/0123456789abcdef-1600x1200.jpg)\n\n![](wiki-images/abcdef0123-3x4.jpg)\n続き', '![](wiki-images/../x.jpg)',
  ]) assert.equal(trip(text), text);
});

test('カードに出せない書き方・ページを分けてしまう行を書き出さない', () => {
  assert.equal(toText({ content: [p(t('## だめ')), p(t('# これも'))] }), '### だめ\n### これも');
  assert.equal(toText({ content: [p(t('https://a.jp/x', link('https://a.jp/x')), t('です'))] }), '[https://a.jp/x](https://a.jp/x)です');
  assert.equal(toText({ content: [p(t('表[1]', link('https://a.jp/(x)')))] }), '[表［1］](https://a.jp/(x%29)');
  assert.equal(toText({ content: [p(t('電話', link('tel:110')), t(' 太い ', { type: 'bold' }), t('字'))] }), '電話 **太い** 字');
  assert.equal(toText({ content: [p(t('上'), { type: 'hardBreak' }, t('下'))] }), '上\n下');
});

test('リストの中の段落やリストも、1段のリストにして書き出す', () => {
  const li = (...content) => ({ type: 'listItem', content });
  assert.equal(toText({ content: [{ type: 'bulletList', content: [li(p(t('a')), p(t('b')), { type: 'bulletList', content: [li(p(t('c')))] }), li({ type: 'paragraph' })] }] }), '- a\n- b\n- c');
});
