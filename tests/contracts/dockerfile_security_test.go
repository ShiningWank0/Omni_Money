package contracts

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var pinnedImagePattern = regexp.MustCompile(`^[A-Za-z0-9./:_-]+@sha256:[0-9a-f]{64}$`)

func TestDockerVerifiesFinalPublicOutputs(t *testing.T) {
	contents := readRepositoryFile(t, "Dockerfile")
	dockerfile := string(contents)
	runtimeStart := strings.LastIndex(dockerfile, "\nFROM ")
	if runtimeStart < 0 {
		t.Fatal("Dockerfile has no runtime stage")
	}
	runtime := dockerfile[runtimeStart:]
	lastRun := strings.LastIndex(runtime, "\nRUN ")
	if lastRun < 0 {
		t.Fatal("runtime stage has no verification step")
	}
	verification := runtime[lastRun:]
	if !strings.Contains(verification, "--mount=type=bind,from=backend-builder,source=/verify-public-assets,") ||
		!strings.Contains(verification, "/tmp/verify-public-assets /app/frontend/dist /app/frontend/public-assets-manifest.json") {
		t.Fatal("last runtime build step must verify the final public tree with the bundled inventory")
	}
	if strings.LastIndex(runtime, "\nCOPY ") > lastRun || strings.LastIndex(runtime, "\nADD ") > lastRun {
		t.Fatal("runtime copies must precede public output verification")
	}
	if !strings.Contains(runtime, "COPY --from=frontend-builder /app/frontend/public-assets-manifest.json ./frontend/public-assets-manifest.json") {
		t.Fatal("inventory must come from the frontend builder, outside the public directory")
	}
}

func TestDockerBaseImagesUsePinnedSupportedVersions(t *testing.T) {
	contents := readRepositoryFile(t, "Dockerfile")

	var images []string
	for lineNumber, line := range strings.Split(string(contents), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "FROM" {
			continue
		}
		if len(fields) < 2 || !pinnedImagePattern.MatchString(fields[1]) {
			t.Errorf("Dockerfile:%d base image must use tag@sha256: %s", lineNumber+1, line)
			continue
		}
		images = append(images, fields[1])
	}
	if len(images) != 4 {
		t.Fatalf("Dockerfile has %d pinned stages, want 4", len(images))
	}
	goMod := readRepositoryFile(t, "go.mod")
	toolchain := regexp.MustCompile(`(?m)^toolchain go([0-9]+\.[0-9]+\.[0-9]+)$`).FindSubmatch(goMod)
	if len(toolchain) != 2 {
		t.Fatal("go.mod must pin a Go toolchain with a patch version")
	}
	if !strings.HasPrefix(images[1], "golang:"+string(toolchain[1])+"-alpine@sha256:") {
		t.Errorf("backend builder must match go.mod toolchain %s: %s", toolchain[1], images[1])
	}
	nodeVersion := readRepositoryFile(t, ".node-version")
	if !strings.HasPrefix(images[0], "node:"+strings.TrimSpace(string(nodeVersion))+"-alpine@sha256:") {
		t.Errorf("frontend builder must match .node-version: %s", images[0])
	}
	contents = readRepositoryFile(t, "build/locks/linux-environments.json")
	var lock struct {
		Environments map[string]struct {
			Image string `json:"image"`
		} `json:"environments"`
	}
	if err := json.Unmarshal(contents, &lock); err != nil {
		t.Fatal(err)
	}
	if images[2] != lock.Environments["alpine-builder"].Image || images[3] != lock.Environments["alpine-runtime"].Image {
		t.Fatal("builder/runtime stages must match reviewed environment lock digests")
	}
}

func TestDockerBuildPropagatesVersionToFrontendAndRuntime(t *testing.T) {
	contents := readRepositoryFile(t, "Dockerfile")
	dockerfile := string(contents)
	firstFrom := strings.Index(dockerfile, "\nFROM ")
	if firstFrom < 0 {
		t.Fatal("Dockerfile has no FROM instruction")
	}
	globalVersionArg := strings.Index(dockerfile, "ARG VERSION=dev")
	if globalVersionArg < 0 || globalVersionArg > firstFrom {
		t.Error("Dockerfile must declare the global VERSION ARG before the first FROM")
	}
	stageVersionArgs := 0
	for _, line := range strings.Split(dockerfile, "\n") {
		if strings.TrimSpace(line) == "ARG VERSION" {
			stageVersionArgs++
		}
	}
	if stageVersionArgs != 3 {
		t.Errorf("each build/runtime stage must redeclare VERSION exactly once, got %d stage declarations", stageVersionArgs)
	}
	frontendStage := strings.SplitN(dockerfile[firstFrom+1:], "\nFROM ", 2)[0]
	build := regexp.MustCompile(`(?m)^RUN ((?:[A-Z_][A-Z0-9_]*="[^"\r\n]*"[ \t]+)+)npm run build[ \t]*$`).FindAllStringSubmatch(frontendStage, -1)
	if len(build) != 1 {
		t.Fatal("frontend builder must run npm run build exactly once with explicit environment assignments")
	}
	environment := make(map[string]string)
	for _, assignment := range regexp.MustCompile(`([A-Z_][A-Z0-9_]*)="([^"\r\n]*)"`).FindAllStringSubmatch(build[0][1], -1) {
		if _, exists := environment[assignment[1]]; exists {
			t.Fatalf("frontend build assigns %s more than once", assignment[1])
		}
		environment[assignment[1]] = assignment[2]
	}
	for name, expected := range map[string]string{
		"VITE_APP_VERSION": "$VERSION",
		"VITE_OSS_TARGET":  "server-linux-${TARGETARCH}",
	} {
		if environment[name] != expected {
			t.Errorf("frontend build must pass %s=%q, got %q", name, expected, environment[name])
		}
	}
	for _, required := range []string{
		`-ldflags "-X main.version=${VERSION} -s -w"`,
		"ENV VERSION=${VERSION}",
	} {
		if !strings.Contains(dockerfile, required) {
			t.Errorf("Dockerfile version propagation is missing %q", required)
		}
	}
}

func TestDockerBuildUsesSQLCipherServerAndChecksUnconfiguredStartup(t *testing.T) {
	dockerfile := string(readRepositoryFile(t, "Dockerfile"))
	instructions := strings.Split(strings.ReplaceAll(dockerfile, "\\\n", " "), "\n")
	for i, line := range instructions {
		instructions[i] = strings.Join(strings.Fields(line), " ")
	}
	for _, required := range []string{
		"COPY cmd/omni-money-server/ ./cmd/omni-money-server/",
		`RUN CGO_ENABLED=1 CGO_CFLAGS="-I/usr/local/include" CGO_LDFLAGS="-L/usr/local/lib" ` +
			`go build -tags "server libsqlite3 sqlite_omit_load_extension" -ldflags "-X main.version=${VERSION} -s -w" ` +
			`-o /omni_money_server ./cmd/omni-money-server && ` +
			`LD_LIBRARY_PATH=/usr/local/lib /omni_money_server 2>&1 | grep -q "CONTROL_DB_PATH is required"`,
		`ENTRYPOINT ["./omni_money_server"]`,
	} {
		if !slices.Contains(instructions, required) {
			t.Errorf("Dockerfile must retain %q", required)
		}
	}
}

func TestComposeAppliesRuntimeSandboxAndMultiVaultBoundaries(t *testing.T) {
	contents := readRepositoryFile(t, "compose.yaml")
	compose := string(contents)
	for _, required := range []string{
		"read_only: true",
		"cap_drop:\n      - ALL",
		"security_opt:\n      - no-new-privileges:true",
		`cpus: "${OMNI_CPU_LIMIT:-2.0}"`,
		`mem_limit: "${OMNI_MEMORY_LIMIT:-1g}"`,
		`pids_limit: "${OMNI_PIDS_LIMIT:-256}"`,
		"TMPDIR: /tmp",
		"SQLITE_TMPDIR: /tmp",
		"target: /app/data\n        read_only: false",
		"type: tmpfs\n        target: /tmp",
		`size: "${OMNI_TMPFS_SIZE:-128m}"`,
		"mode: 0o1777",
		"CONTROL_DB_PATH: /app/data/control/omni_control.db",
		"CONTROL_DB_ENCRYPTION_KEY_FILE: /run/secrets/omni_control_database_key",
		"VAULT_ROOT: /app/data/vaults",
	} {
		if !strings.Contains(compose, required) {
			t.Errorf("compose runtime sandbox is missing %q", required)
		}
	}
	if strings.Contains(compose, "INITIAL_ADMIN_SETUP_TOKEN_FILE") || strings.Contains(compose, "omni_initial_admin_setup_token") {
		t.Error("base compose must not retain the one-time initial administrator setup token")
	}
	bootstrapContents := readRepositoryFile(t, "deploy/compose/compose.bootstrap.yaml")
	bootstrap := string(bootstrapContents)
	for _, required := range []string{
		"INITIAL_ADMIN_SETUP_TOKEN_FILE: /run/secrets/omni_initial_admin_setup_token",
		"source: omni_initial_admin_setup_token",
		"target: omni_initial_admin_setup_token",
	} {
		if !strings.Contains(bootstrap, required) {
			t.Errorf("bootstrap compose overlay is missing %q", required)
		}
	}

	dockerfile := readRepositoryFile(t, "Dockerfile")
	if strings.Contains(string(dockerfile), "/app/snapshots") {
		t.Error("Dockerfile must not create the unused root-filesystem snapshot directory")
	}
	for _, forbidden := range []string{"AUTH_PASSWORD_HASH", "DB_PATH=/app/data/omni_money.db", "AI_HOST_IP", "/omni-totp"} {
		if strings.Contains(string(dockerfile), forbidden) || strings.Contains(compose, forbidden) {
			t.Errorf("multi-user runtime contains legacy/unscoped setting %q", forbidden)
		}
	}
}

func TestComposeLocalOverlayBindsOnlyLoopback(t *testing.T) {
	local := string(readRepositoryFile(t, "deploy/compose/compose.local.yaml"))
	publishedPorts := regexp.MustCompile(`(?m)^    ports:\r?\n((?:      - .*\r?\n?)*)`).FindAllStringSubmatch(local, -1)
	if len(publishedPorts) != 1 || strings.TrimSpace(publishedPorts[0][1]) != `- "127.0.0.1:${OMNI_WEB_PORT:-4000}:4000"` {
		t.Error("local compose overlay must publish only the IPv4 loopback listener")
	}
}

func TestLegacyComposeOverlaysAreAbsent(t *testing.T) {
	root := repositoryRoot(t)
	for _, path := range []string{
		"compose.ai.yaml",
		"compose.bootstrap.yaml",
		"compose.local.yaml",
		"deploy/compose/compose.ai.yaml",
	} {
		if _, err := os.Lstat(filepath.Join(root, path)); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("obsolete compose overlay %s must be absent (stat error: %v)", path, err)
		}
	}
}
