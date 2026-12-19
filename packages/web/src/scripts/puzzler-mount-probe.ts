/**
 * Observes actual DOM lifecycle and instance identity of the mounted Remotion player
 * subtree across seeks so reverse-seek parity proofs reject any component or `<Player>`
 * remount (including transient unmount/remount cycles that restore identical pixels).
 */
export interface PlayerMountProbeSnapshot {
  readonly mountCount: number;
  readonly remountCount: number;
  readonly sameInstance: boolean;
  readonly connected: boolean;
}

export interface PlayerMountProbe {
  snapshot(): PlayerMountProbeSnapshot;
  disconnect(): void;
}

function subtreeContainsNode(node: Node, target: Element): boolean {
  return node === target || (node instanceof Element && node.contains(target));
}

function subtreeMatchesSelector(node: Node, selector: string): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(selector) || node.querySelector(selector) !== null;
}

export function createPlayerMountProbe(
  root: ParentNode,
  selector: string,
): PlayerMountProbe {
  const initialElement = root.querySelector(selector);
  if (!initialElement) {
    throw new Error(`Player mount probe could not find target element: ${selector}`);
  }
  let remountCount = 0;
  let sawDisconnect = false;

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const removed of record.removedNodes) {
        if (subtreeContainsNode(removed, initialElement)) {
          sawDisconnect = true;
        }
      }
      for (const added of record.addedNodes) {
        if (added !== initialElement && subtreeMatchesSelector(added, selector)) {
          remountCount += 1;
        }
      }
    }
  });

  if (root instanceof Node) {
    observer.observe(root, { childList: true, subtree: true });
  }

  return {
    snapshot(): PlayerMountProbeSnapshot {
      const current = root.querySelector(selector);
      const sameInstance =
        !sawDisconnect &&
        remountCount === 0 &&
        current === initialElement &&
        initialElement.isConnected;
      return {
        mountCount: 1 + remountCount + (sawDisconnect && remountCount === 0 ? 1 : 0),
        remountCount,
        sameInstance,
        connected: initialElement.isConnected,
      };
    },
    disconnect() {
      observer.disconnect();
    },
  };
}

export function assertPlayerNeverRemounted(
  label: string,
  snapshot: PlayerMountProbeSnapshot,
): void {
  if (!snapshot.sameInstance || snapshot.mountCount !== 1 || snapshot.remountCount !== 0 || !snapshot.connected) {
    throw new Error(
      `[${label}] Player remounted during seek sequence (${JSON.stringify(snapshot)})`,
    );
  }
}
