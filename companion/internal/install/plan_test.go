package install

import (
	"strings"
	"testing"

	"darkhelpdesk/companion/internal/config"
)

func TestInstallPlanUsesHonestNames(t *testing.T) {
	paths := ResolvePaths(`C:\Program Files\DarkHelpDesk Companion DC2`)
	steps := InstallSteps(paths)
	joined := ""
	for _, step := range steps {
		joined += step.Name + " " + strings.Join(step.Args, " ") + "\n"
	}
	for _, want := range []string{config.ServiceName, config.ServiceDisplayName, config.WatchdogTaskName, "restart/5000"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("install plan missing %q in\n%s", want, joined)
		}
	}
	if strings.Contains(strings.ToLower(joined), "svchost") {
		t.Fatal("install plan must not spoof process names")
	}
}

func TestUninstallPlanRemovesServiceAndTask(t *testing.T) {
	paths := ResolvePaths(`C:\Program Files\DarkHelpDesk Companion DC2`)
	steps := UninstallSteps(paths)
	if len(steps) < 3 {
		t.Fatalf("expected uninstall steps, got %d", len(steps))
	}
	if steps[1].Args[1] != config.ServiceName {
		t.Fatalf("delete service args: %v", steps[1].Args)
	}
	foundTask := false
	for _, step := range steps {
		if strings.Contains(strings.Join(step.Args, " "), config.WatchdogTaskName) {
			foundTask = true
		}
	}
	if !foundTask {
		t.Fatal("uninstall plan must delete the watchdog task")
	}
}

func TestConfirmTextMentionsVisibleService(t *testing.T) {
	text := ConfirmInstallText()
	if !strings.Contains(text, "DHDCompanionDC2") || !strings.Contains(text, "Task Manager") {
		t.Fatalf("confirmation text = %s", text)
	}
}
