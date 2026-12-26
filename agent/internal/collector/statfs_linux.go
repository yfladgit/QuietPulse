//go:build linux

package collector

import (
	"os"
	"syscall"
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
	used, total := computeDiskUsageFromStatfs(
		uint64(st.Blocks),
		uint64(st.Bfree),
		uint64(st.Bavail),
		int64(st.Frsize),
		int64(st.Bsize),
	)
	if total == 0 {
		return mountStatInfo{}, false
	}
	// Linux ST_RDONLY = 0x1 on Statfs_t.Flags (zero extra syscalls)
	return mountStatInfo{
		usedBytes:  used,
		totalBytes: total,
		devID:      devID,
		hasDev:     hasDev,
		files:      uint64(st.Files),
		ffree:      uint64(st.Ffree),
		readOnly:   (uint64(st.Flags) & 0x1) != 0,
	}, true
}

func readOSTemperatureFallback() *float64 {
	return nil
}

func readOSHostMetaFallback() (osPretty, kernelRel, cpuModel, virtType string) {
	return "", "", "", ""
}

func readOSBootAndUptimeFallback() (bootID string, uptimeSec uint64) {
	return "", 0
}

func readOSCPURawFallback() (cpuRaw, bool) {
	return cpuRaw{}, false
}

func readOSLoadAvgFallback() (float64, float64, float64) {
	return 0, 0, 0
}

func readOSMemInfoFallback() (memUsed, memTotal, swapUsed, swapTotal uint64) {
	return 0, 0, 0, 0
}

func readOSNetTotalsFallback(_ map[string]bool) (rxSum uint64, txSum uint64, matched string) {
	return 0, 0, ""
}

