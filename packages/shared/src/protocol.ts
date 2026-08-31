export const HERDR_PROTOCOL_VERSION = 19;

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

/*
 * There is deliberately no `isTransferableAgentStatus` here any more.
 *
 * Whether control can move used to depend on what the agent was doing, and the set of "restful"
 * statuses had to be agreed by three places at once — the button, the readiness check, and the
 * process fence — each reading Herdr at a different instant. Every disagreement between them
 * showed up as the same symptom: a transfer that was plainly possible, refused, or a button that
 * was not there to press. Taking control now stops a working agent as part of the handoff, so the
 * only questions left are about identity, which the fence answers.
 */

export type PaneAgentState = 'idle' | 'working' | 'blocked' | 'unknown';

export type SplitDirection = 'right' | 'down';

export type ReadSource = 'visible' | 'recent' | 'recent_unwrapped' | 'detection';

export type ReadFormat = 'text' | 'ansi';

export type PaneZoomMode = 'toggle' | 'on' | 'off';

export type SubscriptionType =
  | 'workspace.created'
  | 'workspace.updated'
  | 'workspace.metadata_updated'
  | 'workspace.renamed'
  | 'workspace.moved'
  | 'workspace.closed'
  | 'workspace.focused'
  | 'worktree.created'
  | 'worktree.opened'
  | 'worktree.removed'
  | 'tab.created'
  | 'tab.closed'
  | 'tab.focused'
  | 'tab.renamed'
  | 'tab.moved'
  | 'pane.created'
  | 'pane.closed'
  | 'pane.updated'
  | 'pane.focused'
  | 'pane.moved'
  | 'pane.exited'
  | 'pane.agent_detected'
  | 'pane.output_matched'
  | 'pane.agent_status_changed'
  | 'pane.scroll_changed'
  | 'layout.updated';

export type EventKind =
  | 'workspace_created'
  | 'workspace_updated'
  | 'workspace_metadata_updated'
  | 'workspace_closed'
  | 'workspace_renamed'
  | 'workspace_moved'
  | 'workspace_focused'
  | 'worktree_created'
  | 'worktree_opened'
  | 'worktree_removed'
  | 'tab_created'
  | 'tab_closed'
  | 'tab_renamed'
  | 'tab_moved'
  | 'tab_focused'
  | 'pane_created'
  | 'pane_closed'
  | 'pane_updated'
  | 'pane_focused'
  | 'pane_moved'
  | 'pane_output_changed'
  | 'pane_exited'
  | 'pane_agent_detected'
  | 'pane_agent_status_changed'
  | 'layout_updated';

export type SubscriptionEventKind =
  | 'pane.output_matched'
  | 'pane.agent_status_changed'
  | 'pane.scroll_changed';

export type EmptyParams = Record<string, never>;

export interface AgentSessionInfo {
  agent: string;
  kind: 'id' | 'path';
  source: string;
  value: string;
}

export interface AgentInfo {
  agent: string | null;
  agent_session: AgentSessionInfo | null;
  agent_status: AgentStatus;
  cwd: string | null;
  display_agent: string | null;
  focused: boolean;
  foreground_cwd: string | null;
  interactive_ready: boolean;
  launch_pending: boolean;
  name: string | null;
  pane_id: string;
  revision: number;
  state_change_seq: number;
  state_labels: Record<string, string>;
  tab_id: string;
  terminal_id: string;
  terminal_title: string | null;
  terminal_title_stripped: string | null;
  workspace_id: string;
  screen_detection_skipped?: boolean | undefined;
  title?: string | null | undefined;
  tokens?: Record<string, string> | undefined;
}

export interface WorkspaceWorktreeInfo {
  checkout_path: string;
  is_linked_worktree: boolean;
  repo_key: string;
  repo_name: string;
  repo_root: string;
}

export interface WorkspaceInfo {
  active_tab_id: string;
  agent_status: AgentStatus;
  focused: boolean;
  label: string;
  number: number;
  pane_count: number;
  tab_count: number;
  workspace_id: string;
  tokens?: Record<string, string> | undefined;
  worktree?: WorkspaceWorktreeInfo | null | undefined;
}

export interface TabInfo {
  agent_status: AgentStatus;
  focused: boolean;
  label: string;
  number: number;
  pane_count: number;
  tab_id: string;
  workspace_id: string;
}

export interface PaneScrollInfo {
  max_offset_from_bottom: number;
  offset_from_bottom: number;
  viewport_rows: number;
}

export interface PaneInfo {
  agent: string | null;
  agent_session: AgentSessionInfo | null;
  agent_status: AgentStatus;
  cwd: string | null;
  focused: boolean;
  foreground_cwd: string | null;
  pane_id: string;
  revision: number;
  scroll: PaneScrollInfo | null;
  tab_id: string;
  terminal_id: string;
  terminal_title: string | null;
  terminal_title_stripped: string | null;
  workspace_id: string;
  display_agent?: string | null | undefined;
  label?: string | null | undefined;
  state_labels?: Record<string, string> | undefined;
  title?: string | null | undefined;
  tokens?: Record<string, string> | undefined;
}

export interface PaneLayoutRect {
  height: number;
  width: number;
  x: number;
  y: number;
}

export interface PaneLayoutPane {
  focused: boolean;
  pane_id: string;
  rect: PaneLayoutRect;
}

export interface PaneLayoutSplit {
  direction: SplitDirection;
  id: string;
  ratio: number;
  rect: PaneLayoutRect;
}

export interface PaneLayoutSnapshot {
  area: PaneLayoutRect;
  focused_pane_id: string;
  panes: PaneLayoutPane[];
  splits: PaneLayoutSplit[];
  tab_id: string;
  workspace_id: string;
  zoomed: boolean;
}

export interface SessionSnapshot {
  version: string;
  protocol: number;
  workspaces: WorkspaceInfo[];
  tabs: TabInfo[];
  panes: PaneInfo[];
  layouts: PaneLayoutSnapshot[];
  agents: AgentInfo[];
  focused_workspace_id: string | null;
  focused_tab_id: string | null;
  focused_pane_id: string | null;
}

export interface PaneReadResult {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  source: ReadSource;
  format: ReadFormat;
  text: string;
  revision: number;
  truncated: boolean;
}

export interface PaneProcessInfoProcess {
  pid: number;
  name: string;
  argv?: string[] | null | undefined;
  argv0?: string | null | undefined;
  cmdline?: string | null | undefined;
  cwd?: string | null | undefined;
}

export interface PaneProcessInfo {
  pane_id: string;
  foreground_process_group_id?: number | null | undefined;
  foreground_processes?: PaneProcessInfoProcess[] | undefined;
  shell_pid?: number | null | undefined;
  tty?: string | null | undefined;
}

export interface ServerCapabilities {
  live_handoff: boolean;
  detached_server_daemon: boolean;
}

export interface PingResult {
  type: 'pong';
  version: string;
  protocol: number;
  capabilities: ServerCapabilities | null;
}

export interface SessionSnapshotResult {
  type: 'session_snapshot';
  snapshot: SessionSnapshot;
}

export interface WorkspaceInfoResult {
  type: 'workspace_info';
  workspace: WorkspaceInfo;
}

export interface WorkspaceCreatedResult {
  type: 'workspace_created';
  workspace: WorkspaceInfo;
  tab: TabInfo;
  root_pane: PaneInfo;
}

export interface AgentInfoResult {
  type: 'agent_info';
  agent: AgentInfo;
}

export interface AgentPromptedResult {
  type: 'agent_prompted';
  agent: AgentInfo;
}

export interface AgentStartedResult {
  type: 'agent_started';
  agent: AgentInfo;
  argv: string[];
}

export interface PaneInfoResult {
  type: 'pane_info';
  pane: PaneInfo;
}

export interface PaneReadResultResponse {
  type: 'pane_read';
  read: PaneReadResult;
}

export interface PaneProcessInfoResult {
  type: 'pane_process_info';
  process_info: PaneProcessInfo;
}

export interface SubscriptionStartedResult {
  type: 'subscription_started';
}

export interface WaitMatchedResult {
  type: 'wait_matched';
  event: HerdrEventEnvelope;
}

export interface OkResult {
  type: 'ok';
}

export interface RequestParamsMap {
  ping: EmptyParams;
  'server.stop': EmptyParams;
  'session.snapshot': EmptyParams;
  'notification.show': NotificationShowParams;
  'workspace.create': WorkspaceCreateParams;
  'workspace.focus': WorkspaceTarget;
  'workspace.get': WorkspaceTarget;
  'workspace.list': EmptyParams;
  'workspace.rename': WorkspaceRenameParams;
  'workspace.report_metadata': WorkspaceReportMetadataParams;
  'workspace.close': WorkspaceTarget;
  'tab.create': TabCreateParams;
  'tab.list': TabListParams;
  'tab.focus': TabTarget;
  'tab.rename': TabRenameParams;
  'tab.close': TabTarget;
  'agent.list': EmptyParams;
  'agent.get': AgentTarget;
  'agent.focus': AgentTarget;
  'agent.rename': AgentRenameParams;
  'agent.read': AgentReadParams;
  'agent.send_keys': AgentSendKeysParams;
  'agent.prompt': AgentPromptParams;
  'agent.wait': AgentWaitParams;
  'agent.start': AgentStartParams;
  'pane.split': PaneSplitParams;
  'pane.zoom': PaneZoomParams;
  'pane.focus': PaneTarget;
  'pane.get': PaneTarget;
  'pane.list': PaneListParams;
  'pane.current': PaneCurrentParams;
  'pane.rename': PaneRenameParams;
  'pane.send_text': PaneSendTextParams;
  'pane.send_keys': PaneSendKeysParams;
  'pane.send_input': PaneSendInputParams;
  'pane.read': PaneReadParams;
  'pane.process_info': PaneProcessInfoParams;
  'pane.report_agent': PaneReportAgentParams;
  'pane.report_agent_session': PaneReportAgentSessionParams;
  'pane.report_metadata': PaneReportMetadataParams;
  'pane.release_agent': PaneReleaseAgentParams;
  'pane.close': PaneTarget;
  'events.subscribe': EventsSubscribeParams;
  'events.wait': EventsWaitParams;
}

export type HerdrMethod = keyof RequestParamsMap;

export type AnyResult = { type: string } & Record<string, unknown>;

export interface KnownResults {
  ping: PingResult;
  'session.snapshot': SessionSnapshotResult;
  'workspace.create': WorkspaceCreatedResult;
  'workspace.get': WorkspaceInfoResult;
  'workspace.focus': OkResult;
  'workspace.list': { type: 'workspace_list'; workspaces: WorkspaceInfo[] };
  'workspace.report_metadata': OkResult;
  'agent.get': AgentInfoResult;
  'agent.list': { type: 'agent_list'; agents: AgentInfo[] };
  'agent.prompt': AgentPromptedResult;
  'agent.start': AgentStartedResult;
  'agent.wait': WaitMatchedResult;
  'agent.send_keys': OkResult;
  'agent.focus': OkResult;
  'pane.get': PaneInfoResult;
  'pane.focus': OkResult;
  'pane.read': PaneReadResultResponse;
  'pane.process_info': PaneProcessInfoResult;
  'pane.report_agent': OkResult;
  'pane.report_agent_session': OkResult;
  'pane.report_metadata': OkResult;
  'pane.release_agent': OkResult;
  'pane.send_keys': OkResult;
  'pane.send_text': OkResult;
  'pane.send_input': OkResult;
  'pane.split': PaneInfoResult;
  'pane.zoom': PaneInfoResult;
  'pane.close': OkResult;
  'tab.create': { type: 'tab_created'; tab: TabInfo; root_pane: PaneInfo };
  'tab.focus': OkResult;
  'events.subscribe': SubscriptionStartedResult;
  'events.wait': WaitMatchedResult;
}

export type ResultFor<TMethod extends HerdrMethod> = TMethod extends keyof KnownResults
  ? KnownResults[TMethod]
  : AnyResult;

export interface HerdrRequest<TMethod extends HerdrMethod = HerdrMethod> {
  id: string;
  method: TMethod;
  params: RequestParamsMap[TMethod];
}

export interface HerdrSuccessResponse {
  id: string;
  result: unknown;
}

export interface HerdrErrorBody {
  code: string;
  message: string;
}

export interface HerdrErrorResponse {
  id: string;
  error: HerdrErrorBody;
}

export type HerdrResponse = HerdrSuccessResponse | HerdrErrorResponse;

export interface HerdrEventEnvelope<TData = unknown> {
  event: EventKind | SubscriptionEventKind;
  data: TData;
}

export interface PaneAgentStatusChangedEvent {
  pane_id: string;
  workspace_id: string;
  agent: string | null;
  display_agent: string | null;
  agent_status: AgentStatus;
  title: string | null;
  state_labels: Record<string, string>;
}

export interface PaneScrollChangedEvent {
  pane_id: string;
}

// Params
export interface AgentPromptWaitOptions {
  timeout_ms?: number | null | undefined;
  until: AgentStatus[];
}

export interface AgentPromptParams {
  target: string;
  text: string;
  wait?: AgentPromptWaitOptions | null | undefined;
}

export interface AgentWaitParams {
  target: string;
  timeout_ms?: number | null | undefined;
  until: AgentStatus[];
}

export interface AgentSendKeysParams {
  target: string;
  keys: string[];
}

export interface AgentReadParams {
  target: string;
  source: ReadSource;
  format?: ReadFormat;
  lines?: number | null;
  strip_ansi?: boolean;
}

export interface AgentRenameParams {
  target: string;
  name: string | null;
}

export interface AgentStartParams {
  name: string;
  kind: string;
  pane_id: string;
  args?: string[];
  timeout_ms?: number | null;
}

export interface PaneTarget {
  pane_id: string;
}

export interface AgentTarget {
  target: string;
}

export interface WorkspaceTarget {
  workspace_id: string;
}

export interface TabTarget {
  tab_id: string;
}

export interface PaneSendKeysParams {
  pane_id: string;
  keys: string[];
}

export interface PaneSendTextParams {
  pane_id: string;
  text: string;
}

export interface PaneSendInputParams {
  pane_id: string;
  text?: string | undefined;
  keys?: string[] | undefined;
}

export interface PaneReadParams {
  pane_id: string;
  source: ReadSource;
  format?: ReadFormat | undefined;
  lines?: number | null | undefined;
  strip_ansi?: boolean | undefined;
}

export interface PaneProcessInfoParams {
  pane_id?: string | null | undefined;
}

export interface PaneSplitParams {
  direction: SplitDirection;
  target_pane_id?: string | null | undefined;
  workspace_id?: string | null | undefined;
  cwd?: string | null | undefined;
  env?: Record<string, string> | undefined;
  focus?: boolean | undefined;
  ratio?: number | null | undefined;
}

export interface PaneZoomParams {
  pane_id?: string | null | undefined;
  mode?: PaneZoomMode | undefined;
}

export interface PaneRenameParams {
  target: string;
  name: string | null;
}

export interface PaneListParams {
  workspace_id?: string | null;
}

export interface PaneCurrentParams {
  caller_pane_id?: string | null;
}

export interface WorkspaceCreateParams {
  label?: string | null | undefined;
  cwd?: string | null | undefined;
  env?: Record<string, string> | undefined;
  focus?: boolean | undefined;
}

export interface WorkspaceRenameParams {
  workspace_id: string;
  label: string;
}

export interface WorkspaceReportMetadataParams {
  workspace_id: string;
  source: string;
  tokens: Record<string, string | null>;
  seq?: number | null | undefined;
  ttl_ms?: number | null | undefined;
}

export interface TabCreateParams {
  workspace_id?: string | null | undefined;
  label?: string | null | undefined;
  cwd?: string | null | undefined;
  env?: Record<string, string> | undefined;
  focus?: boolean | undefined;
}

export interface TabListParams {
  workspace_id?: string | null;
}

export interface TabRenameParams {
  tab_id: string;
  label: string;
}

export interface PaneReportAgentSessionParams {
  pane_id: string;
  source: string;
  agent: string;
  agent_session_id?: string | null | undefined;
  agent_session_path?: string | null | undefined;
  seq?: number | null | undefined;
  session_start_source?: string | null | undefined;
}

export interface PaneReportAgentParams {
  pane_id: string;
  source: string;
  agent: string;
  state: PaneAgentState;
  agent_session_id?: string | null | undefined;
  agent_session_path?: string | null | undefined;
  message?: string | null | undefined;
  seq?: number | null | undefined;
}

export interface PaneReleaseAgentParams {
  pane_id: string;
  source: string;
  agent: string;
  seq?: number | null | undefined;
}

export interface PaneReportMetadataParams {
  pane_id: string;
  source: string;
  agent?: string | null | undefined;
  applies_to_source?: string | null | undefined;
  clear_display_agent?: boolean | undefined;
  clear_state_labels?: boolean | undefined;
  clear_title?: boolean | undefined;
  display_agent?: string | null | undefined;
  seq?: number | null | undefined;
  state_labels?: Record<string, string> | undefined;
  title?: string | null | undefined;
  tokens?: Record<string, string | null> | undefined;
  ttl_ms?: number | null | undefined;
}

export interface OutputMatch {
  case_sensitive?: boolean;
  regex: string;
}

export interface Subscription {
  type: SubscriptionType;
  pane_id?: string;
  source?: ReadSource;
  match?: OutputMatch;
  lines?: number | null;
  strip_ansi?: boolean;
}

export interface EventsSubscribeParams {
  subscriptions: Subscription[];
}

export interface EventsWaitParams {
  match_event: OutputMatch;
  timeout_ms?: number | null;
}

export interface NotificationShowParams {
  title: string;
  body?: string | null;
  position?: string | null;
  sound?: 'default' | 'none';
}
