//go:build linux

package collector

import (
	"os"
	"syscall"
)

func readSingleMountStat(mountPath string) (usedBytes uint64, totalBytes uint64, devID uint64, hasDev bool, ok bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(mountPath, &st); err != nil {
		return 0, 0, 0, false, false
	}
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
		return 0, 0, 0, false, false
	}
	return used, total, devID, hasDev, true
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

