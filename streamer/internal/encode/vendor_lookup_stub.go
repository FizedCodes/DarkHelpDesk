//go:build !windows

package encode

func platformAdapterVendor(luid uint64) uint32 {
	_ = luid
	return 0
}

func platformCLSIDVendor(clsid string) uint32 {
	_ = clsid
	return 0
}
