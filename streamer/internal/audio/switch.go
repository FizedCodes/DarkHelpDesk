package audio

// ApplyDeviceSwitch opens the requested device before replacing the active one.
// A failed open leaves the previous device marked active.
func ApplyDeviceSwitch(current, requested string, open func(string) error) (string, error) {
	if requested == "" {
		requested = current
	}
	if err := open(requested); err != nil {
		return current, err
	}
	return requested, nil
}
