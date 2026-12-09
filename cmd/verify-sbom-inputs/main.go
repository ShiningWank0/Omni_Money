// verify-sbom-inputs rejects ar archives in the final image tree before
// BuildKit's SBOM generator reads it. The fixed buildkit-syft-scanner parses
// files named *.deb or *.ipk with github.com/blakesmith/ar, which has no fixed
// release for GHSA-8r27-mm5g-38ww (#611). The release image ships none, so any
// match, and any other file with an ar signature, fails the build instead.
package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
)

// BuildKit mounts these over the image tree while a RUN step executes, so the
// files below them are not the image's own and cannot be inspected here.
var runtimeMounts = map[string]bool{"dev": true, "proc": true, "sys": true}

var arSignatures = [][]byte{[]byte("!<arch>\n"), []byte("!<thin>\n")}

const maxReported = 20

// findArchives lists every non-directory entry whose name the SBOM scanner
// would parse as a Debian or opkg archive, and every regular file that begins
// with an ar signature. Symbolic links are reported by name, never followed.
func findArchives(tree fs.FS) ([]string, error) {
	var found []string
	err := fs.WalkDir(tree, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if path.Dir(name) == "." && runtimeMounts[name] {
				return fs.SkipDir
			}
			return nil
		}
		lower := strings.ToLower(entry.Name())
		if strings.HasSuffix(lower, ".deb") || strings.HasSuffix(lower, ".ipk") {
			found = append(found, name)
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		signed, err := hasArSignature(tree, name)
		if err != nil {
			return err
		}
		if signed {
			found = append(found, name)
		}
		return nil
	})
	return found, err
}

func hasArSignature(tree fs.FS, name string) (bool, error) {
	file, err := tree.Open(name)
	if err != nil {
		return false, err
	}
	defer file.Close()
	head := make([]byte, len(arSignatures[0]))
	if _, err := io.ReadFull(file, head); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return false, nil
		}
		return false, err
	}
	for _, signature := range arSignatures {
		if bytes.Equal(head, signature) {
			return true, nil
		}
	}
	return false, nil
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: verify-sbom-inputs <image-root>")
		os.Exit(2)
	}
	root, err := os.OpenRoot(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "cannot open image root:", err)
		os.Exit(1)
	}
	defer root.Close()
	found, err := findArchives(root.FS())
	if err != nil {
		fmt.Fprintln(os.Stderr, "cannot inspect image tree:", err)
		os.Exit(1)
	}
	if len(found) == 0 {
		return
	}
	fmt.Fprintf(os.Stderr, "SBOM input contains %d ar archive(s); the fixed SBOM scanner must not parse them (#611):\n", len(found))
	for index, name := range found {
		if index == maxReported {
			fmt.Fprintf(os.Stderr, "  ... and %d more\n", len(found)-maxReported)
			break
		}
		fmt.Fprintln(os.Stderr, "  /"+name)
	}
	os.Exit(1)
}
