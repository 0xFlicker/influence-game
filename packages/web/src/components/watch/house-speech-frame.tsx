import type { CSSProperties, ReactNode } from "react";

/** Stateless House speech chrome, usable by retained renderers without app providers or CSS. */
export function HouseSpeechFrame({ children, style, tail }: {
  children: ReactNode;
  style?: CSSProperties;
  tail?: { side: "left" | "top" | "bottom"; style: CSSProperties };
}) {
  const edge: CSSProperties = tail?.side === "left" ? { left: -8, borderLeftWidth: 2, borderBottomWidth: 2 }
    : tail?.side === "bottom" ? { bottom: -8, borderRightWidth: 2, borderBottomWidth: 2 }
      : { top: -8, borderLeftWidth: 2, borderTopWidth: 2 };
  return <div data-speech-bubble style={{ position: "absolute", zIndex: 200, display: "flex", flexDirection: "column", borderRadius: 16,
    border: "2px solid rgba(255,255,255,.6)", background: "rgba(0,0,0,.85)", boxShadow: "0 20px 25px -5px rgba(0,0,0,.1), 0 8px 10px -6px rgba(0,0,0,.1)", boxSizing: "border-box", ...style }}>
    {children}
    {tail && <span aria-hidden="true" data-speech-tail style={{ position: "absolute", width: 16, height: 16, boxSizing: "border-box", transform: "rotate(45deg)",
      borderStyle: "solid", borderColor: "rgba(255,255,255,.6)", borderWidth: 0, background: "black", ...edge, ...tail.style }} />}
  </div>;
}
