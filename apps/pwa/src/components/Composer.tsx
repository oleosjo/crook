import { useState } from 'react';
import { GrowingField } from './GrowingField';
import { PaperclipIcon, StopIcon } from './icons';

interface AttachmentPayload {
  name: string;
  url: string;
  media_type: string;
}

interface ComposerProps {
  onSend: (text: string, attachments?: AttachmentPayload[]) => void;
  disabled?: boolean;
  placeholder?: string;
  allowAttachments?: boolean;
  /**
   * Present only while the agent is running and interruptible, and when it is,
   * it takes the send button's place rather than sitting beside it.
   */
  onStop?: (() => void) | undefined;
  /** Raised while the field has the keyboard, so the screen can give it the room. */
  onFocusChange?: (focused: boolean) => void;
}

/**
 * Where the field stops growing. Enough to see a paragraph you are still writing, and short enough
 * that the transcript you are replying to does not disappear behind the thing you are replying with.
 */
const MAX_LINES = 7;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsDataURL(file);
  });
}

/**
 * The message input shared by every normalized conversation.
 *
 * Send is the one green thing in the footer, and it is green for the same reason
 * everything else green is: it is Crook's own action, the one you came here to
 * take. It stays green whether or not there is anything to send — dimming it is
 * enough to say "not yet" without the button changing identity mid-sentence.
 */
export function Composer({
  onSend,
  disabled = false,
  placeholder = 'Reply…',
  allowAttachments = false,
  onStop,
  onFocusChange,
}: ComposerProps) {
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<AttachmentPayload[]>([]);
  const canSend = value.trim().length > 0 && !disabled;

  const submit = () => {
    if (!canSend) return;
    const text = value.trim();
    setValue('');
    onSend(text, attachments.length > 0 ? attachments : undefined);
    setAttachments([]);
  };

  return (
    <div className="flex flex-col gap-2">
      {allowAttachments && attachments.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {attachments.map(file => (
            <li
              key={file.url}
              className="flex items-center gap-2 rounded-md border border-border px-2 py-1 font-mono text-[10.5px] text-body"
            >
              <span className="max-w-[12rem] truncate">{file.name}</span>
              <button
                type="button"
                onClick={() => setAttachments(list => list.filter(item => item.url !== file.url))}
                className="text-dim active:text-body"
                aria-label={`remove ${file.name}`}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-[7px]">
        {allowAttachments ? <AttachmentButton onAdd={setAttachments} /> : null}
        <GrowingField
          value={value}
          onChange={setValue}
          onSubmit={submit}
          maxLines={MAX_LINES}
          placeholder={placeholder}
          label={placeholder}
          enterKeyHint="send"
          autoCapitalize="sentences"
          disabled={disabled}
          {...(onFocusChange ? { onFocusChange } : {})}
          className="min-h-[38px] rounded-[9px] border border-border bg-surface px-3 py-2 text-base leading-[1.35] text-text placeholder:text-dim focus:border-edge focus:outline-none disabled:opacity-50"
        />
        {/*
          Stop takes send's place rather than sitting next to it. While the agent
          is running, stopping it is the only thing the button under your thumb
          could usefully do — and two live buttons in one corner is how you press
          the wrong one.
        */}
        {onStop ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="stop agent"
            className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[9px] bg-fail text-bg"
          >
            <StopIcon className="h-[15px] w-[15px]" />
          </button>
        ) : (
          <button
            type="button"
            onClick={submit}
            disabled={!canSend}
            aria-label="send prompt"
            className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[9px] bg-go text-base font-bold text-bg disabled:opacity-40"
          >
            ↑
          </button>
        )}
      </div>
    </div>
  );
}

function AttachmentButton({ onAdd }: { onAdd: (files: AttachmentPayload[]) => void }) {
  return (
    <label
      className="flex h-[38px] w-[38px] shrink-0 cursor-pointer items-center justify-center rounded-[9px] border border-border bg-surface text-muted active:bg-border"
      title="attach a file"
    >
      <PaperclipIcon className="h-4 w-4" />
      <input
        type="file"
        multiple
        className="hidden"
        onChange={async event => {
          const fileList = event.target.files;
          if (!fileList || fileList.length === 0) return;
          const files: AttachmentPayload[] = [];
          for (const file of Array.from(fileList)) {
            try {
              const url = await readAsDataUrl(file);
              files.push({
                name: file.name,
                url,
                media_type: file.type || 'application/octet-stream',
              });
            } catch {
              // Skip files we cannot read rather than blocking the whole queue.
            }
          }
          if (files.length > 0) onAdd(files);
          event.target.value = '';
        }}
      />
    </label>
  );
}
