package encode

import (
	"fmt"
	"runtime"
	"sync"
)

func pixelWorkers(limit int) int {
	workers := runtime.GOMAXPROCS(0)
	if workers < 1 {
		workers = 1
	}
	if workers > 8 {
		workers = 8
	}
	if limit > 0 && workers > limit {
		workers = limit
	}
	return workers
}

func evenRowBands(height, workers int) [][2]int {
	if height <= 0 {
		return nil
	}
	if workers < 1 {
		workers = 1
	}
	pairs := height / 2
	if pairs < 1 {
		return [][2]int{{0, height}}
	}
	if workers > pairs {
		workers = pairs
	}
	bands := make([][2]int, 0, workers)
	for w := 0; w < workers; w++ {
		y0 := (w * pairs / workers) * 2
		y1 := ((w + 1) * pairs / workers) * 2
		if w == workers-1 {
			y1 = height
		}
		if y0 < y1 {
			bands = append(bands, [2]int{y0, y1})
		}
	}
	return bands
}

func nv12Size(width, height int) int {
	return width*height + width*height/2
}

func bgraToNV12Rows(width, height int, bgra, yPlane, uvPlane []byte, y0, y1 int) {
	for y := y0; y < y1; y++ {
		for x := 0; x < width; x++ {
			i := (y*width + x) * 4
			b := int(bgra[i])
			g := int(bgra[i+1])
			r := int(bgra[i+2])
			yPlane[y*width+x] = byte(clamp8((66*r+129*g+25*b+128)>>8 + 16))
			if y%2 == 0 && x%2 == 0 {
				u := clamp8(((-38*r - 74*g + 112*b + 128) >> 8) + 128)
				v := clamp8(((112*r - 94*g - 18*b + 128) >> 8) + 128)
				uv := (y/2)*width + x
				uvPlane[uv] = byte(u)
				uvPlane[uv+1] = byte(v)
			}
		}
	}
}

func bgraToNV12Serial(width, height int, bgra, dst []byte) {
	bgraToNV12Rows(width, height, bgra, dst[:width*height], dst[width*height:], 0, height)
}

// BGRAToNV12 converts BGRA pixels to NV12 using a parallel row loop.
func BGRAToNV12(width, height int, bgra []byte) []byte {
	return BGRAToNV12Into(nil, width, height, bgra)
}

// BGRAToNV12Into converts BGRA pixels into dst, growing dst only when needed.
func BGRAToNV12Into(dst []byte, width, height int, bgra []byte) []byte {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return nil
	}
	width &^= 1
	height &^= 1
	need := nv12Size(width, height)
	if cap(dst) < need {
		dst = make([]byte, need)
	} else {
		dst = dst[:need]
	}
	yPlane := dst[:width*height]
	uvPlane := dst[width*height:]
	bands := evenRowBands(height, pixelWorkers(height/2))
	if len(bands) <= 1 {
		bgraToNV12Serial(width, height, bgra, dst)
		return dst
	}
	var wg sync.WaitGroup
	for _, band := range bands {
		wg.Add(1)
		go func(y0, y1 int) {
			defer wg.Done()
			bgraToNV12Rows(width, height, bgra, yPlane, uvPlane, y0, y1)
		}(band[0], band[1])
	}
	wg.Wait()
	return dst
}

// CodecFromSPS formats the WebCodecs/ avc1 codec string from an Annex-B SPS NAL.
func CodecFromSPS(sps []byte) string {
	if len(sps) < 4 {
		return ""
	}
	return fmt.Sprintf("avc1.%02x%02x%02x", sps[1], sps[2], sps[3])
}

func clamp8(v int) int {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return v
}

// FrameH264 prefixes Annex-B bytes with a keyframe flag and timestamp.
func FrameH264(keyframe bool, timestampMs uint64, annexB []byte) []byte {
	out := make([]byte, 9+len(annexB))
	if keyframe {
		out[0] = 1
	}
	out[1] = byte(timestampMs >> 56)
	out[2] = byte(timestampMs >> 48)
	out[3] = byte(timestampMs >> 40)
	out[4] = byte(timestampMs >> 32)
	out[5] = byte(timestampMs >> 24)
	out[6] = byte(timestampMs >> 16)
	out[7] = byte(timestampMs >> 8)
	out[8] = byte(timestampMs)
	copy(out[9:], annexB)
	return out
}

type annexBStart struct {
	dataStart int
	codeStart int
}

func annexBNALUnits(data []byte) [][]byte {
	var starts []annexBStart
	for i := 0; i+3 < len(data); i++ {
		if data[i] == 0 && data[i+1] == 0 && data[i+2] == 1 {
			starts = append(starts, annexBStart{dataStart: i + 3, codeStart: i})
			i += 2
		} else if i+4 < len(data) && data[i] == 0 && data[i+1] == 0 && data[i+2] == 0 && data[i+3] == 1 {
			starts = append(starts, annexBStart{dataStart: i + 4, codeStart: i})
			i += 3
		}
	}
	nals := make([][]byte, 0, len(starts))
	for i, start := range starts {
		end := len(data)
		if i+1 < len(starts) {
			end = starts[i+1].codeStart
		}
		if end > start.dataStart {
			nals = append(nals, data[start.dataStart:end])
		}
	}
	return nals
}

func AnnexBIsKeyframe(data []byte) bool {
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		nalType := nal[0] & 0x1f
		if nalType == 5 || nalType == 7 {
			return true
		}
	}
	return false
}

func AnnexBParameterSets(data []byte) (sps, pps []byte) {
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1f {
		case 7:
			sps = append([]byte(nil), nal...)
		case 8:
			pps = append([]byte(nil), nal...)
		}
	}
	return sps, pps
}

func AnnexBHasIDRWithParameterSets(data []byte) bool {
	hasSPS, hasPPS, hasIDR := false, false, false
	for _, nal := range annexBNALUnits(data) {
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1f {
		case 7:
			hasSPS = true
		case 8:
			hasPPS = true
		case 5:
			hasIDR = true
		}
	}
	return hasSPS && hasPPS && hasIDR
}

func annexBStartCode() []byte { return []byte{0, 0, 0, 1} }

// SequenceHeaderParameterSets reads SPS/PPS from MF_MT_MPEG_SEQUENCE_HEADER.
// NVENC and some other MFTs publish parameter sets there, or as an AVC
// decoder configuration record, instead of repeating them in every IDR sample.
func SequenceHeaderParameterSets(header []byte) (sps, pps []byte) {
	if len(header) == 0 {
		return nil, nil
	}
	if sps, pps = AnnexBParameterSets(header); len(sps) > 0 && len(pps) > 0 {
		return sps, pps
	}
	if len(header) < 7 || header[0] != 1 {
		return nil, nil
	}
	i := 5
	nSPS := int(header[i] & 0x1f)
	i++
	for n := 0; n < nSPS && i+2 <= len(header); n++ {
		size := int(header[i])<<8 | int(header[i+1])
		i += 2
		if size <= 0 || i+size > len(header) {
			return nil, nil
		}
		sps = append([]byte(nil), header[i:i+size]...)
		i += size
	}
	if i >= len(header) {
		return sps, nil
	}
	nPPS := int(header[i])
	i++
	for n := 0; n < nPPS && i+2 <= len(header); n++ {
		size := int(header[i])<<8 | int(header[i+1])
		i += 2
		if size <= 0 || i+size > len(header) {
			return sps, nil
		}
		pps = append([]byte(nil), header[i:i+size]...)
		i += size
	}
	return sps, pps
}

func PrependAnnexBParameterSets(annex, sps, pps []byte) []byte {
	if AnnexBHasIDRWithParameterSets(annex) || len(sps) == 0 || len(pps) == 0 {
		return annex
	}
	out := make([]byte, 0, 8+len(sps)+len(pps)+len(annex))
	out = append(out, annexBStartCode()...)
	out = append(out, sps...)
	out = append(out, annexBStartCode()...)
	out = append(out, pps...)
	out = append(out, annex...)
	return out
}

func clampSlider(slider int) int {
	if slider < 1 {
		return 1
	}
	if slider > 9 {
		return 9
	}
	return slider
}

// BitrateForQuality maps the Remote Desktop 1-9 slider onto an H.264 target bitrate.
// width is the encoded frame width after viewport scaling; composites wider than
// 1920px get modest dual-monitor headroom without WAN-choking peaks.
func BitrateForQuality(slider int, lowData bool, width int) int {
	return BitrateForQualityScaled(slider, lowData, width, 1)
}

// BitrateForQualityScaled applies congestion backpressure on top of the quality slider.
func BitrateForQualityScaled(slider int, lowData bool, width int, scale float64) int {
	slider = clampSlider(slider)
	bitrate := 4_500_000
	switch slider {
	case 1:
		bitrate = 800_000
	case 2:
		bitrate = 1_200_000
	case 3:
		bitrate = 2_000_000
	case 4:
		bitrate = 3_000_000
	case 5:
		bitrate = 4_500_000
	case 6:
		bitrate = 6_000_000
	case 7:
		bitrate = 8_500_000
	case 8:
		bitrate = 12_000_000
	case 9:
		bitrate = 16_000_000
	}
	if width > 1920 {
		bitrate = bitrate * 5 / 4
	}
	cap := 16_000_000
	if width > 1920 && cap > 12_000_000 {
		cap = 12_000_000
	}
	if lowData {
		cap = 1_800_000
		if width > 1920 {
			cap = 2_400_000
		}
	}
	if bitrate > cap {
		bitrate = cap
	}
	if scale <= 0 {
		scale = 1
	}
	if scale < 1 {
		bitrate = int(float64(bitrate) * scale)
	}
	floor := QualityBitrateFloor(slider, lowData)
	if bitrate < floor {
		bitrate = floor
	}
	if bitrate > cap {
		bitrate = cap
	}
	return bitrate
}

// QualityBitrateFloor is the lowest encoder target for the quality slider.
// Quality 6 keeps about 3 Mbps so 1080p text stays readable after ABR or a tile share.
func QualityBitrateFloor(slider int, lowData bool) int {
	slider = clampSlider(slider)
	floors := [...]int{0, 800_000, 1_200_000, 1_600_000, 2_000_000, 2_500_000, 3_000_000, 4_000_000, 5_000_000, 6_000_000}
	floor := floors[slider]
	if lowData {
		cap := 1_800_000
		if floor > cap {
			floor = cap
		}
		low := 400_000 + slider*80_000
		if low < floor {
			floor = low
		}
	}
	return floor
}

// BackgroundBitrateFloor is the lowest target for a non-priority tile.
func BackgroundBitrateFloor(slider int, lowData bool) int {
	floor := QualityBitrateFloor(slider, lowData) * 2 / 5
	if lowData {
		if floor < 300_000 {
			return 300_000
		}
		return floor
	}
	if floor < 1_200_000 {
		return 1_200_000
	}
	return floor
}

// MaxQPForQuality caps H.264 QP so static text stays sharp. Lower is sharper.
func MaxQPForQuality(slider int) int {
	slider = clampSlider(slider)
	switch {
	case slider >= 8:
		return 24
	case slider >= 6:
		return 28
	case slider >= 4:
		return 32
	default:
		return 36
	}
}

// QualityVsSpeed maps the 1-9 slider onto AVEncCommonQualityVsSpeed.
// Values stay at or below 35 so raising Quality increases bitrate and
// sharpness without stalling the encoder on a slow quality-first pass.
func QualityVsSpeed(slider int) int {
	slider = clampSlider(slider)
	switch {
	case slider <= 5:
		return 20
	case slider <= 7:
		return 30
	default:
		return 35
	}
}

// ClampFPS keeps the Remote Desktop capture/encode rate inside 5..60.
// A missing or zero value defaults to 60 FPS.
func ClampFPS(fps int) int {
	if fps <= 0 {
		return 60
	}
	if fps < 5 {
		return 5
	}
	if fps > 60 {
		return 60
	}
	return fps
}

// FrameDurationHNS is the Media Foundation sample duration for fps, in 100 ns units.
func FrameDurationHNS(fps int) int64 {
	fps = ClampFPS(fps)
	return 10_000_000 / int64(fps)
}

// MaxBitRateForTarget returns the PeakConstrainedVBR peak bitrate.
func MaxBitRateForTarget(bitrate int) int {
	peak := bitrate * 3 / 2
	if peak > 16_000_000 {
		return 16_000_000
	}
	if peak < 1 {
		return 1
	}
	return peak
}

// ViewportMaxWidth keeps low-quality All views readable and lets higher quality
// keep more of a dual-monitor composite, still even and within H.264 limits.
func ViewportMaxWidth(quality int, lowData bool) int {
	return ViewportMaxWidthSharp(quality, lowData, false)
}

// ViewportMaxWidthSharp raises the All-displays cap when Sharp Text is enabled.
func ViewportMaxWidthSharp(quality int, lowData bool, sharp bool) int {
	if lowData {
		return 1920
	}
	quality = clampSlider(quality)
	width := 3840
	switch {
	case quality <= 2:
		width = 1920
	case quality <= 4:
		width = 2560
	case quality <= 6:
		width = 3072
	}
	if sharp {
		switch {
		case width < 2560:
			width = 2560
		case width < 3072:
			width = 3072
		default:
			width = 3840
		}
	}
	return width
}

// NextH264MaxWidth steps a failed dual-monitor encode down before JPEG fallback.
func NextH264MaxWidth(width int) int {
	switch {
	case width > 3072:
		return 3072
	case width > 2560:
		return 2560
	case width > 1920:
		return 1920
	default:
		return width
	}
}

// H264LevelForFrame picks an MF H.264 level that can hold the encoded frame.
func H264LevelForFrame(width, height int) uint32 {
	mb := ((width + 15) / 16) * ((height + 15) / 16)
	if mb <= 8704 {
		return 42
	}
	if mb <= 22080 {
		return 50
	}
	return 51
}
