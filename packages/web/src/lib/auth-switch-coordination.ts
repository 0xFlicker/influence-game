const listeners = new Set<() => void>();

interface ActiveSwitchRecord {
  previousAccountId: string | null;
  sawSignedOut: boolean;
  restoredSession: boolean;
}

const activeSwitches = new Set<ActiveSwitchRecord>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export interface TrackedAccountSwitch {
  release: () => void;
  markSignedOut: () => void;
  wasSessionRestored: () => boolean;
}

/**
 * Records live authenticated-session transitions from the coordinator or persistent
 * gate shells so an in-flight account switch (including from an unmounted
 * HouseAccessDenied view) detects remotely restored or replaced sessions even when
 * no local window event was emitted.
 */
export function observeAuthSession(
  authenticated: boolean,
  accountId: string | null,
): void {
  if (activeSwitches.size === 0) return;
  for (const record of activeSwitches) {
    if (!authenticated) {
      record.sawSignedOut = true;
      continue;
    }
    const replacedByAnotherAccount =
      accountId !== null
      && record.previousAccountId !== null
      && accountId !== record.previousAccountId;
    if (record.sawSignedOut || replacedByAnotherAccount) {
      record.restoredSession = true;
    }
  }
}

/**
 * Starts a tracked account switch that keeps shared navigation/landing chrome in
 * signing-out state and observes session clearing or remote restoration across
 * component unmounts.
 */
export function beginTrackedAccountSwitch(
  previousAccountId: string | null = null,
  initiallySignedOut = false,
): TrackedAccountSwitch {
  const record: ActiveSwitchRecord = {
    previousAccountId,
    sawSignedOut: initiallySignedOut,
    restoredSession: false,
  };
  activeSwitches.add(record);
  notify();
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      activeSwitches.delete(record);
      notify();
    },
    markSignedOut() {
      record.sawSignedOut = true;
    },
    wasSessionRestored() {
      return record.restoredSession;
    },
  };
}

/**
 * Coordinates active browser account switches across route components and shared
 * navigation chrome (`Nav`) so an intermediate local `authenticated = false`
 * transition cannot expose a competing Sign in button while provider logout is
 * still settling.
 */
export function beginAccountSwitch(): () => void {
  const handle = beginTrackedAccountSwitch();
  return () => handle.release();
}

export function isAccountSwitchPending(): boolean {
  return activeSwitches.size > 0;
}

export function subscribeAccountSwitch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAccountSwitchesForTests(): void {
  if (activeSwitches.size === 0) return;
  activeSwitches.clear();
  notify();
}
