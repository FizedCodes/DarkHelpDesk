import type { ReactNode } from "react";

export type RdIconName =
  | "power"
  | "refresh"
  | "zoomMode"
  | "zoomIn"
  | "zoomOut"
  | "fit"
  | "fullscreen"
  | "fps"
  | "display"
  | "single"
  | "dual"
  | "mixer"
  | "quality"
  | "camera"
  | "clipboard"
  | "keyboard"
  | "cursor"
  | "mic"
  | "speaker"
  | "eye"
  | "more";

const ICON_PATHS: Record<RdIconName, string[]> = {
  power: ["M12 3v8", "M6.3 6.3a8 8 0 1 0 11.4 0"],
  refresh: ["M20 11a8 8 0 1 0-2.3 5.7", "M20 4v7h-7"],
  zoomMode: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16 16l5 5"],
  zoomIn: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16 16l5 5", "M11 8v6", "M8 11h6"],
  zoomOut: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16 16l5 5", "M8 11h6"],
  fit: ["M9 4H4v5", "M15 4h5v5", "M9 20H4v-5", "M15 20h5v-5"],
  fullscreen: ["M4 8V4h4", "M20 8V4h-4", "M4 16v4h4", "M20 16v4h-4"],
  fps: ["M4 15a8 8 0 1 1 16 0", "M12 15l4-4"],
  display: ["M3 5h18v11H3z", "M8 20h8", "M12 16v4"],
  single: ["M4 5h16v14H4z"],
  dual: ["M3 5h8v14H3z", "M13 5h8v14h-8z"],
  mixer: ["M4 7h16", "M4 17h16", "M9 5v4", "M15 15v4"],
  quality: ["M5 19v-3", "M10 19v-7", "M15 19V9", "M20 19V5"],
  camera: ["M3 8h4l2-3h6l2 3h4v11H3z", "M12 11a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
  clipboard: ["M6 5h12v16H6z", "M9 3h6v4H9z"],
  keyboard: ["M2 7h20v10H2z", "M6 11h.01", "M10 11h.01", "M14 11h.01", "M18 11h.01", "M7 15h10"],
  cursor: ["M5 3l14 8-6 2 4 7-3 1-4-7-5 4z"],
  mic: ["M9 3h6v11a3 3 0 0 1-6 0z", "M5 11a7 7 0 0 0 14 0", "M12 18v3"],
  speaker: ["M4 9h4l5-4v14l-5-4H4z", "M16 9a4 4 0 0 1 0 6"],
  eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
};

export function RdIcon({ name }: { name: RdIconName }) {
  return (
    <svg className="rd-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON_PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export function RdChip({
  icon,
  label,
  title,
  pressed,
  accent,
  disabled,
  onClick,
  children,
}: {
  icon?: RdIconName;
  label?: string;
  title?: string;
  pressed?: boolean;
  accent?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`rd-chip ${pressed ? "is-on" : ""} ${accent ? "is-accent" : ""}`}
      aria-pressed={pressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon ? <RdIcon name={icon} /> : null}
      {label ? <span>{label}</span> : null}
      {children}
    </button>
  );
}
