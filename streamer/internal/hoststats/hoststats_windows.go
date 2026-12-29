//go:build windows

package hoststats

import (
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modkernel32              = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes       = modkernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = modkernel32.NewProc("GlobalMemoryStatusEx")
	procGetProcessTimes      = modkernel32.NewProc("GetProcessTimes")
	modpsapi                 = windows.NewLazySystemDLL("psapi.dll")
	procGetProcessMemoryInfo = modpsapi.NewProc("GetProcessMemoryInfo")
)

type processMemoryCounters struct {
	CB                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
}

type filetime struct {
	Low  uint32
	High uint32
}

func (f filetime) uint64() uint64 {
	return uint64(f.High)<<32 | uint64(f.Low)
}

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func sampleLoad() Load {
	idle1, kernel1, user1 := systemTimes()
	time.Sleep(200 * time.Millisecond)
	idle2, kernel2, user2 := systemTimes()
	idle := float64(idle2 - idle1)
	total := float64((kernel2 - kernel1) + (user2 - user1))
	cpu := 0.0
	if total > 0 {
		cpu = (1 - idle/total) * 100
		if cpu < 0 {
			cpu = 0
		}
		if cpu > 100 {
			cpu = 100
		}
	}
	var mem memoryStatusEx
	mem.Length = uint32(unsafe.Sizeof(mem))
	_, _, _ = procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&mem)))
	totalGb := float64(mem.TotalPhys) / (1024 * 1024 * 1024)
	usedGb := float64(mem.TotalPhys-mem.AvailPhys) / (1024 * 1024 * 1024)
	ramPct := float64(mem.MemoryLoad)
	load := Load{
		CPUPercent: f64(round1(cpu)),
		RAMUsedGb:  f64(round2(usedGb)),
		RAMTotalGb: f64(round2(totalGb)),
		RAMPercent: f64(round1(ramPct)),
		SampledAt:  nowISO(),
		DeviceKind: "Unknown",
	}
	if gpu, temp, used, totalVRAM, ok := nvidiaSMI(); ok {
		load.GPUPercent = gpu
		load.GPUTempC = temp
		load.VRAMUsedMb = used
		load.VRAMTotalMb = totalVRAM
	}
	return load
}

func sampleProcesses() Snapshot {
	cores := runtime.NumCPU()
	if cores < 1 {
		cores = 1
	}
	first := processTimes()
	start := time.Now()
	time.Sleep(250 * time.Millisecond)
	second := processSnapshot()
	elapsed := time.Since(start).Seconds()
	if elapsed <= 0 {
		elapsed = 0.25
	}
	out := make([]Process, 0, len(second))
	for _, proc := range second {
		var cpu *float64
		if prev, ok := first[proc.PID]; ok {
			delta := float64((proc.kernel + proc.user) - (prev.kernel + prev.user))
			value := (delta / 1e7) / elapsed / float64(cores) * 100
			if value < 0 {
				value = 0
			}
			cpu = f64(round2(value))
		}
		out = append(out, Process{
			PID:     proc.PID,
			PPID:    proc.PPID,
			Name:    proc.Name,
			Path:    proc.Path,
			Session: proc.Session,
			CPU:     cpu,
			WS:      proc.WS,
		})
	}
	return Snapshot{Cores: cores, GPUAvailable: false, ElapsedMs: int(elapsed * 1000), Processes: out}
}

type procSample struct {
	PID     int
	PPID    int
	Name    string
	Path    string
	Session int
	WS      float64
	kernel  uint64
	user    uint64
}

func processTimes() map[int]procSample {
	out := map[int]procSample{}
	for _, proc := range processSnapshot() {
		out[proc.PID] = proc
	}
	return out
}

func processSnapshot() []procSample {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snap)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return nil
	}
	var out []procSample
	for {
		pid := int(entry.ProcessID)
		sample := procSample{
			PID:  pid,
			PPID: int(entry.ParentProcessID),
			Name: windows.UTF16ToString(entry.ExeFile[:]),
		}
		if handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, entry.ProcessID); err == nil {
			var session uint32
			_ = windows.ProcessIdToSessionId(entry.ProcessID, &session)
			sample.Session = int(session)
			var buf [windows.MAX_PATH]uint16
			size := uint32(len(buf))
			if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err == nil {
				sample.Path = windows.UTF16ToString(buf[:size])
			}
			var created, exited, kernel, user filetime
			_, _, _ = procGetProcessTimes.Call(uintptr(handle), uintptr(unsafe.Pointer(&created)), uintptr(unsafe.Pointer(&exited)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
			sample.kernel = kernel.uint64()
			sample.user = user.uint64()
			var mem processMemoryCounters
			mem.CB = uint32(unsafe.Sizeof(mem))
			r1, _, _ := procGetProcessMemoryInfo.Call(uintptr(handle), uintptr(unsafe.Pointer(&mem)), uintptr(mem.CB))
			if r1 != 0 {
				sample.WS = float64(mem.WorkingSetSize)
			}
			windows.CloseHandle(handle)
		}
		out = append(out, sample)
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return out
}

func systemTimes() (idle, kernel, user uint64) {
	var idleFT, kernelFT, userFT filetime
	_, _, _ = procGetSystemTimes.Call(uintptr(unsafe.Pointer(&idleFT)), uintptr(unsafe.Pointer(&kernelFT)), uintptr(unsafe.Pointer(&userFT)))
	return idleFT.uint64(), kernelFT.uint64(), userFT.uint64()
}

func nvidiaSMI() (gpu, temp, used, total *float64, ok bool) {
	cmd := exec.Command("nvidia-smi", "--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total", "--format=csv,noheader,nounits")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return nil, nil, nil, nil, false
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	parts := strings.Split(line, ",")
	if len(parts) < 4 {
		return nil, nil, nil, nil, false
	}
	parse := func(s string) *float64 {
		v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err != nil {
			return nil
		}
		return &v
	}
	return parse(parts[0]), parse(parts[1]), parse(parts[2]), parse(parts[3]), true
}

func round1(v float64) float64 { return float64(int(v*10+0.5)) / 10 }
func round2(v float64) float64 { return float64(int(v*100+0.5)) / 100 }
