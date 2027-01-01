package protocol

import "testing"

func TestTagAndUntagMonitorPacket(t *testing.T) {
	inner := []byte{1, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 1, 0x65}
	tagged := TagMonitorPacket(2, inner)
	if tagged[0] != 2 {
		t.Fatalf("monitor index=%d", tagged[0])
	}
	index, payload, ok := UntagMonitorPacket(tagged)
	if !ok || index != 2 {
		t.Fatalf("untag index=%d ok=%v", index, ok)
	}
	if string(payload) != string(inner) {
		t.Fatalf("inner payload mismatch")
	}
	if !IsVideoPacket(TypeVideoMonitor) || !IsJPEGPacket(TypeJPEGMonitor) {
		t.Fatal("monitor packet kinds must be classified as media")
	}
	if IsVideoPacket(TypeVideo) != true || TypeVideoMonitor != 7 || TypeJPEGMonitor != 8 {
		t.Fatal("packet kind constants")
	}
}
