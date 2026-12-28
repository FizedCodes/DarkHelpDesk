package capture

const (
	acquireTimeoutMS    = 4
	acquireFirstFrameMS = 16
	acquireHighFPSMS    = 8
)

// AcquireTimeoutMS is the DXGI AcquireNextFrame wait. The first frame keeps a
// longer wait so duplication can start; once frames are flowing, rates above
// 30 FPS use an 8 ms timeout so 60 FPS stays snappy.
func AcquireTimeoutMS(fps int, firstFrame bool) int {
	if firstFrame {
		return acquireFirstFrameMS
	}
	if fps > 30 {
		return acquireHighFPSMS
	}
	return acquireTimeoutMS
}
