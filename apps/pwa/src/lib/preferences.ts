const HIDE_NON_AGENTS_KEY = 'herdr.ui.hide_non_agents';
const TERMINAL_SCALE_KEY = 'herdr.ui.terminal_scale';

/**
 * How the terminal scrape is sized.
 *
 * `fit` shrinks the type until the widest row fits the screen, which keeps every column aligned
 * but gets small fast — a 144-column pane on a phone lands near the legibility floor. `actual`
 * keeps the type readable and scrolls sideways instead. Neither is right for every pane, and the
 * pane's width is not Crook's to change, so this is the reader's choice to make.
 */
export type TerminalScale = 'fit' | 'actual';

export function loadTerminalScale(): TerminalScale {
  try {
    return localStorage.getItem(TERMINAL_SCALE_KEY) === 'actual' ? 'actual' : 'fit';
  } catch {
    return 'fit';
  }
}

export function saveTerminalScale(scale: TerminalScale): void {
  try {
    if (scale === 'actual') localStorage.setItem(TERMINAL_SCALE_KEY, 'actual');
    else localStorage.removeItem(TERMINAL_SCALE_KEY);
  } catch {
    // A device that refuses storage simply forgets the preference.
  }
}

export function loadHideNonAgents(): boolean {
  try {
    return localStorage.getItem(HIDE_NON_AGENTS_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveHideNonAgents(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(HIDE_NON_AGENTS_KEY, '1');
    else localStorage.removeItem(HIDE_NON_AGENTS_KEY);
  } catch {
    // A device that refuses storage simply forgets the preference.
  }
}
