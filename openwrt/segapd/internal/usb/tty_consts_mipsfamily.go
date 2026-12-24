//go:build linux && (mips || mipsle || mips64 || mips64le)

package usb

// MIPS has its own ioctl numbers, c_cc indices and local flags (arch/mips/include/uapi/asm/{ioctls,termbits}.h).
const (
	tTCGETS = 0x540d
	tTCSETS = 0x540e
	tTCFLSH = 0x5407
	tVMIN   = 4
	tVTIME  = 5
	tISIG   = 0x1
	tICANON = 0x2
	tECHO   = 0x8
	tECHONL = 0x40
	tIEXTEN = 0x100
)
