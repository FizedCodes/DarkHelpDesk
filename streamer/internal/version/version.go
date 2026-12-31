package version

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"sync"
)

const (
	// Number is the streamer semantic version shown in the viewer.
	Number = "1.24.13"
)

var (
	hashOnce sync.Once
	short    string
	full     string
)

// ShortHash is the first 12 hex chars of the running executable SHA-256.
func ShortHash() string {
	load()
	return short
}

// FullHash is the SHA-256 of the running executable.
func FullHash() string {
	load()
	return full
}

// Label is "version/shorthash" for the viewer stats line.
func Label() string {
	h := ShortHash()
	if h == "" {
		return Number
	}
	return Number + "/" + h
}

func load() {
	hashOnce.Do(func() {
		path, err := os.Executable()
		if err != nil {
			return
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return
		}
		sum := sha256.Sum256(data)
		full = hex.EncodeToString(sum[:])
		if len(full) >= 12 {
			short = full[:12]
		} else {
			short = full
		}
	})
}

// ResetForTest clears the cached executable hash.
func ResetForTest() {
	hashOnce = sync.Once{}
	short = ""
	full = ""
}
