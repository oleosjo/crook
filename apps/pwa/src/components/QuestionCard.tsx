import type { QuestionPart } from '@crook/shared';
import { useState } from 'react';
import { Btn, Dock, LABEL } from './rig';

interface QuestionCardProps {
  question: QuestionPart;
  disabled?: boolean;
  disabledLabel?: string;
  /** The ask belongs to a subagent card rather than to the screen. */
  inset?: boolean;
  onSubmit: (questionId: string, answers: string[][]) => Promise<void>;
}

export function buildQuestionAnswers(
  questions: QuestionPart['questions'],
  selected: string[][],
  custom: string[],
): string[][] {
  return questions.map((question, index) => {
    const selectedIds = new Set(selected[index] ?? []);
    const answers = question.options
      .filter(option => selectedIds.has(option.id))
      .map(option => option.id);
    const customAnswer = custom[index]?.trim();
    return customAnswer ? [...answers, customAnswer] : answers;
  });
}

/**
 * The question dock — the permission dock in blue.
 *
 * Same shape, same place, same shoulders, because it is the same event to the
 * reader: the turn stopped and it is your move. Only the colour changes, and it
 * changes because a question is not a thing you can get wrong the way a
 * destructive command is.
 */
export function QuestionCard({
  question,
  disabled = false,
  disabledLabel,
  inset = false,
  onSubmit,
}: QuestionCardProps) {
  const [selected, setSelected] = useState<string[][]>(() => question.questions.map(() => []));
  const [custom, setCustom] = useState<string[]>(() => question.questions.map(() => ''));
  const [submitting, setSubmitting] = useState(false);
  const answers = buildQuestionAnswers(question.questions, selected, custom);
  const complete = answers.every(answer => answer.length > 0);

  const selectOption = (index: number, optionId: string, multiple: boolean) => {
    setSelected(current =>
      current.map((values, questionIndex) => {
        if (questionIndex !== index) return values;
        if (!multiple) return [optionId];
        return values.includes(optionId)
          ? values.filter(value => value !== optionId)
          : [...values, optionId];
      }),
    );
    if (!multiple) {
      setCustom(current =>
        current.map((value, questionIndex) => (questionIndex === index ? '' : value)),
      );
    }
  };

  const setCustomAnswer = (index: number, value: string, multiple: boolean) => {
    setCustom(current =>
      current.map((answer, questionIndex) => (questionIndex === index ? value : answer)),
    );
    if (!multiple && value.length > 0) {
      setSelected(current =>
        current.map((answers, questionIndex) => (questionIndex === index ? [] : answers)),
      );
    }
  };

  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (disabled || submitting || !complete) return;
        setSubmitting(true);
        try {
          await onSubmit(question.question_id, answers);
        } finally {
          setSubmitting(false);
        }
      }}
    >
      <Dock tone="ask" kind="QUESTION" glyph="?" inset={inset}>
        <div className="flex flex-col gap-4 px-4 pb-3">
          {question.questions.map((item, index) => (
            <fieldset
              key={`${item.header}:${item.prompt}`}
              disabled={disabled || submitting}
              className="min-w-0"
            >
              <legend className={LABEL}>{item.header}</legend>
              <p className="mt-1.5 text-pretty text-xl font-semibold leading-[1.3] tracking-[-0.015em] text-loud">
                {item.prompt}
              </p>
              {item.options.length > 0 ? (
                <div className="mt-2.5 flex flex-col gap-2">
                  {item.options.map(option => {
                    const on = selected[index]?.includes(option.id) ?? false;
                    return (
                      <label
                        key={option.id}
                        className={`flex items-center gap-3 rounded-[10px] border px-3 py-2.5 ${
                          on ? 'border-[#2F3F63] bg-ask/10' : 'border-border'
                        }`}
                      >
                        <input
                          type={item.multiple ? 'checkbox' : 'radio'}
                          name={`question-${question.question_id}-${index}`}
                          value={option.id}
                          checked={on}
                          onChange={() => selectOption(index, option.id, item.multiple)}
                          className="h-4 w-4 shrink-0 accent-ask"
                        />
                        <span
                          className={`min-w-0 flex-1 text-[15.5px] ${on ? 'text-ask-text' : 'text-body'}`}
                        >
                          {option.label}
                        </span>
                      </label>
                    );
                  })}
                </div>
              ) : null}
              {item.custom ? (
                <input
                  type="text"
                  aria-label={`${item.header} custom answer`}
                  value={custom[index] ?? ''}
                  onChange={event => setCustomAnswer(index, event.target.value, item.multiple)}
                  placeholder="Answer in my own words…"
                  className="mt-2 w-full rounded-[10px] border border-dashed border-border bg-surface px-3 py-2.5 text-base text-text placeholder:text-dim focus:border-ask/50 focus:outline-none disabled:opacity-50"
                />
              ) : null}
            </fieldset>
          ))}
        </div>
        {/*
          Pinned to the bottom of the dock's own scroll, so a question with four parts and a custom
          field still shows the way to answer it without scrolling to find one.
        */}
        <div
          className={`flex flex-col gap-2 px-4 pb-4 ${
            inset ? '' : 'sticky bottom-0 bg-raise pt-2'
          }`}
        >
          <Btn
            type="submit"
            tone="ask"
            size="lg"
            disabled={disabled || submitting || !complete}
            className="w-full"
          >
            {submitting ? 'Sending…' : 'Send answer'}
          </Btn>
          {disabled && disabledLabel ? (
            <p className="text-center font-mono text-[11px] text-ask/70">{disabledLabel}</p>
          ) : null}
        </div>
      </Dock>
    </form>
  );
}
