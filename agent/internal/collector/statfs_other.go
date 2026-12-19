//go:build !linux

package collector

func readDiskUsage(_ string) (usedBytes uint64, totalBytes uint64) {
	return 0, 0
}
