package encode

import (
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

type idleWatchEncoder struct {
	resets atomic.Int64
}

func (e *idleWatchEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *idleWatchEncoder) RequestKeyframe() {}
func (e *idleWatchEncoder) Codec() string    { return "h264" }
func (e *idleWatchEncoder) Close()           {}
func (e *idleWatchEncoder) ResetEncoder()    { e.resets.Add(1) }

type resetCacheEncoder struct {
	cleared bool
	resets  atomic.Int64
}

func (e *resetCacheEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	idr := []byte{0, 0, 0, 1, 0x65, 0x88}
	if !e.cleared {
		return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
	}
	return Encoded{Codec: "h264", Bytes: FrameH264(true, 0, idr), Width: width, Height: height}, nil
}
func (e *resetCacheEncoder) ParameterSets() ([]byte, []byte) {
	if e.cleared {
		return nil, nil
	}
	return []byte{0x67, 0x42, 0x00, 0x1e}, []byte{0x68, 0xce, 0x3c, 0x80}
}
func (e *resetCacheEncoder) RequestKeyframe() {}
func (e *resetCacheEncoder) Codec() string    { return "h264" }
func (e *resetCacheEncoder) Close()           {}
func (e *resetCacheEncoder) ResetEncoder() {
	e.cleared = true
	e.resets.Add(1)
}

type countingPathEncoder struct {
	calls atomic.Int64
	path  string
	id    EncoderIdentity
}

func (e *countingPathEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	e.calls.Add(1)
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *countingPathEncoder) RequestKeyframe()          {}
func (e *countingPathEncoder) Codec() string             { return "h264" }
func (e *countingPathEncoder) Close()                    {}
func (e *countingPathEncoder) Path() string              { return e.path }
func (e *countingPathEncoder) Identity() EncoderIdentity { return e.id }

func isolateBlacklist(t *testing.T) {
	t.Helper()
	SetBlacklistPathForTest(filepath.Join(t.TempDir(), "mft-blacklist.json"))
	t.Cleanup(func() { SetBlacklistPathForTest("") })
}

func TestIdleWithoutSubmissionsNeverResetsWatchdog(t *testing.T) {
	hw := &idleWatchEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	now := time.Now()
	enc.clock = func() time.Time { return now }
	bgra := make([]byte, 8*8*4)
	enc.NoteCapture()
	if _, err := enc.Encode(8, 8, bgra, 6); err != nil {
		t.Fatal(err)
	}
	resets := 0
	for i := 0; i < 51; i++ {
		now = now.Add(2 * time.Second)
		enc.graceUntil = now.Add(-time.Millisecond)
		if enc.Watchdog() {
			resets++
		}
	}
	if resets != 0 || hw.resets.Load() != 0 {
		t.Fatalf("idle with no submissions must not reset the watchdog, resets=%d encoderResets=%d", resets, hw.resets.Load())
	}
}

func TestSPSPPSCacheSurvivesResetWithoutRejections(t *testing.T) {
	hw := &resetCacheEncoder{}
	enc := &fallbackEncoder{hardware: hw, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil || !packetHasCompleteIDR(out.Bytes) {
		t.Fatalf("first IDR must cache SPS/PPS: %+v %v", out, err)
	}
	enc.ResetEncoder()
	enc.needKeyframe = true
	out, err = enc.Encode(8, 8, bgra, 6)
	if err != nil {
		t.Fatal(err)
	}
	if out.Buffering || !packetHasCompleteIDR(out.Bytes) {
		t.Fatalf("cached SPS/PPS must survive reset and complete the IDR, got %+v", out)
	}
	if hw.resets.Load() != 1 {
		t.Fatalf("expected one reset, got %d", hw.resets.Load())
	}
}

func TestBlacklistSkippedAtInitialSelection(t *testing.T) {
	isolateBlacklist(t)
	qsv := &countingPathEncoder{path: "QSV CPU", id: EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101"}}
	nvenc := &countingPathEncoder{path: "NVENC CPU", id: EncoderIdentity{LUID: 0x147b0, CLSID: "nvenc-clsid", Driver: "31.0.15"}}
	RememberBlacklist(0x13adb, qsv.id)
	enc := &fallbackEncoder{hardware: qsv, otherHW: nvenc, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.ladder.AllowOtherHW = true
	enc.BindAdapter(0x13adb, 0x8086)
	enc.SetAllowOtherHW(true)
	if enc.Path() == "QSV CPU" || qsv.calls.Load() != 0 {
		t.Fatalf("blacklisted QSV must be skipped at initial selection, path=%s calls=%d", enc.Path(), qsv.calls.Load())
	}
	bgra := make([]byte, 8*8*4)
	out, err := enc.Encode(8, 8, bgra, 6)
	if err != nil || len(out.Bytes) == 0 {
		t.Fatalf("working path must encode: %+v %v", out, err)
	}
	if qsv.calls.Load() != 0 || nvenc.calls.Load() == 0 {
		t.Fatalf("initial selection used qsv=%d nvenc=%d", qsv.calls.Load(), nvenc.calls.Load())
	}
}

func TestPersistedBlacklistLoadsWorkingPathOnStartup(t *testing.T) {
	isolateBlacklist(t)
	RememberBlacklist(0x13adb, EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101"})
	ReloadBlacklistForTest()
	if !Blacklisted(0x13adb, "qsv-clsid", "31.0.101") {
		t.Fatal("persisted blacklist must load on startup")
	}
	qsv := &countingPathEncoder{path: "QSV CPU", id: EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101"}}
	nvenc := &countingPathEncoder{path: "NVENC CPU", id: EncoderIdentity{LUID: 0x147b0, CLSID: "nvenc-clsid", Driver: "31.0.15"}}
	enc := &fallbackEncoder{hardware: qsv, otherHW: nvenc, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.BindAdapter(0x13adb, 0x8086)
	enc.ladder.AllowOtherHW = true
	enc.otherHW = nvenc
	enc.SetAllowOtherHW(true)
	if got := enc.Path(); got != "NVENC CPU" {
		t.Fatalf("startup path=%q, want the working other-adapter encoder", got)
	}
	if qsv.calls.Load() != 0 {
		t.Fatal("startup must not retry the blacklisted QSV MFT")
	}
}

func TestBlacklistExpiresOnDriverChange(t *testing.T) {
	isolateBlacklist(t)
	RememberBlacklist(0x13adb, EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101"})
	if Blacklisted(0x13adb, "qsv-clsid", "32.0.0") {
		t.Fatal("a driver change must expire the blacklist entry")
	}
}
