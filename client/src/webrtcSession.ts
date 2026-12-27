import {
  ChunkAssembler,
  MediaKind,
  VIEWER_TIMEOUT_MS,
  WS_FALLBACK_MS,
  shouldFallbackToWebSocket,
  viewerConnectTimedOut,
} from "./webrtcTransport";
import { desktopAudioContext, unlockDesktopAudio } from "./desktopAudio";
import { classifyWebrtcJson, mixerWarningText } from "./desktopUi";
import {
  ICE_GRACE_MS,
  createBufferSourcePlayer,
  createDesktopAudioPlayer,
  iceStateFailed,
  iceStateNeedsGrace,
  parsePcm16Frame,
  streamStalled,
  videoStalled,
  type PcmPlayer,
} from "./webrtcAudio";
import {
  annexBHasIdrSpsPps,
  annexBToAvcc,
  avcDecoderDescription,
  avcDescriptionKey,
  canUseWebCodecs,
  codecFromSps,
  h264DecodeFailureCount,
  h264DecodePlan,
  mediaDecodeTarget,
  nextH264DecodeFailure,
  parseH264Frame,
  shouldReuseH264Decoder,
} from "./webrtcVideo";

export interface WebrtcViewerHandle {
  close: () => void;
  send: (payload: unknown) => void;
  setMaster: (volume: number, muted: boolean) => void;
}

export async function attachWebrtcViewer(options: {
  sessionId: string;
  canvas: HTMLCanvasElement;
  viewOnly: boolean;
  onLive: () => void;
  onDisconnect: () => void;
  onMixer: (payload: unknown) => void;
  onMixerError?: (message: string) => void;
  onError: (message: string) => void;
  onTransport?: (mode: "webrtc" | "ws") => void;
  onStats?: (stats: { fps: number; mbps: number; codec: string }) => void;
  onStall?: () => void;
  onFrame?: () => void;
  onSessionGone?: () => void;
  onCodec?: (codec: string, reason?: string) => void;
  quality?: number;
  monitor?: string;
  master?: number;
  muted?: boolean;
}): Promise<WebrtcViewerHandle> {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${proto}://${window.location.host}/ws/webrtc?sessionId=${encodeURIComponent(options.sessionId)}`);
  socket.binaryType = "arraybuffer";
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("desktop");
  channel.binaryType = "arraybuffer";
  const assembler = new ChunkAssembler();
  let audioCtx: AudioContext | null = desktopAudioContext();
  let gain: GainNode | null = null;
  let player: PcmPlayer | null = null;
  let frames = 0;
  let bytes = 0;
  let statsAt = Date.now();
  let live = false;
  let closed = false;
  let transport: "webrtc" | "ws" = "webrtc";
  let codec = "JPEG";
  let decoder: VideoDecoder | null = null;
  let decoderReady = false;
  let decoderFailed = !canUseWebCodecs();
  let configuredCodec = "";
  let configuredDescriptionKey = "";
  let waitingForKeyframe = true;
  let decodeFailures = 0;
  const startedAt = Date.now();
  let lastBeat = Date.now();
  let lastVideo = 0;
  let iceGraceTimer: number | null = null;
  const noteBeat = () => {
    lastBeat = Date.now();
  };
  const noteVideo = () => {
    lastVideo = Date.now();
    noteBeat();
    options.onFrame?.();
    if (!live) markLive(transport);
  };
  const clearIceGrace = () => {
    if (iceGraceTimer == null) return;
    window.clearTimeout(iceGraceTimer);
    iceGraceTimer = null;
  };
  const scheduleIceGrace = () => {
    if (closed || iceGraceTimer != null) return;
    iceGraceTimer = window.setTimeout(() => {
      iceGraceTimer = null;
      if (closed || !live) return;
      if (iceStateNeedsGrace(pc.iceConnectionState) || iceStateFailed(pc.iceConnectionState) || pc.connectionState === "disconnected" || pc.connectionState === "failed") {
        options.onStall?.();
      }
    }, ICE_GRACE_MS);
  };

  const handleJson = (payload: { type?: string; codec?: string; reason?: string; error?: string }) => {
    const kind = classifyWebrtcJson(payload);
    if (kind === "mixer" || kind === "mixer-warning") {
      options.onMixer(payload);
      const warning = mixerWarningText(payload);
      if (warning) options.onMixerError?.(warning);
      return;
    }
    if (kind === "heartbeat" || kind === "codec") noteBeat();
    if (kind === "codec" && payload.codec) options.onCodec?.(payload.codec, payload.reason);
    if (kind === "fatal-error" && payload.error) options.onError(payload.error);
  };

  const markLive = (mode: "webrtc" | "ws") => {
    if (closed) return;
    transport = mode;
    options.onTransport?.(mode);
    if (!live) {
      live = true;
      sendControl({ type: "keyframe" });
    }
    options.onLive();
  };

  const sendSignal = (payload: unknown) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };

  const sendControl = (payload: unknown) => {
    const text = JSON.stringify(payload);
    if (transport === "ws" || channel.readyState !== "open") {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
      return;
    }
    channel.send(text);
  };

  const enableWsFallback = () => {
    if (closed || channel.readyState === "open") return;
    transport = "ws";
    options.onTransport?.("ws");
    sendSignal({ type: "transport", mode: "ws" });
    sendControl({ type: "keyframe" });
  };

  const noteFrame = (payloadBytes: number, nextCodec: string) => {
    codec = nextCodec;
    frames += 1;
    bytes += payloadBytes;
    noteVideo();
    const now = Date.now();
    if (now - statsAt >= 1000) {
      const elapsed = (now - statsAt) / 1000;
      options.onStats?.({ fps: frames / elapsed, mbps: (bytes * 8) / elapsed / 1_000_000, codec });
      frames = 0;
      bytes = 0;
      statsAt = now;
    }
  };

  const ensureAudio = () => {
    audioCtx = desktopAudioContext() ?? unlockDesktopAudio();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    if (!gain) {
      gain = audioCtx.createGain();
      gain.gain.value = 1;
      gain.connect(audioCtx.destination);
    }
    if (!player && gain) {
      player = createBufferSourcePlayer(audioCtx, gain);
      void createDesktopAudioPlayer(audioCtx, gain).then((next) => {
        if (closed) {
          next.close();
          return;
        }
        player?.close();
        player = next;
      });
    }
    return audioCtx;
  };

  const playPcm = (payload: Uint8Array) => {
    const packet = parsePcm16Frame(payload);
    if (!packet) return;
    ensureAudio();
    player?.play(packet);
  };

  const drawVideoFrame = (frame: VideoFrame) => {
    decodeFailures = h264DecodeFailureCount(decodeFailures, "decoded");
    const canvas = options.canvas;
    canvas.width = frame.displayWidth || frame.codedWidth;
    canvas.height = frame.displayHeight || frame.codedHeight;
    canvas.getContext("2d")?.drawImage(frame, 0, 0);
    frame.close();
    noteVideo();
  };

  const resetDecoder = () => {
    decoderReady = false;
    configuredCodec = "";
    configuredDescriptionKey = "";
    waitingForKeyframe = true;
    try {
      decoder?.close();
    } catch {
      // ignore
    }
    decoder = null;
  };

  const failDecode = (reason: string) => {
    const next = nextH264DecodeFailure(decodeFailures, reason);
    decodeFailures = next.consecutive;
    resetDecoder();
    sendControl({ type: "keyframe" });
    if (next.fallback) {
      decoderFailed = true;
      sendControl({ type: "fallback-jpeg", reason: next.reason });
    }
  };

  const ensureDecoder = (annexB: Uint8Array) => {
    if (decoderFailed || !canUseWebCodecs()) return null;
    const description = avcDecoderDescription(annexB);
    const nextCodec = codecFromSps(annexB);
    const nextDescriptionKey = avcDescriptionKey(description);
    if (
      decoder &&
      shouldReuseH264Decoder({
        decoderReady,
        configuredCodec,
        nextCodec,
        configuredDescriptionKey,
        nextDescriptionKey,
      })
    ) {
      return decoder;
    }
    try {
      decoder?.close();
    } catch {
      // ignore
    }
    decoder = new VideoDecoder({
      output: drawVideoFrame,
      error: (err) => {
        failDecode(err?.message || String(err) || "VideoDecoder error");
      },
    });
    const config: VideoDecoderConfig = {
      codec: nextCodec,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    };
    if (description) config.description = description;
    decoder.configure(config);
    configuredCodec = nextCodec;
    configuredDescriptionKey = nextDescriptionKey;
    decoderReady = true;
    return decoder;
  };

  const drawH264 = (payload: Uint8Array) => {
    const frame = parseH264Frame(payload);
    if (!frame) return;
    if (decoderFailed) {
      sendControl({ type: "keyframe" });
      return;
    }
    const plan = h264DecodePlan({ decoderReady, waitingForKeyframe, annexB: frame.annexB });
    if (plan.action === "wait-keyframe") {
      sendControl({ type: "keyframe" });
      return;
    }
    waitingForKeyframe = false;
    const active = !decoderReady || annexBHasIdrSpsPps(frame.annexB) ? ensureDecoder(frame.annexB) : decoder;
    if (!active || !decoderReady) return;
    const data = annexBToAvcc(frame.annexB);
    if (data.byteLength === 0 && !annexBHasIdrSpsPps(frame.annexB)) return;
    try {
      active.decode(
        new EncodedVideoChunk({
          type: annexBHasIdrSpsPps(frame.annexB) || frame.keyframe ? "key" : "delta",
          timestamp: frame.timestampMs * 1000,
          data: data.byteLength > 0 ? data : frame.annexB,
        }),
      );
      decodeFailures = h264DecodeFailureCount(decodeFailures, "queued");
      codec = "H.264";
      frames += 1;
      bytes += payload.byteLength;
      const now = Date.now();
      if (now - statsAt >= 1000) {
        const elapsed = (now - statsAt) / 1000;
        options.onStats?.({ fps: frames / elapsed, mbps: (bytes * 8) / elapsed / 1_000_000, codec });
        frames = 0;
        bytes = 0;
        statsAt = now;
      }
    } catch (err) {
      failDecode(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMedia = (raw: ArrayBuffer | Uint8Array) => {
    const packet = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const frame = assembler.push(packet);
    if (!frame) return;
    if (frame.kind === MediaKind.json) {
      try {
        handleJson(JSON.parse(new TextDecoder().decode(frame.payload)) as { type?: string; codec?: string; reason?: string; error?: string });
      } catch {
        // Ignore malformed mixer payloads.
      }
      return;
    }
    const target = mediaDecodeTarget(frame.kind);
    if (target === "audio") {
      bytes += frame.payload.byteLength;
      playPcm(frame.payload);
      return;
    }
    if (target === "h264") {
      drawH264(frame.payload);
      return;
    }
    if (target === "jpeg") {
      drawJpeg(options.canvas, frame.payload);
      noteFrame(frame.payload.byteLength, "JPEG");
    }
  };

  channel.onopen = () => markLive("webrtc");
  channel.onclose = () => {
    if (closed) return;
    if (live) {
      if (options.onStall) options.onStall();
      else options.onDisconnect();
    }
  };
  channel.onmessage = (msg) => {
    if (typeof msg.data === "string") {
      try {
        handleJson(JSON.parse(msg.data) as { type?: string; codec?: string; reason?: string; error?: string });
      } catch {
        // ignore
      }
      return;
    }
    handleMedia(msg.data as ArrayBuffer);
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal({ type: "ice", candidate: event.candidate });
  };
  pc.oniceconnectionstatechange = () => {
    if (shouldFallbackToWebSocket({ dataChannelOpen: channel.readyState === "open", elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsFallback();
    }
    if (!live) return;
    if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
      clearIceGrace();
      return;
    }
    if (iceStateNeedsGrace(pc.iceConnectionState)) {
      scheduleIceGrace();
      return;
    }
    if (iceStateFailed(pc.iceConnectionState)) options.onStall?.();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected" && channel.readyState === "open") markLive("webrtc");
    if ((pc.connectionState === "failed" || pc.connectionState === "disconnected") && !live) {
      enableWsFallback();
      return;
    }
    if (!live || transport !== "webrtc") return;
    if (pc.connectionState === "connected") {
      clearIceGrace();
      return;
    }
    if (pc.connectionState === "disconnected") {
      scheduleIceGrace();
      enableWsFallback();
      return;
    }
    if (pc.connectionState === "failed") {
      options.onStall?.();
      enableWsFallback();
    }
  };

  socket.onmessage = async (event) => {
    if (event.data instanceof ArrayBuffer) {
      handleMedia(event.data);
      return;
    }
    const msg = JSON.parse(String(event.data)) as {
      type?: string;
      sdp?: string;
      candidate?: RTCIceCandidateInit;
      error?: string;
      mode?: string;
      codec?: string;
      reason?: string;
    };
    if (msg.type === "hello") {
      sendControl({ type: "config", monitor: options.monitor ?? "all", quality: options.quality ?? 6, fps: 30 });
      sendControl({ type: "keyframe" });
      if (!canUseWebCodecs()) sendControl({ type: "fallback-jpeg", reason: "WebCodecs VideoDecoder unavailable" });
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendSignal({ type: "offer", sdp: offer.sdp });
      return;
    }
    if (msg.type === "answer" && msg.sdp) {
      await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      return;
    }
    if (msg.type === "ice" && msg.candidate) {
      await pc.addIceCandidate(msg.candidate);
      return;
    }
    if (msg.type === "transport" && msg.mode === "ws") {
      transport = "ws";
      options.onTransport?.("ws");
      return;
    }
    handleJson(msg);
  };
  socket.onerror = () => {
    if (!live) options.onError("WebRTC signaling failed");
  };
  socket.onclose = (event) => {
    if (closed) return;
    if (event.code === 4404) {
      options.onSessionGone?.();
      if (!live) options.onError("WebRTC session not found");
      else options.onStall?.();
      return;
    }
    if (!live) options.onError("WebRTC signaling closed before the viewer connected");
    else if (options.onStall) options.onStall();
    else options.onDisconnect();
  };

  const pingTimer = window.setInterval(() => {
    sendControl({ type: "ping" });
    if (!live) return;
    const now = Date.now();
    if (videoStalled({ now, lastVideo }) || streamStalled({ now, lastBeat })) {
      options.onStats?.({ fps: 0, mbps: 0, codec });
      options.onStall?.();
    }
  }, 1000);
  const fallbackTimer = window.setTimeout(() => {
    if (shouldFallbackToWebSocket({ dataChannelOpen: channel.readyState === "open", elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsFallback();
    }
  }, WS_FALLBACK_MS);
  const viewerTimer = window.setTimeout(() => {
    if (viewerConnectTimedOut({ live, elapsedMs: Date.now() - startedAt })) {
      options.onError("WebRTC viewer timed out before video started. Retry or fall back to VNC.");
    }
  }, VIEWER_TIMEOUT_MS);

  const canvas = options.canvas;
  const sendInput = (payload: unknown) => {
    if (options.viewOnly) return;
    sendControl(payload);
  };
  const onMove = (event: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height);
    sendInput({ type: "mouse", x, y });
  };
  const onDown = (event: MouseEvent) => sendInput({ type: "button", button: event.button, down: true });
  const onUp = (event: MouseEvent) => sendInput({ type: "button", button: event.button, down: false });
  canvas.addEventListener("mousemove", onMove);
  canvas.addEventListener("mousedown", onDown);
  canvas.addEventListener("mouseup", onUp);

  return {
    send: (payload: unknown) => {
      const msg = payload as { type?: string };
      if (msg?.type === "config") resetDecoder();
      sendControl(payload);
    },
    setMaster: (_volume: number, _muted: boolean) => {
      ensureAudio();
      if (gain) gain.gain.setTargetAtTime(1, audioCtx?.currentTime ?? 0, 0.015);
    },
    close: () => {
      closed = true;
      window.clearInterval(pingTimer);
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(viewerTimer);
      clearIceGrace();
      player?.close();
      player = null;
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mousedown", onDown);
      canvas.removeEventListener("mouseup", onUp);
      try {
        decoder?.close();
      } catch {
        // ignore
      }
      try {
        channel.close();
      } catch {
        // ignore
      }
      pc.close();
      socket.close();
      try {
        gain?.disconnect();
      } catch {
        // ignore
      }
    },
  };
}

function drawJpeg(canvas: HTMLCanvasElement, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "image/jpeg" });
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.onload = () => {
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext("2d")?.drawImage(image, 0, 0);
    URL.revokeObjectURL(url);
  };
  image.src = url;
}
