import { describe, expect, it } from "bun:test";
import {
  formatWalletFallback,
  resolveHouseAccountDisplay,
} from "../lib/account-display";

const SAMPLE_WALLET = "0x1234567890abcdef1234567890abcdef12345678";
const SAMPLE_PUBLIC_ID = "a1b2c3d4-0000-4000-8000-000000000001";

describe("resolveHouseAccountDisplay", () => {
  it("shows House profile name and handle and never shows a wallet", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Flick",
      handle: "flick",
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: false,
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
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: true,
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
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: true,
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
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: true,
    })).toEqual({
      primaryName: "@house-regular",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("never falls back to wallet when the account has another connection (e.g. Privy email with embedded wallet)", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: false,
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
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: false,
    })).toEqual({
      primaryName: "House Guest",
      secondaryHandle: "@guest-a1b2c3d4",
      walletTitle: null,
      isWalletFallback: false,
    });

    // Legacy snapshot without walletOnlyConnection fails closed and hides the wallet.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: SAMPLE_WALLET,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("strips raw or truncated wallet placeholders accidentally present in displayName when not wallet-only", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: SAMPLE_WALLET,
      handle: null,
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: false,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });

    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "0x1234...5678",
      handle: null,
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: false,
    })).toEqual({
      primaryName: "Your House account",
      secondaryHandle: null,
      walletTitle: null,
      isWalletFallback: false,
    });
  });

  it("falls back to truncated wallet ONLY when wallet is the sole connection and no custom House profile exists", () => {
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "Anonymous",
      handle: null,
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: true,
    })).toEqual({
      primaryName: formatWalletFallback(SAMPLE_WALLET),
      secondaryHandle: null,
      walletTitle: SAMPLE_WALLET,
      isWalletFallback: true,
    });

    // Brand-new Privy wallet-only user still on system-assigned House Guest placeholder.
    expect(resolveHouseAccountDisplay({
      publicId: SAMPLE_PUBLIC_ID,
      displayName: "House Guest",
      handle: "guest-a1b2c3d4",
      walletAddress: SAMPLE_WALLET,
      walletOnlyConnection: true,
    })).toEqual({
      primaryName: formatWalletFallback(SAMPLE_WALLET),
      secondaryHandle: null,
      walletTitle: SAMPLE_WALLET,
      isWalletFallback: true,
    });
  });

  it("formats wallet fallback cleanly for full and short strings", () => {
    expect(formatWalletFallback(SAMPLE_WALLET)).toBe("0x1234…5678");
    expect(formatWalletFallback("0x123456")).toBe("0x123456");
  });
});
