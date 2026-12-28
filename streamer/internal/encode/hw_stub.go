//go:build !windows

package encode

import "fmt"

func openHardware() (Encoder, error) {
	return nil, fmt.Errorf("hardware encoder unavailable")
}

func openSoftwareH264Encoder() (Encoder, error) {
	return nil, fmt.Errorf("software H.264 encoder unavailable")
}
