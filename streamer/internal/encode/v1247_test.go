package encode

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

type hybridShareEncoder struct {
	calls   atomic.Int64
	probes  atomic.Int64
	id      EncoderIdentity
	path    string
	shareOn bool
}

func (e *hybridShareEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	e.calls.Add(1)
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *hybridShareEncoder) EncodeCaptured(width, height int, bgra []byte, texture, device uintptr, quality int, needScale bool) (Encoded, error) {
	if e.shareOn && texture != 0 && device != 0 && !needScale {
		e.probes.Add(1)
		pair := SharePair{CaptureLUID: 0x13adb, EncoderLUID: e.id.LUID, CaptureDriver: "31.0.101", EncoderDriver: e.id.Driver, CaptureVendor: 0x8086, EncoderVendor: 0x10DE}
		if _, err := ProbeCrossAdapterShare(pair, &fakeShareBackend{method: "d3d11"}); err != nil {
			return Encoded{}, err
		}
	}
	return e.Encode(width, height, bgra, quality)
}
func (e *hybridShareEncoder) RequestKeyframe()             {}
func (e *hybridShareEncoder) Codec() string                { return "h264" }
func (e *hybridShareEncoder) Close()                       {}
func (e *hybridShareEncoder) Path() string                 { return e.path }
func (e *hybridShareEncoder) Identity() EncoderIdentity    { return e.id }
func (e *hybridShareEncoder) SetCrossAdapterShare(on bool) { e.shareOn = on }
func (e *hybridShareEncoder) ConvertPath() string {
	if e.shareOn {
		return ShareConvertLabel(0x8086, 0x10DE)
	}
	return "CPU"
}

type zeroCopyFailEncoder struct {
	id    EncoderIdentity
	path  string
	fails atomic.Int64
}

func (e *zeroCopyFailEncoder) Encode(width, height int, _ []byte, _ int) (Encoded, error) {
	return Encoded{Codec: "h264", Bytes: completeIDRAnnexB(), Width: width, Height: height}, nil
}
func (e *zeroCopyFailEncoder) EncodeCaptured(int, int, []byte, uintptr, uintptr, int, bool) (Encoded, error) {
	e.fails.Add(1)
	return Encoded{}, errString("SetOutputType 0xC00D6D76")
}
func (e *zeroCopyFailEncoder) RequestKeyframe()          {}
func (e *zeroCopyFailEncoder) Codec() string             { return "h264" }
func (e *zeroCopyFailEncoder) Close()                    {}
func (e *zeroCopyFailEncoder) Path() string              { return e.path }
func (e *zeroCopyFailEncoder) Identity() EncoderIdentity { return e.id }

func TestBlacklistKeysByEncoderLUIDAndIgnoresUnknown(t *testing.T) {
	isolateBlacklist(t)
	RememberBlacklist(0x13adb, EncoderIdentity{LUID: 0x147b0, CLSID: "nvenc-clsid", Driver: "32.0.15", Vendor: 0x10DE, Name: "NVIDIA H.264 Encoder MFT"})
	if Blacklisted(0x13adb, "nvenc-clsid", "32.0.15") {
		t.Fatal("NVENC must not be stored under the Intel capture LUID")
	}
	if !Blacklisted(0x147b0, "nvenc-clsid", "32.0.15") {
		t.Fatal("NVENC must be keyed by the NVIDIA encoder LUID")
	}
	if Blacklisted(0, "nvenc-clsid", "32.0.15") {
		t.Fatal("LUID 0 must never match another adapter")
	}
	if SharePairBlacklisted(SharePair{CaptureLUID: 0x13adb, EncoderLUID: 0x147b0}) {
		t.Fatal("an MFT blacklist entry must not count as a share-pair failure")
	}
}

func TestPurgeMiskeyedNVENCKeepsQSV(t *testing.T) {
	isolateBlacklist(t)
	SetVendorLookupsForTest(func(luid uint64) uint32 {
		if luid == 0x13adb {
			return 0x8086
		}
		if luid == 0x147b0 {
			return 0x10DE
		}
		return 0
	}, func(clsid string) uint32 {
		if clsid == "nvenc-clsid" {
			return 0x10DE
		}
		if clsid == "qsv-clsid" {
			return 0x8086
		}
		return 0
	})
	t.Cleanup(func() { SetVendorLookupsForTest(nil, nil) })
	path := currentBlacklistPath()
	payload := `[{"luid":80603,"clsid":"nvenc-clsid","driver":"31.0.101","at":"` + time.Now().UTC().Format(time.RFC3339Nano) + `","vendor":4318,"name":"NVIDIA H.264 Encoder MFT"},{"luid":80603,"clsid":"qsv-clsid","driver":"31.0.101","at":"` + time.Now().UTC().Format(time.RFC3339Nano) + `","vendor":32902,"name":"Intel Quick Sync Video H.264 Encoder MFT"}]`
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(payload), 0o644); err != nil {
		t.Fatal(err)
	}
	ReloadBlacklistForTest()
	if Blacklisted(0x13adb, "nvenc-clsid", "31.0.101") {
		t.Fatal("an older blacklist file must be discarded")
	}
	if Blacklisted(0x13adb, "qsv-clsid", "31.0.101") {
		t.Fatal("an older blacklist file must discard every entry, including QSV")
	}
}

func TestHybridLadderShareProbeAfterQSVBlacklist(t *testing.T) {
	isolateBlacklist(t)
	ResetShareProbesForTest()
	qsv := &countingPathEncoder{path: "QSV CPU", id: EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101", Vendor: 0x8086, Name: "Intel Quick Sync"}}
	nvenc := &hybridShareEncoder{path: "NVENC CPU", id: EncoderIdentity{LUID: 0x147b0, CLSID: "nvenc-clsid", Driver: "32.0.15", Vendor: 0x10DE, Name: "NVIDIA H.264 Encoder MFT"}}
	RememberBlacklist(0x13adb, qsv.id)
	enc := &fallbackEncoder{hardware: qsv, otherHW: nvenc, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.ladder.AllowOtherHW = true
	enc.BindAdapter(0x13adb, 0x8086)
	enc.SetAllowOtherHW(true)
	enc.SetZeroCopy(true)
	enc.SetCrossAdapterShare(true)
	if qsv.calls.Load() != 0 {
		t.Fatal("blacklisted QSV must not be the first rung")
	}
	out, err := enc.EncodeCaptured(8, 8, make([]byte, 8*8*4), 1, 1, 6, false)
	if err != nil || len(out.Bytes) == 0 {
		t.Fatalf("other-adapter share path must encode: %+v %v", out, err)
	}
	if nvenc.probes.Load() == 0 {
		t.Fatal("zero-copy is unavailable on Intel, so the share probe must run")
	}
	if Blacklisted(0x13adb, "nvenc-clsid", "32.0.15") {
		t.Fatal("NVENC must not be blacklisted under the Intel LUID")
	}
	if enc.Path() == "SW" {
		t.Fatal("hybrid Intel output must not fall through to software when NVENC share works")
	}
}

func TestSameAdapterZeroCopyFailureDoesNotBlacklistOtherAdapter(t *testing.T) {
	isolateBlacklist(t)
	matched := &zeroCopyFailEncoder{path: "QSV CPU", id: EncoderIdentity{LUID: 0x13adb, CLSID: "qsv-clsid", Driver: "31.0.101", Vendor: 0x8086}}
	nvenc := &hybridShareEncoder{path: "NVENC CPU", id: EncoderIdentity{LUID: 0x147b0, CLSID: "nvenc-clsid", Driver: "32.0.15", Vendor: 0x10DE}}
	enc := &fallbackEncoder{hardware: matched, otherHW: nvenc, softwareH264: solidEncoder{}, software: jpegEncoder{}}
	enc.ladder.AllowOtherHW = true
	enc.zeroCopyOn = true
	enc.BindAdapter(0x13adb, 0x8086)
	enc.SetAllowOtherHW(true)
	bgra := make([]byte, 8*8*4)
	for i := 0; i < 6; i++ {
		_, _ = enc.EncodeCaptured(8, 8, bgra, 1, 1, 6, false)
		enc.lastStepAt = time.Time{}
		enc.resetAtLevel = true
	}
	if Blacklisted(0x147b0, "nvenc-clsid", "32.0.15") {
		t.Fatal("a same-adapter zero-copy failure must never blacklist the other adapter encoder")
	}
	if Blacklisted(0x13adb, "nvenc-clsid", "32.0.15") {
		t.Fatal("NVENC must not be recorded under the Intel LUID")
	}
}

func TestShareToReadbackFallbackWhenShareFPSLow(t *testing.T) {
	if !ShareBelowReadback(8, 30, true) {
		t.Fatal("share path below readback FPS during motion must fall back")
	}
	if ShareBelowReadback(8, 30, false) {
		t.Fatal("idle share must not fall back")
	}
	if ShareBelowReadback(29.6, 30, true) {
		t.Fatal("share path matching readback FPS must stay")
	}
	enc := &fallbackEncoder{shareOn: true, motionActive: true, shareFPS: 8, readbackFPS: 30}
	enc.ladder.Rung = RungOtherHWCPU
	enc.maybeShareReadbackFallbackLocked()
	if !enc.shareFailed {
		t.Fatal("low share FPS must switch to NVENC readback")
	}
}
