import { useEffect, useState } from 'react';
import type { GatewayConfig } from '../lib/config';
import {
  disablePush,
  enablePush,
  getStatus,
  isEnabled,
  isPushSupported,
  type PushStatus,
} from '../lib/push';
import { PairingInput } from './PairingInput';
import { Btn, Chip, LABEL, NOTE } from './rig';
import { Sheet } from './Sheet';

interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;
  config: GatewayConfig;
  onSave: (config: GatewayConfig) => void;
  diagnostics: boolean;
  onDiagnosticsChange: (enabled: boolean) => void;
  hideNonAgents: boolean;
  onHideNonAgentsChange: (enabled: boolean) => void;
}

/** A titled run of rows with one hairline between each. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <span className={LABEL}>{title}</span>
      <div className="overflow-hidden rounded-[10px] border border-border bg-surface [&>*+*]:border-t [&>*+*]:border-line">
        {children}
      </div>
    </section>
  );
}

function Item({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center gap-3 px-3 py-3">{children}</div>;
}

/**
 * A switch, not a checkbox.
 *
 * Every one of these turns a behaviour on or off for good rather than staging a
 * change to be saved, and a checkbox beside a save button says otherwise.
 */
function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative h-[26px] w-11 shrink-0 rounded-full transition-colors ${
        checked ? 'bg-go' : 'bg-border'
      }`}
    >
      <i
        className={`absolute top-[3px] h-5 w-5 rounded-full transition-all ${
          checked ? 'right-[3px] bg-bg' : 'left-[3px] bg-faint'
        }`}
      />
    </button>
  );
}

export function SettingsSheet({
  open,
  onClose,
  config,
  onSave,
  diagnostics,
  onDiagnosticsChange,
  hideNonAgents,
  onHideNonAgentsChange,
}: SettingsSheetProps) {
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [token, setToken] = useState(config.token);
  const [pushStatus, setPushStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  /** The forget button has been armed and is waiting for the second, deliberate tap. */
  const [forgetting, setForgetting] = useState(false);
  const configured = config.token.length > 0 || config.baseUrl.length > 0;

  useEffect(() => {
    if (!open) return;
    setBaseUrl(config.baseUrl);
    setToken(config.token);
    setPushStatus(null);
    // Never left armed across an open: a sheet reopened onto a primed destructive
    // button is one tap from losing the pairing for no reason the reader can see.
    setForgetting(false);
    void getStatus().then(setPushStatus);
  }, [open, config]);

  const submit = () => {
    onSave({ baseUrl: baseUrl.trim(), token: token.trim() });
    onClose();
  };

  /*
   * A scan is a whole answer, so it saves and closes the way the save button does. Leaving the
   * sheet open on a filled-in form would ask the reader to confirm something they just pointed a
   * camera at, and the fields below would still show the gateway that has been replaced.
   */
  const paired = (config: GatewayConfig) => {
    onSave(config);
    onClose();
  };

  const togglePush = async () => {
    if (!pushStatus) return;
    setBusy(true);
    try {
      const next = pushStatus.subscribed
        ? await disablePush(config.baseUrl, config.token)
        : await enablePush(config.baseUrl, config.token);
      if (next) {
        setPushStatus(next);
      } else {
        setPushStatus(await getStatus());
      }
    } finally {
      setBusy(false);
    }
  };

  const field =
    'w-full rounded-[9px] border border-border bg-bg px-3 py-2.5 font-mono text-base text-text placeholder:text-dim focus:border-edge focus:outline-none';

  return (
    <Sheet open={open} title="Settings" onClose={onClose}>
      <div className="flex flex-col gap-5 pb-2">
        {/*
          Pairing first, and typing second.

          The QR carries both halves of what this section asks for, correctly, from a code the
          gateway is already printing — where the two fields below ask someone to copy a 43
          character secret onto a phone by hand. So the scanner leads and the fields stay as the
          fallback for a gateway that has to be described rather than scanned.
        */}
        <section className="flex flex-col gap-2">
          <span className={LABEL}>Pair with a gateway</span>
          <PairingInput onPaired={paired} scanLabel="Scan a pairing code" />
        </section>

        <section className="flex flex-col gap-2">
          <label htmlFor="base-url" className={LABEL}>
            Gateway by hand
          </label>
          <input
            id="base-url"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            value={baseUrl}
            onChange={e => setBaseUrl(e.target.value)}
            placeholder="http://192.168.1.10:3000"
            className={field}
          />
          <input
            id="token"
            type="password"
            aria-label="Token"
            autoCapitalize="none"
            autoCorrect="off"
            value={token}
            onChange={e => setToken(e.target.value)}
            placeholder="GATEWAY_SECRET"
            className={field}
          />
          <p className={NOTE}>
            Your phone and the Herdr host must be on the same network. The token is the
            gateway&apos;s <code className="font-mono text-go">GATEWAY_SECRET</code>. It is stored
            only on this device.
          </p>
          <Btn tone="go" onClick={submit} className="mt-1 w-full">
            Save &amp; connect
          </Btn>
        </section>

        <Group title="Display">
          <Item>
            <span className="min-w-0 flex-1 text-[15px] text-text">Hide non-agent sessions</span>
            <Switch
              checked={hideNonAgents}
              onChange={onHideNonAgentsChange}
              label="Hide non-agent sessions"
            />
          </Item>
          <Item>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] text-text">Diagnostics</div>
              <div className={`mt-0.5 ${NOTE} text-dim`}>
                How the gateway is reading each conversation, and the source&apos;s live internals.
              </div>
            </div>
            <Switch checked={diagnostics} onChange={onDiagnosticsChange} label="Diagnostics" />
          </Item>
        </Group>

        <Group title="Notifications">
          <PushToggle status={pushStatus} busy={busy} enabled={isEnabled()} onToggle={togglePush} />
        </Group>

        {/*
          Last, outlined, and behind a confirmation, because it is the one control
          here that cannot be undone from this screen: once the token is gone the
          phone has no way back to the gateway but the QR code on the desk.
        */}
        {configured ? (
          <Btn
            tone="deny"
            onClick={() => {
              if (forgetting) {
                onSave({ baseUrl: '', token: '' });
                onClose();
                return;
              }
              setForgetting(true);
            }}
            className="w-full"
          >
            {forgetting ? 'Forget it — you will need to pair again' : 'Forget this gateway'}
          </Btn>
        ) : null}
      </div>
    </Sheet>
  );
}

function PushToggle({
  status,
  busy,
  enabled,
  onToggle,
}: {
  status: PushStatus | null;
  busy: boolean;
  enabled: boolean;
  onToggle: () => void;
}) {
  if (!isPushSupported()) {
    return (
      <Item>
        <p className={`flex-1 ${NOTE} text-dim`}>
          Push notifications are not supported in this browser.
        </p>
      </Item>
    );
  }
  const on = enabled || status?.subscribed === true;
  const blocked = status?.permission === 'denied';
  return (
    <>
      <Item>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] text-text">Push when an agent needs me</div>
          <div className={`mt-0.5 ${NOTE} text-dim`}>Permissions, questions, errors</div>
        </div>
        {busy ? (
          <Chip>WORKING…</Chip>
        ) : (
          <Switch checked={on} onChange={onToggle} label="Push when an agent needs me" />
        )}
      </Item>
      {/*
        The one thing the app cannot fix for you, so it says where to go rather
        than offering a button that would do nothing.
      */}
      {blocked ? (
        <Item>
          <span aria-hidden="true" className="mt-0.5 shrink-0 self-start text-xs text-fail">
            !
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] text-fail-text">Notifications are blocked</div>
            <div className={`mt-0.5 ${NOTE} text-[#8A7570]`}>
              Allow them in your browser or OS settings for Crook.
            </div>
          </div>
        </Item>
      ) : null}
      {status?.error ? (
        <Item>
          <p className="flex-1 text-[13px] text-fail-text">{status.error}</p>
        </Item>
      ) : null}
    </>
  );
}
