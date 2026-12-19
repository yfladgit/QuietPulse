//go:build linux

package collector

import "syscall"

func readDiskUsage(mountPath string) (usedBytes uint64, totalBytes uint64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(mountPath, &st); err != nil {
		return 0, 0
	}
	return computeDiskUsageFromStatfs(
		uint64(st.Blocks),
		uint64(st.Bfree),
		uint64(st.Bavail),
		int64(st.Frsize),
		int64(st.Bsize),
	)
}
