import { describe, expect, it } from "bun:test";
import {
  formatWalletFallback,
  resolveHouseAccountDisplay,
} from "../lib/account-display";

const EMBEDDED_WALLET = "0x1111111111111111111111111111111111111111";
const EXTERNAL_LOGIN_WALLET = "0x2222222222222222222222222222222222222222";
const SAMPLE_PUBLIC_ID = "a1b2c3d4-0000-4000-8000-000000000001";

describe("resolveHouseAccountDisplay", () => {
  it("shows House profile name and handle and never shows a wallet", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Flick",
      handle: "flick",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "Flick",
      secondaryHandle: "@flick",
      walletTitle: null,
      isWalletFallback: false,
    });

    // Even a wallet-only Privy user who has set a House profile sees only their House profile.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Flick",
      handle: "flick",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: EXTERNAL_LOGIN_WALLET,
    })).toEqual({
      primaryName: "Flick",
      secondaryHandle: "@flick",
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("does not duplicate @handle when displayName already matches it", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "@Flick",
      handle: "flick",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: EXTERNAL_LOGIN_WALLET,
    })).toEqual({
      primaryName: "@Flick",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("prefers custom @handle over Anonymous without falling back to wallet", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: "house-regular",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: EXTERNAL_LOGIN_WALLET,
    })).toEqual({
      primaryName: "@house-regular",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("never falls back to wallet when the account has another connection or lacks a verified login wallet", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    // Default guest on an email-backed account shows House Guest, not wallet.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "House Guest",
      handle: "guest-a1b2c3d4",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "House Guest",
      secondaryHandle: "@guest-a1b2c3d4",
      walletTitle: null,
      isWalletFallback: false,
    });

    // Legacy snapshot without walletOnlyConnection/walletOnlyLoginAddress fails closed and hides the wallet.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: EMBEDDED_WALLET,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    // Even if walletOnlyConnection is true, missing walletOnlyLoginAddress fails closed instead of showing walletAddress.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("strips current and stale wallet placeholders from displayName regardless of current walletAddress", () => {
    // Email-backed account with null walletAddress and stale truncated wallet placeholder prefers @handle.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "0x1234...5678",
      handle: "flick",
      walletAddress: null,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "@flick",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    // Full or ellipsis-truncated stale wallet placeholder with changed walletAddress falls back to generic label.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "0xabcdef1234567890abcdef1234567890abcdef12",
      handle: null,
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "0x1234…5678",
      handle: null,
      walletAddress: null,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    // Ordinary player names beginning with 0x (like 0xFlicker) are preserved as House names.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "0xFlicker",
      handle: "0xflicker",
      walletAddress: null,
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    })).toEqual({
      primaryName: "0xFlicker",
      secondaryHandle: "@0xflicker",
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("falls back to the verified external login wallet ONLY when it is the sole connection and no custom House profile exists", () => {
    // Distinct embedded wallet vs verified external login wallet: always displays the external login wallet.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: EXTERNAL_LOGIN_WALLET,
    })).toEqual({
      primaryName: formatWalletFallback(EXTERNAL_LOGIN_WALLET),
      secondaryHandle: null,
      walletTitle: EXTERNAL_LOGIN_WALLET,
      isWalletFallback: true,
    });

    // Brand-new Privy wallet-only user still on system-assigned House Guest placeholder.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "House Guest",
      handle: "guest-a1b2c3d4",
      walletAddress: EMBEDDED_WALLET,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: EXTERNAL_LOGIN_WALLET,
    })).toEqual({
      primaryName: formatWalletFallback(EXTERNAL_LOGIN_WALLET),
      secondaryHandle: null,
      walletTitle: EXTERNAL_LOGIN_WALLET,
      isWalletFallback: true,
    });
  });

  it("formats wallet fallback cleanly for full and short strings", () => {
    expect(formatWalletFallback(EXTERNAL_LOGIN_WALLET)).toBe("0x2222…2222");
    expect(formatWalletFallback("0x123456")).toBe("0x123456");
  });
});
