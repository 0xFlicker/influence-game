import { describe, expect, test } from "bun:test";
import {
  MCP_APP_PROVIDER_IDS,
  parseMcpAppProviderId,
} from "../game-mcp/provider-profiles.js";
import {
  createRedirectAuditDetail,
  providerRedirectRuleForUri,
} from "../game-mcp/oauth-provider-compat.js";

describe("MCP App provider audit hints", () => {
  test("defines bounded provider IDs for app hosts and tool clients", () => {
    expect(MCP_APP_PROVIDER_IDS).toEqual([
      "antigravity",
      "chatgpt",
      "claude",
      "gemini",
      "grok",
      "meta",
      "codex",
      "claude-code",
    ]);
  });

  test("parses provider hints case-insensitively and rejects unknown values", () => {
    expect(parseMcpAppProviderId(" Grok ")).toBe("grok");
    expect(parseMcpAppProviderId("Antigravity")).toBe("antigravity");
    expect(parseMcpAppProviderId("GEMINI")).toBe("gemini");
    expect(parseMcpAppProviderId("CLAUDE-CODE")).toBe("claude-code");
    expect(parseMcpAppProviderId("unknown")).toBeUndefined();
  });

  test("keeps hosted OAuth callbacks in code-owned provider config", () => {
    const antigravityCallback = "https://antigravity.google/oauth-callback";
    expect(providerRedirectRuleForUri(antigravityCallback)).toEqual({
      providerId: "antigravity",
      redirectUri: antigravityCallback,
    });
    expect(createRedirectAuditDetail(antigravityCallback, "provider_config")).toMatchObject({
      protocol: "https",
      host: "antigravity.google",
      path: "/oauth-callback",
      hasQuery: false,
      providerId: "antigravity",
      matchSource: "provider_config",
    });
    for (const uri of [
      `${antigravityCallback}/`,
      `${antigravityCallback}?extra=1`,
      antigravityCallback.replace("https:", "http:"),
      antigravityCallback.replace("antigravity.google", "antigravity.google.evil.example"),
      "https://antigravity.google/other-callback",
    ]) {
      expect(providerRedirectRuleForUri(uri)).toBeUndefined();
    }
    expect(createRedirectAuditDetail(
      "https://antigravity.google/other-callback",
      "rejected",
    )).toMatchObject({
      protocol: "https",
      host: "antigravity.google",
      path: "/other-callback",
      hasQuery: false,
      providerId: "antigravity",
      matchSource: "rejected",
    });

    const metaCallback = "https://agent.meta.ai/api/hatch/oauth/callback";
    expect(providerRedirectRuleForUri(metaCallback)).toEqual({ providerId: "meta", redirectUri: metaCallback });
    expect(createRedirectAuditDetail(metaCallback, "provider_config").providerId).toBe("meta");
    for (const uri of [metaCallback + "/", metaCallback + "?extra=1", metaCallback.replace("https:", "http:"), metaCallback.replace("agent.meta.ai", "agent.meta.ai.evil.example")]) {
      expect(providerRedirectRuleForUri(uri)).toBeUndefined();
    }
    const stableChatGptCallback = "https://chatgpt.com/connector_platform_oauth_redirect";
    const chatGptCallbacks = [
      "https://chatgpt.com/connector/oauth/_syG1DzKsjXV",
      "https://chatgpt.com/connector/oauth/SvtDqU1r6I17",
      stableChatGptCallback,
    ];
    const claudeCallback = "https://claude.ai/api/mcp/auth_callback";
    const grokCallback = "https://grok.com/connectors-oauth-exchange-code/";
    for (const chatGptCallback of chatGptCallbacks) {
      expect(providerRedirectRuleForUri(chatGptCallback)).toEqual({
        providerId: "chatgpt",
        redirectUri: chatGptCallback,
      });
      expect(createRedirectAuditDetail(chatGptCallback, "provider_config"))
        .toMatchObject({
          protocol: "https",
          host: "chatgpt.com",
          path: new URL(chatGptCallback).pathname,
          hasQuery: false,
          providerId: "chatgpt",
          matchSource: "provider_config",
        });
    }
    for (const variant of [
      stableChatGptCallback + "/",
      stableChatGptCallback + "?extra=1",
      stableChatGptCallback.replace("https:", "http:"),
      stableChatGptCallback.replace("chatgpt.com", "chatgpt.com.evil.example"),
    ]) {
      expect(providerRedirectRuleForUri(variant)).toBeUndefined();
    }
    expect(providerRedirectRuleForUri(claudeCallback)).toEqual({
      providerId: "claude",
      redirectUri: claudeCallback,
    });
    expect(providerRedirectRuleForUri(grokCallback)).toEqual({
      providerId: "grok",
      redirectUri: grokCallback,
    });
    expect(createRedirectAuditDetail(grokCallback, "provider_config")).toMatchObject({
      protocol: "https",
      host: "grok.com",
      path: "/connectors-oauth-exchange-code/",
      hasQuery: false,
      providerId: "grok",
      matchSource: "provider_config",
    });
    expect(createRedirectAuditDetail(
      "https://chatgpt.com/mcp/oauth/callback",
      "rejected",
    )).toMatchObject({
      protocol: "https",
      host: "chatgpt.com",
      path: "/mcp/oauth/callback",
      hasQuery: false,
      providerId: "chatgpt",
      matchSource: "rejected",
    });
  });

  test("accepts bounded Gemini user-bound custom MCP callbacks and rejects arbitrary Google relay paths", () => {
    const validCallbacks = [
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-0123456789abcdef01234567",
      "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-29176efe67341fa121da5419",
    ];
    for (const callback of validCallbacks) {
      expect(providerRedirectRuleForUri(callback)).toEqual({
        providerId: "gemini",
        redirectUri: callback,
      });
      expect(createRedirectAuditDetail(callback, "provider_config")).toMatchObject({
        protocol: "https",
        host: new URL(callback).hostname,
        path: new URL(callback).pathname,
        hasQuery: false,
        providerId: "gemini",
        matchSource: "provider_config",
      });
    }

    const observed = validCallbacks[0]!;
    const rejectedCallbacks = [
      "https://oauth-redirect.googleusercontent.com/r/arbitrary-gcp-project-id",
      "https://oauth-redirect.googleusercontent.com/a/arbitrary-gcp-project-id",
      "https://oauth-redirect.googleusercontent.com/x/user_bound_custom-mcp-29176efe67341fa121da5419",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-zzzzzzzzzzzzzzzzzzzzzzzz",
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-29176EFE67341FA121DA5419",
      `${observed}/`,
      `${observed}/extra`,
      `${observed}?extra=1`,
      `${observed}#frag`,
      observed.replace("https:", "http:"),
      observed.replace(
        "oauth-redirect.googleusercontent.com",
        "oauth-redirect.googleusercontent.com:443",
      ),
      observed.replace(
        "oauth-redirect.googleusercontent.com",
        "oauth-redirect.googleusercontent.com.evil.example",
      ),
      observed.replace(
        "oauth-redirect.googleusercontent.com",
        "evil.googleusercontent.com",
      ),
      "https://oauth-redirect.googleusercontent.com/r/foo/../user_bound_custom-mcp-29176efe67341fa121da5419",
    ];
    for (const uri of rejectedCallbacks) {
      expect(providerRedirectRuleForUri(uri)).toBeUndefined();
    }

    expect(createRedirectAuditDetail(
      "https://oauth-redirect.googleusercontent.com/r/arbitrary-gcp-project-id",
      "rejected",
    )).toMatchObject({
      protocol: "https",
      host: "oauth-redirect.googleusercontent.com",
      path: "/r/arbitrary-gcp-project-id",
      hasQuery: false,
      providerId: "gemini",
      matchSource: "rejected",
    });
  });
});
