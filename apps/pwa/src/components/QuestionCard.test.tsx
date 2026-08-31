import type { QuestionPart } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildQuestionAnswers, QuestionCard } from './QuestionCard';

const question: QuestionPart = {
  id: 'question-part',
  conversation_id: 'root',
  message_id: null,
  role: 'assistant',
  seq: 1,
  created_at: 1,
  updated_at: 1,
  streaming: false,
  type: 'question',
  question_id: 'provider-question',
  questions: [
    {
      header: 'Runtime',
      prompt: 'Which runtimes?',
      options: [
        { id: 'node', label: 'Node.js' },
        { id: 'bun', label: 'Bun' },
      ],
      multiple: true,
      custom: false,
    },
    {
      header: 'Reason',
      prompt: 'Why?',
      options: [{ id: 'compatibility', label: 'Compatibility' }],
      multiple: false,
      custom: true,
    },
  ],
  state: 'pending',
  answers: null,
};

describe('QuestionCard', () => {
  it('renders every question with multiple-choice and custom-answer controls', () => {
    const markup = renderToStaticMarkup(
      <QuestionCard question={question} onSubmit={async () => {}} />,
    );

    expect(markup).toContain('Runtime');
    expect(markup).toContain('Reason');
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(markup).toContain('type="radio"');
    expect(markup).toContain('aria-label="Reason custom answer"');
    expect(markup).toContain('placeholder="Answer in my own words…"');
  });

  it('renders a disabled provider-owned state directing the response to Herdr', () => {
    const markup = renderToStaticMarkup(
      <QuestionCard
        question={question}
        disabled
        disabledLabel="Respond in Herdr."
        onSubmit={async () => {}}
      />,
    );

    expect(markup).toContain('<fieldset disabled=""');
    expect(markup).toContain('Respond in Herdr.');
    expect(markup).toContain('<button type="submit" disabled=""');
  });

  it('builds ordered option IDs and trimmed custom values for every question', () => {
    expect(
      buildQuestionAnswers(question.questions, [['bun', 'node'], []], ['', '  because  ']),
    ).toEqual([['node', 'bun'], ['because']]);
  });
});
