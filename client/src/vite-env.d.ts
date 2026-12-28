/// <reference types="vite/client" />

interface VideoDecoderConfig {
  codec: string;
  description?: BufferSource;
  hardwareAcceleration?: "no-preference" | "prefer-hardware" | "prefer-software";
  optimizeForLatency?: boolean;
}

interface VideoDecoderInit {
  output: (frame: VideoFrame) => void;
  error: (error: DOMException) => void;
}

declare class VideoDecoder {
  constructor(init: VideoDecoderInit);
  configure(config: VideoDecoderConfig): void;
  decode(chunk: EncodedVideoChunk): void;
  close(): void;
}

interface EncodedVideoChunkInit {
  type: "key" | "delta";
  timestamp: number;
  data: BufferSource;
}

declare class EncodedVideoChunk {
  constructor(init: EncodedVideoChunkInit);
}

interface VideoFrame {
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly codedWidth: number;
  readonly codedHeight: number;
  close(): void;
}
