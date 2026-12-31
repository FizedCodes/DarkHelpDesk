package encode

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const blacklistTTL = 7 * 24 * time.Hour

// EncoderIdentity is the adapter LUID, MFT CLSID, and driver version of one encoder.
type EncoderIdentity struct {
	LUID   uint64 `json:"luid"`
	CLSID  string `json:"clsid"`
	Driver string `json:"driver"`
}

const sharePairKind = "cross-adapter-share"

type blacklistEntry struct {
	LUID          uint64    `json:"luid"`
	CLSID         string    `json:"clsid"`
	Driver        string    `json:"driver"`
	At            time.Time `json:"at"`
	Kind          string    `json:"kind,omitempty"`
	EncoderLUID   uint64    `json:"encoderLuid,omitempty"`
	EncoderDriver string    `json:"encoderDriver,omitempty"`
}

var (
	blacklistMu   sync.Mutex
	blacklistPath string
	blacklist     []blacklistEntry
	blacklistLoad sync.Once
)

func defaultBlacklistPath() string {
	return filepath.Join(os.TempDir(), "DarkHelpDesk-WebRTC", "mft-blacklist.json")
}

func currentBlacklistPath() string {
	if blacklistPath != "" {
		return blacklistPath
	}
	return defaultBlacklistPath()
}

// SetBlacklistPathForTest redirects the persisted blacklist file.
func SetBlacklistPathForTest(path string) {
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	blacklistPath = path
	blacklist = nil
	blacklistLoad = sync.Once{}
}

func loadBlacklistLocked() {
	blacklistLoad.Do(func() {
		data, err := os.ReadFile(currentBlacklistPath())
		if err != nil {
			return
		}
		var entries []blacklistEntry
		if json.Unmarshal(data, &entries) != nil {
			return
		}
		now := time.Now()
		kept := entries[:0]
		for _, entry := range entries {
			if now.Sub(entry.At) <= blacklistTTL {
				kept = append(kept, entry)
			}
		}
		blacklist = kept
	})
}

func saveBlacklistLocked() {
	path := currentBlacklistPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	data, err := json.Marshal(blacklist)
	if err != nil {
		return
	}
	_ = os.WriteFile(path, data, 0o644)
}

func entryActive(entry blacklistEntry, luid uint64, clsid, driver string, now time.Time) bool {
	if now.Sub(entry.At) > blacklistTTL {
		return false
	}
	if luid != 0 && entry.LUID != 0 && entry.LUID != luid {
		return false
	}
	if clsid != "" && entry.CLSID != "" && entry.CLSID != clsid {
		return false
	}
	if driver != "" && entry.Driver != "" && entry.Driver != driver {
		return false
	}
	return luid != 0 || clsid != ""
}

// Blacklisted reports whether this adapter MFT is on the persisted blacklist.
func Blacklisted(luid uint64, clsid, driver string) bool {
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for _, entry := range blacklist {
		if entry.Kind == sharePairKind {
			continue
		}
		if entryActive(entry, luid, clsid, driver, now) {
			if clsid == "" && entry.CLSID != "" && luid != 0 && entry.LUID == luid {
				return true
			}
			if clsid != "" || entry.CLSID == "" {
				return true
			}
			if clsid == "" {
				return true
			}
		}
	}
	return false
}

// BlacklistedLUID reports whether any MFT on this adapter is blacklisted for the current driver.
func BlacklistedLUID(luid uint64, driver string) bool {
	if luid == 0 {
		return false
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for _, entry := range blacklist {
		if entry.Kind == sharePairKind {
			continue
		}
		if entry.LUID == luid && entryActive(entry, luid, "", driver, now) {
			return true
		}
	}
	return false
}

func sharePairActive(entry blacklistEntry, pair SharePair, now time.Time) bool {
	if entry.Kind != sharePairKind || now.Sub(entry.At) > blacklistTTL {
		return false
	}
	if entry.LUID != pair.CaptureLUID || entry.EncoderLUID != pair.EncoderLUID {
		return false
	}
	if pair.CaptureDriver != "" && entry.Driver != "" && entry.Driver != pair.CaptureDriver {
		return false
	}
	if pair.EncoderDriver != "" && entry.EncoderDriver != "" && entry.EncoderDriver != pair.EncoderDriver {
		return false
	}
	return true
}

// SharePairBlacklisted reports whether this capture/encoder adapter pair already failed sharing.
func SharePairBlacklisted(pair SharePair) bool {
	if pair.CaptureLUID == 0 || pair.EncoderLUID == 0 {
		return false
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for _, entry := range blacklist {
		if sharePairActive(entry, pair, now) {
			return true
		}
	}
	return false
}

// RememberSharePair persists a failed cross-adapter share until the drivers change or the TTL expires.
func RememberSharePair(pair SharePair) {
	if pair.CaptureLUID == 0 || pair.EncoderLUID == 0 {
		return
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for i, entry := range blacklist {
		if entry.Kind == sharePairKind && entry.LUID == pair.CaptureLUID && entry.EncoderLUID == pair.EncoderLUID {
			blacklist[i].Driver = pair.CaptureDriver
			blacklist[i].EncoderDriver = pair.EncoderDriver
			blacklist[i].At = now
			saveBlacklistLocked()
			return
		}
	}
	blacklist = append(blacklist, blacklistEntry{
		LUID:          pair.CaptureLUID,
		Driver:        pair.CaptureDriver,
		At:            now,
		Kind:          sharePairKind,
		EncoderLUID:   pair.EncoderLUID,
		EncoderDriver: pair.EncoderDriver,
	})
	saveBlacklistLocked()
}

// RememberBlacklist persists a failed hardware MFT until it expires or the driver changes.
func RememberBlacklist(luid uint64, id EncoderIdentity) {
	if luid == 0 {
		luid = id.LUID
	}
	if luid == 0 && id.CLSID == "" {
		return
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for i, entry := range blacklist {
		if entry.LUID == luid && entry.CLSID == id.CLSID {
			blacklist[i].Driver = id.Driver
			blacklist[i].At = now
			saveBlacklistLocked()
			return
		}
	}
	blacklist = append(blacklist, blacklistEntry{LUID: luid, CLSID: id.CLSID, Driver: id.Driver, At: now})
	saveBlacklistLocked()
}

// ReloadBlacklistForTest forces the next lookup to read the file again.
func ReloadBlacklistForTest() {
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	blacklist = nil
	blacklistLoad = sync.Once{}
}

func encoderIdentity(enc Encoder) EncoderIdentity {
	if enc == nil {
		return EncoderIdentity{}
	}
	if reporter, ok := enc.(interface{ Identity() EncoderIdentity }); ok {
		return reporter.Identity()
	}
	return EncoderIdentity{Driver: ""}
}
