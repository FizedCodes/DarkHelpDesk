/** Mic button follows the streamer's real capture state once the choice is acked. */
export function micButtonCapture(options: {
  micOn?: boolean;
  micAck?: boolean;
  held: boolean;
  previous: boolean;
  saved?: boolean;
  payloadCapture?: boolean;
}): boolean {
  if (typeof options.micOn === "boolean" && (options.micAck || !options.held)) return options.micOn;
  if (options.held) return options.previous;
  if (typeof options.saved === "boolean") return options.saved;
  return options.payloadCapture ?? options.previous;
}
