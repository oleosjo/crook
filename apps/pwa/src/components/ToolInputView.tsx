/**
 * Render a tool's structured `input` object as labeled, typed chips and code
 * blocks instead of a raw JSON blob. The contract gives us a generic
 * `Record<string, unknown>` and an adapter-authored `title`; this is where the
 * PWA turns that JSON into a consistent visual regardless of which source
 * produced it.
 *
 * Branching is by *field name convention* (path, command, pattern, …), never by
 * adapter identity. Unknown fields fall through to a generic key-value
 * renderer, so a brand-new tool still gets a readable view the moment the
 * gateway starts emitting it.
 */

import { synthesizeToolDiff } from '../lib/tool-diff';
import { DiffView } from './DiffView';

interface ToolInputViewProps {
  tool: string;
  input: Record<string, unknown> | null;
}

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filePath',
  'file',
  'directory',
  'dir',
  'cwd',
  'root',
]);

const COMMAND_KEYS = new Set(['command', 'cmd', 'script', 'shell', 'argv']);

const PATTERN_KEYS = new Set(['pattern', 'regex', 'query', 'search', 'needle']);

const PROSE_KEYS = new Set([
  'description',
  'prompt',
  'task',
  'instructions',
  'message',
  'content',
  'text',
  'question',
]);

const LINK_KEYS = new Set(['url', 'href', 'link', 'source']);

const LANGUAGE_KEYS = new Set(['language', 'lang', 'syntax']);

const HIDDEN_KEYS = new Set(['cwd', 'root']); // shown if present, but with reduced prominence

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstPresent(keys: string[], available: string[]): string | undefined {
  return keys.find(key => available.includes(key));
}

/** Render a single known field, or null to fall through to the generic renderer. */
function renderKnownField(key: string, value: unknown): React.ReactNode | null {
  if (PATH_KEYS.has(key) && isString(value)) {
    return <code className="font-mono text-[11px] text-body">{value}</code>;
  }
  if (COMMAND_KEYS.has(key) && isString(value)) {
    return (
      <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-bg px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-body">
        {value}
      </pre>
    );
  }
  if (PATTERN_KEYS.has(key) && isString(value)) {
    return <code className="font-mono text-[11px] text-go">{value}</code>;
  }
  if (LINK_KEYS.has(key) && isString(value)) {
    return (
      <a
        href={value}
        target="_blank"
        rel="noreferrer"
        className="break-all font-mono text-[11px] text-ask underline decoration-ask/40 underline-offset-2"
      >
        {value}
      </a>
    );
  }
  if (PROSE_KEYS.has(key) && isString(value)) {
    return (
      <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-body">
        {value}
      </p>
    );
  }
  if (LANGUAGE_KEYS.has(key) && isString(value)) {
    return (
      <span className="rounded-md border border-border px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
        {value}
      </span>
    );
  }
  return null;
}

function renderGenericValue(value: unknown): React.ReactNode {
  if (value === null || value === undefined) {
    return <span className="font-mono text-[11px] text-faint">null</span>;
  }
  if (isString(value)) {
    return <code className="font-mono text-[11px] text-body">{value}</code>;
  }
  if (isNumber(value)) {
    return <span className="font-mono text-[11px] text-ask">{value}</span>;
  }
  if (isBoolean(value)) {
    return (
      <span className="rounded-md border border-border px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
        {String(value)}
      </span>
    );
  }
  if (isStringArray(value)) {
    return (
      <span className="flex flex-wrap gap-1">
        {value.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: order-stable inline list
          <code key={index} className="font-mono text-[11px] text-body">
            {item}
          </code>
        ))}
      </span>
    );
  }
  if (isRecord(value)) {
    return (
      <dl className="ml-3 space-y-0.5 border-l border-line pl-2">
        {Object.entries(value).map(([childKey, childValue]) => (
          <div key={childKey} className="flex flex-wrap items-baseline gap-x-1.5">
            <dt className="font-mono text-[10px] uppercase tracking-wider text-faint">
              {childKey}
            </dt>
            <dd>{renderGenericValue(childValue)}</dd>
          </div>
        ))}
      </dl>
    );
  }
  if (Array.isArray(value)) {
    return (
      <ul className="ml-3 list-disc space-y-0.5 border-l border-line pl-3">
        {value.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: order-stable inline list
          <li key={index} className="text-[11px]">
            {renderGenericValue(item)}
          </li>
        ))}
      </ul>
    );
  }
  return <code className="font-mono text-[11px] text-muted">{JSON.stringify(value)}</code>;
}

function renderField(key: string, value: unknown): React.ReactNode {
  const known = renderKnownField(key, value);
  if (known !== null) return known;
  return renderGenericValue(value);
}

function labelText(key: string): string {
  return key.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}

export function ToolInputView({ input }: ToolInputViewProps) {
  if (!input) return null;
  const entries = Object.entries(input).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return null;
  const synthesized = synthesizeToolDiff(input);
  if (synthesized !== null) {
    const pathKey = firstPresent([...PATH_KEYS], Object.keys(input));
    const meta = pathKey ? (
      <div className="mb-1 flex items-center gap-1.5">
        <span className="text-[10px] uppercase tracking-[0.14em] text-faint">
          {labelText(pathKey)}
        </span>
        <code className="font-mono text-[11px] text-body">{String(input[pathKey])}</code>
      </div>
    ) : null;
    return (
      <div className="space-y-1.5">
        {meta}
        <DiffView text={synthesized} collapsedHeightRem={10} />
      </div>
    );
  }
  return (
    <dl className="space-y-1.5">
      {entries.map(([key, value]) => {
        const dimmed = HIDDEN_KEYS.has(key);
        return (
          <div key={key} className={`flex flex-col gap-0.5 ${dimmed ? 'opacity-70' : ''}`}>
            <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">{labelText(key)}</dt>
            <dd>{renderField(key, value)}</dd>
          </div>
        );
      })}
    </dl>
  );
}
