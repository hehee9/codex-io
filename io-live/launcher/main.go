//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	createNoWindow          = 0x08000000
	processSetQuota         = 0x0100
	jobObjectExtendedLimit  = 9
	jobObjectKillOnJobClose = 0x00002000
)

type basicLimitInformation struct {
	perProcessUserTimeLimit int64
	perJobUserTimeLimit     int64
	limitFlags              uint32
	minimumWorkingSetSize   uintptr
	maximumWorkingSetSize   uintptr
	activeProcessLimit      uint32
	affinity                uintptr
	priorityClass           uint32
	schedulingClass         uint32
}

type ioCounters struct {
	readOperationCount  uint64
	writeOperationCount uint64
	otherOperationCount uint64
	readTransferCount   uint64
	writeTransferCount  uint64
	otherTransferCount  uint64
}

type extendedLimitInformation struct {
	basicLimitInformation basicLimitInformation
	ioInfo                ioCounters
	processMemoryLimit    uintptr
	jobMemoryLimit        uintptr
	peakProcessMemoryUsed uintptr
	peakJobMemoryUsed     uintptr
}

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	createJobObject          = kernel32.NewProc("CreateJobObjectW")
	setInformationJobObject  = kernel32.NewProc("SetInformationJobObject")
	assignProcessToJobObject = kernel32.NewProc("AssignProcessToJobObject")
)

// _isStdioAppServer identifies the app-server command and its transport.
func _isStdioAppServer(args []string) bool {
	valueFlags := map[string]bool{
		"-c": true, "--config": true, "--enable": true, "--disable": true,
		"--remote": true, "--remote-auth-token-env": true, "--env": true,
		"-i": true, "--image": true, "-m": true, "--model": true,
		"--local-provider": true, "-p": true, "--profile": true,
		"-s": true, "--sandbox": true, "-C": true, "--cd": true,
		"--add-dir": true, "-a": true, "--ask-for-approval": true,
	}
	index := 0
	for index < len(args) && strings.HasPrefix(args[index], "-") {
		if valueFlags[args[index]] {
			index++
		}
		index++
	}
	if index >= len(args) || args[index] != "app-server" {
		return false
	}
	serverValueFlags := map[string]bool{
		"-c": true, "--config": true, "--log-dir": true, "--enable": true,
		"--disable": true, "--startup-client-info": true, "--cloud-skills-snapshot": true,
		"--code-mode-host": true, "--ws-auth": true, "--ws-token-file": true,
		"--ws-token-sha256": true, "--ws-shared-secret-file": true, "--ws-issuer": true,
		"--ws-audience": true, "--ws-max-clock-skew-seconds": true,
	}
	for index++; index < len(args); index++ {
		arg := args[index]
		if serverValueFlags[arg] {
			index++
			continue
		}
		if arg == "--help" || arg == "-h" || arg == "--print-startup-config" {
			return false
		}
		if arg == "--listen" {
			index++
			if index >= len(args) || args[index] != "stdio://" {
				return false
			}
		} else if strings.HasPrefix(arg, "--listen=") && arg != "--listen=stdio://" {
			return false
		} else if arg == "daemon" || arg == "proxy" || arg == "generate-ts" || arg == "generate-json-schema" || arg == "help" {
			return false
		}
	}
	return true
}

func main() {
	os.Exit(_run())
}

func _run() int {
	program := os.Getenv("CODEX_IO_STOCK_CLI")
	args := os.Args[1:]
	executable, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if !filepath.IsAbs(program) || strings.EqualFold(filepath.Clean(program), filepath.Clean(executable)) {
		fmt.Fprintln(os.Stderr, "CODEX_IO_STOCK_CLI must be an absolute path to the stock CLI.")
		return 1
	}
	stdioRelay := _isStdioAppServer(args)
	if stdioRelay {
		program = os.Getenv("CODEX_IO_NODE")
		args = append([]string{filepath.Join(filepath.Dir(executable), "..", "desktop.mjs")}, args...)
	}
	if !filepath.IsAbs(program) || strings.EqualFold(filepath.Clean(program), filepath.Clean(executable)) {
		fmt.Fprintln(os.Stderr, "Codex IO launcher environment is not configured.")
		return 1
	}

	var job uintptr
	if stdioRelay {
		var callErr error
		job, _, callErr = createJobObject.Call(0, 0)
		if job == 0 {
			fmt.Fprintln(os.Stderr, "Unable to create process job:", callErr)
			return 1
		}
		defer syscall.CloseHandle(syscall.Handle(job))
		limits := extendedLimitInformation{}
		limits.basicLimitInformation.limitFlags = jobObjectKillOnJobClose
		result, _, callErr := setInformationJobObject.Call(job, jobObjectExtendedLimit, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
		if result == 0 {
			fmt.Fprintln(os.Stderr, "Unable to configure process job:", callErr)
			return 1
		}
	}

	cmd := exec.Command(program, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	if err := cmd.Start(); err != nil {
		fmt.Fprintln(os.Stderr, "Unable to start Codex IO child:", err)
		return 1
	}
	if stdioRelay {
		process, err := syscall.OpenProcess(processSetQuota|syscall.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
		if err != nil {
			cmd.Process.Kill()
			cmd.Wait()
			fmt.Fprintln(os.Stderr, "Unable to open Codex IO child:", err)
			return 1
		}
		result, _, callErr := assignProcessToJobObject.Call(job, uintptr(process))
		syscall.CloseHandle(process)
		if result == 0 {
			cmd.Process.Kill()
			cmd.Wait()
			fmt.Fprintln(os.Stderr, "Unable to manage Codex IO child:", callErr)
			return 1
		}
	}
	if err := cmd.Wait(); err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			return exitErr.ExitCode()
		}
		fmt.Fprintln(os.Stderr, "Unable to wait for Codex IO child:", err)
		return 1
	}
	return 0
}
