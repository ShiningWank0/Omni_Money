package raster

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestReadRejectsMalformedWorkerFrames(t *testing.T) {
	for name, tc := range map[string]struct {
		w, h    uint32
		payload int
	}{
		"zero": {1, 0, 0}, "overflow": {0xffffffff, 0xffffffff, 0},
		"too tall": {1, MaxSide + 1, 0}, "too many pixels": {2001, 2000, 0},
		"short": {1, 1, 3}, "extra": {1, 1, 5},
	} {
		t.Run(name, func(t *testing.T) {
			buf := make([]byte, 8+tc.payload)
			binary.BigEndian.PutUint32(buf, tc.w)
			binary.BigEndian.PutUint32(buf[4:], tc.h)
			if img, err := Read(bytes.NewReader(buf)); err == nil || img != nil {
				t.Fatal("accepted hostile worker output")
			}
		})
	}
}
