const listeners = new Set<() => void>();
let activeAccountSwitches = 0;

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Coordinates active browser account switches across route components and shared
 * navigation chrome (`Nav`) so an intermediate local `authenticated = false`
 * transition cannot expose a competing Sign in button while provider logout is
 * still settling.
 */
export function beginAccountSwitch(): () => void {
  activeAccountSwitches += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeAccountSwitches = Math.max(0, activeAccountSwitches - 1);
    notify();
  };
}

export function isAccountSwitchPending(): boolean {
  return activeAccountSwitches > 0;
}

export function subscribeAccountSwitch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAccountSwitchesForTests(): void {
  if (activeAccountSwitches === 0) return;
  activeAccountSwitches = 0;
  notify();
}
