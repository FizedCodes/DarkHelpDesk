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
}): Promise<WebrtcViewerHandle> {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${proto}://${window.location.host}/ws/webrtc?sessionId=${encodeURIComponent(options.sessionId)}`);
  const pc = new RTCPeerConnection();
  let channel: RTCDataChannel | null = null;
  let audioCtx: AudioContext | null = null;

  const sendSignal = (payload: unknown) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal({ type: "ice", candidate: event.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") options.onLive();
    if (pc.connectionState === "failed" || pc.connectionState === "disconnected") options.onDisconnect();
  };
  pc.ondatachannel = (event) => {
    channel = event.channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => options.onLive();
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
      const bytes = new Uint8Array(msg.data as ArrayBuffer);
      if (bytes[0] === 3) {
        playPcmu(bytes.subarray(1));
        return;
      }
      drawJpeg(options.canvas, bytes);
    };
  };

  const playPcmu = (payload: Uint8Array) => {
    if (!audioCtx) audioCtx = new AudioContext();
    const pcm = new Float32Array(payload.length);
    for (let i = 0; i < payload.length; i += 1) pcm[i] = ulawToFloat(payload[i]);
    const buffer = audioCtx.createBuffer(1, pcm.length, 8000);
    buffer.copyToChannel(pcm, 0);
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(audioCtx.destination);
    src.start();
  };

  socket.onmessage = async (event) => {
    const msg = JSON.parse(String(event.data)) as { type?: string; sdp?: string; candidate?: RTCIceCandidateInit; error?: string };
    if (msg.type === "hello") {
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
    if (msg.type === "error" && msg.error) options.onError(msg.error);
  };
  socket.onerror = () => options.onError("WebRTC signaling failed");
  socket.onclose = () => options.onDisconnect();

  const canvas = options.canvas;
  const sendInput = (payload: unknown) => {
    if (options.viewOnly) return;
    if (channel?.readyState === "open") channel.send(JSON.stringify(payload));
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
      if (channel?.readyState === "open") channel.send(JSON.stringify(payload));
    },
    close: () => {
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mousedown", onDown);
      canvas.removeEventListener("mouseup", onUp);
      channel?.close();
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
