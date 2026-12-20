import type { CSSProperties, ReactNode } from "react";

/** Stateless House speech chrome, usable by retained renderers without app providers or CSS. */
export function HouseSpeechFrame({ children, style, tail, borderColor = "rgba(255,255,255,.6)", background = "rgba(0,0,0,.85)", dataHouseQuestion, offscreenCaret }: {
  children: ReactNode;
  style?: CSSProperties;
  tail?: { side: "left" | "right" | "top" | "bottom"; style: CSSProperties };
  borderColor?: string;
  background?: string;
  dataHouseQuestion?: boolean;
  offscreenCaret?: "left" | "right" | "top" | "bottom";
}) {
  const edge: CSSProperties = tail?.side === "left" ? { left: -8, borderLeftWidth: 2, borderBottomWidth: 2 }
    : tail?.side === "right" ? { right: -8, borderRightWidth: 2, borderTopWidth: 2 }
      : tail?.side === "bottom" ? { bottom: -8, borderRightWidth: 2, borderBottomWidth: 2 }
        : { top: -8, borderLeftWidth: 2, borderTopWidth: 2 };
  return <div data-speech-bubble data-diary-house-question={dataHouseQuestion ? "true" : undefined} style={{ position: "absolute", zIndex: 200, display: "flex", flexDirection: "column", borderRadius: 16,
    border: `2px solid ${borderColor}`, background, boxShadow: "0 20px 25px -5px rgba(0,0,0,.1), 0 8px 10px -6px rgba(0,0,0,.1)", boxSizing: "border-box", ...style }}>
    {children}
    {tail && <span aria-hidden="true" data-speech-tail data-offscreen-caret={offscreenCaret} style={{ position: "absolute", width: 16, height: 16, boxSizing: "border-box", transform: "rotate(45deg)",
      borderStyle: "solid", borderColor, borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0, borderLeftWidth: 0, background: "black", ...edge, ...tail.style }} />}
  </div>;
}
