package mixer

import (
	"path"
	"strings"
)

// FriendlyProcessName turns a process image path or session label into a short app name.
func FriendlyProcessName(imagePath, displayName string, pid int) string {
	base := strings.TrimSpace(imagePath)
	if base != "" {
		base = strings.ReplaceAll(base, "\\", "/")
		base = path.Base(base)
		base = strings.TrimSuffix(base, ".exe")
		base = strings.TrimSuffix(base, ".EXE")
		if base != "" && base != "." && base != "/" {
			return titleName(base)
		}
	}
	display := strings.TrimSpace(displayName)
	if display != "" && !strings.HasPrefix(strings.ToLower(display), "pid ") {
		return display
	}
	if pid > 0 {
		return "App"
	}
	return "App"
}

func titleName(name string) string {
	if name == "" {
		return name
	}
	return strings.ToUpper(name[:1]) + name[1:]
}

// DedupSessions keeps one mixer row per PID, preferring a real app name.
func DedupSessions(sessions []Session) []Session {
	order := make([]int, 0, len(sessions))
	byPID := make(map[int]Session, len(sessions))
	for _, session := range sessions {
		if session.PID == 0 {
			continue
		}
		existing, ok := byPID[session.PID]
		if !ok {
			order = append(order, session.PID)
			byPID[session.PID] = session
			continue
		}
		if betterName(session.Name, existing.Name) {
			existing.Name = session.Name
		}
		if session.Volume > 0 {
			existing.Volume = session.Volume
		}
		existing.Muted = existing.Muted || session.Muted
		byPID[session.PID] = existing
	}
	out := make([]Session, 0, len(order))
	for _, pid := range order {
		out = append(out, byPID[pid])
	}
	return out
}

func betterName(next, current string) bool {
	if next == "" {
		return false
	}
	if current == "" || current == "App" || strings.HasPrefix(current, "PID ") {
		return true
	}
	return false
}
