package audio

import (
	"strings"

	"darkhelpdesk/streamer/internal/mixer"
)

// SelectFallbackOutputs chooses loopback endpoints when process loopback is unavailable.
// SteelSeries Sonar virtual playback channels are mixed alone so physical speakers that
// Sonar feeds into are never captured a second time. Without Sonar, the caller should
// capture the Windows default render endpoint.
func SelectFallbackOutputs(outputs []mixer.Mic) []mixer.Mic {
	sonar := make([]mixer.Mic, 0, len(outputs))
	for _, output := range outputs {
		if IsSonarPlaybackEndpoint(output.Name) {
			sonar = append(sonar, output)
		}
	}
	return sonar
}

// IsSonarPlaybackEndpoint reports virtual Sonar channels that carry app audio.
func IsSonarPlaybackEndpoint(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	if n == "" || !strings.Contains(n, "sonar") {
		return false
	}
	if strings.Contains(n, "stream") || strings.Contains(n, "microphone") || strings.Contains(n, " mic") {
		return false
	}
	return strings.Contains(n, "gaming") ||
		strings.Contains(n, "media") ||
		strings.Contains(n, "chat") ||
		strings.Contains(n, "aux")
}
