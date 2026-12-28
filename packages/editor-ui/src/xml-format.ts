/**
 * Lightweight, dependency-free XML pretty printer used for display in the text
 * pane. It only reformats inter-tag whitespace; any mixed content or malformed
 * input is returned verbatim so the XML payload is never altered semantically.
 */
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/[^>]+>|<[^>]+>|[^<]+/g;

const LINE_TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/[^>]+>|<[^>]+>|[^<]+/g;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/** Escapes one XML line and wraps tags / attributes in highlight spans (safe against injection). */
export function highlightXmlLine(line: string): string {
  const tokens = line.match(LINE_TOKEN);
  if (!tokens) return escapeHtml(line);
  return tokens.map(tok => {
    if (tok.startsWith('<!--') || tok.startsWith('<![CDATA[') || tok.startsWith('<?') || tok.startsWith('<!')) {
      return `<span class="tok-comment">${escapeHtml(tok)}</span>`;
    }
    if (tok.startsWith('</')) {
      const m = /^(<\/)([\w:.-]+)([\s\S]*)$/.exec(tok);
      if (m) return `<span class="tok-punct">${escapeHtml(m[1])}</span><span class="tok-tag">${escapeHtml(m[2])}</span><span class="tok-punct">${escapeHtml(m[3])}</span>`;
    }
    if (tok.startsWith('<')) {
      const m = /^(<)([\w:.-]+)([\s\S]*?)(\/?>)$/.exec(tok);
      if (m) {
        return `<span class="tok-punct">${escapeHtml(m[1])}</span><span class="tok-tag">${escapeHtml(m[2])}</span><span class="tok-attr">${escapeHtml(m[3])}</span><span class="tok-punct">${escapeHtml(m[4])}</span>`;
      }
    }
    return escapeHtml(tok);
  }).join('');
}

/** Maps 1-based opening line numbers to their matching closing line for XML node folding. */
export function xmlFoldRanges(text: string): Map<number, number> {
  const ranges = new Map<number, number>();
  const stack: Array<{ name: string; line: number }> = [];
  const tagToken = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]*>/g;
  text.split('\n').forEach((line, idx) => {
    const lineNo = idx + 1;
    const tokens = line.match(tagToken) ?? [];
    for (const tok of tokens) {
      if (tok.startsWith('<!--') || tok.startsWith('<?') || tok.startsWith('<![') || tok.startsWith('<!')) continue;
      const close = /^<\/([\w:.-]+)/.exec(tok);
      if (close) {
        const name = close[1]!;
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]!.name === name) {
            const opened = stack.splice(i, 1)[0]!;
            if (opened.line < lineNo) ranges.set(opened.line, lineNo);
            break;
          }
        }
        continue;
      }
      const open = /^<([\w:.-]+)([\s\S]*?)(\/?)$/.exec(tok);
      if (open && !open[3]) stack.push({ name: open[1]!, line: lineNo });
    }
  });
  return ranges;
}

interface PrettyResult {
  readonly ok: boolean;
  readonly text: string;
}

function tagName(raw: string): string | undefined {
  const m = /^<(?:\/?)([^\s/>]+)/.exec(raw);
  return m?.[1];
}

function isWhitespace(token: string): boolean {
  return !token.includes('<') && token.trim() === '';
}

export function formatXml(input: string): string {
  const result = formatXmlInner(input.replace(/\r\n?/g, '\n'));
  return result.ok ? result.text : input.replace(/\r\n?/g, '\n');
}

function formatXmlInner(src: string): PrettyResult {
  if (!src.trim() || !/<[A-Za-z_?!]/.test(src)) return { ok: false, text: src };
  const tokens = src.match(TOKEN);
  if (!tokens) return { ok: false, text: src };
  const lines: Array<{ depth: number; text: string }> = [];
  const stack: string[] = [];
  let depth = 0;
  let ok = true;

  const push = (text: string, d = depth): void => {
    lines.push({ depth: d, text });
  };

  for (let i = 0; i < tokens.length && ok; i++) {
    const tok = tokens[i]!;
    if (/^\s+$/.test(tok)) continue;
    if (!tok.startsWith('<')) {
      // Non-whitespace text only occurs in leaf elements, which are folded
      // into a single line below. Anything else means mixed content: abort.
      ok = false;
      break;
    }
    if (tok.startsWith('<![CDATA[')) {
      // CDATA is only emitted as part of a single-line leaf; standalone CDATA
      // could carry significant whitespace, so leave the document untouched.
      ok = false;
      break;
    }
    if (tok.startsWith('<!--') || tok.startsWith('<?') || tok.startsWith('<!')) {
      push(tok.trim());
      continue;
    }
    if (tok.startsWith('</')) {
      const name = tagName(tok);
      if (!name || stack.pop() !== name) {
        ok = false;
        break;
      }
      depth = Math.max(0, depth - 1);
      push(tok.trim(), depth);
      continue;
    }
    if (/\/>\s*$/.test(tok)) {
      push(tok.trim());
      continue;
    }
    const name = tagName(tok);
    if (!name) {
      ok = false;
      break;
    }
    // <tag>text</tag> or <tag><![CDATA[...]]></tag> → keep on one line.
    let j = i + 1;
    while (j < tokens.length && isWhitespace(tokens[j]!)) j++;
    const next = tokens[j];
    if (next && (!next.startsWith('<') || next.startsWith('<![CDATA['))) {
      let k = j + 1;
      while (k < tokens.length && isWhitespace(tokens[k]!)) k++;
      const close = tokens[k];
      if (close && close.startsWith('</') && tagName(close) === name) {
        push(`${tok.trim()}${next}${close.trim()}`);
        i = k;
        continue;
      }
      ok = false;
      break;
    }
    push(tok.trim());
    stack.push(name);
    depth++;
  }

  if (!ok || stack.length || depth !== 0) return { ok: false, text: src };
  return { ok: true, text: lines.map(l => `${'  '.repeat(l.depth)}${l.text}`).join('\n') };
}
