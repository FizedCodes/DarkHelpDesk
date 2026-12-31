package encode

import "sync"

var (
	vendorLookupMu     sync.Mutex
	adapterVendorFn    func(uint64) uint32
	clsidVendorFn      func(string) uint32
	adapterVendorCache = map[uint64]uint32{}
	clsidVendorCache   = map[string]uint32{}
)

// SetVendorLookupsForTest injects adapter and MFT vendor lookups.
func SetVendorLookupsForTest(adapter func(uint64) uint32, clsid func(string) uint32) {
	vendorLookupMu.Lock()
	adapterVendorFn = adapter
	clsidVendorFn = clsid
	adapterVendorCache = map[uint64]uint32{}
	clsidVendorCache = map[string]uint32{}
	vendorLookupMu.Unlock()
}

func adapterVendorID(luid uint64) uint32 {
	if luid == 0 {
		return 0
	}
	vendorLookupMu.Lock()
	fn := adapterVendorFn
	if vendor, ok := adapterVendorCache[luid]; ok && fn == nil {
		vendorLookupMu.Unlock()
		return vendor
	}
	vendorLookupMu.Unlock()
	var vendor uint32
	if fn != nil {
		vendor = fn(luid)
	} else {
		vendor = platformAdapterVendor(luid)
	}
	if vendor != 0 {
		vendorLookupMu.Lock()
		adapterVendorCache[luid] = vendor
		vendorLookupMu.Unlock()
	}
	return vendor
}

func clsidVendor(clsid string) uint32 {
	if clsid == "" {
		return 0
	}
	vendorLookupMu.Lock()
	fn := clsidVendorFn
	if vendor, ok := clsidVendorCache[clsid]; ok && fn == nil {
		vendorLookupMu.Unlock()
		return vendor
	}
	vendorLookupMu.Unlock()
	var vendor uint32
	if fn != nil {
		vendor = fn(clsid)
	} else {
		vendor = platformCLSIDVendor(clsid)
	}
	if vendor != 0 {
		vendorLookupMu.Lock()
		clsidVendorCache[clsid] = vendor
		vendorLookupMu.Unlock()
	}
	return vendor
}
