package capture

import "sync"

// OnceCallback allocates a Windows syscall callback at most once per process.
// syscall.NewCallback slots are never garbage-collected and are capped at 2000.
type OnceCallback struct {
	once   sync.Once
	ptr    uintptr
	allocs int
}

func (c *OnceCallback) Get(alloc func() uintptr) uintptr {
	c.once.Do(func() {
		c.allocs++
		c.ptr = alloc()
	})
	return c.ptr
}

func (c *OnceCallback) Allocs() int {
	return c.allocs
}
