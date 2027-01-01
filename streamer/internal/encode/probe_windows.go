//go:build windows

package encode

import "darkhelpdesk/streamer/internal/diag"

func probeEncoders() {
	adapters := ListPhysicalAdapters()
	if len(adapters) == 0 {
		enc, err := openHardware()
		if err != nil || enc == nil {
			return
		}
		defer enc.Close()
		if Blacklisted(encoderIdentity(enc).LUID, encoderIdentity(enc).CLSID, encoderIdentity(enc).Driver) {
			return
		}
		if !probeOne(enc, "matched") {
			rememberProbeFailure(enc)
		}
		return
	}
	for _, adapter := range adapters {
		if adapter.Software || adapter.Virtual || adapter.LUID == 0 {
			continue
		}
		driver := adapterDriverVersion(adapter.LUID)
		if Blacklisted(adapter.LUID, "", driver) {
			diag.Printf("encoder probe skip cached adapter luid=%#x driver=%s", adapter.LUID, driver)
			continue
		}
		enc, err := openOtherHardware(adapter.LUID, adapter.Vendor)
		if err != nil || enc == nil {
			continue
		}
		label := adapter.Name
		if !probeOne(enc, label) {
			rememberProbeFailure(enc)
		} else {
			diag.Printf("encoder probe ok adapter=%s luid=%#x driver=%s", label, adapter.LUID, driver)
		}
		enc.Close()
	}
}
