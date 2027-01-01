package mixer

import (
	"path"
	"strings"
)

// SessionNode is one WASAPI session plus the process-tree data used to group it.
type SessionNode struct {
	PID        int
	ParentPID  int
	Name       string
	Volume     int
	Muted      bool
	Output     string
	Exe        string
	SessionID  string
	InstanceID string
}

// ProcessNode is one process in a parent-pid snapshot.
type ProcessNode struct {
	PID       int
	ParentPID int
	Exe       string
}

func exeBase(imagePath string) string {
	base := processBaseName(imagePath)
	if base == "" {
		return ""
	}
	return strings.TrimSuffix(base, ".exe")
}

func chromeFamily(exe string) bool {
	switch exeBase(exe) {
	case "chrome", "msedge", "brave", "opera", "vivaldi", "chromium", "browser", "robloxplayerbeta", "roblox":
		return true
	}
	return false
}

func audioServiceProcess(exe string) bool {
	base := processBaseName(exe)
	return strings.Contains(base, "audioservice") || strings.Contains(strings.ToLower(exe), "audio.mojom.audioservice")
}

// RootPID walks parents until the tree leaves the same app family.
func RootPID(pid int, procs map[int]ProcessNode) int {
	if pid <= 0 {
		return pid
	}
	seen := map[int]bool{}
	current := pid
	startExe := ""
	if node, ok := procs[pid]; ok {
		startExe = exeBase(node.Exe)
	}
	for current > 0 && !seen[current] {
		seen[current] = true
		node, ok := procs[current]
		if !ok || node.ParentPID <= 0 || node.ParentPID == current {
			return current
		}
		parent, ok := procs[node.ParentPID]
		if !ok {
			return current
		}
		parentExe := exeBase(parent.Exe)
		childExe := exeBase(node.Exe)
		sameFamily := parentExe != "" && (parentExe == childExe || parentExe == startExe || chromeFamily(parent.Exe) && (chromeFamily(node.Exe) || audioServiceProcess(node.Exe)))
		if !sameFamily && startExe != "" && parentExe != startExe && !audioServiceProcess(node.Exe) {
			return current
		}
		current = node.ParentPID
	}
	return pid
}

func groupKeyForNode(node SessionNode, procs map[int]ProcessNode) string {
	exe := node.Exe
	if exe == "" {
		exe = ProcessImageFromSessionInstance(node.InstanceID)
	}
	root := RootPID(node.PID, procs)
	rootExe := exe
	if proc, ok := procs[root]; ok && proc.Exe != "" {
		rootExe = proc.Exe
	}
	base := exeBase(rootExe)
	if base == "" {
		base = exeBase(exe)
	}
	if base != "" {
		return "exe:" + base
	}
	if root > 0 {
		return "pid:" + itoa(root)
	}
	if node.PID > 0 {
		return "pid:" + itoa(node.PID)
	}
	name := strings.ToLower(strings.TrimSpace(node.Name))
	if name != "" {
		return "name:" + name
	}
	if node.SessionID != "" {
		return "sid:" + node.SessionID
	}
	return ""
}

// GroupSessionsByApp collapses WASAPI sessions that belong to the same app
// process tree or executable. Chromium audio-service children and extra game
// sessions land on the parent app row.
func GroupSessionsByApp(nodes []SessionNode, procs map[int]ProcessNode) []Session {
	if procs == nil {
		procs = map[int]ProcessNode{}
	}
	order := make([]string, 0, len(nodes))
	byKey := map[string]Session{}
	members := map[string][]int{}
	for _, node := range nodes {
		if node.PID == 0 && strings.TrimSpace(node.Name) == "" && node.SessionID == "" {
			continue
		}
		session := Session{
			PID:    node.PID,
			Name:   node.Name,
			Volume: node.Volume,
			Muted:  node.Muted,
			Output: node.Output,
			Exe:    node.Exe,
		}
		if session.PID == 0 {
			session.PID = SessionPID(0, session.Name)
		}
		if session.Name == "" {
			session.Name = FriendlyProcessName(node.Exe, "", node.PID)
		}
		key := groupKeyForNode(node, procs)
		if key == "" {
			continue
		}
		root := RootPID(node.PID, procs)
		if root > 0 {
			session.PID = root
			if proc, ok := procs[root]; ok && proc.Exe != "" {
				session.Exe = proc.Exe
				session.Name = FriendlyProcessName(proc.Exe, session.Name, root)
			}
		}
		existing, ok := byKey[key]
		if !ok {
			order = append(order, key)
			byKey[key] = session
			if node.PID > 0 {
				members[key] = append(members[key], node.PID)
			}
			continue
		}
		if betterName(session.Name, existing.Name) {
			existing.Name = session.Name
		}
		if session.Volume > 0 {
			existing.Volume = session.Volume
		}
		existing.Muted = existing.Muted || session.Muted
		existing.Output = mergeOutputLabels(existing.Output, session.Output)
		if existing.Exe == "" && session.Exe != "" {
			existing.Exe = session.Exe
		}
		if session.PID > 0 && (existing.PID == 0 || IsSyntheticPID(existing.PID)) {
			existing.PID = session.PID
		}
		byKey[key] = existing
		if node.PID > 0 {
			members[key] = append(members[key], node.PID)
		}
	}
	out := make([]Session, 0, len(order))
	for _, key := range order {
		item := byKey[key]
		item.MemberPIDs = uniqueInts(members[key])
		out = append(out, item)
	}
	return out
}

func uniqueInts(values []int) []int {
	if len(values) == 0 {
		return nil
	}
	seen := map[int]bool{}
	out := make([]int, 0, len(values))
	for _, value := range values {
		if value == 0 || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

// SessionMatchesGroup reports whether a WASAPI session belongs to a mixer row.
func SessionMatchesGroup(row Session, sessionPID int, sessionExe, instanceID string, procs map[int]ProcessNode) bool {
	if row.PID != 0 && (sessionPID == row.PID || containsInt(row.MemberPIDs, sessionPID)) {
		return true
	}
	if sessionPID > 0 && RootPID(sessionPID, procs) == row.PID {
		return true
	}
	rowExe := exeBase(row.Exe)
	gotExe := exeBase(sessionExe)
	if gotExe == "" {
		gotExe = exeBase(ProcessImageFromSessionInstance(instanceID))
	}
	if rowExe != "" && gotExe != "" && rowExe == gotExe {
		return true
	}
	if rowExe != "" && chromeFamily(row.Exe) && (chromeFamily(sessionExe) || audioServiceProcess(sessionExe) || audioServiceProcess(instanceID)) {
		return true
	}
	return false
}

func containsInt(values []int, want int) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// ProcessImageBase is the lowercase executable file name.
func ProcessImageBase(imagePath string) string {
	base := strings.TrimSpace(imagePath)
	if base == "" {
		return ""
	}
	base = strings.ReplaceAll(base, "\\", "/")
	return strings.ToLower(path.Base(base))
}
