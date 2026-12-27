import { Fragment, memo, useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { openExternalUrl } from '../sounds';

export interface MarkdownTextProps {
  text: string;
  allowLinks?: boolean;
}

type MdBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'p'; text: string };

const FENCE_OPEN_RE = /^```([^\s`]*)\s*$/;
const FENCE_CLOSE_RE = /^```\s*$/;
const UL_RE = /^\s*[-*]\s+(.+)$/;
const OL_RE = /^\s*\d+\.\s+(.+)$/;

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s<>]+$/i.test(url);
}

function parseBlocks(raw: string): MdBlock[] {
  const norm = raw.replace(/\r\n/g, '\n');
  if (!norm) return [];
  const lines = norm.split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(UL_RE);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(OL_RE);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const pLines: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !FENCE_OPEN_RE.test(lines[i]) &&
      !UL_RE.test(lines[i]) &&
      !OL_RE.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i += 1;
    }
    if (pLines.length > 0) {
      blocks.push({ type: 'p', text: pLines.join('\n') });
    }
  }

  return blocks;
}

function matchMarkdownLink(
  text: string,
  start: number,
): { label: string; url: string; end: number } | null {
  let closeBracket = -1;
  for (let k = start + 1; k < text.length; k += 1) {
    const ch = text[k];
    if (ch === '\n' || ch === '[') return null;
    if (ch === ']') {
      closeBracket = k;
      break;
    }
  }
  if (closeBracket <= start + 1 || text[closeBracket + 1] !== '(') return null;

  let depth = 1;
  let j = closeBracket + 2;
  while (j < text.length) {
    const ch = text[j];
    if (/\s/.test(ch) || ch === '<' || ch === '>') return null;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
    j += 1;
  }
  if (depth !== 0 || j <= closeBracket + 2) return null;

  return {
    label: text.slice(start + 1, closeBracket),
    url: text.slice(closeBracket + 2, j),
    end: j + 1,
  };
}

function matchBareUrl(text: string, start: number): string | null {
  if (start > 0 && /[A-Za-z0-9]/.test(text[start - 1])) return null;
  if (!/^https?:\/\//i.test(text.slice(start, start + 8))) return null;

  let j = start;
  while (j < text.length && !/[\s<>]/.test(text[j])) j += 1;
  let clean = text.slice(start, j);

  while (clean.length > 0) {
    const trimmed = clean.replace(/[.,;:!?]+$/, '');
    if (trimmed !== clean) {
      clean = trimmed;
      continue;
    }
    if (clean.endsWith(')')) {
      let open = 0;
      let close = 0;
      for (let c = 0; c < clean.length; c += 1) {
        if (clean[c] === '(') open += 1;
        else if (clean[c] === ')') close += 1;
      }
      if (close > open) {
        clean = clean.slice(0, -1);
        continue;
      }
    }
    break;
  }

  const minLen = clean.toLowerCase().startsWith('https://') ? 8 : 7;
  if (clean.length <= minLen || !isSafeHttpUrl(clean)) return null;
  return clean;
}

function findClosingDelimiter(text: string, from: number, marker: string): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\n') return -1;
    if (text[i] === '`') {
      const codeEnd = text.indexOf('`', i + 1);
      if (codeEnd > i && !text.slice(i + 1, codeEnd).includes('\n')) {
        i = codeEnd + 1;
        continue;
      }
    }
    if (marker === '***' && text.startsWith('***', i)) {
      if (i > from && !/\s/.test(text[i - 1])) return i;
    } else if (marker === '**' && text.startsWith('**', i)) {
      if (i > from && !/\s/.test(text[i - 1])) return i;
    } else if (
      marker === '*' &&
      text[i] === '*' &&
      text[i + 1] !== '*' &&
      text[i - 1] !== '*'
    ) {
      if (i > from && !/\s/.test(text[i - 1])) return i;
    }
    i += 1;
  }
  return -1;
}

function renderInline(text: string, allowLinks: boolean, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = '';
  let keyIdx = 0;
  let i = 0;

  // Cache misses by marker length so *** can still fall back to ** at the same star.
  let checkedTo = 0;
  let misses = 0;
  let missesAcrossTick = 0;
  const findClose = (marker: '*' | '**' | '***') => {
    // Closing scans skip backticks in pairs. On this line, a miss still applies
    // after an even number of backticks, including those inside links.
    if (misses || missesAcrossTick) {
      for (let j = checkedTo; j < i; j += 1) {
        if (text[j] === '\n') {
          misses = missesAcrossTick = 0;
          break;
        }
        if (text[j] === '`') [misses, missesAcrossTick] = [missesAcrossTick, misses];
      }
    }
    checkedTo = i + 1;
    const bit = 1 << marker.length;
    if (misses & bit) return -1;
    const close = findClosingDelimiter(text, i + marker.length, marker);
    if (close < 0) misses |= bit;
    return close;
  };

  const flushPlain = () => {
    if (plain) {
      out.push(plain);
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1 && !text.slice(i + 1, close).includes('\n')) {
        flushPlain();
        out.push(
          <code className="md-code" key={`${keyPrefix}-c-${keyIdx++}`}>
            {text.slice(i + 1, close)}
          </code>,
        );
        i = close + 1;
        continue;
      }
    }

    if (ch === '[') {
      const link = matchMarkdownLink(text, i);
      if (link) {
        if (!isSafeHttpUrl(link.url)) {
          plain += text.slice(i, link.end);
          i = link.end;
          continue;
        }
        flushPlain();
        const k = `${keyPrefix}-l-${keyIdx++}`;
        if (!allowLinks) {
          if (link.label.trim() === link.url) {
            out.push(
              <span className="md-link-muted" key={k}>
                {link.url}
              </span>,
            );
          } else {
            out.push(
              <Fragment key={k}>
                {renderInline(link.label, false, `${k}-lbl`)} (
                <span className="md-link-muted">{link.url}</span>)
              </Fragment>,
            );
          }
        } else {
          out.push(
            <button
              type="button"
              className="md-link"
              key={k}
              onClick={() => openExternalUrl(link.url)}
              title={link.url}
            >
              {renderInline(link.label, false, `${k}-lbl`)}
            </button>,
          );
        }
        i = link.end;
        continue;
      }
    }

    if (ch === 'h' || ch === 'H') {
      const url = matchBareUrl(text, i);
      if (url) {
        flushPlain();
        const k = `${keyPrefix}-u-${keyIdx++}`;
        if (!allowLinks) {
          out.push(
            <span className="md-link-muted" key={k}>
              {url}
            </span>,
          );
        } else {
          out.push(
            <button
              type="button"
              className="md-link"
              key={k}
              onClick={() => openExternalUrl(url)}
              title={url}
            >
              {url}
            </button>,
          );
        }
        i += url.length;
        continue;
      }
    }

    if (ch === '*') {
      if (text.startsWith('***', i) && i + 3 < text.length && !/\s/.test(text[i + 3])) {
        const close3 = findClose('***');
        if (close3 > i + 3) {
          flushPlain();
          const k = `${keyPrefix}-bi-${keyIdx++}`;
          out.push(
            <strong key={k}>
              <em>{renderInline(text.slice(i + 3, close3), allowLinks, `${k}-in`)}</em>
            </strong>,
          );
          i = close3 + 3;
          continue;
        }
      }
      if (text.startsWith('**', i) && i + 2 < text.length && !/\s/.test(text[i + 2])) {
        const close2 = findClose('**');
        if (close2 > i + 2) {
          flushPlain();
          const k = `${keyPrefix}-b-${keyIdx++}`;
          out.push(
            <strong key={k}>
              {renderInline(text.slice(i + 2, close2), allowLinks, `${k}-in`)}
            </strong>,
          );
          i = close2 + 2;
          continue;
        }
      }
      if (text[i + 1] !== '*' && i + 1 < text.length && !/\s/.test(text[i + 1])) {
        const close1 = findClose('*');
        if (close1 > i + 1) {
          flushPlain();
          const k = `${keyPrefix}-e-${keyIdx++}`;
          out.push(
            <em key={k}>{renderInline(text.slice(i + 1, close1), allowLinks, `${k}-in`)}</em>,
          );
          i = close1 + 1;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const copyBtn = (
    <button
      type="button"
      className={'md-code-copy' + (lang ? '' : ' floating') + (copied ? ' copied' : '')}
      aria-label={copied ? 'Copied code' : 'Copy code'}
      onClick={() => {
        navigator.clipboard?.writeText(code);
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1400);
      }}
    >
      {copied ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );

  return (
    <div className={lang ? 'md-pre-wrap' : 'md-pre-wrap no-lang'}>
      {lang ? (
        <div className="md-pre-bar">
          <span className="md-code-lang">{lang}</span>
          {copyBtn}
        </div>
      ) : (
        copyBtn
      )}
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export const MarkdownText = memo(function MarkdownText({ text, allowLinks = true }: MarkdownTextProps): ReactElement {
  const blocks = parseBlocks(text);
  if (blocks.length === 0) return <Fragment />;

  return (
    <Fragment>
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return <CodeBlock key={`b-${idx}`} lang={block.lang} code={block.code} />;
        }
        if (block.type === 'ul') {
          return (
            <ul className="md-list" key={`b-${idx}`}>
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderInline(item, allowLinks, `ul-${idx}-${itemIdx}`)}</li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol className="md-list" key={`b-${idx}`}>
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderInline(item, allowLinks, `ol-${idx}-${itemIdx}`)}</li>
              ))}
            </ol>
          );
        }
        return (
          <p className="md-p" key={`b-${idx}`}>
            {renderInline(block.text, allowLinks, `p-${idx}`)}
          </p>
        );
      })}
    </Fragment>
  );
});
