//go:build !windows

package encode

import "fmt"

func openHardware() (Encoder, error) {
	return nil, fmt.Errorf("hardware encoder unavailable")
}
