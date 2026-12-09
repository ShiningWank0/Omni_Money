package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"testing/fstest"
)

func TestFindArchivesAcceptsReleaseTree(t *testing.T) {
	tree := fstest.MapFS{
		"app/omni_money_server":              {Data: []byte("\x7fELF binary")},
		"app/frontend/dist/index.html":       {Data: []byte("<!doctype html>")},
		"app/frontend/dist/assets/debug.js":  {Data: []byte("export const deb = 1")},
		"app/licenses/THIRD_PARTY_NOTICES":   {Data: []byte("!<arc")},
		"usr/local/lib/libsqlite3.so":        {Data: []byte("\x7fELF shared")},
		"usr/share/doc/package.deb.txt":      {Data: []byte("notes")},
		"var/cache/packages.debian/manifest": {Data: []byte("text")},
		"empty":                              {Data: nil},
		"dev/package.deb":                    {Data: []byte("!<arch>\n")},
		"proc/1/archive.a":                   {Data: []byte("!<arch>\n")},
		"sys/module.ipk":                     {Data: []byte("!<arch>\n")},
	}
	found, err := findArchives(tree)
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 0 {
		t.Fatalf("release tree rejected: %v", found)
	}
}

func TestFindArchivesRejectsScannerInputs(t *testing.T) {
	tree := fstest.MapFS{
		"app/payload.deb":           {Data: []byte("!<arch>\ndebian-binary")},
		"app/upper/PAYLOAD.IPK":     {Data: []byte("not even ar")},
		"tmp/renamed.bin":           {Data: []byte("!<arch>\nmember")},
		"usr/lib/thin.a":            {Data: []byte("!<thin>\nmember")},
		"nested/dev/hidden.deb":     {Data: []byte("x")},
		"usr/lib/link.deb":          {Data: []byte("target"), Mode: os.ModeSymlink},
		"app/frontend/dist/ok.html": {Data: []byte("<p>")},
	}
	found, err := findArchives(tree)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"app/payload.deb", "app/upper/PAYLOAD.IPK", "nested/dev/hidden.deb", "tmp/renamed.bin", "usr/lib/link.deb", "usr/lib/thin.a"}
	if !slices.Equal(found, want) {
		t.Fatalf("found %v, want %v", found, want)
	}
}

func TestFindArchivesThroughRootDoesNotFollowLinks(t *testing.T) {
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "outside.a"), []byte("!<arch>\n"), 0600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "server"), []byte("\x7fELF"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "escape")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	found, err := findArchives(root.FS())
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 0 {
		t.Fatalf("followed a link out of the image tree: %v", found)
	}
	if err := os.WriteFile(filepath.Join(dir, "package.deb"), []byte("!<arch>\n"), 0600); err != nil {
		t.Fatal(err)
	}
	found, err = findArchives(root.FS())
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(found, []string{"package.deb"}) {
		t.Fatalf("found %v", found)
	}
}
