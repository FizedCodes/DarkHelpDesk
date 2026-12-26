package encode

import (
	"bytes"
	"image"
	"image/jpeg"
)

type Encoded struct {
	Codec  string
	Bytes  []byte
	Width  int
	Height int
	JPEG   bool
}

type Encoder interface {
	Encode(width, height int, bgra []byte, quality int) (Encoded, error)
	Close()
}

func Open() Encoder {
	if enc, err := openHardware(); err == nil && enc != nil {
		return enc
	}
	return jpegEncoder{}
}

type jpegEncoder struct{}

func (jpegEncoder) Encode(width, height int, bgra []byte, quality int) (Encoded, error) {
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for i := 0; i < width*height; i++ {
		img.Pix[i*4+0] = bgra[i*4+2]
		img.Pix[i*4+1] = bgra[i*4+1]
		img.Pix[i*4+2] = bgra[i*4+0]
		img.Pix[i*4+3] = 255
	}
	if quality < 30 {
		quality = 30
	}
	if quality > 90 {
		quality = 90
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return Encoded{}, err
	}
	return Encoded{Codec: "jpeg", Bytes: buf.Bytes(), Width: width, Height: height, JPEG: true}, nil
}

func (jpegEncoder) Close() {}
