//go:build !windows

package encode

// ListPhysicalAdapters is empty off Windows. Tests pass adapters directly.
func ListPhysicalAdapters() []PhysicalAdapter { return nil }
