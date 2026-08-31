import type { Components } from 'react-markdown';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

/**
 * Assistant prose reads at 15px with generous leading — it is the one thing on
 * the screen meant to be read rather than scanned. Inline code is the exception
 * that proves the rule about mono: it is a machine string, so it is set in one.
 */
const markdownComponents: Components = {
  p: ({ children }) => (
    <p className="mb-2 text-pretty text-[15px] leading-[1.6] text-prose last:mb-0">{children}</p>
  ),
  strong: ({ children }) => <strong className="font-semibold text-text">{children}</strong>,
  em: ({ children }) => <em className="italic text-body">{children}</em>,
  code: ({ children, className }) => {
    // react-markdown only sets a className on fenced blocks; bare `code` is inline.
    if (className) {
      return <code className="font-mono text-[13px] leading-relaxed text-body">{children}</code>;
    }
    return <code className="font-mono text-[0.86em] text-go">{children}</code>;
  },
  pre: ({ children }) => (
    <pre className="mb-2 overflow-x-auto rounded-[10px] border border-border bg-surface p-3 last:mb-0">
      {children}
    </pre>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-ask underline decoration-ask/40 underline-offset-2"
    >
      {children}
    </a>
  ),
  ul: ({ children }) => <ul className="mb-2 list-disc space-y-1 pl-5 last:mb-0">{children}</ul>,
  // `start` is forwarded because markdown numbers a list from wherever it was written, and
  // dropping it renumbered every one of them from 1. That is worst where there was no list at
  // all: an answer of "400." is an ordered list starting at 400 as far as markdown is concerned,
  // and it reached the reader as "1." — the agent's number replaced with a different one.
  ol: ({ children, start }) => (
    <ol start={start} className="mb-2 list-decimal space-y-1 pl-5 last:mb-0">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="text-[15px] leading-[1.6] text-prose marker:text-faint">{children}</li>
  ),
  h1: ({ children }) => (
    <h3 className="mb-1.5 mt-1 text-base font-semibold text-text first:mt-0">{children}</h3>
  ),
  h2: ({ children }) => (
    <h4 className="mb-1.5 mt-1 text-[15px] font-semibold text-text first:mt-0">{children}</h4>
  ),
  h3: ({ children }) => (
    <h5 className="mb-1 mt-1 text-sm font-semibold text-text first:mt-0">{children}</h5>
  ),
  blockquote: ({ children }) => (
    <blockquote className="mb-2 border-l-2 border-border pl-3 text-muted last:mb-0">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-line" />,
  table: ({ children }) => (
    <div className="mb-2 overflow-x-auto last:mb-0">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-border px-2 py-1.5 font-semibold text-body">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-b border-line px-2 py-1.5 align-top text-body">{children}</td>
  ),
};

/** Assistant prose. Every transcript surface renders markdown the same way. */
export function Prose({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm, remarkBreaks]} components={markdownComponents}>
      {children}
    </Markdown>
  );
}
