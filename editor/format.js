// Wiki の中身（Markdown の文字）と、エディタ（Tiptap）の文書との行き来。
// 文字を読むほうは index.html の wikiBlocks・wikiTokens を使い、カードの表示と読み方がずれないようにする。
// 1行が1つの段落、空行が空の段落。書き出すのは、index.html が読める書き方だけ。

const BARE_URL = /^https?:\/\/[^\s<>"'）」]+$/;

function block(type, text, tokens, attrs) {
  const content = tokens(text).filter((t) => t.text).map((t) => {
    const node = { type: 'text', text: t.text };
    if (t.href) node.marks = [{ type: 'link', attrs: { href: t.href } }];
    else if (t.bold) node.marks = [{ type: 'bold' }];
    return node;
  });
  return { type, ...(attrs && { attrs }), ...(content.length && { content }) };
}

// wikiBlocks の結果 → Tiptap の文書
export function toDoc(blocks, tokens) {
  const content = [];
  for (const b of blocks) {
    if (b.gap) content.push({ type: 'paragraph' });
    if (b.type === 'code') content.push({ type: 'codeBlock', content: b.text ? [{ type: 'text', text: b.text }] : [] });
    else if (b.type === 'list') content.push({ type: 'bulletList', content: b.items.map((t) => ({ type: 'listItem', content: [block('paragraph', t, tokens)] })) });
    else if (b.type === 'image') content.push({ type: 'image', attrs: { name: b.name } });
    else if (b.type === 'heading') content.push(block('heading', b.text, tokens, { level: 3 }));
    else content.push(block('paragraph', b.text, tokens));
  }
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

// 文字の並び → 1行の Markdown。hardBreak は改行のまま返す
function inlineText(node) {
  const runs = [];
  for (const n of node.content || []) {
    const marks = n.marks || [], link = marks.find((m) => m.type === 'link');
    const href = link && /^https?:\/\//.test(link.attrs.href || '') ? link.attrs.href.replace(/\s/g, '%20').replace(/\)/g, '%29') : '';
    const run = { text: n.type === 'hardBreak' ? '\n' : n.text || '', href, bold: !href && marks.some((m) => m.type === 'bold') };
    const last = runs[runs.length - 1];
    if (last && last.href === run.href && last.bold === run.bold) last.text += run.text; else runs.push(run);
  }
  return runs.map((r, i) => {
    if (r.href) {
      // URL そのままのリンクは URL だけ書く。すぐ後ろに字が続くときは、そこまで URL と読まれるので [ ]( ) にする
      const next = runs[i + 1];
      if (r.text === r.href && BARE_URL.test(r.href) && (!next || /^[\s<>"'）」]/.test(next.text))) return r.href;
      return '[' + r.text.replace(/\[/g, '［').replace(/\]/g, '］').replace(/\n/g, ' ') + '](' + r.href + ')';
    }
    // 太字の前後の空白は外に出す
    const m = r.bold && /^(\s*)([^*\n]*[^*\s])(\s*)$/.exec(r.text);
    return m ? m[1] + '**' + m[2] + '**' + m[3] : r.text;
  }).join('');
}
const oneLine = (node) => inlineText(node).replace(/\s*\n\s*/g, ' ').trim();
// リストの項目。カードのリストは1段だけなので、項目の中の段落やリストも、1つずつの項目にする
const items = (node) => (node.content || []).flatMap((n) => (/^(paragraph|heading|codeBlock)$/.test(n.type) ? [oneLine(n)] : items(n)));

// Tiptap の文書 → Markdown の文字
export function toText(doc) {
  const out = [];
  let prev = '';
  for (const node of doc.content || []) {
    let lines;
    if (node.type === 'bulletList') lines = items(node).filter(Boolean).map((t) => '- ' + t);
    else if (node.type === 'codeBlock') lines = ['```', ...(node.content || []).map((n) => n.text || '').join('').split('\n'), '```'];
    else if (node.type === 'heading') { const t = oneLine(node); lines = t ? ['### ' + t] : []; }
    else if (node.type === 'image') lines = ['![](wiki-images/' + node.attrs.name + ')'];
    // 段落の頭の「# 」「## 」は次のページの見出しになってしまうので、小見出しにする
    else lines = inlineText(node).split('\n').map((t) => t.trim().replace(/^#{1,2}(?=\s)/, '###'));
    if (!lines.length) continue;
    // リストどうしが続くと1つに読まれるので、空行で分ける
    if (prev === 'bulletList' && node.type === prev) out.push('');
    out.push(...lines);
    prev = node.type;
  }
  return out.join('\n').replace(/^\n+|\s+$/g, '');
}
