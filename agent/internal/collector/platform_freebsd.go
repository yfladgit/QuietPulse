//go:build freebsd

package collector

import (
	"encoding/binary"
	"math"
	"os"
	"strings"
	"syscall"
	"time"
)

func readSingleMountStat(mountPath string) (mountStatInfo, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(mountPath, &st); err != nil {
		return mountStatInfo{}, false
	}
	var devID uint64
	hasDev := false
	if info, err := os.Stat(mountPath); err == nil {
		if raw, okStat := info.Sys().(*syscall.Stat_t); okStat {
			devID = uint64(raw.Dev)
			hasDev = true
		}
	}
	bavail := uint64(0)
	if st.Bavail > 0 {
		bavail = uint64(st.Bavail)
	}
	ffree := uint64(0)
	if st.Ffree > 0 {
		ffree = uint64(st.Ffree)
	}
	// On FreeBSD Statfs_t, Bsize is the filesystem fragment block size (fundamental block size)
	used, total := computeDiskUsageFromStatfs(
		uint64(st.Blocks),
		uint64(st.Bfree),
		bavail,
		int64(st.Bsize),
		int64(st.Bsize),
	)
	if total == 0 {
		return mountStatInfo{}, false
	}
	// FreeBSD MNT_RDONLY = 0x1 on Statfs_t.Flags
	return mountStatInfo{
		usedBytes:  used,
		totalBytes: total,
		devID:      devID,
		hasDev:     hasDev,
		files:      uint64(st.Files),
		ffree:      ffree,
		readOnly:   (uint64(st.Flags) & 0x1) != 0,
	}, true
}

func readOSTemperatureFallback() *float64 {
	// FreeBSD coretemp/amdtemp exposes CPU temperature in decikelvin (e.g. 3182 = 45.1°C)
	dk, ok := sysctlUint64("dev.cpu.0.temperature")
	if !ok || dk == 0 {
		return nil
	}
	c := (float64(dk) - 2731.0) / 10.0
	if c < -20.0 || c > 125.0 {
		return nil
	}
	c = math.Round(c*10) / 10
	return &c
}

func sysctlUint64(name string) (uint64, bool) {
	raw, err := syscall.Sysctl(name)
	if err != nil {
		return 0, false
	}
	b := []byte(raw)
	// syscall.Sysctl strips the trailing NUL byte by default; pad back to 4 or 8 bytes little-endian
	if len(b) < 4 {
		padded := make([]byte, 4)
		copy(padded, b)
		return uint64(binary.LittleEndian.Uint32(padded)), true
	}
	if len(b) >= 5 {
		padded := make([]byte, 8)
		copy(padded, b)
		return binary.LittleEndian.Uint64(padded), true
	}
	return uint64(binary.LittleEndian.Uint32(b[:4])), true
}

func readOSHostMetaFallback() (osPretty, kernelRel, cpuModel, virtType string) {
	ostype, _ := syscall.Sysctl("kern.ostype")
	osrel, _ := syscall.Sysctl("kern.osrelease")
	osPretty = strings.TrimSpace(ostype + " " + osrel)
	if osPretty == "" {
		osPretty = "FreeBSD"
	}
	// Check /etc/os-release if present (FreeBSD 13+)
	if b, err := os.ReadFile("/etc/os-release"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "PRETTY_NAME=") {
				osPretty = strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), "\"' \r")
				break
			}
		}
	}
	kernelRel = strings.TrimSpace(osrel)
	if m, err := syscall.Sysctl("hw.model"); err == nil {
		cpuModel = cleanCPUModelName(m)
	}
	if jailed, ok := sysctlUint64("security.jail.jailed"); ok && jailed == 1 {
		virtType = "FreeBSD-Jail"
	} else if hv, err := syscall.Sysctl("kern.vm_guest"); err == nil {
		guest := strings.ToLower(strings.TrimSpace(hv))
		switch guest {
		case "", "none", "generic":
		case "kvm":
			virtType = "KVM"
		case "vmware":
			virtType = "VMware"
		case "hv", "hyperv":
			virtType = "Hyper-V"
		case "xen":
			virtType = "Xen"
		case "bhyve":
			virtType = "bhyve"
		default:
			virtType = guest
		}
	}
	return
}

func readOSBootAndUptimeFallback() (bootID string, uptimeSec uint64) {
	// kern.boottime returns struct timeval { int64 sec; int64 usec } on 64-bit FreeBSD
	if raw, err := syscall.Sysctl("kern.boottime"); err == nil && len(raw) >= 4 {
		padded := make([]byte, 16)
		copy(padded, []byte(raw))
		bootSec := int64(binary.LittleEndian.Uint64(padded[:8]))
		if bootSec > 1000000000 {
			nowSec := time.Now().Unix()
			if nowSec > bootSec {
				uptimeSec = uint64(nowSec - bootSec)
			}
			hostUuid, _ := syscall.Sysctl("kern.hostuuid")
			hostUuid = strings.TrimSpace(hostUuid)
			bootID = "fbsd-" + hostUuid + "-" + itoaUint64(uint64(bootSec))
			return bootID, uptimeSec
		}
	}
	return "", 0
}

func itoaUint64(v uint64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

func readOSCPURawFallback() (cpuRaw, bool) {
	// kern.cp_time exposes 5 C `long` counters: CP_USER(0), CP_NICE(1), CP_SYS(2), CP_INTR(3), CP_IDLE(4)
	raw, err := syscall.Sysctl("kern.cp_time")
	if err != nil {
		return cpuRaw{}, false
	}
	// Pad trailing stripped NUL up to 5 * 8 = 40 bytes on 64-bit FreeBSD
	padded := make([]byte, 40)
	copy(padded, []byte(raw))
	var vals [5]uint64
	for i := 0; i < 5; i++ {
		vals[i] = binary.LittleEndian.Uint64(padded[i*8 : (i+1)*8])
	}
	total := vals[0] + vals[1] + vals[2] + vals[3] + vals[4]
	if total == 0 {
		return cpuRaw{}, false
	}
	return cpuRaw{idle: vals[4], steal: 0, total: total}, true
}

func readOSLoadAvgFallback() (float64, float64, float64) {
	// vm.loadavg struct loadavg: uint32 ldavg[3] + pad + long fscale
	raw, err := syscall.Sysctl("vm.loadavg")
	if err != nil || len(raw) < 12 {
		return 0, 0, 0
	}
	padded := make([]byte, 24)
	copy(padded, []byte(raw))
	l0 := binary.LittleEndian.Uint32(padded[0:4])
	l1 := binary.LittleEndian.Uint32(padded[4:8])
	l2 := binary.LittleEndian.Uint32(padded[8:12])
	fscale := binary.LittleEndian.Uint64(padded[16:24])
	if fscale == 0 {
		fscale = 2048 // FreeBSD FSCALE default (1 << 11)
	}
	scale := float64(fscale)
	return float64(l0) / scale, float64(l1) / scale, float64(l2) / scale
}

func readOSMemInfoFallback() (memUsed, memTotal, swapUsed, swapTotal uint64) {
	physMem, okPhys := sysctlUint64("hw.physmem")
	pageSize, okPage := sysctlUint64("hw.pagesize")
	if !okPhys || physMem == 0 {
		return 0, 0, 0, 0
	}
	if !okPage || pageSize == 0 {
		pageSize = 4096
	}
	freePages, _ := sysctlUint64("vm.stats.vm.v_free_count")
	inactivePages, _ := sysctlUint64("vm.stats.vm.v_inactive_count")
	cachePages, _ := sysctlUint64("vm.stats.vm.v_cache_count")
	availBytes := (freePages + inactivePages + cachePages) * pageSize
	memTotal = physMem
	if memTotal > availBytes {
		memUsed = memTotal - availBytes
	}
	swapTotal, _ = sysctlUint64("vm.swap_total")
	return memUsed, memTotal, swapUsed, swapTotal
}

// FreeBSD routing socket RIB sysctl NET_RT_IFLIST:
// Reads cumulative interface Ibytes / Obytes directly from kernel with zero exec/cgo.
func readOSNetTotalsFallback(allowed map[string]bool) (rxSum uint64, txSum uint64, matched string) {
	buf, err := syscall.RouteRIB(syscall.NET_RT_IFLIST, 0)
	if err != nil || len(buf) == 0 || len(buf) > 8*1024*1024 {
		return 0, 0, ""
	}
	return parseFreeBSDIfList(buf, allowed)
}
