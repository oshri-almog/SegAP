//go:build linux && !(mips || mipsle || mips64 || mips64le)

package usb

// The asm-generic ioctl numbers, c_cc indices and local flags (x86, ARM).
const (
	tTCGETS = 0x5401
	tTCSETS = 0x5402
	tTCFLSH = 0x540b
	tVMIN   = 6
	tVTIME  = 5
	tISIG   = 0x1
	tICANON = 0x2
	tECHO   = 0x8
	tECHONL = 0x40
	tIEXTEN = 0x8000
)
