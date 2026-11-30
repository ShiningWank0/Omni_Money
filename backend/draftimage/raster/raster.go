// Package raster defines the entire output vocabulary of the untrusted decoder:
// two big-endian uint32 dimensions followed by exactly width*height NRGBA pixels.
// No compressed bytes, paths, metadata, strides, or object serialization cross
// the worker-to-server boundary.
package raster

import (
	"encoding/binary"
	"errors"
	"image"
	"io"
)

const (
	MaxPixels = 4_000_000
	MaxSide   = 8192
)

func ValidSize(w, h int) bool {
	return w > 0 && h > 0 && w <= MaxSide && h <= MaxSide && w <= MaxPixels/h
}

func Read(r io.Reader) (*image.NRGBA, error) {
	var header [8]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	w, h := int(binary.BigEndian.Uint32(header[:4])), int(binary.BigEndian.Uint32(header[4:]))
	if !ValidSize(w, h) {
		return nil, errors.New("invalid raster dimensions")
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	if _, err := io.ReadFull(r, img.Pix); err != nil {
		return nil, err
	}
	if _, err := io.ReadFull(r, header[:1]); err != io.EOF {
		return nil, errors.New("invalid raster end")
	}
	return img, nil
}

// Write writes a new zero-origin contiguous NRGBA image, never a subimage.
func Write(w io.Writer, img *image.NRGBA) error {
	width, height := img.Bounds().Dx(), img.Bounds().Dy()
	if width <= 0 || height <= 0 || width > MaxSide || height > MaxSide ||
		width > MaxPixels/height || img.Stride != width*4 || len(img.Pix) != width*height*4 {
		return errors.New("invalid raster")
	}
	var header [8]byte
	binary.BigEndian.PutUint32(header[:4], uint32(width))
	binary.BigEndian.PutUint32(header[4:], uint32(height))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err := w.Write(img.Pix)
	return err
}
