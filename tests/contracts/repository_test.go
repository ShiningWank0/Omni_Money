package contracts

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func repositoryRoot(t *testing.T) string {
	t.Helper()
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate repository contract test source")
	}
	if filepath.IsAbs(source) {
		// Anchor to the test's checkout even when a compiled test is run elsewhere.
		root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", ".."))
		if isRepositoryRoot(root) {
			return root
		}
		t.Fatalf("repository root not found at %s", root)
	}

	// With -trimpath, go test runs in the package directory but does not retain
	// the absolute source path.
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for dir := wd; ; dir = filepath.Dir(dir) {
		if isRepositoryRoot(dir) {
			return dir
		}
		if dir == filepath.Dir(dir) {
			t.Fatalf("repository root not found above %s", wd)
		}
	}
}

func isRepositoryRoot(dir string) bool {
	manifest, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if err != nil {
		return false
	}
	fields := strings.Fields(string(manifest))
	return len(fields) >= 2 && fields[0] == "module" && fields[1] == "omni_money"
}

func readRepositoryFile(t *testing.T, path string) []byte {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join(repositoryRoot(t), path))
	if err != nil {
		t.Fatal(err)
	}
	return contents
}
