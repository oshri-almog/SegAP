//go:build !webui

package web

// guiFiles: without the tag webui there is no GUI in the program.
func guiFiles() map[string]*file { return nil }
