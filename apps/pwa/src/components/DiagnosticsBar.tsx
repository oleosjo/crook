import type { ConversationDiagnostics, SourceFidelity } from '@crook/shared';
import { useEffect, useRef, useState } from 'react';
import { ChevronDownIcon } from './icons';

const FIDELITY_TONE: Record<SourceFidelity, string> = {
  native: 'border-edge text-go',
  capture: 'border-stop/40 text-stop',
  unknown: 'border-border text-muted',
};

const FIDELITY_TEXT: Record<SourceFidelity, string> = {
  native: 'native api',
  capture: 'observed',
  unknown: 'unknown',
};

interface DiagnosticsBarProps {
  conversationId: string;
  /** Bumps whenever the conversation changes so the panel re-reads gateway state. */
  revision: string | number;
  load: (conversationId: string) => Promise<ConversationDiagnostics>;
}

export function DiagnosticsBar({ conversationId, revision, load }: DiagnosticsBarProps) {
  const [diagnostics, setDiagnostics] = useState<ConversationDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  // The caller rebuilds its action object every render, so read it through a ref and let
  // conversation identity plus revision be the only things that trigger a refetch.
  const loadRef = useRef(load);
  loadRef.current = load;

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision only triggers a refetch
  useEffect(() => {
    let active = true;
    const request = loadRef.current(conversationId);
    void request
      .then(result => {
        if (!active) return;
        setDiagnostics(result);
        setError(null);
      })
      .catch(caught => {
        if (!active) return;
        setDiagnostics(null);
        setError(caught instanceof Error ? caught.message : 'diagnostics unavailable');
      });
    return () => {
      active = false;
    };
  }, [conversationId, revision]);

  const fidelity = diagnostics?.fidelity ?? 'unknown';
  return (
    <div className="rounded-xl border border-dashed border-border">
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
      >
        <span
          className={`shrink-0 rounded-md border px-2 py-1 font-mono text-[10px] uppercase leading-none tracking-[0.14em] ${FIDELITY_TONE[fidelity]}`}
        >
          {FIDELITY_TEXT[fidelity]}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
          {error ?? diagnostics?.label ?? 'Reading source…'}
        </span>
        <ChevronDownIcon
          className={`h-3.5 w-3.5 shrink-0 text-faint transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && diagnostics ? (
        <dl className="max-h-40 overflow-auto border-t border-line px-2.5 py-2 font-mono text-[10px] leading-relaxed">
          <Row name="source" value={diagnostics.source} />
          <Row name="source_id" value={diagnostics.source_id} />
          <Row name="observers" value={diagnostics.observers} />
          <Row name="parts" value={diagnostics.part_count} />
          <Row name="cursor" value={diagnostics.cursor} />
          <Row name="truncated_before" value={diagnostics.truncated_before_seq} />
          <Row name="features" value={diagnostics.features.join(' ') || '—'} />
          {Object.entries(diagnostics.detail).map(([name, value]) => (
            <Row key={name} name={name} value={value} />
          ))}
        </dl>
      ) : null}
    </div>
  );
}

function Row({ name, value }: { name: string; value: string | number | boolean | null }) {
  return (
    <div className="flex gap-2">
      <dt className="shrink-0 text-faint">{name}</dt>
      <dd className="min-w-0 flex-1 truncate text-right text-muted">
        {value === null ? '—' : String(value)}
      </dd>
    </div>
  );
}
