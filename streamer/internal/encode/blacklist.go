package encode

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const blacklistTTL = time.Hour
const blacklistSchema = 2

const (
	blacklistModeMatched = "matched"
	blacklistModeCross   = "crossAdapter"
)

// EncoderIdentity is the adapter LUID, MFT CLSID, and driver version of one encoder.
type EncoderIdentity struct {
	LUID   uint64 `json:"luid"`
	CLSID  string `json:"clsid"`
	Driver string `json:"driver"`
	Vendor uint32 `json:"vendor,omitempty"`
	Name   string `json:"name,omitempty"`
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
	Vendor        uint32    `json:"vendor,omitempty"`
	Name          string    `json:"name,omitempty"`
	Mode          string    `json:"mode,omitempty"`
	CaptureLUID   uint64    `json:"captureLuid,omitempty"`
}

type blacklistFile struct {
	Version int              `json:"version"`
	Entries []blacklistEntry `json:"entries"`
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
		var file blacklistFile
		if json.Unmarshal(data, &file) != nil || file.Version != blacklistSchema {
			// Older files keyed a cross-adapter failure onto the encoder's own
			// adapter and kept that ban for 7 days. Discard every older entry.
			blacklist = nil
			saveBlacklistLocked()
			return
		}
		now := time.Now()
		kept := file.Entries[:0]
		purged := false
		for _, entry := range file.Entries {
			if now.Sub(entry.At) > blacklistTTL {
				purged = true
				continue
			}
			if entry.Mode == "" {
				entry.Mode = blacklistModeMatched
			}
			kept = append(kept, entry)
		}
		blacklist = kept
		if purged {
			saveBlacklistLocked()
		}
	})
}

func saveBlacklistLocked() {
	path := currentBlacklistPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	data, err := json.Marshal(blacklistFile{Version: blacklistSchema, Entries: blacklist})
	if err != nil {
		return
	}
	_ = os.WriteFile(path, data, 0o644)
}

func entryLooksLikeNVENC(entry blacklistEntry) bool {
	if entry.Vendor == 0x10DE {
		return true
	}
	if EncoderVendor(entry.Name) == encoderVendorNVENC {
		return true
	}
	if vendor := clsidVendor(entry.CLSID); vendor == 0x10DE {
		return true
	}
	return false
}

func shouldPurgeMiskeyedNVENC(entry blacklistEntry) bool {
	if entry.Kind == sharePairKind {
		return false
	}
	if entry.LUID == 0 {
		return entryLooksLikeNVENC(entry)
	}
	if !entryLooksLikeNVENC(entry) {
		return false
	}
	vendor := adapterVendorID(entry.LUID)
	if vendor == 0 {
		return false
	}
	return vendor != 0x10DE
}

// PurgeMiskeyedNVENC drops NVENC blacklist rows recorded under a non-NVIDIA LUID.
func PurgeMiskeyedNVENC() int {
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	kept := blacklist[:0]
	removed := 0
	for _, entry := range blacklist {
		if shouldPurgeMiskeyedNVENC(entry) {
			removed++
			continue
		}
		kept = append(kept, entry)
	}
	blacklist = kept
	if removed > 0 {
		saveBlacklistLocked()
	}
	return removed
}

func entryActive(entry blacklistEntry, luid uint64, clsid, driver string, now time.Time) bool {
	if now.Sub(entry.At) > blacklistTTL {
		return false
	}
	// LUID 0/unknown must never match another adapter.
	if luid == 0 || entry.LUID == 0 || entry.LUID != luid {
		return false
	}
	if clsid != "" && entry.CLSID != "" && entry.CLSID != clsid {
		return false
	}
	if driver != "" && entry.Driver != "" && entry.Driver != driver {
		return false
	}
	return true
}

// Blacklisted reports whether this adapter MFT is on the persisted blacklist.
func Blacklisted(luid uint64, clsid, driver string) bool {
	if luid == 0 {
		return false
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for _, entry := range blacklist {
		if entry.Kind == sharePairKind || entry.Mode == blacklistModeCross {
			continue
		}
		if entryActive(entry, luid, clsid, driver, now) {
			if clsid == "" && entry.CLSID != "" && entry.LUID == luid {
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
		if entry.Kind == sharePairKind || entry.Mode == blacklistModeCross {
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
	if entry.LUID == 0 || entry.EncoderLUID == 0 {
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
// The key is the encoder's own adapter LUID, never a different capture adapter.
func RememberBlacklist(luid uint64, id EncoderIdentity) {
	encoderLUID := id.LUID
	if encoderLUID == 0 {
		encoderLUID = luid
	}
	if encoderLUID == 0 {
		return
	}
	if id.LUID != 0 && luid != 0 && id.LUID != luid {
		// A same-adapter failure must never be recorded under another adapter.
		encoderLUID = id.LUID
	}
	if encoderLUID == 0 && id.CLSID == "" {
		return
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	vendor := id.Vendor
	if vendor == 0 {
		vendor = adapterVendorID(encoderLUID)
	}
	if vendor == 0 {
		vendor = clsidVendor(id.CLSID)
	}
	for i, entry := range blacklist {
		if entry.Kind == sharePairKind || entry.Mode == blacklistModeCross {
			continue
		}
		if entry.LUID == encoderLUID && entry.CLSID == id.CLSID && entry.Mode != blacklistModeCross {
			blacklist[i].Driver = id.Driver
			blacklist[i].Vendor = vendor
			blacklist[i].Name = id.Name
			blacklist[i].At = now
			saveBlacklistLocked()
			return
		}
	}
	blacklist = append(blacklist, blacklistEntry{
		LUID:   encoderLUID,
		CLSID:  id.CLSID,
		Driver: id.Driver,
		At:     now,
		Vendor: vendor,
		Name:   id.Name,
		Mode:   blacklistModeMatched,
	})
	saveBlacklistLocked()
}

// RememberCrossAdapter records a cross-adapter failure for one capture/encoder pair.
// It never bans that encoder on its own matched adapter.
func RememberCrossAdapter(captureLUID uint64, id EncoderIdentity) {
	if captureLUID == 0 || id.LUID == 0 || captureLUID == id.LUID {
		return
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for i, entry := range blacklist {
		if entry.Mode == blacklistModeCross && entry.CaptureLUID == captureLUID && entry.LUID == id.LUID && entry.CLSID == id.CLSID {
			blacklist[i].At = now
			blacklist[i].Driver = id.Driver
			saveBlacklistLocked()
			return
		}
	}
	blacklist = append(blacklist, blacklistEntry{
		LUID:        id.LUID,
		CLSID:       id.CLSID,
		Driver:      id.Driver,
		At:          now,
		Vendor:      id.Vendor,
		Name:        id.Name,
		Mode:        blacklistModeCross,
		CaptureLUID: captureLUID,
	})
	saveBlacklistLocked()
}

// CrossAdapterBlacklisted reports whether this exact cross-adapter combination failed.
func CrossAdapterBlacklisted(captureLUID, encoderLUID uint64, clsid, driver string) bool {
	if captureLUID == 0 || encoderLUID == 0 {
		return false
	}
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	now := time.Now()
	for _, entry := range blacklist {
		if entry.Mode != blacklistModeCross || entry.CaptureLUID != captureLUID {
			continue
		}
		if entryActive(entry, encoderLUID, clsid, driver, now) {
			return true
		}
	}
	return false
}

// ClearBlacklist drops every persisted encoder ban.
func ClearBlacklist() {
	blacklistMu.Lock()
	defer blacklistMu.Unlock()
	loadBlacklistLocked()
	blacklist = nil
	saveBlacklistLocked()
	ResetQSVSession()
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
