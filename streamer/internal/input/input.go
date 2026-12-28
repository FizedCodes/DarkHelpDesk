package input

type Injector interface {
	Move(x, y int)
	Button(button int, down bool)
	Wheel(delta int)
	Key(name string, down bool)
	SetClipboard(text string)
}

func Open() Injector { return openPlatform() }
