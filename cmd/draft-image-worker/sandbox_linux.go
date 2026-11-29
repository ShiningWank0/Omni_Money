//go:build linux && (amd64 || arm64)

package main

import (
	"errors"
	"io"
	"math"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

func decodeIsolated(mime string) error {
	if err := enterSandbox(); err != nil {
		return err
	}
	return decode(mime, inputPipe{}, outputPipe{})
}

// The locked decoder has no concurrent work to schedule. Raw, blocking pipe
// I/O keeps the Go scheduler from trying to start a thread during a slow read
// or write. No other descriptors are accessible after the filter is installed.
type inputPipe struct{}

func (inputPipe) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		n, _, errno := syscall.RawSyscall(unix.SYS_READ, 0, uintptr(unsafe.Pointer(&p[0])), uintptr(len(p)))
		switch errno {
		case unix.EINTR:
			continue
		case 0:
			if n == 0 {
				return 0, io.EOF
			}
			return int(n), nil
		default:
			return 0, errno
		}
	}
}

type outputPipe struct{}

func (outputPipe) Write(p []byte) (int, error) {
	written := 0
	for len(p) != 0 {
		n, _, errno := syscall.RawSyscall(unix.SYS_WRITE, 1, uintptr(unsafe.Pointer(&p[0])), uintptr(len(p)))
		switch errno {
		case unix.EINTR:
			continue
		case 0:
			if n == 0 {
				return written, io.ErrShortWrite
			}
			written += int(n)
			p = p[n:]
		default:
			return written, errno
		}
	}
	return written, nil
}

func enterSandbox() error {
	runtime.LockOSThread()
	// The production container is non-root with all capabilities dropped.
	// Require that property; do not silently operate as a privileged decoder.
	if unix.Getuid() == 0 || unix.Geteuid() == 0 {
		return errors.New("privileged worker")
	}
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if err := unix.Capget(&hdr, &caps[0]); err != nil {
		return err
	}
	if caps != [2]unix.CapUserData{} {
		return errors.New("privileged worker")
	}
	// The launcher connects both streams to pipes. Reject regular files,
	// devices and sockets even if someone invokes the helper directly.
	for fd, mode := range []int{unix.O_RDONLY, unix.O_WRONLY} {
		var stat unix.Stat_t
		if err := unix.Fstat(fd, &stat); err != nil || stat.Mode&unix.S_IFMT != unix.S_IFIFO {
			return errors.New("worker requires pipes")
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
		if err != nil || flags&(unix.O_ACCMODE|unix.O_NONBLOCK) != mode {
			return errors.New("worker requires blocking pipe ends")
		}
	}
	// On Linux a legacy execution personality can turn PROT_READ into
	// PROT_EXEC, bypassing the mmap protection argument check below.
	const readImpliesExec = 0x0400000
	personality, _, errno := unix.RawSyscall(unix.SYS_PERSONALITY, 0xffffffff, 0, 0)
	if errno != 0 || personality&readImpliesExec != 0 {
		return errors.New("cannot verify nonexecutable data mappings")
	}
	for _, limit := range []struct {
		resource int
		value    uint64
	}{
		{unix.RLIMIT_CPU, 3}, {unix.RLIMIT_CORE, 0}, {unix.RLIMIT_FSIZE, 0},
		{unix.RLIMIT_STACK, 1 << 20}, {unix.RLIMIT_DATA, 128 << 20},
		// The 64-bit Go runtime reserves large PROT_NONE regions. The lower
		// DATA limit bounds writable anonymous mappings; mmap rules below
		// prohibit shared, stack, file-backed, and executable mappings.
		{unix.RLIMIT_AS, 2 << 30},
	} {
		var inherited unix.Rlimit
		if err := unix.Getrlimit(limit.resource, &inherited); err != nil {
			return err
		}
		value := min(inherited.Cur, limit.value)
		if err := unix.Setrlimit(limit.resource, &unix.Rlimit{Cur: value, Max: value}); err != nil {
			return err
		}
	}
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return err
	}
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return err
	}
	filter := syscallFilter()
	filterLength := len(filter)
	if filterLength < 1 || filterLength > math.MaxUint16 {
		return errors.New("invalid seccomp filter length")
	}
	prog := unix.SockFprog{Len: uint16(filterLength), Filter: &filter[0]}
	// PR_SET_SECCOMP would cover only this Go OS thread. With TSYNC a
	// nonzero result (including a positive offending TID) is failure.
	ret, _, errno := syscall.RawSyscall(unix.SYS_SECCOMP, unix.SECCOMP_SET_MODE_FILTER,
		unix.SECCOMP_FILTER_FLAG_TSYNC, uintptr(unsafe.Pointer(&prog)))
	runtime.KeepAlive(filter)
	if errno != 0 || ret != 0 {
		return errors.New("cannot synchronize seccomp")
	}
	// Harmless canary which always succeeds on normal Linux and is outside
	// our allowlist. Refuse to read stdin if the deny rule is not effective.
	if _, _, errno := unix.RawSyscall(unix.SYS_GETPPID, 0, 0, 0); errno != unix.EPERM {
		return errors.New("ineffective seccomp")
	}
	return nil
}

func syscallFilter() []unix.SockFilter {
	// seccomp_data has nr at 0, arch at 4 and six uint64 args at 16.
	// Both supported ABIs are little-endian; int arguments use the low word.
	load := func(offset uint32) unix.SockFilter {
		return unix.SockFilter{Code: unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, K: offset}
	}
	equal := func(k uint32, yes, no uint8) unix.SockFilter {
		return unix.SockFilter{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, K: k, Jt: yes, Jf: no}
	}
	verdict := func(v uint32) unix.SockFilter {
		return unix.SockFilter{Code: unix.BPF_RET | unix.BPF_K, K: v}
	}
	allow := verdict(unix.SECCOMP_RET_ALLOW)
	deny := verdict(unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM))
	arch := uint32(unix.AUDIT_ARCH_X86_64)
	if runtime.GOARCH == "arm64" {
		arch = unix.AUDIT_ARCH_AARCH64
	}
	f := []unix.SockFilter{load(4), equal(arch, 1, 0), verdict(unix.SECCOMP_RET_KILL_PROCESS), load(0)}
	rule := func(sys uint32, body ...unix.SockFilter) {
		ruleLength := len(body)
		if ruleLength < 1 || ruleLength > math.MaxUint8 {
			panic("invalid seccomp rule length")
		}
		f = append(f, equal(sys, 0, uint8(ruleLength)))
		f = append(f, body...)
	}
	rule(unix.SYS_READ, load(16), equal(0, 0, 1), allow, deny)
	rule(unix.SYS_WRITE, load(16), equal(1, 0, 1), allow, deny)
	rule(unix.SYS_MMAP,
		load(16+3*8+4), equal(0, 1, 0), deny, // high flags word
		load(16+2*8+4), equal(0, 1, 0), deny, // high prot word
		load(16+3*8), // flags
		equal(unix.MAP_PRIVATE|unix.MAP_ANON, 2, 0),
		equal(unix.MAP_PRIVATE|unix.MAP_ANON|unix.MAP_FIXED, 1, 0), deny,
		load(16+2*8), // prot
		equal(unix.PROT_NONE, 1, 0), equal(unix.PROT_READ|unix.PROT_WRITE, 0, 1), allow, deny)
	rule(unix.SYS_MADVISE, load(16+2*8),
		equal(unix.MADV_DONTNEED, 1, 0), equal(unix.MADV_FREE, 0, 1), allow, deny)
	// FUTEX_WAIT_PRIVATE and FUTEX_WAKE_PRIVATE only.
	rule(unix.SYS_FUTEX, load(16+8), equal(128, 1, 0), equal(129, 0, 1), allow, deny)
	// Go uses these clocks as a fallback when the vDSO is unavailable.
	// Reject dynamic clock IDs, which could refer to a file descriptor.
	rule(unix.SYS_CLOCK_GETTIME, load(16),
		equal(unix.CLOCK_REALTIME, 1, 0), equal(unix.CLOCK_MONOTONIC, 0, 1), allow, deny)
	// Runtime threads created before TSYNC may still be setting their
	// own signal stack and mask. These calls cannot target other threads.
	rule(unix.SYS_RT_SIGPROCMASK, load(16), equal(unix.SIG_SETMASK, 0, 1), allow, deny)
	for _, sys := range []uint32{unix.SYS_MUNMAP, unix.SYS_NANOSLEEP,
		unix.SYS_SCHED_YIELD, unix.SYS_SIGALTSTACK, unix.SYS_GETTID, unix.SYS_RT_SIGRETURN,
		unix.SYS_EXIT, unix.SYS_EXIT_GROUP} {
		rule(sys, allow)
	}
	// No filesystem opens, sockets, process creation/inspection/signalling,
	// descriptor duplication, namespace operations, exec or seccomp changes.
	// Unknown syscalls (including the x32 ABI on amd64) also land here.
	return append(f, deny)
}
