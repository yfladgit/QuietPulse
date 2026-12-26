//go:build !linux && !freebsd

package collector

func readSingleMountStat(_ string) (mountStatInfo, bool) {
	return mountStatInfo{}, false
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


