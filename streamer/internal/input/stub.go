//go:build !windows

package input

type stubInjector struct{}

func openPlatform() Injector { return stubInjector{} }

func (stubInjector) Move(int, int)       {}
func (stubInjector) Button(int, bool)    {}
func (stubInjector) Wheel(int)           {}
func (stubInjector) Key(string, bool)    {}
func (stubInjector) SetClipboard(string) {}
