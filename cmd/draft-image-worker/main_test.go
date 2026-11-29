package main

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"

	"omni_money/backend/draftimage/raster"
)

func fixture(t *testing.T, mime string) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 2, 3))
	img.SetNRGBA(0, 0, color.NRGBA{R: 179, G: 37, A: 255})
	var b bytes.Buffer
	var err error
	if mime == "image/png" {
		err = png.Encode(&b, img)
	} else {
		err = jpeg.Encode(&b, img, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func pngChunk(name string, payload []byte) []byte {
	chunk := make([]byte, len(payload)+12)
	binary.BigEndian.PutUint32(chunk, uint32(len(payload)))
	copy(chunk[4:8], name)
	copy(chunk[8:], payload)
	binary.BigEndian.PutUint32(chunk[len(chunk)-4:], crc32.ChecksumIEEE(chunk[4:len(chunk)-4]))
	return chunk
}

func TestDecoderProducesOnlyPixels(t *testing.T) {
	marker := []byte("metadata-not-pixels")
	for _, mime := range []string{"image/jpeg", "image/png"} {
		src := fixture(t, mime)
		if mime == "image/png" {
			src = bytes.Join([][]byte{src[:33], pngChunk("tEXt", append([]byte("Comment\x00"), marker...)), src[33:]}, nil)
		} else {
			// A legal COM segment containing a false EOI.
			comment := append([]byte{0xff, 0xd9}, marker...)
			src = bytes.Join([][]byte{src[:2], {0xff, 0xfe, 0, byte(len(comment) + 2)}, comment, src[2:]}, nil)
		}
		var out bytes.Buffer
		if err := decode(mime, bytes.NewReader(src), &out); err != nil {
			t.Fatalf("%s: %v", mime, err)
		}
		if bytes.Contains(out.Bytes(), marker) {
			t.Fatal("metadata escaped")
		}
		img, err := raster.Read(&out)
		if err != nil || img.Bounds() != image.Rect(0, 0, 2, 3) {
			t.Fatalf("%s: invalid pixel frame: %v", mime, err)
		}
		if mime == "image/png" && img.NRGBAAt(0, 0) != (color.NRGBA{R: 179, G: 37, A: 255}) {
			t.Fatal("PNG pixel changed")
		}
	}
}

func TestDecoderRejectsInvalidFiles(t *testing.T) {
	p, j := fixture(t, "image/png"), fixture(t, "image/jpeg")
	largeHeader := bytes.Clone(p[16:29])
	binary.BigEndian.PutUint32(largeHeader, 4_000_001)
	for name, tc := range map[string]struct {
		mime string
		data []byte
	}{
		"wrong MIME":          {"image/jpeg", p},
		"unsupported":         {"image/gif", p},
		"bad header":          {"image/png", []byte("not an image")},
		"truncated JPEG":      {"image/jpeg", j[:len(j)-2]},
		"truncated PNG":       {"image/png", p[:len(p)-12]},
		"JPEG trailer":        {"image/jpeg", bytes.Join([][]byte{j, []byte("tail"), {0xff, 0xd9}}, nil)},
		"PNG trailer":         {"image/png", append(bytes.Clone(p), 42)},
		"animation":           {"image/png", bytes.Join([][]byte{p[:33], pngChunk("acTL", make([]byte, 8)), p[33:]}, nil)},
		"oversize dimensions": {"image/png", bytes.Join([][]byte{p[:8], pngChunk("IHDR", largeHeader), p[33:]}, nil)},
	} {
		t.Run(name, func(t *testing.T) {
			var out bytes.Buffer
			if err := decode(tc.mime, bytes.NewReader(tc.data), &out); err == nil || out.Len() != 0 {
				t.Fatal("invalid file accepted")
			}
		})
	}
}
