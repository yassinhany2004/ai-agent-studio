import React, { memo, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { Check, Copy, Image as ImageIcon } from 'lucide-react';
import { copyText } from '../lib/format';
import { useT } from '../store';

function extractText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement(node)) return extractText((node.props as any).children);
  return '';
}

function CodeBlock({ codeElement }: { codeElement: React.ReactElement<any> | null; children?: React.ReactNode }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const className: string = (codeElement?.props?.className as string) || '';
  const language = /language-([\w+#.-]+)/.exec(className)?.[1] || '';
  const raw = extractText(codeElement?.props?.children);
  const preRef = useRef<HTMLPreElement | null>(null);
  // Code grows while a reply streams in; keep the box pinned to the start of the
  // line so the beginning of a long command is never scrolled out of view.
  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollLeft = 0;
  }, [raw]);
  const onCopy = async () => {
    const ok = await copyText(raw);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{language || 'text'}</span>
        <button type="button" className="code-copy" onClick={onCopy} title={t('message.codeCopy')}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('common.copied') : t('common.copy')}</span>
        </button>
      </div>
      <pre className="code-pre" ref={preRef} dir="ltr">
        <code className={className}>{codeElement?.props?.children}</code>
      </pre>
    </div>
  );
}

/**
 * Last line of defence: a model that leaks its tool-call protocol must never
 * paint markup into a message, whatever the server did with it.
 */
const LEAK_MARKUP = /<\|\s*(DSML|tool_calls?|function|invoke|parameter)\s*\|?[^>]*>|<function\s*=[^>]*>|<\/function>/gi;

function stripLeakMarkup(content: string): string {
  if (!content || !LEAK_MARKUP.test(content)) return content;
  return content
    .replace(/<\|\s*DSML\s*\|\s*calls\s*>([\s\S]*?)(<\/\|\s*DSML\s*\|\s*calls\s*>|$)/gi, '')
    .replace(/<\|\s*tool_calls?\s*\|>([\s\S]*?)(<\|\s*\/\s*tool_calls?\s*\|>|$)/gi, '')
    .replace(/<function\s*=[^>]*>([\s\S]*?)(<\/function>|$)/gi, '')
    .replace(LEAK_MARKUP, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  const t = useT();
  const safeContent = stripLeakMarkup(content);
  return (
    <div className="markdown-body" dir="auto">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre({ children }) {
            const arr = React.Children.toArray(children);
            const el = arr.find((c) => React.isValidElement(c) && (c.type as any) === 'code') as React.ReactElement<any> | undefined;
            if (el) return <CodeBlock codeElement={el} />;
            return <pre>{children}</pre>;
          },
          code({ className, children }) {
            // Inline code only: block code is rendered by the `pre` override above.
            return <code className={className ? `inline-code ${className}` : 'inline-code'}>{children}</code>;
          },
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noopener noreferrer nofollow">
                {children}
              </a>
            );
          },
          img({ src, alt }) {
            const href = typeof src === 'string' ? src : undefined;
            if (!href) return <span className="md-image-chip"><ImageIcon size={14} /> {alt || ''}</span>;
            const safe = /^https?:\/\//i.test(href) || href.startsWith('/');
            if (!safe) return <span className="md-image-chip"><ImageIcon size={14} /> {alt || 'image'}</span>;
            return (
              <a className="md-image-chip" href={href} target="_blank" rel="noopener noreferrer nofollow">
                <ImageIcon size={14} /> {alt || t('message.imageLink', { alt: '' })}
              </a>
            );
          },
          table({ children }) {
            return (
              <div className="table-wrap">
                <table>{children}</table>
              </div>
            );
          },
        }}
      >
        {safeContent || ''}
      </ReactMarkdown>
    </div>
  );
});
