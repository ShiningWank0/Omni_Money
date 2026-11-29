//go:build linux && (amd64 || arm64) && !race

package main

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"omni_money/backend/draftimage/raster"

	"golang.org/x/sys/unix"
)

// Re-exec the real worker entry point; exercising a decode function directly
// would not catch an unusable seccomp allowlist or a missing TSYNC flag. The
// race runtime requires syscalls and address space the worker doesn't allow.
func TestMain(m *testing.M) {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "image/png", "image/jpeg":
			main()
			os.Exit(0)
		case "test-policy":
			os.Exit(probePolicy())
		case "test-unavailable":
			// Simulate an outer seccomp policy that prevents loading ours.
			// The valid PNG must be refused before any pixels are emitted.
			runtime.LockOSThread()
			if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
				os.Exit(21)
			}
			filter := [...]unix.SockFilter{
				{Code: unix.BPF_LD | unix.BPF_W | unix.BPF_ABS},
				{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, K: unix.SYS_SECCOMP, Jf: 1},
				{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM)},
				{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_ALLOW},
			}
			prog := unix.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
			if _, _, errno := syscall.RawSyscall(unix.SYS_PRCTL, unix.PR_SET_SECCOMP,
				unix.SECCOMP_MODE_FILTER, uintptr(unsafe.Pointer(&prog))); errno != 0 {
				os.Exit(22)
			}
			runtime.KeepAlive(filter)
			// Run on the thread to which the test filter was applied.
			os.Args[1] = "image/png"
			main()
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

func probePolicy() int {
	// Keep two pinned threads running across filter installation. Using
	// blocking Go scheduling here could require starting a new OS thread
	// after the policy has deliberately disabled thread creation.
	runtime.GOMAXPROCS(2)
	ready := make(chan struct{})
	var proceed atomic.Bool
	var other atomic.Int32
	go func() {
		runtime.LockOSThread()
		close(ready)
		for !proceed.Load() {
		}
		_, _, err := unix.RawSyscall(unix.SYS_GETPPID, 0, 0, 0)
		if err == unix.EPERM {
			other.Store(1)
		} else {
			other.Store(-1)
		}
		for {
			// Do not exit the pinned goroutine until the process exits.
		}
	}()
	<-ready
	if err := enterSandbox(); err != nil {
		return 10
	}
	proceed.Store(true)
	for other.Load() == 0 {
	}
	if other.Load() < 0 {
		return 11
	}
	if _, err := unix.Open("/dev/null", unix.O_RDONLY, 0); err != unix.EPERM {
		return 12
	}
	if _, err := unix.Socket(unix.AF_INET, unix.SOCK_STREAM, 0); err != unix.EPERM {
		return 13
	}
	if _, _, err := unix.RawSyscall(unix.SYS_PRCTL, unix.PR_GET_NO_NEW_PRIVS, 0, 0); err != unix.EPERM {
		return 14
	}
	if _, err := unix.Mmap(-1, 0, 129<<20, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_PRIVATE|unix.MAP_ANON); err != unix.ENOMEM {
		return 15
	}
	if _, err := unix.Mmap(-1, 0, 4096, unix.PROT_READ|unix.PROT_EXEC, unix.MAP_PRIVATE|unix.MAP_ANON); err != unix.EPERM {
		return 16
	}
	if _, err := unix.Mmap(0, 0, 4096, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_PRIVATE); err != unix.EPERM {
		return 17
	}
	if _, _, err := unix.RawSyscall(unix.SYS_READ, 3, 0, 0); err != unix.EPERM {
		return 18
	}
	if _, _, err := unix.RawSyscall(unix.SYS_WRITE, 2, 0, 0); err != unix.EPERM {
		return 19
	}
	if _, _, err := unix.RawSyscall(unix.SYS_EXECVE, 0, 0, 0); err != unix.EPERM {
		return 20
	}
	return 0
}

func TestLinuxKernelSandbox(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	attr := &syscall.SysProcAttr{}
	if unix.Geteuid() == 0 {
		cmd := exec.Command(exe, "image/jpeg")
		cmd.Stdin = bytes.NewReader(fixture(t, "image/jpeg"))
		if _, err := cmd.Output(); err == nil {
			t.Fatal("worker must refuse root")
		}
		// A Go build directory can be root-only. Make only the test binary
		// traversable by the unprivileged test subprocess.
		dir, err := os.MkdirTemp("/tmp", "draft-sandbox-test-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(dir) })
		if err := os.Chmod(dir, 0755); err != nil {
			t.Fatal(err)
		}
		bin, err := os.ReadFile(exe)
		if err != nil {
			t.Fatal(err)
		}
		exe = filepath.Join(dir, "worker")
		if err := os.WriteFile(exe, bin, 0755); err != nil {
			t.Fatal(err)
		}
		attr.Credential = &syscall.Credential{Uid: 65534, Gid: 65534}
	}
	const maxImageSide = 2000
	// Exercise allocation and conversion of a 16-bit-alpha PNG at the full
	// pixel limit, not just a tiny fixture that fits in startup allocations.
	largePNG := image.NewNRGBA64(image.Rect(0, 0, maxImageSide, maxImageSide))
	largePNG.SetNRGBA64(0, 0, color.NRGBA64{R: 0xffff, A: 0x8000})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, largePNG); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, arg string
		input     []byte
		want      image.Rectangle
		wantFail  bool
	}{
		{name: "policy", arg: "test-policy"},
		{name: "JPEG", arg: "image/jpeg", input: fixture(t, "image/jpeg"), want: image.Rect(0, 0, 2, 3)},
		{name: "PNG", arg: "image/png", input: fixture(t, "image/png"), want: image.Rect(0, 0, 2, 3)},
		{name: "max pixels", arg: "image/png", input: encoded.Bytes(), want: largePNG.Bounds()},
		{name: "sandbox unavailable", arg: "test-unavailable", input: fixture(t, "image/png"), wantFail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, exe, tc.arg)
			cmd.SysProcAttr = attr
			cmd.Dir = "/"
			cmd.Env = []string{"GOMAXPROCS=1", "GOGC=off", "GODEBUG=asyncpreemptoff=1,decoratemappings=0,madvdontneed=1"}
			cmd.Stdin = bytes.NewReader(tc.input)
			out, err := cmd.Output()
			if tc.wantFail {
				exitErr, ok := err.(*exec.ExitError)
				if !ok || exitErr.ExitCode() != 1 || len(out) != 0 {
					t.Fatalf("worker did not fail closed: %v, %d stdout bytes", err, len(out))
				}
				return
			}
			if err != nil {
				t.Fatalf("isolated child: %v", err)
			}
			if !tc.want.Empty() {
				if img, err := raster.Read(bytes.NewReader(out)); err != nil || img.Bounds() != tc.want {
					t.Fatalf("invalid decoded raster: %v", err)
				}
			}
		})
	}
}
