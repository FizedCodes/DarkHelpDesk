//go:build !windows

package encode

func adapterDriverVersion(luid uint64) string {
	_ = luid
	return ""
}
