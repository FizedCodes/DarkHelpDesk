package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
)

const (
	Magic          = "DHD1"
	DefaultPort    = 5910
	MaxPacketBytes = 8 << 20
)

const (
	TypeJSON         byte = 1
	TypeVideo        byte = 2
	TypeAudio        byte = 3
	TypeJPEG         byte = 4
	TypeAudioADPCM   byte = 6
	TypeVideoMonitor byte = 7
	TypeJPEGMonitor  byte = 8
	TypeMicAudio     byte = 9
	TypeMicADPCM     byte = 10
)

type Message struct {
	Type               string            `json:"type"`
	SDP                string            `json:"sdp,omitempty"`
	Candidate          json.RawMessage   `json:"candidate,omitempty"`
	Monitor            string            `json:"monitor,omitempty"`
	MonitorIndex       *int              `json:"monitorIndex,omitempty"`
	FPS                int               `json:"fps,omitempty"`
	Quality            int               `json:"quality,omitempty"`
	Bitrate            int               `json:"bitrate,omitempty"`
	LowData            *bool             `json:"lowData,omitempty"`
	SharpText          *bool             `json:"sharpText,omitempty"`
	ViewOnly           bool              `json:"viewOnly,omitempty"`
	CaptureMic         bool              `json:"captureMic,omitempty"`
	MicDevice          string            `json:"micDevice,omitempty"`
	MicVolume          int               `json:"micVolume,omitempty"`
	MicBoost           bool              `json:"micBoost,omitempty"`
	MicAGC             *bool             `json:"micAgc,omitempty"`
	AutoDuck           *bool             `json:"autoDuck,omitempty"`
	VoiceIsolation     *bool             `json:"voiceIsolation,omitempty"`
	VoiceIsolationMode string            `json:"voiceIsolationMode,omitempty"`
	SeparateMic        *bool             `json:"separateMic,omitempty"`
	NoiseAwareAGC      *bool             `json:"noiseAwareAgc,omitempty"`
	AudioDiag          string            `json:"audioDiag,omitempty"`
	RNNoiseAvailable   *bool             `json:"rnnoiseAvailable,omitempty"`
	DetectedMic        string            `json:"detectedMic,omitempty"`
	MicRawChannels     int               `json:"micRawChannels,omitempty"`
	MicArray           *bool             `json:"micArray,omitempty"`
	OutputDevice       string            `json:"outputDevice,omitempty"`
	Master             *int              `json:"master,omitempty"`
	Muted              *bool             `json:"muted,omitempty"`
	Locked             *bool             `json:"locked,omitempty"`
	CaptureWarn        string            `json:"captureWarning,omitempty"`
	DesktopPeak        int               `json:"desktopPeak,omitempty"`
	MicPeak            int               `json:"micPeak,omitempty"`
	MicPeakDb          float64           `json:"micPeakDb,omitempty"`
	MicGainDb          float64           `json:"micGainDb,omitempty"`
	AudioSentPps       int               `json:"audioSentPps,omitempty"`
	PID                int               `json:"pid,omitempty"`
	Volume             int               `json:"volume,omitempty"`
	X                  int               `json:"x,omitempty"`
	Y                  int               `json:"y,omitempty"`
	Button             int               `json:"button,omitempty"`
	Delta              int               `json:"delta,omitempty"`
	Key                string            `json:"key,omitempty"`
	Down               bool              `json:"down,omitempty"`
	Text               string            `json:"text,omitempty"`
	Body               string            `json:"body,omitempty"`
	Error              string            `json:"error,omitempty"`
	Codec              string            `json:"codec,omitempty"`
	Reason             string            `json:"reason,omitempty"`
	EncodePath         string            `json:"encodePath,omitempty"`
	CapturePath        string            `json:"capturePath,omitempty"`
	StreamerVersion    string            `json:"streamerVersion,omitempty"`
	StreamerHash       string            `json:"streamerHash,omitempty"`
	MonitorPaths       map[string]string `json:"monitorPaths,omitempty"`
	ActiveMonitor      *int              `json:"activeMonitor,omitempty"`
	PriorityMonitor    *int              `json:"priorityMonitor,omitempty"`
	PriorityMode       string            `json:"priorityMode,omitempty"`
	FPSCap             map[string]int    `json:"fpsCap,omitempty"`
	Idle               map[string]bool   `json:"idle,omitempty"`
	MonitorStats       map[string]any    `json:"monitorStats,omitempty"`
	SlowBy             string            `json:"slowBy,omitempty"`
	TargetKbps         int               `json:"targetKbps,omitempty"`
	BitrateScale       float64           `json:"bitrateScale,omitempty"`
	AbrState           string            `json:"abrState,omitempty"`
	MicOn              *bool             `json:"micOn,omitempty"`
	MicAck             bool              `json:"micAck,omitempty"`
	StageDiag          map[string]any    `json:"stageDiag,omitempty"`
	FeatureFlags       map[string]bool   `json:"featureFlags,omitempty"`
	AudioUnderruns     int               `json:"audioUnderruns,omitempty"`
	AudioConcealed     int               `json:"audioConcealed,omitempty"`
	AudioBufferMs      int               `json:"audioBufferMs,omitempty"`
	AudioConcealMs     int               `json:"audioConcealMs,omitempty"`
	AudioResyncs       int               `json:"audioResyncs,omitempty"`
	PacketLoss         int               `json:"packetLoss,omitempty"`
	AudioReport        bool              `json:"audioReport,omitempty"`
	Hidden             *bool             `json:"hidden,omitempty"`
	RTTMs              float64           `json:"rttMs,omitempty"`
	NetworkRTTMs       float64           `json:"networkRttMs,omitempty"`
	ViewerDecodeMs     float64           `json:"viewerDecodeMs,omitempty"`
	ViewerDropped      int               `json:"viewerDropped,omitempty"`
	ViewerFPS          float64           `json:"viewerFps,omitempty"`
	Width              int               `json:"width,omitempty"`
	Height             int               `json:"height,omitempty"`
	Sessions           []AudioSession    `json:"sessions,omitempty"`
	Mics               []MicDevice       `json:"mics,omitempty"`
	Outputs            []MicDevice       `json:"outputs,omitempty"`
	Monitors           []Monitor         `json:"monitors,omitempty"`
}

type AudioSession struct {
	PID         int    `json:"pid"`
	Name        string `json:"name"`
	Volume      int    `json:"volume"`
	Muted       bool   `json:"muted"`
	Output      string `json:"output,omitempty"`
	HidePID     bool   `json:"hidePid,omitempty"`
	Exe         string `json:"exe,omitempty"`
	AttachError string `json:"attachError,omitempty"`
}

type MicDevice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Monitor struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	X             int    `json:"x"`
	Y             int    `json:"y"`
	Width         int    `json:"width"`
	Height        int    `json:"height"`
	Primary       bool   `json:"primary"`
	AdapterVendor uint32 `json:"adapterVendor,omitempty"`
	Internal      bool   `json:"internal,omitempty"`
}

func WritePacket(w io.Writer, kind byte, payload []byte) error {
	if len(payload) > MaxPacketBytes {
		return fmt.Errorf("packet too large: %d", len(payload))
	}
	buf := make([]byte, 9+len(payload))
	copy(buf[0:4], Magic)
	buf[4] = kind
	binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
	copy(buf[9:], payload)
	_, err := w.Write(buf)
	return err
}

func ReadPacket(r io.Reader) (byte, []byte, error) {
	header := make([]byte, 9)
	if _, err := io.ReadFull(r, header); err != nil {
		return 0, nil, err
	}
	if string(header[0:4]) != Magic {
		return 0, nil, fmt.Errorf("bad packet magic")
	}
	n := binary.BigEndian.Uint32(header[5:9])
	if n > MaxPacketBytes {
		return 0, nil, fmt.Errorf("packet too large: %d", n)
	}
	payload := make([]byte, n)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	return header[4], payload, nil
}

func WriteJSON(w io.Writer, msg Message) error {
	payload, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return WritePacket(w, TypeJSON, payload)
}

func DecodeJSON(payload []byte) (Message, error) {
	var msg Message
	err := json.Unmarshal(payload, &msg)
	return msg, err
}

// TagMonitorPacket prefixes a video or JPEG payload with its monitor index.
// Single-monitor sessions keep the untagged TypeVideo / TypeJPEG layout.
func TagMonitorPacket(monitorIndex int, payload []byte) []byte {
	if monitorIndex < 0 {
		monitorIndex = 0
	}
	if monitorIndex > 255 {
		monitorIndex = 255
	}
	out := make([]byte, 1+len(payload))
	out[0] = byte(monitorIndex)
	copy(out[1:], payload)
	return out
}

// UntagMonitorPacket splits a tagged monitor payload into index + inner bytes.
func UntagMonitorPacket(payload []byte) (monitorIndex int, inner []byte, ok bool) {
	if len(payload) < 2 {
		return 0, nil, false
	}
	return int(payload[0]), payload[1:], true
}

func IsVideoPacket(kind byte) bool {
	return kind == TypeVideo || kind == TypeVideoMonitor
}

func IsJPEGPacket(kind byte) bool {
	return kind == TypeJPEG || kind == TypeJPEGMonitor
}

func IsMediaPacket(kind byte) bool {
	return IsVideoPacket(kind) || IsJPEGPacket(kind)
}

func DefaultMicEnabled() bool { return true }
