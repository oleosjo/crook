import { z } from 'zod';

const timestampSchema = z.number().finite().nonnegative();
const sequenceSchema = z.number().int().nonnegative();
const nonEmptyStringSchema = z.string().min(1);

export const conversationIdSchema = nonEmptyStringSchema;

export const controlOwnerSchema = z.enum(['herdr', 'crook']);

export const conversationControlSchema = z
  .object({
    owner: controlOwnerSchema,
    state: z.enum(['active', 'transferring', 'recovery_required']),
    target: controlOwnerSchema.nullable(),
    available_targets: z.array(controlOwnerSchema),
    reason: z.string().nullable().optional(),
    pane_attached: z.boolean().optional(),
  })
  .strict();

export const chatStatusSchema = z.enum([
  'starting',
  'idle',
  'working',
  'blocked',
  'done',
  'error',
  'unknown',
]);

export const conversationFeatureSchema = z.enum([
  'prompt.text',
  'prompt.attachments',
  'interrupt',
  'rename',
  'close',
  'control.transfer',
  'control.attach_pane',
  'subagents',
  'model',
  'usage',
]);

export const tokenUsageSchema = z
  .object({
    input: z.number().nonnegative().nullable(),
    output: z.number().nonnegative().nullable(),
    cache_read: z.number().nonnegative().nullable(),
    cache_write: z.number().nonnegative().nullable(),
    context_used: z.number().nonnegative().nullable(),
    context_limit: z.number().nonnegative().nullable(),
    cost_usd: z.number().nonnegative().nullable(),
  })
  .strict();

export const conversationPresentationSchema = z
  .object({
    label: nonEmptyStringSchema,
    icon: z.string().nullable(),
  })
  .strict();

export const conversationSchema = z
  .object({
    id: conversationIdSchema,
    parent_id: conversationIdSchema.nullable(),
    root_id: conversationIdSchema,
    depth: sequenceSchema,
    presentation: conversationPresentationSchema,
    title: z.string(),
    subtitle: z.string().nullable(),
    agent: z.string().nullable(),
    cwd: z.string().nullable(),
    status: chatStatusSchema,
    attention: z.enum(['permission', 'question', 'error']).nullable(),
    model: z.string().nullable(),
    tokens: tokenUsageSchema.nullable(),
    features: z.array(conversationFeatureSchema),
    control: conversationControlSchema.optional(),
    terminal_preview: z.string().nullable().optional(),
    /** Turns of provider transcript not yet projected, for the "load earlier" affordance. */
    history_remaining: z.number().int().nonnegative().optional(),
    interrupted_turn: z.boolean().optional(),
    created_at: timestampSchema,
    updated_at: timestampSchema,
    seq: sequenceSchema,
  })
  .strict();

const partBaseShape = {
  id: nonEmptyStringSchema,
  conversation_id: conversationIdSchema,
  message_id: z.string().nullable(),
  role: z.enum(['user', 'assistant', 'system']),
  seq: sequenceSchema,
  created_at: timestampSchema,
  updated_at: timestampSchema,
  streaming: z.boolean(),
};

export const textPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('text'),
    text: z.string(),
    format: z.enum(['markdown', 'plain', 'code']),
    language: z.string().nullable(),
    client_prompt_id: nonEmptyStringSchema.optional(),
  })
  .strict();

export const thinkingPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('thinking'),
    text: z.string(),
  })
  .strict();

export const toolStatusSchema = z.enum(['pending', 'running', 'completed', 'error']);

export const toolPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('tool'),
    call_id: z.string().nullable(),
    tool: nonEmptyStringSchema,
    title: nonEmptyStringSchema,
    status: toolStatusSchema,
    input: z.record(z.unknown()).nullable(),
    output: z.string().nullable(),
    error: z.string().nullable(),
    spawned_conversation_id: conversationIdSchema.nullable(),
    started_at: timestampSchema.nullable(),
    ended_at: timestampSchema.nullable(),
  })
  .strict();

export const permissionResponseSchema = z.enum(['allow_once', 'allow_always', 'deny', 'reply']);

export const permissionOptionSchema = z
  .object({
    id: permissionResponseSchema,
    label: nonEmptyStringSchema,
    tone: z.enum(['affirm', 'secondary', 'reject', 'input']),
  })
  .strict();

export const permissionChoiceSchema = z
  .object({
    id: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
  })
  .strict();

export const permissionPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('permission'),
    permission_id: nonEmptyStringSchema,
    prompt: nonEmptyStringSchema,
    detail: z.string().nullable(),
    detail_format: z.enum(['code', 'text']),
    options: z.array(permissionOptionSchema).min(1),
    choices: z.array(permissionChoiceSchema),
    state: z.enum(['pending', 'answered', 'expired', 'answered_elsewhere']),
    answered_with: permissionResponseSchema.nullable(),
    call_id: z.string().nullable(),
    expires_at: timestampSchema.nullable(),
  })
  .strict();

export const questionOptionSchema = z
  .object({ id: nonEmptyStringSchema, label: nonEmptyStringSchema })
  .strict();

export const questionSchema = z
  .object({
    header: nonEmptyStringSchema,
    prompt: nonEmptyStringSchema,
    options: z.array(questionOptionSchema),
    multiple: z.boolean(),
    custom: z.boolean(),
  })
  .strict();

export const questionPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('question'),
    question_id: nonEmptyStringSchema,
    questions: z.array(questionSchema).min(1),
    state: z.enum(['pending', 'answered', 'expired', 'answered_elsewhere']),
    answers: z.array(z.array(nonEmptyStringSchema).min(1)).nullable(),
  })
  .strict();

export const statusPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('status'),
    event: nonEmptyStringSchema,
    text: z.string().nullable(),
  })
  .strict();

export const errorPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('error'),
    text: nonEmptyStringSchema,
    recoverable: z.boolean(),
  })
  .strict();

export const unknownPartSchema = z
  .object({
    ...partBaseShape,
    type: z.literal('unknown'),
    label: nonEmptyStringSchema,
    text: z.string().nullable(),
  })
  .strict();

export const chatPartSchema = z.discriminatedUnion('type', [
  textPartSchema,
  thinkingPartSchema,
  toolPartSchema,
  permissionPartSchema,
  questionPartSchema,
  statusPartSchema,
  errorPartSchema,
  unknownPartSchema,
]);

export const launchProfileSchema = z
  .object({
    id: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    icon: z.string().nullable(),
    models: z.array(nonEmptyStringSchema).optional(),
  })
  .strict();

export const conversationSnapshotSchema = z
  .object({
    conversation: conversationSchema,
    parts: z.array(chatPartSchema),
    pending_permissions: z.array(permissionPartSchema),
    pending_questions: z.array(questionPartSchema).optional(),
    cursor: sequenceSchema,
    truncated_before_seq: sequenceSchema.nullable(),
  })
  .strict();

export const chatTreeSnapshotSchema = z
  .object({
    root_id: conversationIdSchema,
    nodes: z.array(conversationSnapshotSchema),
  })
  .strict();

export const attachmentSchema = z
  .object({
    name: nonEmptyStringSchema,
    media_type: nonEmptyStringSchema,
    url: nonEmptyStringSchema,
  })
  .strict();

export const createConversationBodySchema = z
  .object({
    profile_id: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema,
    title: nonEmptyStringSchema.optional(),
    model: nonEmptyStringSchema.optional(),
  })
  .strict();

export const promptBodySchema = z
  .object({
    client_prompt_id: z.string().uuid(),
    text: nonEmptyStringSchema,
    attachments: z.array(attachmentSchema).min(1).optional(),
  })
  .strict();

export const permissionBodySchema = z
  .object({
    permission_id: nonEmptyStringSchema,
    response: permissionResponseSchema,
    text: nonEmptyStringSchema.optional(),
    choice_id: nonEmptyStringSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.response === 'reply' && value.text === undefined && value.choice_id === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'text or choice_id is required when response is reply',
      });
    }
  });

export const questionAnswerBodySchema = z
  .object({
    question_id: nonEmptyStringSchema,
    answers: z.array(z.array(nonEmptyStringSchema).min(1)).min(1),
  })
  .strict();

export const controlTransferBodySchema = z.object({ target: controlOwnerSchema }).strict();

export const renameConversationBodySchema = z.object({ title: nonEmptyStringSchema }).strict();

export const listConversationsQuerySchema = z.object({ root: z.literal('1').optional() }).strict();

export const actionResultSchema = z.object({ ok: z.literal(true) }).strict();

export const historyPageResultSchema = z
  .object({ remaining: z.number().int().nonnegative() })
  .strict();

export const promptResultSchema = z
  .object({
    ok: z.literal(true),
    echo_part_id: nonEmptyStringSchema,
  })
  .strict();

export const unsupportedFeatureErrorSchema = z
  .object({
    error: z
      .object({
        code: z.literal('unsupported'),
        feature: conversationFeatureSchema,
      })
      .strict(),
  })
  .strict();

export const publicChatErrorCodeSchema = z.enum([
  'invalid',
  'not_found',
  'read_only',
  'busy',
  'conflict',
  'recovery_required',
]);

export const publicChatErrorSchema = z
  .object({
    error: z.object({ code: publicChatErrorCodeSchema, message: nonEmptyStringSchema }).strict(),
  })
  .strict();

export const chatFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('gateway.hello'),
      protocol: sequenceSchema,
      features: z.array(z.string()),
      epoch: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.list'),
      conversations: z.array(conversationSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.conversation'),
      conversation: conversationSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.removed'),
      conversation_id: conversationIdSchema,
      reason: z.enum(['closed', 'gone']),
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.parts'),
      conversation_id: conversationIdSchema,
      cursor: sequenceSchema,
      parts: z.array(chatPartSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.reset'),
      conversation_id: conversationIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('gateway.chat.synced'),
      request_id: nonEmptyStringSchema,
      root_id: conversationIdSchema,
      epoch: nonEmptyStringSchema,
      cursors: z.record(conversationIdSchema, sequenceSchema),
    })
    .strict(),
]);

export const clientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('chat.subscribe'),
      request_id: nonEmptyStringSchema,
      epoch: nonEmptyStringSchema,
      root_id: conversationIdSchema,
      cursors: z.record(conversationIdSchema, sequenceSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal('chat.unsubscribe'),
      root_id: conversationIdSchema,
    })
    .strict(),
  z.object({ type: z.literal('ping') }).strict(),
]);

export const sourceFidelitySchema = z.enum(['native', 'capture', 'unknown']);

const diagnosticValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const conversationDiagnosticsSchema = z
  .object({
    conversation_id: conversationIdSchema,
    source_id: nonEmptyStringSchema.nullable(),
    fidelity: sourceFidelitySchema,
    source: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    detail: z.record(z.string(), diagnosticValueSchema),
    observers: sequenceSchema,
    part_count: sequenceSchema,
    cursor: sequenceSchema,
    truncated_before_seq: sequenceSchema.nullable(),
    features: z.array(conversationFeatureSchema),
  })
  .strict();
