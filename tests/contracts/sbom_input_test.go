package contracts

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The fixed buildkit-syft-scanner keeps github.com/blakesmith/ar, which has no
// fixed release for GHSA-8r27-mm5g-38ww (#611). Syft only reaches it through
// the deb-archive cataloger, which the scanner's image defaults leave out, and
// only for files named *.deb or *.ipk. These tests keep both conditions: no
// setting may widen the scanner's catalogers or inputs, and the final image is
// checked for ar archives before BuildKit hands it to the scanner.

const reviewedSBOMInput = "generator=${{ steps.docker-tools.outputs.sbom-image }}"

var sbomInputPattern = regexp.MustCompile(`(?m)^\s*sbom:\s*(.*?)\s*$`)

func TestSBOMGeneratorReceivesNoExtraScannerSettings(t *testing.T) {
	root := repositoryRoot(t)
	var files []string
	for _, dir := range []string{".github", "scripts", "build"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			files = append(files, path)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	files = append(files, filepath.Join(root, "Dockerfile"))

	sbomInputs := 0
	for _, path := range files {
		contents, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		relative, _ := filepath.Rel(root, path)
		text := string(contents)
		// BUILDKIT_SBOM_SCAN_STAGE / _CONTEXT add build stages and the build
		// context to the scan; BUILDKIT_SCAN_* reaches the scanner as its own
		// settings, including BUILDKIT_SCAN_SELECT_CATALOGERS.
		for _, setting := range []string{"BUILDKIT_SBOM_SCAN_", "BUILDKIT_SCAN_"} {
			if strings.Contains(text, setting) {
				t.Errorf("%s sets %s, which widens what the SBOM scanner parses", relative, setting)
			}
		}
		if !strings.HasPrefix(relative, ".github"+string(filepath.Separator)) {
			continue
		}
		if regexp.MustCompile(`(?m)^\s*attests:`).MatchString(text) || strings.Contains(text, "--attest") || strings.Contains(text, "--sbom") {
			t.Errorf("%s configures attestations outside the reviewed sbom input", relative)
		}
		for _, match := range sbomInputPattern.FindAllStringSubmatch(text, -1) {
			sbomInputs++
			// Every key besides generator becomes a BUILDKIT_SCAN_<key> setting.
			if match[1] != reviewedSBOMInput {
				t.Errorf("%s: sbom input must be exactly %q, got %q", relative, reviewedSBOMInput, match[1])
			}
		}
	}
	if sbomInputs == 0 {
		t.Fatal("no SBOM generation found; update this contract with the new SBOM path")
	}
}

func TestDockerChecksSBOMInputForArArchivesLast(t *testing.T) {
	dockerfile := string(readRepositoryFile(t, "Dockerfile"))
	runtime := dockerfile[strings.LastIndex(dockerfile, "\nFROM "):]
	lastRun := strings.LastIndex(runtime, "\nRUN ")
	if lastRun < 0 {
		t.Fatal("runtime stage has no verification step")
	}
	end := strings.Index(runtime[lastRun+1:], "\n\n")
	if end < 0 {
		t.Fatal("runtime verification step is not followed by a blank line")
	}
	verification := runtime[lastRun+1 : lastRun+1+end]
	if !strings.Contains(verification, "--mount=type=bind,from=backend-builder,source=/verify-sbom-inputs,target=/tmp/verify-sbom-inputs,ro") ||
		!strings.HasSuffix(verification, "\n    /tmp/verify-sbom-inputs /") {
		t.Fatal("the last runtime build step must end by checking the whole image tree for ar archives")
	}
	for _, instruction := range []string{"\nCOPY ", "\nADD ", "\nRUN ", "\nVOLUME "} {
		if strings.LastIndex(runtime, instruction) > lastRun {
			t.Fatalf("%s after the SBOM input check changes the scanned tree", strings.TrimSpace(instruction))
		}
	}
	if !strings.Contains(dockerfile, "RUN CGO_ENABLED=0 go build -trimpath -o /verify-sbom-inputs ./cmd/verify-sbom-inputs\n") {
		t.Fatal("backend builder must build the SBOM input check from this repository")
	}
	ignore := string(readRepositoryFile(t, ".dockerignore"))
	if !strings.Contains(ignore, "\n!cmd/verify-sbom-inputs/main.go\n") {
		t.Fatal(".dockerignore must send the SBOM input check to the builder")
	}
}
