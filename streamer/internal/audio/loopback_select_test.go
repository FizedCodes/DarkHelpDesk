package audio

import (
	"testing"

	"darkhelpdesk/streamer/internal/mixer"
)

func TestSelectFallbackOutputsPrefersSonarPlaybackOnly(t *testing.T) {
	outputs := []mixer.Mic{
		{ID: "sonar-gaming", Name: "SteelSeries Sonar - Gaming"},
		{ID: "sonar-media", Name: "SteelSeries Sonar - Media"},
		{ID: "sonar-chat", Name: "SteelSeries Sonar - Chat"},
		{ID: "sonar-aux", Name: "SteelSeries Sonar - Aux"},
		{ID: "sonar-stream", Name: "SteelSeries Sonar - Stream"},
		{ID: "sonar-mic", Name: "SteelSeries Sonar - Microphone"},
		{ID: "hdmi", Name: "LS24DG30X"},
		{ID: "phones", Name: "Headphones (Dark's Beats)"},
	}
	got := SelectFallbackOutputs(outputs)
	if len(got) != 4 {
		t.Fatalf("sonar mix=%d %+v", len(got), got)
	}
	for _, item := range got {
		if !IsSonarPlaybackEndpoint(item.Name) {
			t.Fatalf("physical endpoint leaked into fallback mix: %+v", item)
		}
	}
}

func TestSelectFallbackOutputsWithoutSonarUsesDefault(t *testing.T) {
	got := SelectFallbackOutputs([]mixer.Mic{
		{ID: "hdmi", Name: "LS24DG30X"},
		{ID: "phones", Name: "Headphones"},
	})
	if len(got) != 0 {
		t.Fatalf("expected default-endpoint fallback, got %+v", got)
	}
}
