export const ACTION_OUTPUT_MIN_WIDTH = 320;
export const ACTION_OUTPUT_MAX_WIDTH = 760;
export const ACTION_OUTPUT_DEFAULT_WIDTH = 480;

export function clampActionOutputWidth(width: number): number {
  if (!Number.isFinite(width)) return ACTION_OUTPUT_DEFAULT_WIDTH;
  return Math.min(ACTION_OUTPUT_MAX_WIDTH, Math.max(ACTION_OUTPUT_MIN_WIDTH, Math.round(width)));
}
