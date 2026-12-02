// Package draftimage sanitizes only MCP submissions. The server decodes the
// base64 transport, but never invokes an image decoder on a submitted file.
package draftimage

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"path"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"omni_money/backend/models"
)

const (
	MaxImages     = models.MaxMCPDraftImages
	MaxImageBytes = models.MaxMCPDraftImageBytes
	MaxTotalBytes = models.MaxMCPDraftTotalImageBytes
)

var (
	errInvalid = errors.New("invalid draft image")
	// Do not queue unbounded requests retaining entire base64 submissions.
	workers = workerSlots{active: make(chan struct{}, 1), waiting: make(chan struct{}, 1)}
	errBusy = errors.New("draft image worker busy")
)

// At most one extra batch may retain a request while waiting. Text-only
// submissions never enter the worker queue.
type workerSlots struct{ active, waiting chan struct{} }

func (s workerSlots) acquire(ctx context.Context) error {
	select {
	case s.active <- struct{}{}:
		return nil
	default:
	}
	select {
	case s.waiting <- struct{}{}:
		defer func() { <-s.waiting }()
	default:
		return errBusy
	}
	timer := time.NewTimer(500 * time.Millisecond)
	defer timer.Stop()
	select {
	case s.active <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errBusy
	}
}

func Sanitize(ctx context.Context, images []models.TransactionImageRequest) ([]models.TransactionImageRequest, error) {
	return sanitize(ctx, images, decodeIsolated)
}

type decodeFunc func(context.Context, string, []byte) (*image.NRGBA, error)

func sanitize(ctx context.Context, images []models.TransactionImageRequest, decode decodeFunc) ([]models.TransactionImageRequest, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(images) == 0 {
		return nil, nil
	}
	if len(images) > MaxImages {
		return nil, errInvalid
	}
	if err := workers.acquire(ctx); err != nil {
		return nil, err
	}
	defer func() { <-workers.active }()
	// Validate the complete transport envelope before starting any child.
	total := 0
	for _, input := range images {
		n := len(input.Data)
		if n == 0 || n%4 != 0 || n > base64.StdEncoding.EncodedLen(MaxImageBytes) {
			return nil, errInvalid
		}
		size := base64.StdEncoding.DecodedLen(n)
		if input.Data[n-1] == '=' {
			size--
		}
		if input.Data[n-2] == '=' {
			size--
		}
		total += size
		if size > MaxImageBytes || total > MaxTotalBytes || strings.ContainsAny(input.Data, "\r\n") || imageType(input) == "" {
			return nil, errInvalid
		}
	}
	out := make([]models.TransactionImageRequest, 0, len(images))
	remaining := MaxTotalBytes
	for i, input := range images {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		data, err := base64.StdEncoding.Strict().DecodeString(input.Data)
		if err != nil || len(data) == 0 {
			return nil, errInvalid
		}
		mime := imageType(input)
		img, err := decode(ctx, mime, data)
		if err != nil {
			return nil, err
		}
		// Even a compromised decoder can choose only pixel values and bounded
		// dimensions, not JPEG/PNG syntax later parsed by the UI or ledger.
		w := cappedBuffer{ctx: ctx, limit: min(remaining, MaxImageBytes)}
		ext := "jpg"
		if mime == "image/png" {
			ext = "png"
			enc := png.Encoder{CompressionLevel: png.BestSpeed}
			err = enc.Encode(&w, img)
		} else {
			err = jpeg.Encode(&w, img, &jpeg.Options{Quality: 85})
		}
		if err != nil {
			return nil, err
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		remaining -= w.buf.Len()
		out = append(out, models.TransactionImageRequest{
			Filename: fmt.Sprintf("receipt-%d.%s", i+1, ext), MimeType: mime,
			Data: base64.StdEncoding.EncodeToString(w.buf.Bytes()),
		})
	}
	return out, nil
}

func imageType(input models.TransactionImageRequest) string {
	name := input.Filename
	if len(name) == 0 || len(name) > 255 || !utf8.ValidString(name) ||
		strings.ContainsAny(name, "/\\:") || strings.ContainsFunc(name, unicode.IsControl) {
		return ""
	}
	var mime string
	switch strings.ToLower(path.Ext(name)) {
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	case ".png":
		mime = "image/png"
	default:
		return ""
	}
	if input.MimeType != "" && input.MimeType != mime {
		return ""
	}
	return mime
}

type cappedBuffer struct {
	ctx   context.Context
	limit int
	buf   bytes.Buffer
}

func (w *cappedBuffer) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) > w.limit-w.buf.Len() {
		return 0, errInvalid
	}
	return w.buf.Write(p)
}
