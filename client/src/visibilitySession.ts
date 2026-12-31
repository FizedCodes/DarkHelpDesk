export const HIDDEN_VIDEO_QUEUE_MAX = 2;

export function shouldPauseDecode(hidden: boolean, hiddenTabEnabled: boolean): boolean {
  return hiddenTabEnabled && hidden;
}

export function shouldKeepTransport(hidden: boolean, hiddenTabEnabled: boolean): boolean {
  return hiddenTabEnabled && hidden;
}

export function shouldIgnoreLivenessWhileHidden(options: {
  hidden: boolean;
  hiddenTabEnabled: boolean;
}): boolean {
  return options.hiddenTabEnabled && options.hidden;
}

export function dropHiddenBacklog<T>(queue: T[], max = HIDDEN_VIDEO_QUEUE_MAX): T[] {
  if (queue.length <= max) return queue;
  return queue.slice(queue.length - max);
}

export function visibilityResumeAction(options: { wasHidden: boolean; visible: boolean }): {
  resync: boolean;
  dropBacklog: boolean;
} {
  const resync = options.wasHidden && options.visible;
  return { resync, dropBacklog: resync };
}
