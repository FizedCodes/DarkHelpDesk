package audio

import "testing"

func TestMicArrayExposedOnlyWhenMoreThanOneRawChannel(t *testing.T) {
	if MicArrayExposed(1) || MicArrayExposed(0) {
		t.Fatal("a mono mic is not an array")
	}
	if !MicArrayExposed(2) {
		t.Fatal("two raw channels must be reported as an array")
	}
	stats := &CaptureStats{}
	stats.NoteMicChannels(2)
	if stats.RawMicChannels() != 2 {
		t.Fatalf("channels=%d", stats.RawMicChannels())
	}
	if line := stats.Line(); line == "" || !containsAll(line, "micRawChannels=2", "micArray=yes") {
		t.Fatalf("stats line=%s", line)
	}
}

func containsAll(line string, parts ...string) bool {
	for _, part := range parts {
		if !containsText(line, part) {
			return false
		}
	}
	return true
}

func containsText(line, part string) bool {
	return len(part) == 0 || (len(line) >= len(part) && (line == part || len(line) > 0 && (func() bool {
		for i := 0; i+len(part) <= len(line); i++ {
			if line[i:i+len(part)] == part {
				return true
			}
		}
		return false
	})()))
}
