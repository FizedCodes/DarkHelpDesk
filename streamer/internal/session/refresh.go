package session

import "time"

const (
	minActiveRefreshFPS     = 15
	motionStopKeyframeDelay = time.Second
	recentMotionWindow      = 2 * time.Second
)

// MinActiveRefreshFPS is the floor for a pinned or active monitor during motion or a foreground game.
func MinActiveRefreshFPS() int { return minActiveRefreshFPS }

// ActiveMonitorNeedsMinRefresh reports whether a pinned/active monitor should keep encoding
// even when Desktop Duplication reports few dirty rectangles.
func ActiveMonitorNeedsMinRefresh(activeOrPinned, gameOnMonitor, recentMotion bool) bool {
	return activeOrPinned && (gameOnMonitor || recentMotion)
}

// MinRefreshDue reports whether the 15 FPS floor should emit another frame.
func MinRefreshDue(now, lastSent time.Time) bool {
	if lastSent.IsZero() {
		return true
	}
	return now.Sub(lastSent) >= time.Second/time.Duration(minActiveRefreshFPS)
}

// MotionStopKeyframeDue reports whether a sharp keyframe should be sent about 1s after motion stops.
func MotionStopKeyframeDue(now, lastMotion, lastStopKey time.Time) bool {
	if lastMotion.IsZero() {
		return false
	}
	if now.Sub(lastMotion) < motionStopKeyframeDelay {
		return false
	}
	if now.Sub(lastMotion) > motionStopKeyframeDelay+1500*time.Millisecond {
		return false
	}
	if !lastStopKey.IsZero() && !lastStopKey.Before(lastMotion.Add(motionStopKeyframeDelay)) {
		return false
	}
	return true
}

// RecentMotion reports whether this monitor saw a dirty frame recently.
func RecentMotion(now, lastMotion time.Time) bool {
	if lastMotion.IsZero() {
		return false
	}
	return now.Sub(lastMotion) <= recentMotionWindow
}
