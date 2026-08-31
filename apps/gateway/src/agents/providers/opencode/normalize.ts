import type { ChatStatus, ConversationId, PermissionResponse } from '@crook/shared';
import type { PartUpsert } from '../../../adapters/types.ts';
import { subagentConversationId } from '../../../chat/ids.ts';
import type { InteractionOutcome, ProviderEvent, ProviderInteraction } from '../../types.ts';

export type NativeObject = Record<string, unknown>;

export interface NativeSession extends NativeObject {
  id: string;
  parentID?: string | undefined;
  title?: string | undefined;
  agent?: string | undefined;
  directory?: string | undefined;
  model?: { id?: string | undefined; providerID?: string | undefined } | undefined;
  time?: { created?: number | undefined; updated?: number | undefined } | undefined;
}

export interface NativeMessage extends NativeObject {
  id: string;
  sessionID?: string | undefined;
  role: 'user' | 'assistant';
  /** Only on an assistant message: which model answered that turn. */
  modelID?: string | undefined;
  providerID?: string | undefined;
  time?: { created?: number | undefined; completed?: number | undefined } | undefined;
}

export interface NativePart extends NativeObject {
  id: string;
  sessionID?: string | undefined;
  messageID?: string | undefined;
  type: string;
}

export interface NativePermission extends NativeObject {
  id: string;
  sessionID: string;
}

export interface NativeQuestion extends NativeObject {
  id: string;
  sessionID: string;
  questions: unknown[];
}

export interface NativeTranscriptItem {
  info: NativeMessage;
  parts: NativePart[];
}

export interface OpenCodeHydration {
  root: NativeSession;
  sessions: NativeSession[];
  statuses: NativeObject;
  transcripts: Map<string, NativeTranscriptItem[]>;
  permissions: NativePermission[];
  questions: NativeQuestion[];
}

interface SessionState {
  info: NativeSession;
  publicId: ConversationId;
  parentId: ConversationId | null;
  depth: number;
  status: ChatStatus;
  /**
   * The model that answered the most recent turn.
   *
   * OpenCode does not put one on the session — every field of `/session` was checked, and the
   * model lives on the assistant message instead, which is what makes it "current": the reader is
   * told what just answered rather than what was configured, and a mid-session model switch shows
   * up on the next turn.
   */
  model: string | null;
}

interface MessageState {
  role: 'user' | 'assistant';
  createdAt: number;
  completedAt: number | null;
}

interface OpenInteraction {
  interaction: ProviderInteraction;
  nativeSessionId: string;
  fingerprint: string;
}

export class OpenCodeNormalizer {
  private readonly sessions = new Map<string, SessionState>();
  private readonly publicToNative = new Map<ConversationId, string>();
  private readonly messages = new Map<string, MessageState>();
  private readonly nativeParts = new Map<string, NativePart>();
  private readonly interactions = new Map<string, OpenInteraction>();
  private readonly ownPrompts = new Set<string>();
  private readonly stalls = new Map<string, string>();

  constructor(
    private readonly rootId: ConversationId,
    private readonly nativeRootId: string,
    private readonly cwd: string,
    private readonly emit: (event: ProviderEvent) => void,
    private readonly now: () => number,
  ) {}

  nativeIdForConversation(id: ConversationId): string {
    const nativeId = this.publicToNative.get(id);
    if (!nativeId) throw new Error('OpenCode conversation is not owned by this session');
    return nativeId;
  }

  interaction(id: string): OpenInteraction | undefined {
    return this.interactions.get(id);
  }

  /**
   * Records that Crook, not the agent, authored an OpenCode message.
   *
   * The store mints the one authoritative echo of a prompt the moment it accepts it, so OpenCode's
   * own record of that same turn must not be projected beside it — it arrives under a native part
   * id that the echo can never be matched against, and the conversation shows the turn twice. The
   * Claude adapter gets this for free because it never streams the user's turn back; OpenCode
   * streams every part it stores, so the message id Crook sent is the only thing separating its
   * own prompt from the task a parent agent hands a subagent, which does have to render.
   */
  noteOwnPrompt(messageId: string): void {
    this.ownPrompts.add(messageId);
  }

  forgetOwnPrompt(messageId: string): void {
    this.ownPrompts.delete(messageId);
  }

  confirmInteraction(id: string, outcome: InteractionOutcome): void {
    if (!this.interactions.delete(id)) return;
    this.emit({ type: 'interaction.resolved', id, outcome });
    this.emitConversations();
  }

  hydrate(input: OpenCodeHydration): void {
    const ordered = ownedSessions(input.root, input.sessions);
    const seen = new Set(ordered.map(session => session.id));
    for (const nativeId of this.sessions.keys()) {
      if (seen.has(nativeId)) continue;
      this.removeSession(nativeId);
    }

    for (const info of ordered) this.upsertSession(info);
    for (const [nativeId, state] of this.sessions) {
      const raw = input.statuses[nativeId];
      state.status = nativeStatus(raw);
    }
    this.emitConversations();
    for (const nativeId of this.sessions.keys()) {
      this.reportStall(nativeId, input.statuses[nativeId]);
    }

    // OpenCode's own transcript is the authority from here down, so the projection is cleared
    // before it is replayed. A projection that survived an earlier stint — or a gateway restart —
    // holds the store's echo of every prompt Crook sent under ids no transcript read reproduces,
    // and replaying on top of it renders each of those turns twice. Clearing the notes with it is
    // what keeps the replay whole: the echoes those ids were suppressing no longer exist.
    for (const state of this.sessions.values()) {
      this.emit({ type: 'conversation.reset', conversationId: state.publicId });
    }
    this.ownPrompts.clear();

    for (const [nativeId, transcript] of input.transcripts) {
      if (!this.sessions.has(nativeId)) continue;
      this.hydrateTranscript(transcript);
    }
    this.reconcileInteractions(input.permissions, input.questions);
    this.emitConversations();
  }

  handleEvent(value: unknown): void {
    const event = unwrapEvent(value);
    if (!event) return;
    const properties = event.properties;
    switch (event.type) {
      case 'session.created':
      case 'session.updated': {
        const info = parseSession(properties.info ?? properties.session);
        if (!info) return;
        const parent = info.parentID ? this.sessions.get(info.parentID) : undefined;
        if (info.id !== this.nativeRootId && !parent) return;
        this.upsertSession(info);
        this.emitConversations();
        return;
      }
      case 'session.status': {
        const nativeId = stringValue(properties.sessionID) ?? '';
        const session = this.sessions.get(nativeId);
        if (!session) return;
        session.status = nativeStatus(properties.status);
        this.emitConversations();
        this.reportStall(nativeId, properties.status);
        return;
      }
      case 'session.deleted': {
        const info = parseSession(properties.info);
        const nativeId = stringValue(properties.sessionID) ?? info?.id;
        if (!nativeId || !this.sessions.has(nativeId)) return;
        if (nativeId === this.nativeRootId) {
          this.emit({
            type: 'runtime.error',
            message: 'The owned OpenCode session was deleted',
            recoverable: false,
          });
          return;
        }
        this.removeSession(nativeId);
        return;
      }
      case 'session.idle': {
        const session = this.sessions.get(stringValue(properties.sessionID) ?? '');
        if (!session) return;
        session.status = 'idle';
        this.emitConversations();
        return;
      }
      case 'message.updated': {
        const message = parseMessage(properties.info ?? properties.message);
        if (!message || !this.sessions.has(message.sessionID ?? '')) return;
        this.upsertMessage(message);
        for (const part of this.nativeParts.values()) {
          if (part.messageID === message.id) this.emitPart(part);
        }
        return;
      }
      case 'message.part.updated': {
        const part = parsePart(properties.part);
        if (!part || !this.sessions.has(part.sessionID ?? '')) return;
        this.nativeParts.set(part.id, part);
        this.emitPart(part);
        return;
      }
      case 'message.part.delta': {
        const id = stringValue(properties.partID);
        const part = id ? this.nativeParts.get(id) : undefined;
        if (!part || properties.field !== 'text' || typeof properties.delta !== 'string') return;
        part.text = `${stringValue(part.text) ?? ''}${properties.delta}`;
        this.emitPart(part);
        return;
      }
      case 'permission.asked':
      case 'permission.v2.asked': {
        const permission = parsePermission(properties);
        if (permission && this.sessions.has(permission.sessionID)) this.openPermission(permission);
        return;
      }
      case 'permission.updated': {
        const permission = parsePermission(properties.info ?? properties.permission ?? properties);
        if (permission && this.sessions.has(permission.sessionID)) this.openPermission(permission);
        return;
      }
      case 'permission.replied':
      case 'permission.v2.replied': {
        const id = stringValue(properties.requestID) ?? stringValue(properties.permissionID);
        if (id) this.confirmInteraction(id, { state: 'answered_elsewhere' });
        return;
      }
      case 'question.asked':
      case 'question.v2.asked': {
        const question = parseQuestion(properties);
        if (question && this.sessions.has(question.sessionID)) this.openQuestion(question);
        return;
      }
      case 'question.replied':
      case 'question.v2.replied':
      case 'question.rejected':
      case 'question.v2.rejected': {
        const id = stringValue(properties.requestID);
        if (id) this.confirmInteraction(id, { state: 'answered_elsewhere' });
        return;
      }
      case 'session.error': {
        const nativeId = stringValue(properties.sessionID);
        if (nativeId && !this.sessions.has(nativeId)) return;
        // An aborted message is what an interrupt looks like from here, not a failure.
        if (stringValue(objectValue(properties.error)?.name) === 'MessageAbortedError') return;
        this.emit({
          type: 'runtime.error',
          message: errorMessage(properties.error) ?? 'OpenCode reported a session error',
          recoverable: true,
        });
      }
    }
  }

  private upsertSession(info: NativeSession): void {
    const previous = this.sessions.get(info.id);
    const parent = info.parentID ? this.sessions.get(info.parentID) : undefined;
    const state: SessionState = {
      info: { ...previous?.info, ...info },
      publicId:
        info.id === this.nativeRootId ? this.rootId : subagentConversationId(this.rootId, info.id),
      parentId: info.id === this.nativeRootId ? null : (parent?.publicId ?? null),
      depth: parent ? parent.depth + 1 : 0,
      status: previous?.status ?? 'unknown',
      model: previous?.model ?? null,
    };
    this.sessions.set(info.id, state);
    this.publicToNative.set(state.publicId, info.id);
  }

  private hydrateTranscript(transcript: NativeTranscriptItem[]): void {
    for (const item of transcript) {
      this.upsertMessage(item.info);
      for (const part of item.parts) {
        this.nativeParts.set(part.id, part);
        this.emitPart(part);
      }
    }
  }

  private upsertMessage(message: NativeMessage): void {
    const previous = this.messages.get(message.id);
    this.messages.set(message.id, {
      role: message.role,
      createdAt: finiteNumber(message.time?.created) ?? previous?.createdAt ?? this.now(),
      completedAt: finiteNumber(message.time?.completed),
    });
    this.noteMessageModel(message);
  }

  /** Carries an assistant turn's model onto its session, and reprojects when it changes. */
  private noteMessageModel(message: NativeMessage): void {
    const session = this.sessions.get(message.sessionID ?? '');
    const model = nativeMessageModel(message);
    if (!session || !model || session.model === model) return;
    session.model = model;
    this.emitConversations();
  }

  /**
   * Reports why a session stopped making progress instead of leaving it spinning.
   *
   * OpenCode reports a stalled provider — a rate limit, an outage — as a `retry` status that
   * carries the explanation, and it holds that status indefinitely while it backs off, with no
   * further event once the backoff exceeds the model's patience. Folding `retry` into `working`
   * and dropping the message is what left an owned conversation working forever with nothing to
   * read. The attempt may still succeed, so the reason is reported once per distinct cause and
   * the next status the session reports clears it.
   */
  private reportStall(nativeSessionId: string, value: unknown): void {
    const status = objectValue(value);
    if (stringValue(status?.type) !== 'retry') {
      this.stalls.delete(nativeSessionId);
      return;
    }
    const message = stringValue(status?.message)?.trim();
    if (!message || this.stalls.get(nativeSessionId) === message) return;
    this.stalls.set(nativeSessionId, message);
    this.emit({
      type: 'runtime.error',
      message: `OpenCode is retrying: ${message}`,
      recoverable: true,
    });
  }

  private emitPart(part: NativePart): void {
    const state = this.sessions.get(part.sessionID ?? '');
    const message = this.messages.get(part.messageID ?? '');
    if (!state || !message) return;
    if (this.ownPrompts.has(part.messageID ?? '')) return;
    const normalized = normalizePart(state.publicId, part, message, this.sessions);
    if (normalized) this.emit({ type: 'part.upserted', part: normalized });
  }

  private reconcileInteractions(
    permissions: NativePermission[],
    questions: NativeQuestion[],
  ): void {
    const seen = new Set<string>();
    for (const permission of permissions) {
      if (!this.sessions.has(permission.sessionID)) continue;
      seen.add(permission.id);
      this.openPermission(permission);
    }
    for (const question of questions) {
      if (!this.sessions.has(question.sessionID)) continue;
      seen.add(question.id);
      this.openQuestion(question);
    }
    for (const id of this.interactions.keys()) {
      if (!seen.has(id)) this.confirmInteraction(id, { state: 'answered_elsewhere' });
    }
  }

  private openPermission(native: NativePermission): void {
    const interaction = normalizePermission(this.rootId, native, this.now());
    this.openInteraction(interaction, native.sessionID);
  }

  private openQuestion(native: NativeQuestion): void {
    const state = this.sessions.get(native.sessionID);
    if (!state) return;
    const interaction: ProviderInteraction = {
      id: native.id,
      conversationId: state.publicId,
      type: 'question',
      questions: native.questions.map((raw, index) => normalizeQuestion(raw, index)),
    };
    this.openInteraction(interaction, native.sessionID);
  }

  private openInteraction(interaction: ProviderInteraction, nativeSessionId: string): void {
    const fingerprint = JSON.stringify(interaction);
    const previous = this.interactions.get(interaction.id);
    if (previous?.fingerprint === fingerprint) return;
    this.interactions.set(interaction.id, { interaction, nativeSessionId, fingerprint });
    this.emit({ type: 'interaction.opened', interaction });
    this.emitConversations();
  }

  private expireInteractions(nativeSessionId: string): void {
    for (const [id, interaction] of this.interactions) {
      if (interaction.nativeSessionId !== nativeSessionId) continue;
      this.interactions.delete(id);
      this.emit({ type: 'interaction.resolved', id, outcome: { state: 'expired' } });
    }
  }

  private removeSession(nativeSessionId: string): void {
    const state = this.sessions.get(nativeSessionId);
    if (!state) return;
    for (const child of [...this.sessions.values()]) {
      if (child.info.parentID === nativeSessionId) this.removeSession(child.info.id);
    }
    this.expireInteractions(nativeSessionId);
    state.status = 'done';
    this.emitConversations();
    this.sessions.delete(nativeSessionId);
    this.publicToNative.delete(state.publicId);
    for (const [partId, part] of this.nativeParts) {
      if (part.sessionID === nativeSessionId) this.nativeParts.delete(partId);
    }
  }

  private emitConversations(): void {
    const ordered = [...this.sessions.values()].sort((left, right) => left.depth - right.depth);
    for (const state of ordered) {
      const own = [...this.interactions.values()].filter(
        interaction => interaction.nativeSessionId === state.info.id,
      );
      const tree = state.depth === 0 ? [...this.interactions.values()] : own;
      const attention = tree.some(value => value.interaction.type === 'permission')
        ? 'permission'
        : tree.some(value => value.interaction.type === 'question')
          ? 'question'
          : null;
      const status = attention ? 'blocked' : state.status;
      this.emit({
        type: 'conversation.upserted',
        conversation: {
          id: state.publicId,
          parent_id: state.parentId,
          root_id: this.rootId,
          depth: state.depth,
          presentation: { label: 'OpenCode', icon: null },
          title: state.info.title?.trim() || (state.depth === 0 ? 'New conversation' : 'Subagent'),
          subtitle: null,
          agent: state.info.agent ?? null,
          cwd: state.info.directory ?? this.cwd,
          status,
          attention,
          model: state.model ?? nativeSessionModel(state.info),
          tokens: null,
          features: state.depth === 0 ? [] : ['prompt.text', 'subagents'],
          created_at: finiteNumber(state.info.time?.created) ?? this.now(),
        },
      });
    }
  }
}

function normalizePart(
  conversationId: ConversationId,
  part: NativePart,
  message: MessageState,
  sessions: Map<string, SessionState>,
): PartUpsert | null {
  const time = objectValue(part.time);
  const startedAt = finiteNumber(time?.start) ?? message.createdAt;
  const endedAt = finiteNumber(time?.end) ?? message.completedAt;
  const base = {
    id: part.id,
    conversation_id: conversationId,
    message_id: part.messageID ?? null,
    role: message.role,
    streaming: message.role === 'assistant' && endedAt === null,
    created_at: startedAt,
  } as const;
  if (part.type === 'text' && typeof part.text === 'string') {
    return { ...base, type: 'text', text: part.text, format: 'markdown', language: null };
  }
  if (part.type === 'reasoning' && typeof part.text === 'string') {
    return { ...base, type: 'thinking', text: part.text };
  }
  if (part.type === 'tool') {
    const state = objectValue(part.state) ?? {};
    const tool = stringValue(part.tool) ?? 'tool';
    const status = toolStatus(state.status);
    const metadata = objectValue(state.metadata);
    const childId = stringValue(metadata?.sessionId) ?? stringValue(metadata?.sessionID);
    return {
      ...base,
      streaming: status === 'pending' || status === 'running',
      type: 'tool',
      call_id: stringValue(part.callID),
      tool,
      title: stringValue(state.title) ?? humanize(tool),
      status,
      input: objectValue(state.input),
      output: stringValue(state.output),
      error: stringValue(state.error),
      spawned_conversation_id: childId ? (sessions.get(childId)?.publicId ?? null) : null,
      started_at: finiteNumber(objectValue(state.time)?.start),
      ended_at: finiteNumber(objectValue(state.time)?.end),
    };
  }
  // Step boundaries are the shape of a turn, not something that happened in it. Projected, they
  // read as bare words dropped between the messages — "step", "tool-calls", "step", "stop" — which
  // say nothing to anyone reading the conversation and push the reply they bracket off the screen.
  // The `status` part type stays for events that are worth a line, such as a compaction.
  if (part.type === 'step-start' || part.type === 'step-finish') return null;
  return {
    ...base,
    streaming: false,
    type: 'unknown',
    label: humanize(part.type),
    text: stringValue(part.description) ?? stringValue(part.name),
  };
}

function normalizePermission(
  conversationId: ConversationId,
  native: NativePermission,
  createdAt: number,
): ProviderInteraction {
  const metadata = objectValue(native.metadata) ?? {};
  const resources = Array.isArray(native.resources)
    ? native.resources.map(String)
    : Array.isArray(native.patterns)
      ? native.patterns.map(String)
      : [];
  const save = Array.isArray(native.save)
    ? native.save
    : Array.isArray(native.always)
      ? native.always
      : [];
  const source = objectValue(native.source);
  const tool = objectValue(native.tool);
  const prompt =
    stringValue(native.action)?.trim() ||
    stringValue(native.permission)?.trim() ||
    stringValue(native.title)?.trim() ||
    'Permission required';
  const command = stringValue(metadata.command);
  return {
    id: native.id,
    conversationId,
    type: 'permission',
    part: {
      id: `permission:${native.id}`,
      conversation_id: conversationId,
      message_id: stringValue(source?.messageID) ?? stringValue(tool?.messageID),
      role: 'assistant',
      streaming: false,
      created_at: createdAt,
      type: 'permission',
      permission_id: native.id,
      prompt,
      detail: command ?? (resources.length > 0 ? resources.join('\n') : null),
      detail_format: command ? 'code' : 'text',
      options: [
        { id: 'allow_once', label: 'Allow once', tone: 'affirm' },
        ...(save.length > 0
          ? ([{ id: 'allow_always', label: 'Always allow', tone: 'secondary' }] as const)
          : []),
        { id: 'deny', label: 'Deny', tone: 'reject' },
      ],
      choices: [],
      state: 'pending',
      answered_with: null,
      call_id: stringValue(source?.callID) ?? stringValue(tool?.callID),
      expires_at: null,
    },
  };
}

function normalizeQuestion(value: unknown, index: number) {
  const question = objectValue(value) ?? {};
  const options = Array.isArray(question.options) ? question.options : [];
  return {
    header: stringValue(question.header) ?? `Question ${index + 1}`,
    prompt: stringValue(question.question) ?? stringValue(question.prompt) ?? '',
    options: options.map((raw, optionIndex) => {
      const option = objectValue(raw) ?? {};
      const label = stringValue(option.label) ?? `Option ${optionIndex + 1}`;
      return { id: label, label };
    }),
    multiple: question.multiple === true,
    custom: question.custom !== false,
  };
}

export function parseSession(value: unknown): NativeSession | null {
  const data = objectValue(value);
  return data && typeof data.id === 'string' ? (data as NativeSession) : null;
}

function parseMessage(value: unknown): NativeMessage | null {
  const data = objectValue(value);
  if (!data || typeof data.id !== 'string') return null;
  if (data.role !== 'user' && data.role !== 'assistant') return null;
  return data as NativeMessage;
}

function parsePart(value: unknown): NativePart | null {
  const data = objectValue(value);
  if (!data || typeof data.id !== 'string' || typeof data.type !== 'string') {
    return null;
  }
  return data as NativePart;
}

function parsePermission(value: unknown): NativePermission | null {
  const data = objectValue(value);
  if (!data || typeof data.id !== 'string' || typeof data.sessionID !== 'string') return null;
  return data as NativePermission;
}

function parseQuestion(value: unknown): NativeQuestion | null {
  const data = objectValue(value);
  if (
    !data ||
    typeof data.id !== 'string' ||
    typeof data.sessionID !== 'string' ||
    !Array.isArray(data.questions)
  ) {
    return null;
  }
  return data as NativeQuestion;
}

export function parseTranscript(value: unknown): NativeTranscriptItem[] {
  if (!Array.isArray(value)) throw new Error('OpenCode returned an invalid transcript');
  const result: NativeTranscriptItem[] = [];
  for (const raw of value) {
    const item = objectValue(raw);
    const info = parseMessage(item?.info);
    if (!item || !info || !Array.isArray(item.parts)) continue;
    result.push({ info, parts: item.parts.map(parsePart).filter(isPresent) });
  }
  return result;
}

export function parseSessions(value: unknown): NativeSession[] {
  if (!Array.isArray(value)) throw new Error('OpenCode returned an invalid session list');
  return value.map(parseSession).filter(isPresent);
}

export function parsePermissions(value: unknown): NativePermission[] {
  if (!Array.isArray(value)) throw new Error('OpenCode returned invalid permissions');
  return value.map(parsePermission).filter(isPresent);
}

export function parseQuestions(value: unknown): NativeQuestion[] {
  if (!Array.isArray(value)) throw new Error('OpenCode returned invalid questions');
  return value.map(parseQuestion).filter(isPresent);
}

function ownedSessions(root: NativeSession, candidates: NativeSession[]): NativeSession[] {
  const result = [root];
  const seen = new Set([root.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of candidates) {
      if (seen.has(candidate.id) || !candidate.parentID || !seen.has(candidate.parentID)) continue;
      seen.add(candidate.id);
      result.push(candidate);
      changed = true;
    }
  }
  return result;
}

function unwrapEvent(value: unknown): { type: string; properties: NativeObject } | null {
  let event = objectValue(value);
  if (event && objectValue(event.payload)) event = objectValue(event.payload);
  if (!event || typeof event.type !== 'string') return null;
  const properties = objectValue(event.properties) ?? objectValue(event.data);
  return properties ? { type: event.type, properties } : null;
}

function nativeStatus(value: unknown): ChatStatus {
  const type = stringValue(objectValue(value)?.type);
  if (type === 'busy' || type === 'retry') return 'working';
  if (type === 'idle') return 'idle';
  return 'idle';
}

function nativeSessionModel(session: NativeSession): string | null {
  const model = objectValue(session.model);
  const id = stringValue(model?.id) ?? stringValue(model?.modelID);
  const provider = stringValue(model?.providerID);
  return qualifiedModel(provider, id);
}

function nativeMessageModel(message: NativeMessage): string | null {
  if (message.role !== 'assistant') return null;
  return qualifiedModel(stringValue(message.providerID), stringValue(message.modelID));
}

function qualifiedModel(provider: string | null, id: string | null): string | null {
  if (!id) return null;
  return provider ? `${provider}/${id}` : id;
}

function errorMessage(value: unknown): string | null {
  const error = objectValue(value);
  const data = objectValue(error?.data);
  return stringValue(data?.message) ?? stringValue(error?.message);
}

function toolStatus(value: unknown): 'pending' | 'running' | 'completed' | 'error' {
  return value === 'running' || value === 'completed' || value === 'error' ? value : 'pending';
}

function humanize(value: string): string {
  const text = value.replace(/[-_]+/g, ' ').trim();
  return text ? `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}` : 'Unknown';
}

function objectValue(value: unknown): NativeObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as NativeObject)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isPresent<T>(value: T | null): value is T {
  return value !== null;
}

export function permissionReply(response: PermissionResponse): 'once' | 'always' | 'reject' {
  if (response === 'allow_once') return 'once';
  if (response === 'allow_always') return 'always';
  if (response === 'deny') return 'reject';
  throw new Error('OpenCode does not support free-text permission replies');
}

export function modelReference(
  model: string | undefined,
): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const separator = model.indexOf('/');
  if (separator <= 0 || separator === model.length - 1) {
    throw new Error('OpenCode models must use provider/model format');
  }
  return { providerID: model.slice(0, separator), modelID: model.slice(separator + 1) };
}
