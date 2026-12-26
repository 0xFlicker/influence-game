import { isDefaultGuestIdentity } from "@/components/public-identity-onboarding-model";

export interface AccountDisplayInput {
  publicId?: string | null;
  displayName?: string | null;
  handle?: string | null;
  walletAddress?: string | null;
  walletOnlyConnection?: boolean;
  walletOnlyLoginAddress?: string | null;
}

export interface HouseAccountDisplay {
  /** Primary House profile label; wallet is used ONLY when a verified external wallet is the sole connection and no custom House profile exists. */
  primaryName: string;
  /** Optional `@handle` shown alongside `primaryName` when distinct. */
  secondaryHandle: string | null;
  /** Full verified external login wallet address for title/tooltip ONLY when `isWalletFallback` is true. */
  walletTitle: string | null;
  /** True only when a verified external wallet is the sole connection and no custom House profile exists. */
  isWalletFallback: boolean;
}

const FULL_ETH_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const TRUNCATED_ETH_ADDRESS_RE = /^0x[0-9a-f]{4,8}(?:\.{3}|…)[0-9a-f]{4,8}$/i;

export function formatWalletFallback(walletAddress: string): string {
  const trimmed = walletAddress.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function isWalletPlaceholder(
  displayName: string,
  candidateWallets: ReadonlyArray<string | null>,
): boolean {
  const normalizedName = displayName.trim().toLowerCase();
  if (
    FULL_ETH_ADDRESS_RE.test(normalizedName)
    || TRUNCATED_ETH_ADDRESS_RE.test(normalizedName)
  ) {
    return true;
  }
  for (const walletAddress of candidateWallets) {
    if (!walletAddress) continue;
    const normalizedWallet = walletAddress.toLowerCase();
    if (normalizedName === normalizedWallet) return true;
    if (walletAddress.length <= 14) continue;
    const prefix = walletAddress.slice(0, 6).toLowerCase();
    const suffix = walletAddress.slice(-4).toLowerCase();
    if (
      normalizedName === `${prefix}...${suffix}`
      || normalizedName === `${prefix}…${suffix}`
    ) {
      return true;
    }
  }
  return false;
}

export function resolveHouseAccountDisplay(
  account: AccountDisplayInput | null | undefined,
  options: { fallbackLabel?: string } = {},
): HouseAccountDisplay {
  const fallbackLabel = options.fallbackLabel ?? "Your House account";
  if (!account) {
    return {
      primaryName: fallbackLabel,
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    };
  }

  const displayName = account.displayName?.trim() || null;
  const handle = account.handle?.trim() || null;
  const walletAddress = account.walletAddress?.trim() || null;
  const loginWalletAddress = account.walletOnlyLoginAddress?.trim() || null;
  const isAnonymous =
    !displayName
    || displayName.toLowerCase() === "anonymous"
    || isWalletPlaceholder(displayName, [walletAddress, loginWalletAddress]);
  const isDefaultGuest = Boolean(
    account.publicId
    && isDefaultGuestIdentity({
      publicId: account.publicId,
      displayName,
      handle,
    }),
  );

  // 1. Custom House profile details always win — never show a wallet.
  const hasCustomDisplayName = !isAnonymous && !isDefaultGuest;
  const hasCustomHandle = Boolean(handle && !isDefaultGuest);
  if (hasCustomDisplayName || hasCustomHandle) {
    const primaryName = hasCustomDisplayName ? displayName! : `@${handle!}`;
    const secondaryHandle =
      handle && primaryName.toLowerCase() !== `@${handle}`.toLowerCase()
        ? `@${handle}`
        : null;
    return {
      primaryName,
      secondaryHandle,
      walletTitle: null,
      isWalletFallback: false,
    };
  }

  // 2. Only fall back to the verified external login wallet when it is the sole connection
  //    (e.g., Privy without a connected email) and the account has no custom House profile yet.
  //    Never fall back to `account.walletAddress`, which can be a distinct embedded product wallet.
  if (account.walletOnlyConnection === true && loginWalletAddress) {
    return {
      primaryName: formatWalletFallback(loginWalletAddress),
      secondaryHandle: null,
      walletTitle: loginWalletAddress,
      isWalletFallback: true,
    };
  }

  // 3. Non-wallet-only account (or unverified wallet) without a custom profile:
  //    show House guest/handle placeholder or generic fallback, never a wallet.
  if (!isAnonymous && displayName) {
    const secondaryHandle =
      handle && displayName.toLowerCase() !== `@${handle}`.toLowerCase()
        ? `@${handle}`
        : null;
    return {
      primaryName: displayName,
      secondaryHandle,
      walletTitle: null,
      isWalletFallback: false,
    };
  }
  if (handle) {
    return {
      primaryName: `@${handle}`,
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    };
  }
  return {
    primaryName: fallbackLabel,
    secondaryHandle: null,
    walletTitle: null,
    isWalletFallback: false,
  };
}
