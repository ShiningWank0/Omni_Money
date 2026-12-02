package draftimage

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"omni_money/backend/models"
)

func TestSanitizationBoundary(t *testing.T) {
	// Only pixels returned by the sandbox may influence the encoded file.
	data := base64.StdEncoding.EncodeToString([]byte("do-not-copy-original-file"))
	req := []models.TransactionImageRequest{
		{Filename: "source-name.PNG", Data: data}, {Filename: "source-name.jpeg", MimeType: "image/jpeg", Data: data},
	}
	ctx := t.Context()
	out, err := sanitize(ctx, req, func(_ context.Context, _ string, _ []byte) (*image.NRGBA, error) {
		img := image.NewNRGBA(image.Rect(0, 0, 3, 3))
		img.SetNRGBA(0, 0, color.NRGBA{R: 200, A: 255})
		return img, nil
	})
	if err != nil || len(out) != 2 {
		t.Fatalf("sanitize: %v", err)
	}
	if out[0].Filename != "receipt-1.png" || out[1].Filename != "receipt-2.jpg" ||
		out[0].MimeType != "image/png" || out[1].MimeType != "image/jpeg" {
		t.Fatal("unexpected output metadata")
	}
	for i, item := range out {
		raw, err := base64.StdEncoding.DecodeString(item.Data)
		if err != nil || bytes.Contains(raw, []byte("do-not-copy")) {
			t.Fatal("invalid output or original file retained")
		}
		var img image.Image
		if i == 0 {
			img, err = png.Decode(bytes.NewReader(raw))
		} else {
			img, err = jpeg.Decode(bytes.NewReader(raw))
		}
		if err != nil || img.Bounds() != image.Rect(0, 0, 3, 3) {
			t.Fatal("invalid normalized image")
		}
	}
}

func TestBoundedWorkerWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Create the channels inside the virtual clock's scope so the waiter
		// is known to be blocked before exercising the two hand-off paths.
		slots := workerSlots{active: make(chan struct{}, 1), waiting: make(chan struct{}, 1)}
		slots.active <- struct{}{}
		result := make(chan error, 1)
		go func() { result <- slots.acquire(t.Context()) }()
		synctest.Wait()
		if err := slots.acquire(t.Context()); err != errBusy {
			t.Fatal("expected a bounded wait queue")
		}
		<-slots.active
		if err := <-result; err != nil {
			t.Fatal(err)
		}
		if len(slots.waiting) != 0 {
			t.Fatal("waiter was not released")
		}
		ctx, cancel := context.WithCancel(t.Context())
		go func() { result <- slots.acquire(ctx) }()
		synctest.Wait()
		cancel()
		if err := <-result; err != context.Canceled {
			t.Fatal(err)
		}
		if len(slots.waiting) != 0 {
			t.Fatal("canceled waiter was not released")
		}
	})
}
func TestTransportValidationAndAtomicBatch(t *testing.T) {
	ok := models.TransactionImageRequest{Filename: "in.png", MimeType: "image/png", Data: "AQ=="}
	full := ok
	full.Data = base64.StdEncoding.EncodeToString(make([]byte, MaxImageBytes))
	noDecode := func(context.Context, string, []byte) (*image.NRGBA, error) {
		t.Fatal("unexpected decode")
		return nil, nil
	}
	for name, req := range map[string][]models.TransactionImageRequest{
		"path":         {{Filename: "../in.png", Data: ok.Data}},
		"url":          {{Filename: "https://host/in.png", Data: ok.Data}},
		"extension":    {{Filename: "in.svg", Data: ok.Data}},
		"metadata":     {{Filename: "in.jpg", MimeType: "image/png", Data: ok.Data}},
		"base64":       {{Filename: "in.png", Data: "AB=="}},
		"whitespace":   {{Filename: "in.png", Data: "AA\r\nAAAA"}},
		"single limit": {{Filename: "in.png", Data: strings.Repeat("A", base64.StdEncoding.EncodedLen(MaxImageBytes))}},
		"count limit":  {ok, ok, ok, ok},
		"total limit":  {full, full, ok},
	} {
		t.Run(name, func(t *testing.T) {
			if out, err := sanitize(t.Context(), req, noDecode); err == nil || out != nil {
				t.Fatal("invalid submission accepted")
			}
		})
	}
	if out, err := Sanitize(t.Context(), nil); err != nil || len(out) != 0 {
		t.Fatal("an empty image list does not need an available worker")
	}
	count := 0
	out, err := sanitize(t.Context(), []models.TransactionImageRequest{ok, ok}, func(context.Context, string, []byte) (*image.NRGBA, error) {
		count++
		if count == 2 {
			return nil, errInvalid
		}
		return image.NewNRGBA(image.Rect(0, 0, 1, 1)), nil
	})
	if err == nil || out != nil {
		t.Fatal("returned a partial batch")
	}
	workers.active <- struct{}{}
	defer func() { <-workers.active }()
	if _, err := sanitize(t.Context(), []models.TransactionImageRequest{ok}, noDecode); err == nil {
		t.Fatal("allowed a concurrent decode")
	}
}

func TestMain(m *testing.M) {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "test-hang":
			time.Sleep(time.Minute)
			os.Exit(0)
		case "test-bad-exit":
			os.Stdout.Write([]byte{0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 3, 4})
			os.Exit(1)
		}
	}
	os.Exit(m.Run())
}

func TestWorkerErrorsFailClosed(t *testing.T) {
	run := func(ctx context.Context, executable, argument string) (*image.NRGBA, error) {
		return runWorker(ctx, nil, func(ctx context.Context) *exec.Cmd {
			return exec.CommandContext(ctx, executable, argument)
		})
	}
	if img, err := run(t.Context(), t.TempDir()+"/missing", "image/png"); err == nil || img != nil {
		t.Fatal("missing helper accepted")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if img, err := run(t.Context(), exe, "test-bad-exit"); err == nil || img != nil {
		t.Fatal("accepted output from failed helper")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
	defer cancel()
	start := time.Now()
	if img, err := run(ctx, exe, "test-hang"); err == nil || img != nil || time.Since(start) >= workerTimeout {
		t.Fatal("cancellation did not terminate the helper")
	}
}
