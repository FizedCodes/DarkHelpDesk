//go:build !windows

package encode

type stubShareBackend struct{}

func platformShareBackend() ShareBackend { return stubShareBackend{} }

func (stubShareBackend) Probe(pair SharePair) (string, error) {
	_ = pair
	return "", errString("cross-adapter share unavailable")
}
