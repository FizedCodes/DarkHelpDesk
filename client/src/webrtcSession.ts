import {
  ChunkAssembler,
  MediaKind,
  VIEWER_TIMEOUT_MS,
  WS_FALLBACK_MS,
  shouldFallbackToWebSocket,
  viewerConnectTimedOut,
} from "./webrtcTransport";
import { desktopAudioContext, unlockDesktopAudio } from "./desktopAudio";

export interface WebrtcViewerHandle {
  close: () => void;
  send: (payload: unknown) => void;
}

export async function attachWebrtcViewer(options: {
  sessionId: string;
  canvas: HTMLCanvasElement;
  viewOnly: boolean;
  onLive: () => void;
  onDisconnect: () => void;
  onMixer: (payload: unknown) => void;
  onError: (message: string) => void;
  onTransport?: (mode: "webrtc" | "ws") => void;
  onStats?: (stats: { fps: number; mbps: number }) => void;
  quality?: number;
  monitor?: string;
}): Promise<WebrtcViewerHandle> {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${proto}://${window.location.host}/ws/webrtc?sessionId=${encodeURIComponent(options.sessionId)}`);
  socket.binaryType = "arraybuffer";
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("desktop");
  channel.binaryType = "arraybuffer";
  const assembler = new ChunkAssembler();
  let audioCtx: AudioContext | null = desktopAudioContext();
  let frames = 0;
  let bytes = 0;
  let statsAt = Date.now();
  let live = false;
  let closed = false;
  let transport: "webrtc" | "ws" = "webrtc";
  const startedAt = Date.now();

  const markLive = (mode: "webrtc" | "ws") => {
    if (closed) return;
    transport = mode;
    options.onTransport?.(mode);
    if (!live) {
      live = true;
      options.onLive();
    }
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
  };

  const handleMedia = (raw: ArrayBuffer | Uint8Array) => {
    const packet = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const frame = assembler.push(packet);
    if (!frame) return;
    if (frame.kind === MediaKind.json) {
      try {
        const payload = JSON.parse(new TextDecoder().decode(frame.payload)) as { type?: string };
        if (payload.type === "mixer") options.onMixer(payload);
      } catch {
        // Ignore malformed mixer payloads.
      }
      return;
    }
    if (frame.kind === MediaKind.audio) {
      bytes += frame.payload.byteLength;
      playPcmu(frame.payload);
      return;
    }
    drawJpeg(options.canvas, frame.payload);
    frames += 1;
    bytes += frame.payload.byteLength;
    const now = Date.now();
    if (now - statsAt >= 1000) {
      const elapsed = (now - statsAt) / 1000;
      options.onStats?.({ fps: frames / elapsed, mbps: (bytes * 8) / elapsed / 1_000_000 });
      frames = 0;
      bytes = 0;
      statsAt = now;
    }
    if (!live) markLive(transport);
  };

  channel.onopen = () => markLive("webrtc");
  channel.onmessage = (msg) => {
    if (typeof msg.data === "string") {
      try {
        const payload = JSON.parse(msg.data) as { type?: string };
        if (payload.type === "mixer") options.onMixer(payload);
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
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected" && channel.readyState === "open") markLive("webrtc");
    if ((pc.connectionState === "failed" || pc.connectionState === "disconnected") && !live) {
      enableWsFallback();
    } else if (pc.connectionState === "failed" && live && transport === "webrtc") {
      enableWsFallback();
    }
  };

  const playPcmu = (payload: Uint8Array) => {
    audioCtx = desktopAudioContext() ?? unlockDesktopAudio();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const pcm = new Float32Array(payload.length);
    for (let i = 0; i < payload.length; i += 1) pcm[i] = ulawToFloat(payload[i] ?? 0);
    const buffer = audioCtx.createBuffer(1, pcm.length, 8000);
    buffer.copyToChannel(pcm, 0);
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(audioCtx.destination);
    src.start();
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
    };
    if (msg.type === "hello") {
      sendControl({ type: "config", monitor: options.monitor ?? "all", quality: options.quality ?? 6, fps: 30 });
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
    if (msg.type === "mixer") {
      options.onMixer(msg);
      return;
    }
    if (msg.type === "error" && msg.error) options.onError(msg.error);
  };
  socket.onerror = () => {
    if (!live) options.onError("WebRTC signaling failed");
  };
  socket.onclose = () => {
    if (closed) return;
    if (!live) options.onError("WebRTC signaling closed before the viewer connected");
    else options.onDisconnect();
  };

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
    send: (payload: unknown) => sendControl(payload),
    close: () => {
      closed = true;
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(viewerTimer);
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mousedown", onDown);
      canvas.removeEventListener("mouseup", onUp);
      try {
        channel.close();
      } catch {
        // ignore
      }
      pc.close();
      socket.close();
      void audioCtx?.close();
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

function ulawToFloat(value: number): number {
  const u = ~value & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return (sign ? -sample : sample) / 32768;
}

