package draftimage

import (
	"bytes"
	"context"
	"errors"
	"image"
	"os/exec"
	"runtime"
	"time"

	"omni_money/backend/draftimage/raster"
)

// Outside /app (owned by the service UID). Never resolve via PATH, the
// process environment, the current directory, or anything supplied by MCP.
const workerPath = "/usr/local/libexec/omni-money/draft-image-worker"
const workerTimeout = 5 * time.Second

func decodeIsolated(ctx context.Context, mime string, data []byte) (*image.NRGBA, error) {
	if runtime.GOOS != "linux" || (runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64") {
		return nil, errors.New("draft image isolation unavailable")
	}
	if mime != "image/png" && mime != "image/jpeg" {
		return nil, errInvalid
	}
	return runWorker(ctx, data, func(ctx context.Context) *exec.Cmd {
		if mime == "image/png" {
			return exec.CommandContext(ctx, workerPath, "image/png")
		}
		return exec.CommandContext(ctx, workerPath, "image/jpeg")
	})
}

func runWorker(ctx context.Context, data []byte, command func(context.Context) *exec.Cmd) (*image.NRGBA, error) {
	ctx, cancel := context.WithTimeout(ctx, workerTimeout)
	defer cancel()
	cmd := command(ctx)
	cmd.Dir = "/"
	// Trusted constants only. Do not inherit vault credentials, loader/Go
	// settings or other file descriptors. Omitted stderr goes to /dev/null.
	cmd.Env = []string{"GOMAXPROCS=1", "GOGC=off", "GODEBUG=asyncpreemptoff=1,decoratemappings=0,madvdontneed=1"}
	cmd.Stdin = bytes.NewReader(data)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, errInvalid
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.New("draft image isolation unavailable")
	}
	img, err := raster.Read(stdout)
	if err != nil {
		// A malformed header must not leave the child blocked writing a full
		// pipe. Always reap it before returning the single global worker slot.
		cancel()
	}
	waitErr := cmd.Wait()
	if err != nil || waitErr != nil || ctx.Err() != nil {
		return nil, errInvalid
	}
	return img, nil
}
