import type { SVGProps } from "react";

export interface StudioIconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

function Icon({ size = 15, children, ...props }: StudioIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function PlayIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M6.2 4.3 15.6 10l-9.4 5.7V4.3Z" fill="currentColor" stroke="currentColor" strokeWidth={1.2} />
    </Icon>
  );
}

export function PauseIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="5.2" y="4.2" width="3.2" height="11.6" rx="0.9" fill="currentColor" stroke="none" />
      <rect x="11.6" y="4.2" width="3.2" height="11.6" rx="0.9" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function PrevSceneIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 4.5v11" />
      <path d="M10.5 5 5.5 10l5 5" />
      <path d="M16 5 11 10l5 5" />
    </Icon>
  );
}

export function NextSceneIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M16 4.5v11" />
      <path d="M9.5 5 14.5 10l-5 5" />
      <path d="M4 5 9 10l-5 5" />
    </Icon>
  );
}

export function PrevBeatIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M5 4.8v10.4" />
      <path d="M14.8 5.2 7.8 10l7 4.8V5.2Z" fill="currentColor" stroke="currentColor" strokeWidth={1.1} />
    </Icon>
  );
}

export function NextBeatIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M15 4.8v10.4" />
      <path d="M5.2 5.2 12.2 10l-7 4.8V5.2Z" fill="currentColor" stroke="currentColor" strokeWidth={1.1} />
    </Icon>
  );
}

export function StepBack1sIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M10.5 5.2 5.5 10l5 4.8" />
      <path d="M15.2 5.2 10.2 10l5 4.8" />
    </Icon>
  );
}

export function StepForward1sIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M9.5 5.2 14.5 10l-5 4.8" />
      <path d="M4.8 5.2 9.8 10l-5 4.8" />
    </Icon>
  );
}

export function StepBackFrameIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M7.2 5v10" />
      <path d="M13.5 5.5 8.8 10l4.7 4.5" />
    </Icon>
  );
}

export function StepForwardFrameIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M12.8 5v10" />
      <path d="M6.5 5.5 11.2 10l-4.7 4.5" />
    </Icon>
  );
}

export function MarkInIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M9 4H5.5v12H9" />
      <path d="M15 10H9.5" />
      <path d="m11.8 7.5-2.5 2.5 2.5 2.5" />
    </Icon>
  );
}

export function MarkOutIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M11 4h3.5v12H11" />
      <path d="M5 10h5.5" />
      <path d="m8.2 7.5 2.5 2.5-2.5 2.5" />
    </Icon>
  );
}

export function ClearRangeIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M5 4.5H3.5v11H5" />
      <path d="M15 4.5h1.5v11H15" />
      <path d="m7.5 7.5 5 5" />
      <path d="m12.5 7.5-5 5" />
    </Icon>
  );
}

export function IncludeIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="6.8" />
      <path d="m7 10.2 2.1 2.1 4-4.3" />
    </Icon>
  );
}

export function ExcludeIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="6.8" />
      <path d="m7.3 7.3 5.4 5.4" />
      <path d="m12.7 7.3-5.4 5.4" />
    </Icon>
  );
}

export function MuteIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 8v4h3l4 3.2V4.8L6.5 8h-3Z" />
      <path d="m13.5 7.8 3.5 4.4" />
      <path d="m17 7.8-3.5 4.4" />
    </Icon>
  );
}

export function VolumeIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 8v4h3l4 3.2V4.8L6.5 8h-3Z" />
      <path d="M13.3 7.3a3.6 3.6 0 0 1 0 5.4" />
      <path d="M15.4 5.1a6.4 6.4 0 0 1 0 9.8" />
    </Icon>
  );
}

export function SpeedIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 13.5a6.5 6.5 0 1 1 12 0" />
      <path d="M10 13.5 13.4 8.5" />
      <circle cx="10" cy="13.5" r="1.2" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function FitIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 10h13" />
      <path d="m6.5 7-3 3 3 3" />
      <path d="m13.5 7 3 3-3 3" />
    </Icon>
  );
}

export function RecenterIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <circle cx="10" cy="10" r="4.8" />
      <path d="M10 2.5v3" />
      <path d="M10 14.5v3" />
      <path d="M2.5 10h3" />
      <path d="M14.5 10h3" />
    </Icon>
  );
}

export function AutoScrollIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M10 3.5v13" />
      <path d="M4.5 7.5 10 3.5l5.5 4" />
      <path d="M4.5 13h11" />
    </Icon>
  );
}

export function FullscreenIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 8V4h4" />
      <path d="M16 8V4h-4" />
      <path d="M4 12v4h4" />
      <path d="M16 12v4h-4" />
    </Icon>
  );
}

export function TasksIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 5.5h2" />
      <path d="M9 5.5h7" />
      <path d="M4 10h2" />
      <path d="M9 10h7" />
      <path d="M4 14.5h2" />
      <path d="M9 14.5h7" />
    </Icon>
  );
}

export function ChaptersIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="4" width="13" height="3.2" rx="0.9" />
      <rect x="3.5" y="8.8" width="8.5" height="3.2" rx="0.9" />
      <rect x="3.5" y="13.6" width="11" height="2.8" rx="0.9" />
    </Icon>
  );
}

export function ExportIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M10 13V4" />
      <path d="m6.5 7.5 3.5-3.5 3.5 3.5" />
      <path d="M4 13.5v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-2" />
    </Icon>
  );
}

export function OpsIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 6h12" />
      <circle cx="7.5" cy="6" r="1.6" fill="rgb(var(--surface))" />
      <path d="M4 10h12" />
      <circle cx="13" cy="10" r="1.6" fill="rgb(var(--surface))" />
      <path d="M4 14h12" />
      <circle cx="8.8" cy="14" r="1.6" fill="rgb(var(--surface))" />
    </Icon>
  );
}

export function RefreshIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M15.8 9.2A5.8 5.8 0 1 0 14.2 14" />
      <path d="M16 4.5v4.7h-4.7" />
    </Icon>
  );
}

export function CheckIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="m4.8 10.4 3.4 3.4 7-7.4" />
    </Icon>
  );
}

export function AlertIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M10 3.4 17 15.8H3L10 3.4Z" />
      <path d="M10 8v3.6" />
      <circle cx="10" cy="13.8" r="0.6" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function SearchIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <circle cx="9" cy="9" r="5.2" />
      <path d="m13 13 3.5 3.5" />
    </Icon>
  );
}

export function FilterIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 4.8h13l-5 5.6v4.6l-3-1.4v-3.2l-5-5.6Z" />
    </Icon>
  );
}

export function CloseIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="m5.5 5.5 9 9" />
      <path d="m14.5 5.5-9 9" />
    </Icon>
  );
}

export function ChevronRightIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="m7.8 5.5 4.5 4.5-4.5 4.5" />
    </Icon>
  );
}

export function ChevronDownIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="m5.5 7.8 4.5 4.5 4.5-4.5" />
    </Icon>
  );
}

export function ArrowLeftIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M15.5 10H4.8" />
      <path d="m9.2 5.5-4.5 4.5 4.5 4.5" />
    </Icon>
  );
}

export function MenuIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 6h12" />
      <path d="M4 10h12" />
      <path d="M4 14h12" />
    </Icon>
  );
}

export function TagIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M3.8 10.2V4.5h5.7l6.7 6.7-5.7 5.7-6.7-6.7Z" />
      <circle cx="7.1" cy="7.1" r="0.9" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function AudioIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 10v0" />
      <path d="M7 7v6" />
      <path d="M10 4.5v11" />
      <path d="M13 7v6" />
      <path d="M16 9v2" />
    </Icon>
  );
}

export function ImageIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="4.5" width="13" height="11" rx="1.4" />
      <circle cx="7.4" cy="8.2" r="1.1" fill="currentColor" stroke="none" />
      <path d="m4.5 14 3.8-3.8 2.8 2.6 2.2-2 2.2 2.2" />
    </Icon>
  );
}

export function KeyboardIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="2.8" y="5" width="14.4" height="10" rx="1.5" />
      <path d="M5.5 8.5h1" />
      <path d="M8.5 8.5h1" />
      <path d="M11.5 8.5h1" />
      <path d="M14 8.5h.6" />
      <path d="M6 12h8" />
    </Icon>
  );
}

export function DownloadIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M10 4v8.8" />
      <path d="m6.5 9.5 3.5 3.5 3.5-3.5" />
      <path d="M4 15.5h12" />
    </Icon>
  );
}

export function ScissorsIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <circle cx="6.2" cy="6.2" r="2" />
      <circle cx="6.2" cy="13.8" r="2" />
      <path d="m7.9 7.5 8.1 5.3" />
      <path d="m7.9 12.5 8.1-5.3" />
    </Icon>
  );
}

export function CopyIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="7.2" y="7.2" width="9" height="9" rx="1.4" />
      <path d="M5 12.8H4.6a1.4 1.4 0 0 1-1.4-1.4V4.6a1.4 1.4 0 0 1 1.4-1.4h6.8a1.4 1.4 0 0 1 1.4 1.4V5" />
    </Icon>
  );
}

export function UndoIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M7.5 5.5 3.8 9.2l3.7 3.7" />
      <path d="M4.2 9.2h7.6a4.2 4.2 0 1 1 0 8.4H9.5" />
    </Icon>
  );
}

export function RedoIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="M12.5 5.5 16.2 9.2l-3.7 3.7" />
      <path d="M15.8 9.2H8.2a4.2 4.2 0 1 0 0 8.4h2.3" />
    </Icon>
  );
}

export function PanelLeftIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="4" width="14" height="12" rx="1.8" />
      <path d="M7.6 4v12" />
    </Icon>
  );
}

export function PanelRightIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="4" width="14" height="12" rx="1.8" />
      <path d="M12.4 4v12" />
    </Icon>
  );
}

export function StageFocusIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="3" y="4.5" width="14" height="11" rx="1.8" />
      <path d="M7 8.5 5.3 10 7 11.5" />
      <path d="M13 8.5 14.7 10 13 11.5" />
    </Icon>
  );
}

export function SparklesIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <path d="m10 3.2 1.5 4.3 4.3 1.5-4.3 1.5L10 14.8l-1.5-4.3L4.2 9l4.3-1.5L10 3.2Z" />
      <path d="M15.4 13.6v2.6" />
      <path d="M14.1 14.9h2.6" />
    </Icon>
  );
}

export function StopIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="5.2" y="5.2" width="9.6" height="9.6" rx="1.4" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function LockIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="4.8" y="9" width="10.4" height="7" rx="1.5" />
      <path d="M7.2 9V6.8a2.8 2.8 0 0 1 5.6 0V9" />
    </Icon>
  );
}

export function MicIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <rect x="7.4" y="3.5" width="5.2" height="8" rx="2.6" />
      <path d="M5 9.8a5 5 0 0 0 10 0" />
      <path d="M10 14.8v2.2" />
      <path d="M7.4 17h5.2" />
    </Icon>
  );
}

export function CoinsIcon(props: StudioIconProps) {
  return (
    <Icon {...props}>
      <ellipse cx="10" cy="6.2" rx="5.5" ry="2.2" />
      <path d="M4.5 6.2v3.6c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V6.2" />
      <path d="M4.5 9.8v3.6c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V9.8" />
    </Icon>
  );
}
