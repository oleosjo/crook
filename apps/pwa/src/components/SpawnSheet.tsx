import type { LaunchProfile } from '@crook/shared';
import { useEffect, useState } from 'react';
import { Btn, Chip, LABEL } from './rig';
import { Sheet } from './Sheet';

interface SpawnSheetProps {
  defaultCwd: string;
  /** Directories agents are already running in, offered so a path can be picked, not typed. */
  recentCwds?: string[];
  busy: boolean;
  error: string | null;
  loadProfiles: () => Promise<LaunchProfile[]>;
  onClose: () => void;
  onSpawn: (profileId: string, cwd: string, model?: string) => void;
}

/**
 * The launch sheet, rising over the board it was launched from on a green edge —
 * green because starting an agent is Crook's own action, the one thing on the
 * whole screen that is not a reaction to something an agent did.
 */
export function SpawnSheet({
  defaultCwd,
  recentCwds = [],
  busy,
  error,
  loadProfiles,
  onClose,
  onSpawn,
}: SpawnSheetProps) {
  const [cwd, setCwd] = useState(defaultCwd);
  const [profiles, setProfiles] = useState<LaunchProfile[]>([]);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [profileError, setProfileError] = useState<string | null>(null);

  // The sheet is mounted fresh for each open, so profiles need loading only once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: use the loader captured at mount
  useEffect(() => {
    let current = true;
    void loadProfiles()
      .then(next => {
        if (!current) return;
        setProfiles(next);
        setProfileId(next[0]?.id ?? null);
      })
      .catch(caught => {
        if (current) {
          setProfileError(caught instanceof Error ? caught.message : 'profiles unavailable');
        }
      });
    return () => {
      current = false;
    };
  }, []);

  const models = profiles.find(profile => profile.id === profileId)?.models ?? [];
  const canSpawn = profileId !== null && cwd.trim().length > 0 && !busy;
  return (
    <Sheet open title="New agent" tone="go" onClose={onClose}>
      <div className="flex flex-col gap-4 pb-2">
        <section className="flex flex-col gap-2">
          <span className={LABEL}>Profile</span>
          {profiles.length === 0 ? (
            <p className="rounded-[10px] border border-border bg-surface px-3 py-3 text-[13px] text-dim">
              {profileError ?? 'Loading launch profiles…'}
            </p>
          ) : (
            /* Profiles are a handful of short names — a row of them reads faster
               than a stack, and wraps rather than scrolls when there are more. */
            <div className="flex flex-wrap gap-2">
              {profiles.map(profile => {
                const selected = profile.id === profileId;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setProfileId(profile.id);
                      setModel('');
                    }}
                    className={`flex h-10 items-center gap-2 rounded-[10px] border px-3.5 text-[14.5px] ${
                      selected
                        ? 'border-[#2F5C47] bg-go/10 font-semibold text-[#D6F4E5]'
                        : 'border-border font-medium text-body'
                    }`}
                  >
                    {profile.icon ? (
                      <span aria-hidden="true" className="text-sm">
                        {profile.icon}
                      </span>
                    ) : null}
                    {profile.label}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <label htmlFor="spawn-cwd" className={LABEL}>
            Working directory
          </label>
          <input
            id="spawn-cwd"
            type="text"
            value={cwd}
            onChange={event => setCwd(event.target.value)}
            placeholder="/home/you/project"
            inputMode="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="w-full rounded-[9px] border border-border bg-bg px-3 py-3 font-mono text-base text-text placeholder:text-dim focus:border-edge focus:outline-none"
          />
          {/*
            Typing an absolute path on a phone keyboard is the worst moment in
            this sheet. The directories agents are already running in are almost
            always the one wanted, so they are one tap each.
          */}
          {recentCwds.length > 0 ? (
            <div className="flex flex-wrap gap-[7px]">
              {recentCwds.map(recent => (
                <Chip key={recent} onClick={() => setCwd(recent)}>
                  {recent}
                </Chip>
              ))}
            </div>
          ) : null}
        </section>

        {models.length > 0 ? (
          <section className="flex flex-col gap-2">
            <label htmlFor="spawn-model" className={LABEL}>
              Model
            </label>
            <select
              id="spawn-model"
              value={model}
              onChange={event => setModel(event.target.value)}
              className="w-full rounded-[9px] border border-border bg-bg px-3 py-3 text-base text-text focus:border-edge focus:outline-none"
            >
              <option value="">Default model</option>
              {models.map(option => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </section>
        ) : null}

        {error ? <p className="text-[13px] text-fail-text">{error}</p> : null}
        <Btn
          tone="go"
          size="lg"
          onClick={() =>
            profileId && onSpawn(profileId, cwd.trim(), model.length > 0 ? model : undefined)
          }
          disabled={!canSpawn}
          className="w-full"
        >
          {busy ? 'Starting…' : 'Start conversation'}
        </Btn>
      </div>
    </Sheet>
  );
}
