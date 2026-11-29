// draft-image-worker is a single-use Linux helper. Nothing reads fd 0 until
// the mandatory kernel sandbox has been installed and checked.
package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"io"
	"os"

	"omni_money/backend/draftimage/raster"
	"omni_money/backend/models"
)

func main() {
	if len(os.Args) != 2 || decodeIsolated(os.Args[1]) != nil {
		os.Exit(1)
	}
}

var errInvalid = errors.New("invalid input")

func decode(mime string, src io.Reader, dst io.Writer) error {
	data, err := io.ReadAll(io.LimitReader(src, models.MaxMCPDraftImageBytes+1))
	if err != nil || len(data) == 0 || len(data) > models.MaxMCPDraftImageBytes {
		return errInvalid
	}
	var config image.Config
	switch mime {
	case "image/jpeg":
		config, err = jpeg.DecodeConfig(bytes.NewReader(data))
	case "image/png":
		if !stillPNG(data) {
			return errInvalid
		}
		config, err = png.DecodeConfig(bytes.NewReader(data))
	default:
		return errInvalid
	}
	if err != nil || !raster.ValidSize(config.Width, config.Height) {
		return errInvalid
	}
	var img image.Image
	srcBytes := bytes.NewReader(data)
	if mime == "image/png" {
		img, err = png.Decode(srcBytes)
	} else {
		r := jpegReader{data: data}
		img, err = jpeg.Decode(&r)
		if len(r.data) != 0 {
			return errInvalid
		}
	}
	if err != nil || (mime == "image/png" && srcBytes.Len() != 0) {
		return errInvalid
	}
	bounds := img.Bounds()
	if bounds.Dx() != config.Width || bounds.Dy() != config.Height {
		return errInvalid
	}
	out := image.NewNRGBA(image.Rect(0, 0, config.Width, config.Height))
	draw.Draw(out, out.Bounds(), img, bounds.Min, draw.Src)
	return raster.Write(dst, out)
}

// The JPEG decoder buffers input. End each read at any potential EOI (D9),
// so it cannot silently consume bytes after an actual end marker. D9 in
// metadata or an entropy-coded segment simply causes another short read.
type jpegReader struct{ data []byte }

func (r *jpegReader) Read(p []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	n := min(len(r.data), len(p))
	if i := bytes.IndexByte(r.data[:n], 0xd9); i >= 0 {
		n = i + 1
	}
	copy(p, r.data[:n])
	r.data = r.data[n:]
	return n, nil
}

// Go's PNG reader ignores the animation extension. Reject it explicitly and
// require a complete still-image container; png.Decode checks CRCs and pixels.
func stillPNG(data []byte) bool {
	if !bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) {
		return false
	}
	for p := data[8:]; len(p) >= 12; {
		n := binary.BigEndian.Uint32(p[:4])
		if n > models.MaxMCPDraftImageBytes || int(n) > len(p)-12 {
			return false
		}
		switch string(p[4:8]) {
		case "acTL", "fcTL", "fdAT":
			return false
		case "IEND":
			return n == 0 && len(p) == 12
		}
		p = p[12+int(n):]
	}
	return false
}
