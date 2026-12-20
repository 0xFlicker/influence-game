import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react-with-deps";

export interface McpToolCallResult {
  content?: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

export type McpDisplayMode = "inline" | "fullscreen" | "pip";

export interface HostFeatureFlags {
  canCallTools: boolean;
  canSendMessage: boolean;
  canUpdateModelContext: boolean;
  canOpenLinks: boolean;
  canToggleFullscreen: boolean;
  displayMode?: McpDisplayMode;
  isFixedHeight: boolean;
  isInline: boolean;
  maxInlineHeight?: number;
}

export interface UseHouseMcpAppOptions {
  appName: string;
  onToolInput?: (args: Record<string, unknown>) => void;
  onToolResult?: (result: McpToolCallResult) => void;
  onToolCancelled?: (reason?: string) => void;
}

export interface HouseMcpAppHandle {
  app: App | null;
  isConnected: boolean;
  connectionError: string | null;
  theme: "light" | "dark";
  hostContext: McpUiHostContext | undefined;
  features: HostFeatureFlags;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult>;
  sendMessage: (text: string) => Promise<boolean>;
  updateContext: (
    label: string,
    text: string,
    structuredContent?: Record<string, unknown>,
  ) => Promise<boolean>;
  openLink: (url: string) => Promise<boolean>;
  requestDisplayMode: (mode: "inline" | "fullscreen") => Promise<McpDisplayMode | null>;
}

export function extractTextSummary(result: McpToolCallResult | undefined): string {
  if (!result?.content) return "";
  return result.content
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text ?? "")
    .join("\n")
    .trim();
}

const SAFE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export function extractImageDataUrls(result: McpToolCallResult | undefined): string[] {
  if (!result?.content) return [];
  const urls: string[] = [];
  for (const block of result.content) {
    if (
      block.type === "image"
      && typeof block.mimeType === "string"
      && SAFE_IMAGE_MIMES.has(block.mimeType)
      && typeof block.data === "string"
      && /^[A-Za-z0-9+/=]+$/.test(block.data)
    ) {
      urls.push(`data:${block.mimeType};base64,${block.data}`);
    }
  }
  return urls;
}

export function useHouseMcpApp(options: UseHouseMcpAppOptions): HouseMcpAppHandle {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const onToolInputRef = useRef(options.onToolInput);
  const onToolResultRef = useRef(options.onToolResult);
  const onToolCancelledRef = useRef(options.onToolCancelled);
  onToolInputRef.current = options.onToolInput;
  onToolResultRef.current = options.onToolResult;
  onToolCancelledRef.current = options.onToolCancelled;

  const { app, isConnected, error } = useApp({
    appInfo: { name: options.appName, version: "0.1.0" },
    capabilities: {},
    onAppCreated: created => {
      created.ontoolinput = params => {
        const rawArgs = params.arguments;
        const normalized =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        onToolInputRef.current?.(normalized);
      };
      created.ontoolresult = result => {
        onToolResultRef.current?.(result as McpToolCallResult);
      };
      created.ontoolcancelled = params => {
        onToolCancelledRef.current?.(params.reason);
      };
      created.onhostcontextchanged = ctx => {
        setHostContext(prev => ({ ...prev, ...ctx }));
      };
    },
  });

  useEffect(() => {
    if (!app || !isConnected) return;
    const initial = app.getHostContext();
    if (initial) {
      setHostContext(prev => ({ ...initial, ...prev }));
    }
  }, [app, isConnected]);

  useHostStyles(app, hostContext ?? app?.getHostContext());
  const documentTheme = useDocumentTheme();

  const theme: "light" | "dark" =
    hostContext?.theme === "light" || documentTheme === "light" ? "light" : "dark";

  const features = useMemo<HostFeatureFlags>(() => {
    const caps = app?.getHostCapabilities();
    const dims = hostContext?.containerDimensions;
    const fixedHeight = dims && "height" in dims && typeof dims.height === "number"
      ? dims.height
      : undefined;
    const maxHeight = dims && "maxHeight" in dims && typeof dims.maxHeight === "number"
      ? dims.maxHeight
      : undefined;
    const displayMode = hostContext?.displayMode;
    const availableModes = hostContext?.availableDisplayModes;
    const isFixedHeight = displayMode === "fullscreen" || fixedHeight !== undefined;
    const isInline = displayMode === "inline"
      || (!isFixedHeight && typeof maxHeight === "number" && maxHeight <= 900);
    return {
      canCallTools: Boolean(caps?.serverTools),
      canSendMessage: Boolean(caps?.message),
      canUpdateModelContext: Boolean(caps?.updateModelContext),
      canOpenLinks: Boolean(caps?.openLinks),
      canToggleFullscreen: Array.isArray(availableModes) && availableModes.includes("fullscreen"),
      displayMode,
      isFixedHeight,
      isInline,
      maxInlineHeight: maxHeight,
    };
  }, [app, isConnected, hostContext]);

  const callTool = useCallback(
    async (name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> => {
      if (!app) {
        throw new Error("MCP App host is not connected.");
      }
      const res = await app.callServerTool({ name, arguments: args });
      return res as McpToolCallResult;
    },
    [app],
  );

  const sendMessage = useCallback(
    async (text: string): Promise<boolean> => {
      if (!app || !features.canSendMessage) return false;
      const result = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text }],
      });
      return !result.isError;
    },
    [app, features.canSendMessage],
  );

  const updateContext = useCallback(
    async (
      label: string,
      text: string,
      structuredContent?: Record<string, unknown>,
    ): Promise<boolean> => {
      if (!app || !features.canUpdateModelContext) return false;
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: {
              "com.google.antigravity/ui": { label },
            },
          },
        ],
        ...(structuredContent ? { structuredContent } : {}),
      });
      return true;
    },
    [app, features.canUpdateModelContext],
  );

  const openLink = useCallback(
    async (url: string): Promise<boolean> => {
      if (!/^https?:\/\//i.test(url)) return false;
      if (app && features.canOpenLinks) {
        const res = await app.openLink({ url });
        return !res.isError;
      }
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
        return true;
      }
      return false;
    },
    [app, features.canOpenLinks],
  );

  const requestDisplayMode = useCallback(
    async (mode: "inline" | "fullscreen"): Promise<McpDisplayMode | null> => {
      if (!app) return null;
      try {
        const res = await app.requestDisplayMode({ mode });
        if (res?.mode) {
          setHostContext(prev => ({ ...prev, displayMode: res.mode }));
          return res.mode;
        }
        return null;
      } catch {
        return null;
      }
    },
    [app],
  );

  return {
    app,
    isConnected,
    connectionError: error ? error.message : null,
    theme,
    hostContext,
    features,
    callTool,
    sendMessage,
    updateContext,
    openLink,
    requestDisplayMode,
  };
}
