package usb

import (
	"encoding/json"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestParseReplyOfTheRealBoard(t *testing.T) {
	// "config" on rc32-0f1e (fw 1.8.1, P0 capture, secrets replaced): log lines, the leading newline's ERR, the JSON.
	r := ParseReply(string(fixture(t, "console-config.txt")))
	if r.Result != "ERR unknown command (try: help)" || r.OK() {
		t.Fatalf("result %q", r.Result)
	}
	var cfg struct {
		Usb struct {
			Mode     string `json:"mode"`
			WanAdmin *bool  `json:"wan_admin"`
			Lan      struct {
				IP string `json:"ip"`
			} `json:"lan"`
		} `json:"usb"`
		Wan struct {
			Ifs struct {
				Usb struct {
					IP   string `json:"ip"`
					DHCP bool   `json:"dhcp"`
				} `json:"usb"`
			} `json:"ifs"`
		} `json:"wan"`
	}
	if err := json.Unmarshal(r.JSON, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Usb.Mode != "lan" || cfg.Usb.Lan.IP != "192.168.172.1" || cfg.Wan.Ifs.Usb.IP != "10.48.1.2" || cfg.Wan.Ifs.Usb.DHCP ||
		!hasWanAdmin(r.JSON) {
		t.Fatalf("%+v", cfg)
	}
	// "status": the JSON line among log lines.
	st := ParseBoardStatus(ParseReply(string(fixture(t, "console-status.txt"))).JSON)
	if st == nil || st.Fw != "1.8.1" || st.Usb.Mode != "lan" || !st.SupportsUplinkMode() {
		t.Fatalf("%+v", st)
	}
	// A JSON line with a log line's start glued in front of it.
	if r := ParseReply("12-22 12:00:00 x: {\"a\":1}\n"); string(r.JSON) != `{"a":1}` {
		t.Fatalf("%s", r.JSON)
	}
	if !doneJSON(string(fixture(t, "console-status.txt"))) || doneJSON("ERR unknown command\nOK saved\n") {
		t.Fatal("doneJSON")
	}
	if !doneResult("ERR unknown command (try: help)\nOK saved, rebooting\n") || doneResult("ERR unknown command (try: help)\n") ||
		!doneResult("ERR unknown command\nERR bad json\n") {
		t.Fatal("doneResult")
	}
}

func TestConfirmed(t *testing.T) {
	for out, want := range map[string]string{
		"ERR unknown command (try: help)\nOK saved, rebooting\n": "",
		"OK saved, applied\n":                               "",
		"ERR unknown command (try: help)\n12-22 log line\n": "the board didn't confirm the change (no answer on its USB console)",
		"": "the board didn't confirm the change (no answer on its USB console)",
		"ERR unknown command (try: help)\nERR usb.lan.ip: not a subnet\n": "the board refused: usb.lan.ip: not a subnet",
		"ERR mode wan not supported\n":                                    "the board refused: mode wan not supported",
	} {
		err := confirmed(ParseReply(out))
		got := ""
		if err != nil {
			got = err.Error()
		}
		if got != want {
			t.Errorf("%q: %q, want %q", out, got, want)
		}
	}
}

func TestConsoleCommands(t *testing.T) {
	wan := ModeCommand("PHONE_ROUTER", "10.48.1.2", "255.255.255.0", "10.48.1.1", "1.1.1.1", "8.8.8.8", true)
	if wan != `config set {"usb":{"mode":"wan","wan_admin":true},"wan":{"ifs":{"usb":{"dhcp":false,"dns1":"1.1.1.1","dns2":"8.8.8.8","gw":"10.48.1.1","ip":"10.48.1.2","mask":"255.255.255.0"}}}}` {
		t.Fatal(wan)
	}
	if c := ModeCommand("PHONE_ROUTER", "10.48.1.2", "255.255.255.0", "10.48.1.1", "1.1.1.1", "", false); strings.Contains(c, "wan_admin") {
		t.Fatal(c)
	}
	if c := ModeCommand("RC32_ROUTER", "", "", "", "", "", false); c != `config set {"usb":{"mode":"lan"}}` {
		t.Fatal(c)
	}
	if c := MoveSubnetCommand(181); c != `config set {"usb":{"lan":{"dhcp_end":"192.168.181.199","dhcp_start":"192.168.181.100","ip":"192.168.181.1","mask":"255.255.255.0"}}}` {
		t.Fatal(c)
	}
	if c := PasswordCommand(`a"b<\`); c != `config set {"sys":{"admin_pass":"a\"b<\\"}}` {
		t.Fatal(c)
	}
	for pass, want := range map[string]string{"abc": "At least 4 characters", "abcd": "", strings.Repeat("x", 64): "At most 63 characters", "abcé": "Use plain ASCII characters only"} {
		if got := AdminPassProblem(pass); got != want {
			t.Errorf("%q: %q", pass, got)
		}
	}
}

// openPty is a pseudo-terminal pair: the master plays the board, segapd talks to the slave as to /dev/ttyACM0.
func openPty(t *testing.T) (*os.File, string) {
	t.Helper()
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		t.Skip("the pty test uses x86-64 ioctl numbers")
	}
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("no pty here: %v", err)
	}
	var unlock int32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), 0x40045431 /* TIOCSPTLCK */, uintptr(unsafe.Pointer(&unlock))); e != 0 {
		t.Skipf("unlockpt: %v", e)
	}
	var n uint32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), 0x80045430 /* TIOCGPTN */, uintptr(unsafe.Pointer(&n))); e != 0 {
		t.Skipf("ptsname: %v", e)
	}
	return m, strconv.Itoa(int(n))
}

func TestTTYTalksToABoard(t *testing.T) {
	master, pts := openPty(t)
	defer master.Close()
	got := make(chan string, 1)
	go func() {
		// The board: read the command line, answer with log lines, the newline's ERR and its status.
		buf := make([]byte, 4096)
		var in []byte
		for !strings.Contains(string(in), "status\n") {
			n, err := master.Read(buf)
			if err != nil {
				got <- "read: " + err.Error()
				return
			}
			in = append(in, buf[:n]...)
		}
		got <- string(in)
		master.Write(fixture(t, "console-status.txt"))
	}()
	start := time.Now()
	out, err := TTY{Dir: "/dev/pts"}.Talk(pts, "status", 4*time.Second, doneJSON)
	if err != nil {
		t.Fatal(err)
	}
	if in := <-got; in != "\nstatus\n" {
		t.Fatalf("the board got %q", in)
	}
	st := ParseBoardStatus(ParseReply(out).JSON)
	if st == nil || st.Hostname != "rc32-0f1e" {
		t.Fatalf("%q", out)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("didn't stop once the answer was complete")
	}
	// The line settings: 115200, raw, no echo (read back from the slave).
	fd, err := syscall.Open("/dev/pts/"+pts, syscall.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	var tio termios
	if err := ioctl(fd, tTCGETS, unsafe.Pointer(&tio)); err != nil {
		t.Fatal(err)
	}
	if tio.Cflag&tCBAUD != tB115200 || tio.Lflag&(tECHO|tICANON) != 0 || tio.Oflag&tOPOST != 0 || tio.Cflag&tCSIZE != tCS8 {
		t.Fatalf("termios %+v", tio)
	}
	// No answer at all: what came within the wait (nothing), no error.
	start = time.Now()
	out, err = TTY{Dir: "/dev/pts"}.Talk(pts, "config", 500*time.Millisecond, doneJSON)
	if err != nil || out != "" || time.Since(start) < 400*time.Millisecond {
		t.Fatalf("%q %v", out, err)
	}
	if _, err := (TTY{Dir: "/dev"}).Talk("null", "status", time.Second, nil); err == nil {
		t.Fatal("/dev/null is not a terminal")
	}
}
