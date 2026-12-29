//go:build webui

package web

import (
	"embed"
	"io/fs"
)

// dist is server/pi-web's build, each file also as .gz. The package's build script puts it here; it is not in git.
//
//go:embed all:dist
var dist embed.FS

func guiFiles() map[string]*file {
	root, err := fs.Sub(dist, "dist")
	if err != nil {
		return nil
	}
	files, err := load(root)
	if err != nil {
		return nil
	}
	return files
}
