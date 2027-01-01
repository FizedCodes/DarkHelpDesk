export interface PipVideoSupport {
  supported: boolean;
  reason: string;
}

export function pipVideoSupport(options?: {
  pipVideoEnabled?: boolean;
  hasTrackGenerator?: boolean;
  hasVideoTrackGenerator?: boolean;
  pictureInPictureEnabled?: boolean;
}): PipVideoSupport {
  if (options?.pipVideoEnabled === false) {
    return { supported: false, reason: "pip-video kill switch" };
  }
  const trackGenerator = options?.hasTrackGenerator
    ?? (typeof globalThis !== "undefined" && "MediaStreamTrackGenerator" in globalThis);
  const videoTrackGenerator = options?.hasVideoTrackGenerator
    ?? (typeof globalThis !== "undefined" && "VideoTrackGenerator" in globalThis);
  if (!trackGenerator && !videoTrackGenerator) {
    return { supported: false, reason: "track generator unavailable" };
  }
  return { supported: true, reason: "" };
}

export function pipFallbackUsesCanvas(support: PipVideoSupport): boolean {
  return !support.supported;
}

type TrackGeneratorLike = {
  writable: WritableStream<VideoFrame>;
};

export function createPipVideoTrack(): { track: MediaStreamTrack; write: (frame: VideoFrame) => void; close: () => void } | null {
  const media = globalThis as typeof globalThis & {
    MediaStreamTrackGenerator?: new (init: { kind: "video" }) => MediaStreamTrack & TrackGeneratorLike;
    VideoTrackGenerator?: new () => { track: MediaStreamTrack; writable: WritableStream<VideoFrame> };
  };
  try {
    if (typeof media.MediaStreamTrackGenerator === "function") {
      const generator = new media.MediaStreamTrackGenerator({ kind: "video" });
      const writer = generator.writable.getWriter();
      return {
        track: generator,
        write: (frame) => {
          void writer.write(frame).catch(() => undefined);
        },
        close: () => {
          void writer.close().catch(() => undefined);
          generator.stop();
        },
      };
    }
    if (typeof media.VideoTrackGenerator === "function") {
      const generator = new media.VideoTrackGenerator();
      const writer = generator.writable.getWriter();
      return {
        track: generator.track,
        write: (frame) => {
          void writer.write(frame).catch(() => undefined);
        },
        close: () => {
          void writer.close().catch(() => undefined);
          generator.track.stop();
        },
      };
    }
  } catch {
    return null;
  }
  return null;
}

export async function requestViewerPip(video: HTMLVideoElement | null): Promise<boolean> {
  if (!video) return false;
  const doc = document as Document & { pictureInPictureEnabled?: boolean };
  if (!doc.pictureInPictureEnabled || typeof video.requestPictureInPicture !== "function") return false;
  try {
    if (video.readyState < 2) {
      await video.play().catch(() => undefined);
    }
    await video.requestPictureInPicture();
    return true;
  } catch {
    return false;
  }
}
