import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Whether Herdr will relaunch native CLIs into sessions it restored.
 *
 * Crook's ownership model has exactly one hard requirement of Herdr, and this is it. With
 * `resume_agents_on_restore = true`, a Herdr restart re-executes `<cli> --resume <id>` for every
 * agent it remembers — including the ones Crook owns and is actively driving. That kills and
 * replaces the running CLI underneath the conversation, and it is the mechanism behind the
 * split-brain the spike reproduced live. Nothing in Crook can prevent it: the relaunch happens in
 * Herdr, against a session Crook cannot ask it to leave alone, because `agent_session` is not a
 * field Crook is allowed to write.
 *
 * So it is checked rather than defended against, and only warned about — a gateway that refused to
 * start over a setting in someone else's config file would be worse than one that says what is
 * wrong and keeps running.
 */
export function herdrConfigPath(): string {
  return join(homedir(), '.config', 'herdr', 'config.toml');
}

/**
 * Reads `[session] resume_agents_on_restore` out of Herdr's config.
 *
 * Deliberately a small hand-rolled scan rather than a TOML dependency: one boolean under one
 * table, and a parse that cannot fail is worth more here than one that is exhaustively correct.
 * `null` means "could not tell" — no file, no key, or nothing recognisable — which is reported
 * differently from a confident `false`, because the requirement is unmet in both cases but only
 * one of them is the user's mistake.
 */
export function readResumeAgentsOnRestore(contents: string): boolean | null {
  let inSession = false;
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line.length === 0) continue;
    const table = /^\[([^\]]+)\]$/.exec(line);
    if (table) {
      inSession = table[1]?.trim() === 'session';
      continue;
    }
    if (!inSession) continue;
    const match = /^resume_agents_on_restore\s*=\s*(true|false)\b/.exec(line);
    if (match) return match[1] === 'true';
  }
  return null;
}

export interface HerdrResumeCheck {
  ok: boolean;
  message: string | null;
}

export function checkHerdrResumeSetting(
  read: (path: string) => string = path => readFileSync(path, 'utf8'),
): HerdrResumeCheck {
  const path = herdrConfigPath();
  let contents: string;
  try {
    contents = read(path);
  } catch {
    return {
      ok: false,
      message: `could not read ${path} to confirm 'resume_agents_on_restore = false'. Crook requires it: with it on, a Herdr restart relaunches a native CLI into a session Crook owns.`,
    };
  }
  const resume = readResumeAgentsOnRestore(contents);
  if (resume === false) return { ok: true, message: null };
  if (resume === null) {
    return {
      ok: false,
      message: `${path} does not set '[session] resume_agents_on_restore'. Crook requires it to be false; check Herdr's default for your version.`,
    };
  }
  return {
    ok: false,
    message: `${path} has 'resume_agents_on_restore = true'. Set it to false and restart Herdr. Until you do, a Herdr restart will relaunch a native CLI into a session Crook owns, replacing the process Crook is driving — and nothing in Crook can prevent it.`,
  };
}

/** Logs the check at startup. Never throws: a misread config must not stop the gateway. */
export function warnOnHerdrResumeSetting(
  log: (message: string) => void = message => console.warn(message),
): void {
  try {
    const result = checkHerdrResumeSetting();
    if (!result.ok && result.message) log(`[gateway] ${result.message}`);
  } catch {}
}
