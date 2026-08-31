import { z } from 'zod';
import type { SessionSnapshot } from './protocol';

const uintSchema = z.number().int().nonnegative();
const uint16Schema = uintSchema.max(65_535);
const uint32Schema = uintSchema.max(4_294_967_295);
const tokenKeySchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const infoTokensSchema = z
  .record(tokenKeySchema, z.string())
  .refine(tokens => Object.keys(tokens).length <= 32, 'must contain at most 32 tokens');
const reportTokensSchema = z
  .record(tokenKeySchema, z.string().nullable())
  .refine(tokens => Object.keys(tokens).length <= 16, 'must contain at most 16 tokens');
const reportTtlSchema = z.number().int().min(1).max(86_400_000).nullable().optional();

export const agentStatusSchema = z.enum(['idle', 'working', 'blocked', 'done', 'unknown']);
export type AgentStatusZ = z.infer<typeof agentStatusSchema>;

export const agentSessionInfoSchema = z.object({
  agent: z.string(),
  kind: z.enum(['id', 'path']),
  source: z.string(),
  value: z.string(),
});

export const agentPromptParamsSchema = z.object({
  target: z.string().min(1),
  text: z.string().min(1),
  wait: z
    .object({
      timeout_ms: z.number().int().nonnegative().nullable().optional(),
      until: z.array(agentStatusSchema),
    })
    .nullish(),
});
export type AgentPromptParamsZ = z.infer<typeof agentPromptParamsSchema>;

export const agentSendKeysParamsSchema = z.object({
  target: z.string().min(1),
  keys: z.array(z.string()).min(1),
});

export const agentWaitParamsSchema = z.object({
  target: z.string().min(1),
  timeout_ms: z.number().int().nonnegative().nullable().optional(),
  until: z.array(agentStatusSchema).min(1),
});

export const paneSendKeysParamsSchema = z.object({
  pane_id: z.string().min(1),
  keys: z.array(z.string()).min(1),
});

export const paneSendTextParamsSchema = z.object({
  pane_id: z.string().min(1),
  text: z.string().min(1),
});

export const paneSendInputParamsSchema = z
  .object({
    pane_id: z.string().min(1),
    text: z.string().optional(),
    keys: z.array(z.string()).optional(),
  })
  .refine(p => (p.text?.length ?? 0) > 0 || (p.keys?.length ?? 0) > 0, {
    message: 'text or keys must be provided',
  });

export const workspaceCreateParamsSchema = z.object({
  label: z.string().min(1).nullish(),
  cwd: z.string().min(1).nullish(),
  env: z.record(z.string()).optional(),
  focus: z.boolean().optional(),
});

export const workspaceReportMetadataParamsSchema = z.object({
  workspace_id: z.string().min(1),
  source: z.string().min(1),
  tokens: reportTokensSchema,
  seq: uintSchema.nullable().optional(),
  ttl_ms: reportTtlSchema,
});

export const paneSplitParamsSchema = z.object({
  direction: z.enum(['right', 'down']),
  target_pane_id: z.string().min(1).nullish(),
  workspace_id: z.string().min(1).nullish(),
  cwd: z.string().min(1).nullish(),
  env: z.record(z.string()).optional(),
  focus: z.boolean().optional(),
  ratio: z.number().optional(),
});

export const paneZoomParamsSchema = z.object({
  pane_id: z.string().min(1).nullish(),
  mode: z.enum(['toggle', 'on', 'off']).optional(),
});

export const paneReadParamsSchema = z.object({
  pane_id: z.string().min(1),
  source: z.enum(['visible', 'recent', 'recent_unwrapped', 'detection']),
  format: z.enum(['text', 'ansi']).optional(),
  lines: z.number().int().nonnegative().nullish(),
  strip_ansi: z.boolean().optional(),
});

export const paneProcessInfoParamsSchema = z.object({
  pane_id: z.string().nullable().optional(),
});

export const workspaceFocusParamsSchema = z.object({
  workspace_id: z.string().min(1),
});

export const tabFocusParamsSchema = z.object({
  tab_id: z.string().min(1),
});

export const tabCreateParamsSchema = z.object({
  workspace_id: z.string().min(1).nullish(),
  label: z.string().min(1).nullish(),
  cwd: z.string().min(1).nullish(),
  env: z.record(z.string()).optional(),
  focus: z.boolean().optional(),
});

export const paneFocusParamsSchema = z.object({
  pane_id: z.string().min(1),
});

export const paneReportAgentSessionParamsSchema = z.object({
  pane_id: z.string().min(1),
  source: z.string().min(1),
  agent: z.string().min(1),
  agent_session_id: z.string().nullable().optional(),
  agent_session_path: z.string().nullable().optional(),
  seq: uintSchema.nullable().optional(),
  session_start_source: z.string().nullable().optional(),
});

export const paneReportAgentParamsSchema = z.object({
  pane_id: z.string(),
  source: z.string(),
  agent: z.string(),
  state: z.enum(['idle', 'working', 'blocked', 'unknown']),
  agent_session_id: z.string().nullable().optional(),
  agent_session_path: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  seq: uintSchema.nullable().optional(),
});

export const paneReleaseAgentParamsSchema = z.object({
  pane_id: z.string(),
  source: z.string(),
  agent: z.string(),
  seq: uintSchema.nullable().optional(),
});

export const paneReportMetadataParamsSchema = z.object({
  pane_id: z.string().min(1),
  source: z.string().min(1),
  agent: z.string().nullable().optional(),
  applies_to_source: z.string().nullable().optional(),
  clear_display_agent: z.boolean().optional(),
  clear_state_labels: z.boolean().optional(),
  clear_title: z.boolean().optional(),
  display_agent: z.string().nullable().optional(),
  seq: uintSchema.nullable().optional(),
  state_labels: z.record(z.string()).optional(),
  title: z.string().nullable().optional(),
  tokens: reportTokensSchema.optional(),
  ttl_ms: reportTtlSchema,
});

export const subscriptionSchema = z.object({
  type: z.string(),
  pane_id: z.string().optional(),
  source: z.enum(['visible', 'recent', 'recent_unwrapped', 'detection']).optional(),
  match: z
    .object({
      regex: z.string(),
      case_sensitive: z.boolean().optional(),
    })
    .optional(),
  lines: z.number().int().nonnegative().nullish(),
  strip_ansi: z.boolean().optional(),
});

export const eventsSubscribeParamsSchema = z.object({
  subscriptions: z.array(subscriptionSchema).min(1),
});

export const agentInfoSchema = z.object({
  agent_status: agentStatusSchema,
  focused: z.boolean(),
  pane_id: z.string(),
  revision: uintSchema,
  tab_id: z.string(),
  terminal_id: z.string(),
  workspace_id: z.string(),
  agent: z.string().nullable().default(null),
  agent_session: agentSessionInfoSchema.nullable().default(null),
  cwd: z.string().nullable().default(null),
  display_agent: z.string().nullable().default(null),
  foreground_cwd: z.string().nullable().default(null),
  interactive_ready: z.boolean().default(false),
  launch_pending: z.boolean().default(false),
  name: z.string().nullable().default(null),
  screen_detection_skipped: z.boolean().optional(),
  state_change_seq: uintSchema.default(0),
  state_labels: z.record(z.string()).default({}),
  terminal_title: z.string().nullable().default(null),
  terminal_title_stripped: z.string().nullable().default(null),
  title: z.string().nullable().optional(),
  tokens: infoTokensSchema.optional(),
});
export type AgentInfoZ = z.infer<typeof agentInfoSchema>;

export const workspaceWorktreeInfoSchema = z.object({
  checkout_path: z.string(),
  is_linked_worktree: z.boolean(),
  repo_key: z.string(),
  repo_name: z.string(),
  repo_root: z.string(),
});

export const workspaceInfoSchema = z.object({
  active_tab_id: z.string(),
  agent_status: agentStatusSchema,
  focused: z.boolean(),
  label: z.string(),
  number: uintSchema,
  pane_count: uintSchema,
  tab_count: uintSchema,
  workspace_id: z.string(),
  tokens: infoTokensSchema.optional(),
  worktree: workspaceWorktreeInfoSchema.nullable().optional(),
});

export const tabInfoSchema = z.object({
  agent_status: agentStatusSchema,
  focused: z.boolean(),
  label: z.string(),
  number: uintSchema,
  pane_count: uintSchema,
  tab_id: z.string(),
  workspace_id: z.string(),
});

export const paneScrollInfoSchema = z.object({
  max_offset_from_bottom: uintSchema,
  offset_from_bottom: uintSchema,
  viewport_rows: uintSchema,
});

export const paneInfoSchema = z.object({
  agent_status: agentStatusSchema,
  focused: z.boolean(),
  pane_id: z.string(),
  revision: uintSchema,
  tab_id: z.string(),
  terminal_id: z.string(),
  workspace_id: z.string(),
  agent: z.string().nullable().default(null),
  agent_session: agentSessionInfoSchema.nullable().default(null),
  cwd: z.string().nullable().default(null),
  display_agent: z.string().nullable().optional(),
  foreground_cwd: z.string().nullable().default(null),
  label: z.string().nullable().optional(),
  scroll: paneScrollInfoSchema.nullable().default(null),
  state_labels: z.record(z.string()).optional(),
  terminal_title: z.string().nullable().default(null),
  terminal_title_stripped: z.string().nullable().default(null),
  title: z.string().nullable().optional(),
  tokens: infoTokensSchema.optional(),
});

export const paneProcessInfoProcessSchema = z.object({
  pid: uint32Schema,
  name: z.string(),
  argv: z.array(z.string()).nullable().optional(),
  argv0: z.string().nullable().optional(),
  cmdline: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
});

export const paneProcessInfoSchema = z.object({
  pane_id: z.string(),
  foreground_process_group_id: uint32Schema.nullable().optional(),
  foreground_processes: z.array(paneProcessInfoProcessSchema).optional(),
  shell_pid: uint32Schema.nullable().optional(),
  tty: z.string().nullable().optional(),
});

export const paneProcessInfoResultSchema = z.object({
  type: z.literal('pane_process_info'),
  process_info: paneProcessInfoSchema,
});

export const paneLayoutRectSchema = z.object({
  height: uint16Schema,
  width: uint16Schema,
  x: uint16Schema,
  y: uint16Schema,
});

export const paneLayoutPaneSchema = z.object({
  focused: z.boolean(),
  pane_id: z.string(),
  rect: paneLayoutRectSchema,
});

export const paneLayoutSplitSchema = z.object({
  direction: z.enum(['right', 'down']),
  id: z.string(),
  ratio: z.number(),
  rect: paneLayoutRectSchema,
});

export const paneLayoutSnapshotSchema = z.object({
  area: paneLayoutRectSchema,
  focused_pane_id: z.string(),
  panes: z.array(paneLayoutPaneSchema),
  splits: z.array(paneLayoutSplitSchema),
  tab_id: z.string(),
  workspace_id: z.string(),
  zoomed: z.boolean(),
});

export const sessionSnapshotSchema = z.object({
  version: z.string(),
  protocol: uintSchema,
  workspaces: z.array(workspaceInfoSchema),
  tabs: z.array(tabInfoSchema),
  panes: z.array(paneInfoSchema),
  layouts: z.array(paneLayoutSnapshotSchema),
  agents: z.array(agentInfoSchema),
  focused_workspace_id: z.string().nullable().default(null),
  focused_tab_id: z.string().nullable().default(null),
  focused_pane_id: z.string().nullable().default(null),
});
export type SessionSnapshotZ = z.infer<typeof sessionSnapshotSchema>;

export function parseSnapshot(raw: unknown): SessionSnapshot {
  return sessionSnapshotSchema.parse(raw);
}
