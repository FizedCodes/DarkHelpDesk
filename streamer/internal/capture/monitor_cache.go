package capture

import "time"

const monitorRefreshInterval = 5 * time.Second

func monitorsNeedRefresh(cached int, refreshedAt, now time.Time, force bool) bool {
	if force || cached == 0 || refreshedAt.IsZero() {
		return true
	}
	return now.Sub(refreshedAt) >= monitorRefreshInterval
}
