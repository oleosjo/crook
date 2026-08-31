import type { Conversation, ConversationId } from '@crook/shared';
import { useEffect, useMemo, useState } from 'react';
import { AppHeader, ConnectionBar } from './components/AppHeader';
import { ChatScreen } from './components/ChatScreen';
import { ConversationList } from './components/ConversationList';
import { CrookMark } from './components/icons';
import { PairScreen } from './components/PairScreen';
import { Btn, Chip, LABEL } from './components/rig';
import { SettingsSheet } from './components/SettingsSheet';
import { SpawnSheet } from './components/SpawnSheet';
import { TerminalSheet } from './components/TerminalSheet';
import { conversationIdFromPath, conversationPath } from './lib/conversation-route';
import { isConversationGoneError } from './lib/conversation-transport';
import { conversationTree } from './lib/conversations';
import { loadDiagnosticsEnabled, saveDiagnosticsEnabled } from './lib/dev-mode';
import { herdSummary, waiting } from './lib/herd-summary';
import { loadHideNonAgents, saveHideNonAgents } from './lib/preferences';
import { useConversations } from './lib/useConversations';
import { useKeyboardInset } from './lib/useKeyboardInset';
import { useReportedConnection } from './lib/useReportedConnection';

export default function App() {
  const chat = useConversations();
  // Measured for the whole app, not per screen: any of them can raise a keyboard, and the value is
  // one number about the window.
  useKeyboardInset();
  /*
   * What the chrome is allowed to say about the connection, which is not the same as what the
   * connection is doing. Everything that acts on the gateway — the launch button, closing a
   * conversation from the list — still reads `chat.connection` directly, because holding a drop
   * back from the reader must never mean offering them a control that cannot work.
   */
  const reportedConnection = useReportedConnection(chat.connection);
  const [showSettings, setShowSettings] = useState(false);
  const [showSpawn, setShowSpawn] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(loadDiagnosticsEnabled);
  const [hideNonAgents, setHideNonAgents] = useState(loadHideNonAgents);
  const [spawnBusy, setSpawnBusy] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [routeConversationId, setRouteConversationId] = useState<string | null>(() =>
    conversationIdFromPath(window.location.pathname),
  );
  const [hydratedRouteId, setHydratedRouteId] = useState<string | null>(null);
  const [routeMessage, setRouteMessage] = useState<string | null>(null);
  const [onlyWaiting, setOnlyWaiting] = useState(false);

  const roots = chat.conversations.root_ids.flatMap(id => {
    const record = chat.conversations.records[id];
    return record ? [record.conversation] : [];
  });
  const visibleRoots = hideNonAgents
    ? roots.filter(conversation => conversation.agent !== null)
    : roots;
  const waitingCount = visibleRoots.filter(waiting).length;
  const listed = onlyWaiting ? visibleRoots.filter(waiting) : visibleRoots;
  /*
   * Subagents the client already knows about, so they can sit indented under the
   * agent that spawned them. Whatever it does not know about simply is not
   * drawn — the board never invents a branch to look complete.
   */
  const subagents = useMemo(() => {
    const byParent: Record<ConversationId, Conversation[]> = {};
    for (const record of Object.values(chat.conversations.records)) {
      const { parent_id: parentId } = record.conversation;
      if (parentId === null) continue;
      byParent[parentId] = [...(byParent[parentId] ?? []), record.conversation];
    }
    return byParent;
  }, [chat.conversations.records]);
  const defaultCwd = roots.find(conversation => conversation.cwd)?.cwd ?? '';
  /* Every directory the herd is already working in, newest first, so launching into
     one of them is a tap rather than an absolute path typed on a phone keyboard. */
  const recentCwds = [
    ...new Set(
      [...roots]
        .sort((left, right) => right.updated_at - left.updated_at)
        .flatMap(conversation => (conversation.cwd ? [conversation.cwd] : [])),
    ),
  ].slice(0, 4);
  const openTree = useMemo(
    () => (chat.open_root_id ? conversationTree(chat.conversations, chat.open_root_id) : null),
    [chat.conversations, chat.open_root_id],
  );
  const notConfigured = !chat.config.token && !chat.config.baseUrl.includes('localhost');
  /*
   * The board is only replaced by a status screen once there is genuinely nothing else to show:
   * the cache has been read and came back empty, and the connection has been down long enough to
   * be worth mentioning. Neither was checked before, so a phone reopening the app — which has a
   * list on disk and a socket a few hundred milliseconds from opening — was met with a full screen
   * of "Connecting to the gateway…" while its own data sat there waiting to be drawn.
   */
  const showEmptyState =
    roots.length === 0 &&
    chat.cache_loaded &&
    reportedConnection !== null &&
    reportedConnection !== 'connected';

  useEffect(() => {
    const onPopState = () => {
      setRouteMessage(null);
      setHydratedRouteId(null);
      setRouteConversationId(conversationIdFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (notConfigured) return;
    if (!routeConversationId) {
      setHydratedRouteId(null);
      chat.client.dismiss();
      return;
    }
    let active = true;
    setHydratedRouteId(null);
    setRouteMessage(null);
    void chat.client
      .open(routeConversationId)
      .then(() => {
        if (active) setHydratedRouteId(routeConversationId);
      })
      .catch(error => {
        if (!active || !isConversationGoneError(error)) return;
        window.history.replaceState(null, '', '/');
        setRouteConversationId(null);
        setRouteMessage('That conversation is no longer available.');
      });
    return () => {
      active = false;
    };
  }, [chat.client, notConfigured, routeConversationId]);

  useEffect(() => {
    if (!routeConversationId || hydratedRouteId !== routeConversationId) return;
    if (chat.open_conversation_id === routeConversationId) return;
    if (chat.open_conversation_id) {
      window.history.replaceState(null, '', conversationPath(chat.open_conversation_id));
      setHydratedRouteId(chat.open_conversation_id);
      setRouteConversationId(chat.open_conversation_id);
      return;
    }
    window.history.replaceState(null, '', '/');
    setHydratedRouteId(null);
    setRouteConversationId(null);
    setRouteMessage('That conversation is no longer available.');
  }, [chat.open_conversation_id, hydratedRouteId, routeConversationId]);

  const openConversation = (conversationId: string) => {
    window.history.pushState(null, '', conversationPath(conversationId));
    setRouteMessage(null);
    setHydratedRouteId(null);
    setRouteConversationId(conversationId);
  };

  const dismissConversation = () => {
    window.history.pushState(null, '', '/');
    setRouteMessage(null);
    setHydratedRouteId(null);
    setRouteConversationId(null);
    chat.client.dismiss();
  };

  const closeConversation = async (conversationId: string) => {
    setRouteMessage(null);
    try {
      await chat.client.close(conversationId);
    } catch (caught) {
      setRouteMessage(caught instanceof Error ? caught.message : 'close failed');
    }
  };

  const toggleDiagnostics = (enabled: boolean) => {
    saveDiagnosticsEnabled(enabled);
    setShowDiagnostics(enabled);
  };

  const toggleHideNonAgents = (enabled: boolean) => {
    saveHideNonAgents(enabled);
    setHideNonAgents(enabled);
  };

  const launch = async (profileId: string, cwd: string, model?: string) => {
    setSpawnBusy(true);
    setSpawnError(null);
    try {
      const conversation = await chat.client.launch({
        profile_id: profileId,
        cwd,
        ...(model ? { model } : {}),
      });
      setShowSpawn(false);
      openConversation(conversation.id);
    } catch (caught) {
      setSpawnError(caught instanceof Error ? caught.message : 'launch failed');
    } finally {
      setSpawnBusy(false);
    }
  };

  if (notConfigured) {
    return (
      <>
        <PairScreen onPaired={chat.setConfig} onManual={() => setShowSettings(true)} />
        <SettingsSheet
          open={showSettings}
          onClose={() => setShowSettings(false)}
          config={chat.config}
          onSave={chat.setConfig}
          diagnostics={showDiagnostics}
          onDiagnosticsChange={toggleDiagnostics}
          hideNonAgents={hideNonAgents}
          onHideNonAgentsChange={toggleHideNonAgents}
        />
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg text-text">
      <AppHeader
        connection={reportedConnection}
        onSettings={() => setShowSettings(true)}
        onTerminal={() => setShowTerminal(true)}
      />
      <ConnectionBar
        connection={reportedConnection}
        error={chat.error}
        onRetry={() => chat.client.reconnect()}
      />

      {showEmptyState ? (
        <EmptyState connection={chat.connection} error={chat.error} />
      ) : (
        <>
          {/* The herd in one sentence, before the list — see `herdSummary`. */}
          <div className="shrink-0 border-b border-line px-4 pb-3 pt-3.5">
            <p className="text-pretty text-[16.5px] leading-[1.35] text-text">
              {herdSummary(visibleRoots)}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-[7px] border-b border-line px-3.5 py-2.5">
            {/*
              Amber on WAITING only, and only while it is the filter in force.
              "Show me everything" is the resting state of the board, and filling
              it amber spent the one colour that means an agent needs you on the
              view you are already looking at.
            */}
            <Chip tone={onlyWaiting ? 'on' : 'plain'} onClick={() => setOnlyWaiting(true)}>
              WAITING {waitingCount}
            </Chip>
            <Chip tone={onlyWaiting ? 'plain' : 'sel'} onClick={() => setOnlyWaiting(false)}>
              ALL {visibleRoots.length}
            </Chip>
            <span className="flex-1" />
            {!chat.list_authoritative ? <span className={LABEL}>SYNCING</span> : null}
          </div>

          <main className="no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain pl-[var(--safe-left)] pr-[var(--safe-right)]">
            <Notices
              spawnBusy={spawnBusy}
              spawnError={spawnError && !showSpawn ? spawnError : null}
              onDismissSpawnError={() => setSpawnError(null)}
              routeMessage={routeMessage}
              onDismissRouteMessage={() => setRouteMessage(null)}
            />
            {onlyWaiting && listed.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted">Nothing is waiting on you.</p>
            ) : (
              <ConversationList
                conversations={listed}
                subagents={subagents}
                authoritative={chat.list_authoritative}
                // Closing from the list does not need an open, synchronized root — a live
                // gateway connection is enough, and orphaned conversations never sync one.
                allowMutations={chat.connection === 'connected'}
                onOpen={openConversation}
                onClose={id => void closeConversation(id)}
              />
            )}
          </main>

          {/*
            The one thing you start from here, full width and within a thumb's
            reach, rather than a 30px plus in the corner furthest from one.
          */}
          <div className="shrink-0 border-t border-line bg-raise px-3.5 py-2.5 pb-[max(0.625rem,var(--safe-bottom))] pl-[max(0.875rem,var(--safe-left))] pr-[max(0.875rem,var(--safe-right))]">
            <Btn
              tone="go"
              disabled={chat.connection !== 'connected'}
              onClick={() => {
                setSpawnError(null);
                setShowSpawn(true);
              }}
              className="w-full"
            >
              New agent
            </Btn>
          </div>
        </>
      )}

      <SettingsSheet
        open={showSettings}
        onClose={() => setShowSettings(false)}
        config={chat.config}
        onSave={chat.setConfig}
        diagnostics={showDiagnostics}
        onDiagnosticsChange={toggleDiagnostics}
        hideNonAgents={hideNonAgents}
        onHideNonAgentsChange={toggleHideNonAgents}
      />

      {showSpawn ? (
        <SpawnSheet
          defaultCwd={defaultCwd}
          recentCwds={recentCwds}
          busy={spawnBusy}
          error={spawnError}
          loadProfiles={() => chat.client.profiles()}
          onClose={() => setShowSpawn(false)}
          onSpawn={(profileId, cwd, model) => void launch(profileId, cwd, model)}
        />
      ) : null}

      {showTerminal ? (
        <TerminalSheet config={chat.config} onClose={() => setShowTerminal(false)} />
      ) : null}

      {chat.open_conversation_id ? (
        <ChatScreen
          config={chat.config}
          tree={openTree}
          selectedId={chat.open_conversation_id}
          loading={chat.open_root_id === null}
          error={chat.error}
          showDiagnostics={showDiagnostics}
          actions={{
            send: (id, text, attachments) => chat.client.sendPrompt(id, text, attachments),
            retryPrompt: (id, promptId) => chat.client.retryPrompt(id, promptId),
            dismissPrompt: (id, promptId) => chat.client.dismissPrompt(id, promptId),
            transferControl: (id, target) => chat.client.transferControl(id, target),
            attachPane: id => chat.client.attachPane(id),
            respondPermission: (id, permissionId, response, options) =>
              chat.client.respondPermission(id, permissionId, response, options),
            answerQuestion: (id, questionId, answers) =>
              chat.client.answerQuestion(id, questionId, answers),
            interrupt: id => chat.client.interrupt(id),
            loadEarlierHistory: id => chat.client.loadEarlierHistory(id),
            rename: (id, title) => chat.client.rename(id, title),
            close: id => chat.client.close(id),
            refresh: id => chat.client.refresh(id),
            diagnostics: id => chat.client.diagnostics(id),
          }}
          onDismiss={dismissConversation}
          onOpenConversation={openConversation}
          mutationsEnabled={chat.mutations_enabled}
          connection={reportedConnection}
        />
      ) : null}
    </div>
  );
}

/**
 * Things that happened to the board rather than to an agent — a launch in
 * flight, a launch that failed, a conversation that was gone by the time it was
 * opened. They sit above the list and every one of them can be put away.
 */
function Notices({
  spawnBusy,
  spawnError,
  onDismissSpawnError,
  routeMessage,
  onDismissRouteMessage,
}: {
  spawnBusy: boolean;
  spawnError: string | null;
  onDismissSpawnError: () => void;
  routeMessage: string | null;
  onDismissRouteMessage: () => void;
}) {
  if (!spawnBusy && spawnError === null && routeMessage === null) return null;
  return (
    <div className="flex flex-col gap-2 border-b border-line px-3.5 py-3">
      {spawnBusy ? <p className="text-[13px] text-muted">Starting conversation…</p> : null}
      {spawnError !== null ? (
        <Notice tone="fail" text={spawnError} onDismiss={onDismissSpawnError} />
      ) : null}
      {routeMessage !== null ? (
        <Notice tone="stop" text={routeMessage} onDismiss={onDismissRouteMessage} />
      ) : null}
    </div>
  );
}

function Notice({
  tone,
  text,
  onDismiss,
}: {
  tone: 'fail' | 'stop';
  text: string;
  onDismiss: () => void;
}) {
  const edge = tone === 'fail' ? 'border-fail/30 text-fail-text' : 'border-stop/30 text-stop';
  return (
    <div className={`flex items-start gap-3 rounded-[10px] border px-3 py-2.5 ${edge}`}>
      <p className="min-w-0 flex-1 text-[13px] leading-snug">{text}</p>
      <button type="button" onClick={onDismiss} className={`shrink-0 ${LABEL} text-current`}>
        Dismiss
      </button>
    </div>
  );
}

function EmptyState({
  connection,
  error,
}: {
  connection: 'disconnected' | 'connecting' | 'connected';
  error: string | null;
}) {
  return (
    <div className="mx-auto flex max-w-sm flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
      <CrookMark className="h-10 w-10 text-faint" />
      {/* Retrying lives on the connection strip above, which is up whenever this is. */}
      <p className="text-sm text-muted">
        {connection === 'connecting'
          ? 'Connecting to the gateway…'
          : (error ?? 'Not connected to the gateway.')}
      </p>
    </div>
  );
}
