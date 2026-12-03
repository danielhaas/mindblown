/**
 * Markdown shown where it is not rendered: a search snippet, a quoted
 * paragraph. `markdownToPlain` drops the syntax (`**`, backticks, link
 * targets, headings, HTML tags) and keeps the words, so a reader never sees
 * `**Shipped**` or `<img src=…>` as text.
 *
 * `htmlImagesToMarkdown` is for where markdown IS rendered without raw
 * HTML (react-markdown escapes it): an `<img src alt>` becomes `![alt](src)`
 * so it is drawn as the picture, and the bare wrappers pages put around
 * pictures (`<p align="center">`, `<br>`, `<div>`) go. Code stays as written.
 */

/** Split into code (fenced blocks, inline spans) and prose; `fn` changes the prose only. */
function outsideCode(text: string, fn: (prose: string) => string): string {
  // Fenced blocks (``` or ~~~, to the matching fence or the end), then inline code spans.
  const parts = text.split(/(^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\2[^\n]*$|(?![\s\S])))/m);
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? '';
    // split() with two groups: [prose, block, fence, prose, block, fence, …]
    if (i % 3 === 1) out += part;
    else if (i % 3 === 0) out += part.split(/(`+[^`\n]*?`+)/).map((p, j) => (j % 2 === 1 ? p : fn(p))).join('');
  }
  return out;
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
};

const WRAPPER_TAGS = /<\/?(?:p|div|center|span|picture|source|br|hr)\b[^>]*>/gi;

/** `<img src="a.png" alt="A">` → `![A](a.png)`; bare wrapper tags around pictures dropped. Outside code. */
export function htmlImagesToMarkdown(text: string): string {
  if (!/<(?:img|p|div|center|span|picture|source|br|hr)\b/i.test(text)) return text;
  return outsideCode(text, (prose) =>
    prose
      .replace(/<img\b[^>]*>/gi, (tag) => {
        const src = attr(tag, 'src');
        if (!src) return '';
        const alt = (attr(tag, 'alt') ?? '').replace(/[[\]]/g, '');
        return `![${alt}](${src.replace(/ /g, '%20')})`;
      })
      .replace(WRAPPER_TAGS, (tag) => (/^<br\b/i.test(tag) ? '\n' : '')),
  );
}

/** The words of a markdown text, without its syntax — for snippets and quotes. Whitespace kept. */
export function markdownToPlain(text: string): string {
  return outsideCode(text, (prose) =>
    prose
      // Pictures: their alt text (HTML or markdown), else nothing.
      .replace(/<img\b[^>]*>/gi, (tag) => attr(tag, 'alt') ?? '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      // Links: the text, not the target.
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      // Other HTML tags and comments.
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      // Line starts: headings, quotes, list markers.
      .replace(/^ {0,3}#{1,6}\s+/gm, '')
      .replace(/^ {0,3}>\s?/gm, '')
      .replace(/^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '$1')
      // Emphasis and strike-through.
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
      .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1'),
  )
    // Code: keep what is inside the backticks and fences.
    .replace(/^ {0,3}(```|~~~)[^\n]*\n?/gm, '')
    .replace(/`+([^`\n]*?)`+/g, '$1');
}
