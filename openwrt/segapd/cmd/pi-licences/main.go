// pi-licences writes the licence texts and notices of everything that SegAP's Debian package contains. build-pi.sh runs it
// with the package's unpacked files and puts the text into the package. It fails when a part has no licence it knows, or
// when package/linux/debian/copyright says something else than the files themselves.
//
//	go run ./cmd/pi-licences -tree <unpacked package> -arch arm64 [-tags webui -page <page-licences.json>] > licences.txt
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

func main() {
	var o options
	flag.StringVar(&o.Tree, "tree", "", "the package's unpacked files")
	flag.StringVar(&o.Arch, "arch", "arm64", "the package's architecture")
	flag.StringVar(&o.Tags, "tags", "", "the build tags of segapd")
	flag.StringVar(&o.Page, "page", "", "the licences of what is in the web page (pi-web/bundle/licences.ts)")
	flag.StringVar(&o.Linux, "linux", "../package/linux", "the package's sources")
	flag.StringVar(&o.Root, "root", "../..", "the repository")
	flag.Parse()
	var out bytes.Buffer
	if err := run(o, &out); err != nil {
		fmt.Fprintln(os.Stderr, "pi-licences:", err)
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(out.Bytes())
}

type options struct{ Tree, Arch, Tags, Page, Linux, Root string }

// part is a piece of somebody else's work: a Go module or an npm package.
type part struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Licence string `json:"licence"` // SPDX name
	Text    string `json:"text"`
}

func run(o options, w io.Writer) error {
	stanzas, err := readCopyright(filepath.Join(o.Linux, "debian", "copyright"))
	if err != nil {
		return err
	}
	own, err := ownLicence(o.Root, stanzas)
	if err != nil {
		return err
	}
	pkgs, err := goList(o.Arch, o.Tags)
	if err != nil {
		return err
	}
	goParts, others, err := goLicences(pkgs)
	if err != nil {
		return err
	}
	var page []part
	if o.Page != "" {
		if page, err = pageLicences(o.Page); err != nil {
			return err
		}
	}
	program := stanzaOf(stanzas, "usr/sbin/segapd")
	for _, p := range append(append([]part{}, goParts...), page...) {
		if name := debianName(p.Licence); program == nil || !hasWord(program.Licence, name) {
			return fmt.Errorf("%s has the licence %s, and debian/copyright doesn't name %s for usr/sbin/segapd", p.Name, p.Licence, name)
		}
	}
	kernel, err := checkTree(o.Tree, stanzas)
	if err != nil {
		return err
	}
	gpl, apache := "", ""
	if len(kernel) > 0 {
		if gpl, err = wholeText(o.Linux, "GPL-2.txt", "GNU GENERAL PUBLIC LICENSE"); err != nil {
			return err
		}
	}
	for _, p := range page {
		if p.Licence == "Apache-2.0" && apache == "" {
			if apache, err = wholeText(o.Linux, "Apache-2.0.txt", "Apache License"); err != nil {
				return err
			}
		}
	}
	write(w, own, goParts, others, o.Page != "", page, apache, kernel, stanzas, gpl)
	return nil
}

// wholeText reads a licence that the parts themselves only name.
func wholeText(linux, file, title string) (string, error) {
	b, err := os.ReadFile(filepath.Join(linux, "licences", file))
	if err != nil {
		return "", err
	}
	text := strings.Trim(strings.ReplaceAll(string(b), "\r", ""), "\n")
	if !strings.Contains(text, title) || !strings.Contains(text, "END OF TERMS AND CONDITIONS") {
		return "", fmt.Errorf("licences/%s is not the whole text", file)
	}
	return text, nil
}

// ------------------------------------------------------------------ SegAP itself

// noLicence stands in debian/copyright as long as the repository has no licence file.
const noLicence = "none-given"

func ownLicence(root string, stanzas []stanza) (string, error) {
	text := ""
	for _, name := range []string{"LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"} {
		if b, err := os.ReadFile(filepath.Join(root, name)); err == nil {
			text = clean(string(b))
			break
		}
	}
	all := stanzaOf(stanzas, "usr/lib/segap/ap-check")
	if all == nil {
		return "", errors.New(`debian/copyright has no "Files: *"`)
	}
	if text != "" && hasWord(all.Licence, noLicence) {
		return "", errors.New(`the repository has a licence file now, and debian/copyright still says "License: ` + noLicence + `"`)
	}
	if text == "" && !hasWord(all.Licence, noLicence) {
		return "", fmt.Errorf("debian/copyright gives SegAP the licence %q, and the repository has no licence file", all.Licence)
	}
	return text, nil
}

// ------------------------------------------------------------------ Go

type goPackage struct {
	ImportPath, Dir         string
	Standard                bool
	GoFiles, SFiles, HFiles []string
	Module                  *struct {
		Path, Version, Dir string
		Main               bool
	}
}

func goList(arch, tags string) ([]goPackage, error) {
	c := exec.Command("go", "list", "-deps", "-json=ImportPath,Dir,Standard,GoFiles,SFiles,HFiles,Module", "-tags", tags, "./cmd/segapd-pi")
	c.Env = append(os.Environ(), "GOOS=linux", "GOARCH="+arch, "CGO_ENABLED=0")
	c.Stderr = os.Stderr
	out, err := c.Output()
	if err != nil {
		return nil, fmt.Errorf("go list: %v", err)
	}
	var list []goPackage
	for d := json.NewDecoder(bytes.NewReader(out)); ; {
		var p goPackage
		if err := d.Decode(&p); err == io.EOF {
			return list, nil
		} else if err != nil {
			return nil, err
		}
		list = append(list, p)
	}
}

// goLicences: Go's own library, the modules, and the notices of other authors within the files of both.
func goLicences(pkgs []goPackage) (parts []part, others []notice, err error) {
	root, version := "", ""
	for _, v := range []struct {
		name string
		to   *string
	}{{"GOROOT", &root}, {"GOVERSION", &version}} {
		out, err := exec.Command("go", "env", v.name).Output()
		if err != nil {
			return nil, nil, fmt.Errorf("go env %s: %v", v.name, err)
		}
		*v.to = strings.TrimSpace(string(out))
	}
	dirs := map[string]part{root: {Name: "Go's standard library", Version: version}}
	found := map[string]*notice{}
	for _, p := range pkgs {
		if !p.Standard && p.Module == nil {
			return nil, nil, fmt.Errorf("%s belongs to no module", p.ImportPath)
		}
		ours := !p.Standard && p.Module.Main
		if !p.Standard && !ours {
			dirs[p.Module.Dir] = part{Name: p.Module.Path, Version: p.Module.Version}
		}
		for _, f := range append(append(append([]string{}, p.GoFiles...), p.SFiles...), p.HFiles...) {
			b, err := os.ReadFile(filepath.Join(p.Dir, f))
			if err != nil {
				return nil, nil, err
			}
			for _, text := range foreignNotices(string(b)) {
				if ours {
					return nil, nil, fmt.Errorf("%s/%s has somebody's copyright notice: borrowed code has to be told to cmd/pi-licences", p.ImportPath, f)
				}
				if found[text] == nil {
					found[text] = &notice{Text: text}
				}
				found[text].Files = append(found[text].Files, p.ImportPath+"/"+f)
			}
		}
	}
	for dir, p := range dirs {
		if p.Licence, p.Text, err = licenceIn(dir); err != nil {
			return nil, nil, fmt.Errorf("%s: %v", p.Name, err)
		}
		parts = append(parts, p)
	}
	sort.Slice(parts, func(i, j int) bool { return parts[i].Name < parts[j].Name })
	for _, n := range found {
		sort.Strings(n.Files)
		others = append(others, *n)
	}
	sort.Slice(others, func(i, j int) bool { return others[i].Files[0]+others[i].Text < others[j].Files[0]+others[j].Text })
	return parts, others, nil
}

// notice is a comment with the copyright of somebody else than the library's authors.
type notice struct {
	Text  string
	Files []string
}

var copyrightRe = regexp.MustCompile(`(?i)\bcopyright\b`)

// foreignNotices are the comments of a source file with another copyright than Go's own.
func foreignNotices(src string) (found []string) {
	var block []string
	in := false
	end := func() {
		text := strings.Trim(strings.Join(block, "\n"), "\n ")
		block = nil
		for _, line := range strings.Split(text, "\n") {
			if copyrightRe.MatchString(line) && !strings.Contains(line, "The Go Authors") {
				found = append(found, text)
				return
			}
		}
	}
	for _, line := range strings.Split(strings.ReplaceAll(src, "\r", ""), "\n") {
		t := strings.TrimSpace(line)
		switch {
		case in:
			var last bool
			t, _, last = strings.Cut(t, "*/")
			block = append(block, strings.TrimSpace(strings.TrimPrefix(t, "*")))
			if in = !last; last {
				end()
			}
		case strings.HasPrefix(t, "/*"):
			end()
			var last bool
			t, _, last = strings.Cut(t[2:], "*/")
			block = append(block, strings.TrimSpace(t))
			if in = !last; last {
				end()
			}
		case strings.HasPrefix(t, "//"):
			block = append(block, strings.TrimSpace(t[2:]))
		default:
			end()
		}
	}
	end()
	return found
}

// licenceIn reads the licence of a Go module from its folder.
func licenceIn(dir string) (name, text string, err error) {
	files, err := os.ReadDir(dir)
	if err != nil {
		return "", "", err
	}
	for _, f := range files {
		if !regexp.MustCompile(`(?i)^(licen[cs]e|copying)(\.(md|txt))?$`).MatchString(f.Name()) || f.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			return "", "", err
		}
		if name = identify(string(b)); name == "" {
			return "", "", fmt.Errorf("its %s is not a licence that is known here", f.Name())
		}
		return name, clean(string(b)), nil
	}
	return "", "", errors.New("it has no licence file")
}

// identify names the licences that ask for no more than that their text goes along; "" for all others, which somebody has to
// read first.
func identify(text string) string {
	t := strings.Join(strings.Fields(strings.ToLower(text)), " ")
	has := func(s string) bool { return strings.Contains(t, s) }
	switch {
	case has("gnu ") || has("mozilla") || has("apache license"):
		return ""
	case has("redistribution and use in source and binary forms") && has("neither the name of"):
		return "BSD-3-Clause"
	case has("redistribution and use in source and binary forms"):
		return "BSD-2-Clause"
	case has("permission is hereby granted, free of charge, to any person obtaining a copy"):
		return "MIT"
	case has("permission to use, copy, modify, and/or distribute this software for any purpose") || has("permission to use, copy, modify, and distribute this software for any purpose"):
		return "ISC"
	}
	return ""
}

// ------------------------------------------------------------------ the web page

func pageLicences(file string) ([]part, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, fmt.Errorf("the licences of the web page's packages: %v", err)
	}
	var p struct{ Packages []part }
	if err := json.Unmarshal(b, &p); err != nil {
		return nil, fmt.Errorf("%s: %v", file, err)
	}
	if len(p.Packages) == 0 {
		return nil, fmt.Errorf("%s names no package", file)
	}
	for i, x := range p.Packages {
		if x.Name == "" || debianName(x.Licence) == "" || !copyrightRe.MatchString(x.Text) {
			return nil, fmt.Errorf("%s: %q has no licence that is known here", file, x.Name)
		}
		p.Packages[i].Text = clean(x.Text)
	}
	return p.Packages, nil
}

// ------------------------------------------------------------------ debian/copyright and the package's files

type stanza struct {
	Files   []string
	Licence string // the first line of its field
	Terms   string // the lines after it
}

// readCopyright reads Debian's format 1.0 as far as it is needed here.
func readCopyright(file string) ([]stanza, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var list []stanza
	for _, paragraph := range strings.Split(strings.ReplaceAll(string(b), "\r", ""), "\n\n") {
		var s stanza
		field := ""
		for _, line := range strings.Split(paragraph, "\n") {
			if name, value, ok := strings.Cut(line, ":"); ok && !strings.HasPrefix(line, " ") {
				field = name
				switch field {
				case "Files":
					s.Files = strings.Fields(value)
				case "License":
					s.Licence = strings.TrimSpace(value)
				}
			} else if field == "Files" {
				s.Files = append(s.Files, strings.Fields(line)...)
			} else if field == "License" {
				if line = strings.TrimPrefix(line, " "); line == "." {
					line = ""
				}
				s.Terms += line + "\n"
			}
		}
		if s.Licence != "" {
			list = append(list, s)
		}
	}
	for _, s := range list {
		for _, name := range regexp.MustCompile(`(?i) (?:or|and) `).Split(s.Licence, -1) {
			if termsOf(list, name) == "" {
				return nil, fmt.Errorf("%s names the licence %s and has no text for it", file, name)
			}
		}
	}
	return list, nil
}

// termsOf is the text that the file has for a licence.
func termsOf(list []stanza, name string) string {
	for _, s := range list {
		if strings.EqualFold(s.Licence, name) && strings.TrimSpace(s.Terms) != "" {
			return s.Terms
		}
	}
	return ""
}

// stanzaOf: as Debian reads it, the last one that fits counts, and * goes over folders.
func stanzaOf(list []stanza, file string) (found *stanza) {
	for i := range list {
		for _, pattern := range list[i].Files {
			re := strings.NewReplacer(`\*`, ".*", `\?`, ".").Replace(regexp.QuoteMeta(pattern))
			if regexp.MustCompile("^" + re + "$").MatchString(file) {
				found = &list[i]
			}
		}
	}
	return found
}

var spdxRe = regexp.MustCompile(`SPDX-License-Identifier:\s*([^*\n]+)`)

// checkTree compares debian/copyright with what the files say of themselves, and gives those that are from the Linux
// kernel, each with its copyright lines.
func checkTree(tree string, stanzas []stanza) (kernel map[string][]string, err error) {
	kernel = map[string][]string{}
	err = filepath.WalkDir(tree, func(path string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		name, err := filepath.Rel(tree, path)
		if err != nil {
			return err
		}
		name = filepath.ToSlash(name)
		if name == "usr/sbin/segapd" || strings.HasPrefix(name, "usr/share/doc/") || strings.HasPrefix(name, "DEBIAN/") {
			return nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		s := stanzaOf(stanzas, name)
		if s == nil {
			return fmt.Errorf("debian/copyright says nothing of %s", name)
		}
		says := ""
		if m := spdxRe.FindSubmatch(b); m != nil {
			says = strings.TrimSpace(string(m[1]))
		}
		ours := s == stanzaOf(stanzas, "usr/lib/segap/ap-check")
		source := strings.HasSuffix(name, ".c") || strings.HasSuffix(name, ".h")
		switch {
		case says != "" && !strings.EqualFold(strings.ReplaceAll(says, "GPL-2.0", "GPL-2"), s.Licence):
			return fmt.Errorf("%s says it has the licence %q, and debian/copyright %q", name, says, s.Licence)
		case says == "" && source:
			return fmt.Errorf("%s has no line SPDX-License-Identifier", name)
		case says == "" && ours && copyrightRe.Match(b):
			return fmt.Errorf("%s has somebody's copyright notice, and debian/copyright doesn't name it", name)
		}
		if ours {
			return nil
		}
		kernel[name] = []string{}
		for _, line := range strings.Split(string(b), "\n") {
			if i := copyrightRe.FindStringIndex(line); i != nil && source {
				kernel[name] = append(kernel[name], strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(line[i[0]:]), "*/")))
			}
		}
		return nil
	})
	return kernel, err
}

// debianName is the name that debian/copyright uses for a licence; "" for one that isn't known here.
func debianName(spdx string) string {
	return map[string]string{"MIT": "Expat", "ISC": "ISC", "BSD-2-Clause": "BSD-2-clause", "BSD-3-Clause": "BSD-3-clause", "0BSD": "0BSD", "Apache-2.0": "Apache-2.0"}[spdx]
}

func hasWord(text, word string) bool {
	for _, w := range strings.Fields(text) {
		if word != "" && strings.EqualFold(w, word) {
			return true
		}
	}
	return false
}

// ------------------------------------------------------------------ the text

func clean(s string) string { return strings.TrimSpace(strings.ReplaceAll(s, "\r", "")) }

func write(w io.Writer, own string, goParts []part, others []notice, hasPage bool, page []part, apache string, kernel map[string][]string, stanzas []stanza, gpl string) {
	p := func(format string, a ...any) { fmt.Fprintf(w, format+"\n", a...) }
	title := func(s string) { p("\n%s\n%s\n", s, strings.Repeat("=", len(s))) }
	p("Licences of what is in SegAP's package for Linux boards.\nMade by the build (openwrt/segapd/cmd/pi-licences) from what it really put into the package.")

	title("1. SegAP")
	if own != "" {
		p("%s", own)
	} else {
		p("SegAP, https://github.com/oshri-almog/SegAP, has no licence yet: its owner has not chosen one. Nothing here grants any\nright to it. The parts below are other people's work, and their licences hold for them without that.")
	}

	title("2. In the program /usr/sbin/segapd")
	for _, x := range goParts {
		p("%s %s (%s)\n\n%s\n", x.Name, x.Version, x.Licence, indent(x.Text))
	}
	if len(others) > 0 {
		p("Files of these that also have the notice of somebody else:\n")
		for _, n := range others {
			p("%s\n\n%s\n", wrap(n.Files), indent(n.Text))
		}
	}

	title("3. In its web page")
	if !hasPage {
		p("This is a test build without the web page.")
	} else {
		p("npm packages of which the page contains at least a part:\n")
		for _, x := range page {
			p("%s", strings.TrimRight(fmt.Sprintf("  %-28s %-10s %s", x.Name, x.Version, x.Licence), " "))
		}
		texts := map[string][]string{}
		var order []string
		for _, x := range page {
			if texts[x.Text] == nil {
				order = append(order, x.Text)
			}
			texts[x.Text] = append(texts[x.Text], x.Name)
		}
		for _, text := range order {
			p("\n%s\n\n%s", wrap(texts[text]), indent(text))
		}
		if apache != "" {
			p("\nApache-2.0:\n\n%s", apache)
		}
	}

	if len(kernel) > 0 {
		title("4. From the Linux kernel, in /usr/lib/segap/rtw88-usb")
		p("%s", kernelText)
		names := make([]string, 0, len(kernel))
		for name := range kernel {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			p("  /%s", name)
			for _, c := range kernel[name] {
				p("      %s", c)
			}
		}
		p("\nBSD-3-Clause:\n\n%s\n\nGPL-2.0:\n\n%s", indent(clean(termsOf(stanzas, "BSD-3-clause"))), gpl)
	}
}

const kernelText = `The source of the Linux driver rtw88_usb, for the command segap-rtw88-usb. It builds a repaired kernel module from it on this
device, when its user asks for that. The package contains no compiled code of it.

The licence of all these files is, as you choose, the GNU General Public License, version 2, or the BSD licence with three
clauses. Both are below. You may use, change and pass on these files under either, whatever holds for the rest of SegAP.

  - The files in the folders 6.* are those of https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git, drivers/net/wireless/realtek/rtw88,
    unchanged; the folder's name is the kernel's version. SHA256SUMS there has their checksums.
  - The files in patches/ are changes to them: made by SegAP's authors in December 2026, in part after commits of the
    kernel, which each of them names. segap-rtw88-usb applies them only to a copy.
  - There is no warranty of any kind for them: see section 11 and 12 of the GPL, and the last paragraph of the BSD licence.
  - This is the complete source of the module that is built: with the kernel's own headers, the file "sources" and the script
    /usr/sbin/segap-rtw88-usb, which has the Makefile. Who passes on a module that was built here passes this folder on with it.
`

func indent(s string) string {
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if lines[i] = strings.TrimRight("    "+l, " \t"); l == "" {
			lines[i] = ""
		}
	}
	return strings.Join(lines, "\n")
}

// wrap: names, as many on a line as fit.
func wrap(names []string) string {
	out, n := "", 0
	for i, name := range names {
		if i > 0 {
			out += ","
			if n += len(name) + 2; n > 120 {
				out, n = out+"\n", len(name)
			} else {
				out += " "
			}
		} else {
			n = len(name)
		}
		out += name
	}
	return out
}
