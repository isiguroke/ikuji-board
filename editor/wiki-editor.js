/*
 * Wiki の編集画面の本文。ureta.net の編集画面と同じ Tiptap で、Markdown を書かずに見たまま書ける。
 * できあがり（../wiki-editor.js）は index.html が Wiki タブを開いたときに読む。直したら、このフォルダで npm install と npm run build。
 * 上のボタンのほか、「- 」「・　」でリスト、「## 」で小見出し、**太字** も、打ったそばから変わる
 */
import { Editor, Extension, Node, markInputRule, textblockTypeInputRule, wrappingInputRule } from '@tiptap/core';
import { Placeholder } from '@tiptap/extensions';
import { Slice } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { toDoc, toText } from './format.js';

const Shortcuts = Extension.create({
  name: 'wikiShortcuts',
  priority: 1000,
  // カードのリストは1段だけなので、Tab で字下げしない
  addKeyboardShortcuts() {
    return { Tab: ({ editor }) => editor.isActive('listItem') };
  },
  // 日本語入力のままでも変わるように、全角の記号でも（ureta.net と同じ）
  addInputRules() {
    const { marks, nodes } = this.editor.schema;
    return [
      markInputRule({ find: /(?<!\*)(\*\*([^*\s](?:[^*]*[^*\s])?)\*\*)$/, type: marks.bold }),
      textblockTypeInputRule({ find: /^[#＃]{1,6}[\s　]$/, type: nodes.heading, getAttributes: () => ({ level: 3 }) }),
      wrappingInputRule({ find: /^\s*[・－][\s　]$/, type: nodes.bulletList }),
    ];
  },
});

// 画像。1枚で1つのかたまり。右上の「×」で消す（文字と同じく「元に戻す」で戻る）
const Photo = Node.create({
  name: 'image',
  group: 'block',
  atom: true,
  addOptions: () => ({ image: null }),
  addAttributes: () => ({ name: { default: '', parseHTML: (el) => el.dataset.name, renderHTML: ({ name }) => ({ 'data-name': name }) } }),
  // ほかのページから貼った画像（名前がないもの）は受け取らない
  parseHTML: () => [{ tag: 'img[data-name]' }],
  renderHTML: ({ HTMLAttributes }) => ['img', HTMLAttributes],
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div'), del = document.createElement('button');
      dom.className = 'edit-photo'; dom.contentEditable = 'false';
      del.type = 'button'; del.setAttribute('aria-label', '画像を消す'); del.title = '画像を消す';
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
      del.addEventListener('mousedown', (e) => e.preventDefault());
      del.addEventListener('click', () => { const at = getPos(); editor.chain().deleteRange({ from: at, to: at + 1 }).run(); });
      this.options.image(node.attrs.name, dom);
      dom.append(del);
      return { dom, stopEvent: (e) => del.contains(e.target), ignoreMutation: () => true };
    };
  },
});
const photosIn = (data) => Array.from((data && data.files) || []).filter((f) => f.type.startsWith('image/'));

export function create({ element, label, placeholder, parse, tokens, image, onFiles, onState, margin }) {
  const docOf = (text) => toDoc(parse(text), tokens);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        // カードに出せないものは使わない
        heading: { levels: [3] }, orderedList: false, blockquote: false, horizontalRule: false,
        code: false, italic: false, strike: false, underline: false,
        link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: 'https', protocols: ['http', 'https'] },
      }),
      Placeholder.configure({ placeholder }),
      Shortcuts,
      Photo.configure({ image }),
    ],
    editorProps: {
      attributes: { class: 'wiki-body wiki-edit', role: 'textbox', 'aria-multiline': 'true', 'aria-label': label },
      scrollThreshold: margin, scrollMargin: margin,
      // 画像を貼る・落とす。表計算などの、文字に画像がついてくるものは文字のほうを貼る
      handlePaste: (view, e) => {
        const files = photosIn(e.clipboardData);
        if (!files.length || e.clipboardData.getData('text/plain')) return false;
        onFiles(files);
        return true;
      },
      handleDrop: (view, e) => {
        const files = photosIn(e.dataTransfer);
        if (!files.length) return false;
        e.preventDefault();
        onFiles(files);
        return true;
      },
      // 何行かの文字を貼ったら、カードと同じ読み方でリストなどにする
      clipboardTextParser: (text, $context) => {
        const { schema } = $context.doc.type;
        text = text.replace(/\r\n?/g, '\n').trim();
        if (text.includes('\n') && $context.depth === 1) return new Slice(schema.nodeFromJSON(docOf(text)).content, 0, 0);
        const line = text.replace(/\s*\n\s*/g, ' ');
        return new Slice(schema.node('doc', null, [schema.node('paragraph', null, line ? [schema.text(line)] : [])]).content, 1, 1);
      },
    },
    onTransaction: () => report(),
  });
  let base = '', original = '';
  const getText = () => toText(editor.getJSON());

  function report() {
    if (!editor) return;
    onState({
      heading: editor.isActive('heading'), list: editor.isActive('bulletList'), link: editor.isActive('link'),
      undo: editor.can().undo(), redo: editor.can().redo(),
    });
  }

  return {
    editor,
    setText(text) {
      original = text;
      editor.commands.setContent(docOf(text), { emitUpdate: false });
      // 前に開いたページの中身へ「元に戻す」で戻らないように、手の記録を忘れる
      const { doc, plugins } = editor.state;
      editor.view.updateState(EditorState.create({ doc, plugins }));
      base = getText();
      report();
    },
    // 何も変えていなければ、もとの文字のまま返す
    getText() { const t = getText(); return t === base ? original : t; },
    focus() { editor.commands.focus('end'); },
    // 空白を除いて n 字目のうしろ（before なら n 字目の次の字の前）にカーソルを置く。カードで押した字のところから書けるように
    focusAt(n, before) {
      let left = before ? n + 1 : n, pos = 0;
      editor.state.doc.descendants((node, at) => {
        if (!node.isText || left <= 0) return;
        for (let i = 0; i < node.text.length; i++) if (!/\s/.test(node.text[i]) && --left === 0) { pos = before ? at + i : at + i + 1; break; }
      });
      editor.commands.focus(pos || 'start');
    },
    // カーソルのところに画像を入れて、その下から続きを書けるようにする
    addImages(names) {
      const content = names.map((name) => ({ type: 'image', attrs: { name } }));
      editor.chain().focus().insertContent(content.concat({ type: 'paragraph' })).scrollIntoView().run();
    },
    href: () => editor.getAttributes('link').href || '',
    // 選んだ文字（なければカーソルのあるリンク）に URL をつける。どちらもなければ URL を書き足す。空なら外す
    setLink(href) {
      const c = editor.chain().focus();
      if (!href) return c.extendMarkRange('link').unsetLink().run();
      if (editor.state.selection.empty && !editor.isActive('link')) return c.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).unsetMark('link').run();
      return c.extendMarkRange('link').setLink({ href }).run();
    },
    run(name) {
      const c = editor.chain().focus();
      if (name === 'heading') c.toggleHeading({ level: 3 }).run();
      else if (name === 'list') c.toggleBulletList().run();
      else if (name === 'undo') c.undo().run();
      else if (name === 'redo') c.redo().run();
    },
  };
}
