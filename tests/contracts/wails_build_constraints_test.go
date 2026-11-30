package contracts

import (
	"go/build"
	"path/filepath"
	"testing"
)

// Server scans and package builds must select the same headless entrypoint.
// Desktop vault tests remain enabled for native and browser diagnostic builds.
func TestWailsBuildConstraints(t *testing.T) {
	root := repositoryRoot(t)
	for _, mode := range []struct {
		name                                  string
		tags                                  []string
		app, server, defaultHost, browserHost bool
	}{
		{name: "desktop", app: true, defaultHost: true},
		{name: "server", tags: []string{"server"}, server: true},
		{name: "browser", tags: []string{"server", "omni_wails_browser"}, app: true, browserHost: true},
	} {
		t.Run(mode.name, func(t *testing.T) {
			context := build.Default
			context.BuildTags = mode.tags
			for file, want := range map[string]bool{
				"main.go":                 mode.app,
				"internal/desktop/run.go": mode.app,
				"internal/desktop/app.go": mode.app,
				"internal/desktop/app_desktop_vault_test.go":       mode.app,
				"internal/desktop/desktop_browser_host_default.go": mode.defaultHost,
				"internal/desktop/desktop_browser_host.go":         mode.browserHost,
				"cmd/omni-money-server/main.go":                    mode.server,
				"cmd/omni-money-server/main_test.go":               mode.server,
			} {
				path := filepath.Join(root, file)
				got, err := context.MatchFile(filepath.Dir(path), filepath.Base(path))
				if err != nil {
					t.Fatal(err)
				}
				if got != want {
					t.Errorf("%s selected=%t, want %t", file, got, want)
				}
			}
		})
	}
}
