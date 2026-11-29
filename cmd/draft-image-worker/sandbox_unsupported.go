//go:build !linux || (!amd64 && !arm64)

package main

import "errors"

func decodeIsolated(string) error {
	return errors.New("unsupported sandbox platform")
}
