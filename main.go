//go:build !server || omni_wails_browser

package main

import (
	"embed"

	"github.com/wailsapp/wails/v3/pkg/application"

	"omni_money/internal/desktop"
)

//go:embed all:frontend/dist
var assets embed.FS

// version はCI/CDビルド時に -ldflags で埋め込まれる（§8.3準拠）
var version = "dev"

// App embeds the desktop implementation so Wails still exposes its promoted
// methods as main.App.*. A type alias would expose the desktop package instead.
type App struct {
	*desktop.App
}

func main() {
	desktop.Run(assets, func(service *desktop.App) application.Service {
		return application.NewService(&App{App: service})
	})
}
