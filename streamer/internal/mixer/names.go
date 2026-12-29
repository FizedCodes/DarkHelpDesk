package mixer

import (
	"hash/fnv"
	"os"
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

// ProcessImageFromSessionInstance extracts an executable name from a WASAPI
// session instance identifier such as:
//
//	{0.0.0.00000000}.{guid}|\Device\HarddiskVolume3\Program Files\App\app.exe%b{guid}
func ProcessImageFromSessionInstance(id string) string {
	s := strings.TrimSpace(id)
	if s == "" {
		return ""
	}
	if i := strings.Index(s, "%b"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndex(s, "|"); i >= 0 {
		s = s[i+1:]
	}
	s = strings.ReplaceAll(s, "\\", "/")
	base := path.Base(s)
	if base == "." || base == "/" || base == "" {
		return ""
	}
	if strings.Contains(base, ".") {
		return base
	}
	return ""
}

func processBaseName(imagePath string) string {
	base := strings.TrimSpace(imagePath)
	if base == "" {
		return ""
	}
	base = strings.ReplaceAll(base, "\\", "/")
	return strings.ToLower(path.Base(base))
}

// HiddenMixerProcess reports sessions that should never appear in the per-app mixer.
func HiddenMixerProcess(pid int, imagePath string, selfPID int, systemSounds bool) bool {
	if systemSounds {
		return true
	}
	if selfPID > 0 && pid == selfPID {
		return true
	}
	base := processBaseName(imagePath)
	switch base {
	case "audiodg.exe", "audiodg", "dhd-webrtc.exe", "dhd-webrtc":
		return true
	}
	return false
}

// SyntheticPIDMin is the first fake mixer id used when WASAPI cannot report a PID.
const SyntheticPIDMin = 1_000_000_000

// IsSyntheticPID reports grouped fallback ids that should stay hidden in the UI.
func IsSyntheticPID(pid int) bool {
	return pid >= SyntheticPIDMin
}

// SessionPID returns a stable mixer id. When WASAPI cannot report a PID, a
// synthetic positive id is derived from the process name so the UI can still
// key and group the row.
func SessionPID(pid int, name string) int {
	if pid != 0 {
		return pid
	}
	key := strings.ToLower(strings.TrimSpace(name))
	if key == "" || key == "app" {
		return 0
	}
	sum := fnv.New32a()
	_, _ = sum.Write([]byte(key))
	id := int(sum.Sum32()%1_000_000_000) + SyntheticPIDMin
	if id == os.Getpid() {
		id++
	}
	return id
}

func mergeOutputLabels(current, next string) string {
	next = strings.TrimSpace(next)
	if next == "" {
		return current
	}
	if current == "" {
		return next
	}
	for _, part := range strings.Split(current, ", ") {
		if strings.EqualFold(strings.TrimSpace(part), next) {
			return current
		}
	}
	return current + ", " + next
}

func sessionGroupKey(session Session) string {
	if session.PID != 0 {
		return "pid:" + itoa(session.PID)
	}
	name := strings.ToLower(strings.TrimSpace(session.Name))
	if name != "" && name != "app" {
		return "name:" + name
	}
	return ""
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// DedupSessions keeps one mixer row per process, preferring a real app name
// and merging output-device labels from every endpoint that reported the app.
func DedupSessions(sessions []Session) []Session {
	order := make([]string, 0, len(sessions))
	byKey := make(map[string]Session, len(sessions))
	nameToKey := make(map[string]string, len(sessions))

	for _, session := range sessions {
		if session.PID == 0 && strings.TrimSpace(session.Name) == "" {
			continue
		}
		if session.PID == 0 {
			session.PID = SessionPID(0, session.Name)
		}
		if session.PID == 0 {
			continue
		}
		key := sessionGroupKey(session)
		if key == "" {
			continue
		}
		nameKey := strings.ToLower(strings.TrimSpace(session.Name))
		if existingKey, ok := nameToKey[nameKey]; ok && nameKey != "" && nameKey != "app" {
			key = existingKey
		}
		existing, ok := byKey[key]
		if !ok {
			order = append(order, key)
			byKey[key] = session
			if nameKey != "" && nameKey != "app" {
				nameToKey[nameKey] = key
			}
			continue
		}
		if betterName(session.Name, existing.Name) {
			existing.Name = session.Name
		}
		if session.PID > 0 && !IsSyntheticPID(session.PID) && IsSyntheticPID(existing.PID) {
			existing.PID = session.PID
		}
		if session.Volume > 0 {
			existing.Volume = session.Volume
		}
		existing.Muted = existing.Muted || session.Muted
		existing.Output = mergeOutputLabels(existing.Output, session.Output)
		if existing.Exe == "" && session.Exe != "" {
			existing.Exe = session.Exe
		}
		byKey[key] = existing
	}
	out := make([]Session, 0, len(order))
	for _, key := range order {
		out = append(out, byKey[key])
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
