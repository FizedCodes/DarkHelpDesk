package encode

import (
	"bytes"
	"image"
	"image/jpeg"
	"sync"

	"darkhelpdesk/streamer/internal/diag"
)

type Encoded struct {
	Codec     string
	Bytes     []byte
	Width     int
	Height    int
	JPEG      bool
	Buffering bool
}

var errNeedMoreInput = errString("h264 buffering")

type Encoder interface {
	Encode(width, height int, bgra []byte, quality int) (Encoded, error)
	RequestKeyframe()
	Codec() string
	Close()
}

func Open() Encoder {
	if enc, err := openHardware(); err == nil && enc != nil {
		diag.Printf("opened H.264 encoder codec=%s", enc.Codec())
		return &fallbackEncoder{hardware: enc, software: jpegEncoder{}}
	} else if err != nil {
		diag.Printf("H.264 encoder unavailable, using JPEG: %v", err)
	}
	return jpegEncoder{}
}

func JPEG() Encoder { return jpegEncoder{} }

const jpegFallbackAfter = 8

type fallbackEncoder struct {
	mu        sync.Mutex
	hardware  Encoder
	software  jpegEncoder
	fails     int
	reason    string
	usingJPEG bool
}

func (e *fallbackEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.hardware != nil && !e.usingJPEG {
		out, err := e.hardware.Encode(width, height, bgra, quality)
		if err == nil && out.Buffering {
			e.fails = 0
			return out, nil
		}
		if err == errNeedMoreInput {
			e.fails = 0
			return Encoded{Codec: "h264", Buffering: true, Width: width, Height: height}, nil
		}
		if err == nil && len(out.Bytes) > 0 {
			e.fails = 0
			e.reason = ""
			return out, nil
		}
		e.fails++
		if err != nil {
			e.reason = err.Error()
		} else {
			e.reason = "h264 encoder returned an empty frame"
		}
		diag.Errorf("h264 encode failed consecutive=%d: %s", e.fails, e.reason)
		if !ConsecutiveJPEGFallback(e.fails, jpegFallbackAfter) {
			return Encoded{Codec: e.hardware.Codec(), Buffering: true, Width: width, Height: height}, nil
		}
		e.usingJPEG = true
		diag.Errorf("falling back to JPEG after %d consecutive H.264 failures: %s", e.fails, e.reason)
	}
	return e.software.Encode(width, height, bgra, quality)
}

func (e *fallbackEncoder) RequestKeyframe() {
	if e.hardware != nil {
		e.hardware.RequestKeyframe()
	}
}

func (e *fallbackEncoder) Codec() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.hardware != nil && !e.usingJPEG {
		return e.hardware.Codec()
	}
	return "jpeg"
}

func (e *fallbackEncoder) Reason() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.reason
}

func (e *fallbackEncoder) Close() {
	if e.hardware != nil {
		e.hardware.Close()
	}
}

type jpegEncoder struct{}

var rgbaPool = sync.Pool{New: func() any { return []byte(nil) }}

func (jpegEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	if width <= 0 || height <= 0 || len(bgra) < width*height*4 {
		return Encoded{}, errInvalidFrame
	}
	need := width * height * 4
	buf := rgbaPool.Get().([]byte)
	if cap(buf) < need {
		buf = make([]byte, need)
	} else {
		buf = buf[:need]
	}
	for i := 0; i < width*height; i++ {
		src := i * 4
		buf[src+0] = bgra[src+2]
		buf[src+1] = bgra[src+1]
		buf[src+2] = bgra[src+0]
		buf[src+3] = 255
	}
	img := image.RGBA{Pix: buf, Stride: width * 4, Rect: image.Rect(0, 0, width, height)}
	if quality > 0 && quality <= 9 {
		quality = QualityFromSlider(quality, false)
	}
	quality = clampQuality(quality)
	var out bytes.Buffer
	out.Grow(width * height / 4)
	err := jpeg.Encode(&out, &img, &jpeg.Options{Quality: quality})
	rgbaPool.Put(buf[:0])
	if err != nil {
		return Encoded{}, err
	}
	return Encoded{Codec: "jpeg", Bytes: out.Bytes(), Width: width, Height: height, JPEG: true}, nil
}

func (jpegEncoder) RequestKeyframe() {}

func (jpegEncoder) Codec() string { return "jpeg" }

func (jpegEncoder) Close() {}

func clampQuality(quality int) int {
	if quality < 30 {
		return 30
	}
	if quality > 90 {
		return 90
	}
	return quality
}

// QualityFromSlider maps the Remote Desktop 1-9 slider onto JPEG quality.
func QualityFromSlider(slider int, lowData bool) int {
	quality := 68
	switch {
	case slider <= 1:
		quality = 40
	case slider <= 3:
		quality = 50
	case slider <= 4:
		quality = 58
	case slider <= 6:
		quality = 68
	default:
		quality = 80
	}
	if lowData && quality > 48 {
		quality = 48
	}
	return quality
}

// ScaleForViewport downscales the combined "all monitors" view to about 1920px wide.
// Single-monitor views keep native resolution.
func ScaleForViewport(width, height int, bgra []byte, monitorID string) (int, int, []byte) {
	if monitorID != "" && monitorID != "all" {
		return width, height, bgra
	}
	if width <= 1920 || width <= 0 || height <= 0 {
		return width, height, bgra
	}
	dstW := 1920
	dstH := height * dstW / width
	if dstH < 1 {
		dstH = 1
	}
	dst := make([]byte, dstW*dstH*4)
	workers := 4
	var wg sync.WaitGroup
	rows := (dstH + workers - 1) / workers
	for w := 0; w < workers; w++ {
		y0 := w * rows
		y1 := y0 + rows
		if y1 > dstH {
			y1 = dstH
		}
		if y0 >= y1 {
			continue
		}
		wg.Add(1)
		go func(start, end int) {
			defer wg.Done()
			for y := start; y < end; y++ {
				srcY := y * height / dstH
				srcRow := srcY * width * 4
				dstRow := y * dstW * 4
				for x := 0; x < dstW; x++ {
					si := srcRow + (x*width/dstW)*4
					di := dstRow + x*4
					copy(dst[di:di+4], bgra[si:si+4])
				}
			}
		}(y0, y1)
	}
	wg.Wait()
	return dstW, dstH, dst
}

// ReasonReporter is implemented by encoders that can explain a JPEG fallback.
type ReasonReporter interface {
	Reason() string
}

var errInvalidFrame = errString("invalid frame")

type errString string

func (e errString) Error() string { return string(e) }
