package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	mit = "MIT License\n\nCopyright (c) 2020 Somebody\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software"
	gpl = "GNU GENERAL PUBLIC LICENSE\n Version 3\n Copyright (C) 2007 Free Software Foundation"

	copyright = `Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/

Files: *
Copyright: the SegAP authors
License: none-given

Files: usr/sbin/segapd
Copyright: several
License: none-given and BSD-3-clause and Expat

Files: usr/lib/segap/rtw88-usb/6.*
 usr/lib/segap/rtw88-usb/patches/*
Copyright: Realtek
License: GPL-2 or BSD-3-clause

License: none-given
 Not chosen.

License: GPL-2
 See there.

License: BSD-3-clause
 Redistribution
 .
 is permitted.

License: Expat
 Permission
`
	driver = "// SPDX-License-Identifier: GPL-2.0 OR BSD-3-Clause\n/* Copyright(c) 2018-2019  Realtek Corporation */\nint x;\n"
)

func put(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, text := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func stanzas(t *testing.T, text string) []stanza {
	t.Helper()
	dir := t.TempDir()
	put(t, dir, map[string]string{"copyright": text})
	list, err := readCopyright(filepath.Join(dir, "copyright"))
	if err != nil {
		t.Fatal(err)
	}
	return list
}

// wants: an error that has the text; no error for "".
func wants(t *testing.T, what string, err error, text string) {
	t.Helper()
	if (err == nil) != (text == "") || err != nil && !strings.Contains(err.Error(), text) {
		t.Errorf("%s: %v, want %q", what, err, text)
	}
}

func TestAModuleNeedsAKnownLicence(t *testing.T) {
	for _, x := range []struct{ file, text, name, err string }{
		{"LICENSE", mit, "MIT", ""},
		{"LICENCE.md", mit, "MIT", ""},
		{"COPYING", "Copyright X\nRedistribution and use in source and binary forms, with or without\nmodification ... Neither the name of X", "BSD-3-Clause", ""},
		{"LICENSE", gpl, "", "not a licence that is known"},
		{"LICENSE", "All rights reserved.", "", "not a licence that is known"},
		{"README", mit, "", "no licence file"},
	} {
		dir := t.TempDir()
		put(t, dir, map[string]string{x.file: x.text})
		name, _, err := licenceIn(dir)
		wants(t, x.file, err, x.err)
		if name != x.name {
			t.Errorf("%s: %q, want %q", x.file, name, x.name)
		}
	}
}

func TestANoticeWithinAFileIsFound(t *testing.T) {
	src := `// Copyright 2009 The Go Authors. All rights reserved.
// Use of this source code is governed by a BSD-style license.

package math

/*
	Floating-point sine.
*/

// The original C code is from Cephes.
//
// Copyright 1984 by Stephen L. Moshier
func Sin() {
	/* (c) alone is no notice */
	x := "copyright" // in a string
}
/* Copyright 1993 by Sun */
`
	got := foreignNotices(src)
	if len(got) != 2 || got[0] != "The original C code is from Cephes.\n\nCopyright 1984 by Stephen L. Moshier" || got[1] != "Copyright 1993 by Sun" {
		t.Errorf("%q", got)
	}
}

func TestThePagesPackagesNeedAKnownLicence(t *testing.T) {
	dir := t.TempDir()
	for text, want := range map[string]string{
		`{"packages":[{"name":"react","version":"19.0.0","licence":"MIT","text":"Copyright X"}]}`:     "",
		`{"packages":[{"name":"react","version":"19.0.0","licence":"GPL-3.0","text":"Copyright X"}]}`: `"react" has no licence`,
		`{"packages":[{"name":"react","version":"19.0.0","licence":"MIT","text":"see the web"}]}`:     `"react" has no licence`,
		`{"packages":[]}`: "names no package",
	} {
		put(t, dir, map[string]string{"page.json": text})
		_, err := pageLicences(filepath.Join(dir, "page.json"))
		wants(t, text, err, want)
	}
	_, err := pageLicences(filepath.Join(dir, "missing.json"))
	wants(t, "no file", err, "the web page's packages")
}

func TestCopyrightSaysWhatTheFilesSay(t *testing.T) {
	list := stanzas(t, copyright)
	if s := stanzaOf(list, "usr/lib/segap/rtw88-usb/6.18.71/usb.c"); s == nil || s.Licence != "GPL-2 or BSD-3-clause" {
		t.Errorf("%+v", s)
	}
	if got := termsOf(list, "BSD-3-clause"); got != "Redistribution\n\nis permitted.\n" {
		t.Errorf("%q", got)
	}
	const D = "usr/lib/segap/rtw88-usb/"
	for _, x := range []struct{ name, text, err string }{
		{D + "6.18.71/usb.c", driver, ""},
		{D + "patches/a.patch", "--- a\n+++ b\n", ""},
		{"usr/lib/segap/ap-check", "#!/bin/sh\n", ""},
		{D + "6.18.71/new.c", "int x;\n", "no line SPDX"},
		{D + "6.18.71/other.h", strings.Replace(driver, "GPL-2.0 OR BSD-3-Clause", "GPL-2.0-only", 1), "says it has the licence"},
		{"usr/lib/segap/borrowed.c", driver, "says it has the licence"},
		{"usr/lib/segap/borrowed.sh", "#!/bin/sh\n# Copyright 2020 Somebody\n", "somebody's copyright"},
	} {
		tree := t.TempDir()
		put(t, tree, map[string]string{x.name: x.text, "usr/sbin/segapd": "Copyright in a program", "usr/share/doc/segap/copyright": "Copyright"})
		_, err := checkTree(tree, list)
		wants(t, x.name, err, x.err)
	}
	dir := t.TempDir()
	put(t, dir, map[string]string{"copyright": strings.Replace(copyright, "License: Expat\n Permission\n", "", 1)})
	_, err := readCopyright(filepath.Join(dir, "copyright"))
	wants(t, "a licence without its text", err, "has no text for it")
}

func TestTheRepositorysOwnLicence(t *testing.T) {
	root, list := t.TempDir(), stanzas(t, copyright)
	_, err := ownLicence(root, list)
	wants(t, "none", err, "")
	chosen := stanzas(t, strings.Replace(copyright, "License: none-given\n\nFiles: usr/sbin", "License: Expat\n\nFiles: usr/sbin", 1))
	_, err = ownLicence(root, chosen)
	wants(t, "only debian/copyright has one", err, "no licence file")
	put(t, root, map[string]string{"LICENSE": mit})
	_, err = ownLicence(root, list)
	wants(t, "debian/copyright was forgotten", err, "still says")
	if text, err := ownLicence(root, chosen); err != nil || text != mit {
		t.Errorf("%q %v", text, err)
	}
}

// The package as it is: what the sources here would put into it.
func TestThisPackage(t *testing.T) {
	const linux = "../../../package/linux"
	if _, err := os.Stat(linux); err != nil {
		t.Skip("the package's sources are not here")
	}
	tree := t.TempDir()
	trees, _ := filepath.Glob(linux + "/*/files")
	for _, from := range append(trees, linux+"/files") {
		if err := os.CopyFS(tree, os.DirFS(from)); err != nil {
			t.Fatal(err)
		}
	}
	page := filepath.Join(t.TempDir(), "page.json")
	put(t, filepath.Dir(page), map[string]string{"page.json": `{"packages":[{"name":"react","version":"19.0.0","licence":"MIT","text":"Copyright Meta"},{"name":"a","version":"","licence":"Apache-2.0","text":"Copyright Adobe"}]}`})
	// go list needs the module's folder
	t.Chdir("../..")
	var out bytes.Buffer
	if err := run(options{Tree: tree, Arch: "arm64", Page: page, Linux: "../package/linux", Root: "../.."}, &out); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Go's standard library go1.", "Copyright 2009 The Go Authors", "react", "Copyright Meta", "/usr/lib/segap/rtw88-usb/6.18.71/usb.c",
		"Copyright(c) 2018-2019  Realtek Corporation", "GNU GENERAL PUBLIC LICENSE", "Apache License", "Redistribution and use in source"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("the text lacks %q", want)
		}
	}
}
