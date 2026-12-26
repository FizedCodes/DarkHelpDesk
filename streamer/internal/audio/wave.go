package audio

import "encoding/binary"

const (
	waveFormatPCM        = 1
	waveFormatIEEEFloat  = 3
	waveFormatExtensible = 0xFFFE
)

// ParseWaveFormat reads a WAVEFORMATEX / WAVEFORMATEXTENSIBLE blob from raw bytes.
// WAVEFORMATEXTENSIBLE SubFormat.Data1 lives at exact offset 24, not a Go-padded struct offset.
func ParseWaveFormat(raw []byte) Format {
	out := Format{SampleRate: CanonicalRate, Channels: 2, Bits: 16}
	if len(raw) < 18 {
		return out
	}
	tag := binary.LittleEndian.Uint16(raw[0:2])
	out.Channels = int(binary.LittleEndian.Uint16(raw[2:4]))
	out.SampleRate = int(binary.LittleEndian.Uint32(raw[4:8]))
	out.Bits = int(binary.LittleEndian.Uint16(raw[14:16]))
	cbSize := binary.LittleEndian.Uint16(raw[16:18])
	out.Float = tag == waveFormatIEEEFloat
	if tag == waveFormatExtensible && cbSize >= 22 && len(raw) >= 28 {
		sub := binary.LittleEndian.Uint32(raw[24:28])
		if sub == waveFormatIEEEFloat {
			out.Float = true
		}
		if sub == waveFormatPCM {
			out.Float = false
		}
	}
	if out.SampleRate == 0 {
		out.SampleRate = CanonicalRate
	}
	if out.Channels == 0 {
		out.Channels = 2
	}
	if out.Bits == 0 {
		out.Bits = 16
	}
	return out
}
