package collector

import (
	"bufio"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// SamplePoint matches Worker's AgentSamplePoint JSON schema.
type SamplePoint struct {
	Ts            int64   `json:"ts"`
	BootID        string  `json:"boot_id"`
	UptimeSec     uint64  `json:"uptime_sec"`
	CPUPct         float64 `json:"cpu_pct"`
	CPUStealPct    float64 `json:"cpu_steal_pct,omitempty"`
	Load1          float64 `json:"load_1"`
	Load5          float64 `json:"load_5"`
	Load15         float64 `json:"load_15"`
	MemUsedBytes   uint64  `json:"mem_used_bytes"`
	MemTotalBytes uint64  `json:"mem_total_bytes"`
	SwapUsedBytes uint64  `json:"swap_used_bytes"`
	SwapTotalBytes uint64 `json:"swap_total_bytes"`
	DiskUsedBytes uint64  `json:"disk_used_bytes"`
	DiskTotalBytes uint64 `json:"disk_total_bytes"`
	RxTotalBytes  uint64  `json:"rx_total_bytes"`
	TxTotalBytes  uint64  `json:"tx_total_bytes"`
	RxRateBps     uint64  `json:"rx_rate_bps"`
	TxRateBps     uint64  `json:"tx_rate_bps"`
	NIC           string  `json:"nic"`
}

type HostMeta struct {
	OSInfo     string
	KernelInfo string
	Arch       string
	CPUCores   int
	CPUModel   string
	VirtType   string
}

type cpuRaw struct {
	idle  uint64
	steal uint64
	total uint64
}

type Collector struct {
	diskPath       string
	allowedNics    map[string]bool
	cgroupCPU      bool
	prevCPU        cpuRaw
	hasPrevCPU     bool
	prevCgroupNS   uint64
	prevCgroupTime time.Time
	hasPrevCgroup  bool
	prevRx         uint64
	prevTx         uint64
	prevNetTime    time.Time
}

var ignoredNicPrefixes = []string{
	"lo", "docker", "veth", "br-", "virbr", "tun", "tap",
	"wg", "tailscale", "cali", "flannel", "cni", "zt",
	"sit", "ip6tnl", "dummy", "ifb", "podman", "kube",
	"cilium", "gre", "vxlan", "utun", "warp", "cfwarp",
	"safeline",
}

// Kernel virtual/overlay DEVTYPEs exposed via /sys/class/net/<name>/uevent
// (excludes arbitrary-named WireGuard/VXLAN/MACVLAN/VLAN tunnels without breaking LXC eth0/venet0).
var ignoredSysfsDevTypes = map[string]bool{
	"wireguard": true,
	"bridge":    true,
	"vxlan":     true,
	"geneve":    true,
	"macvlan":   true,
	"ipvlan":    true,
	"vlan":      true,
}

// Filesystem paths overridden in unit tests for deterministic isolation.
var (
	sysNetClassDir    = "/sys/class/net"
	procCpuInfoPath   = "/proc/cpuinfo"
	dmiIdDir          = "/sys/class/dmi/id"
	dockerEnvPath     = "/.dockerenv"
	podmanEnvPath     = "/run/.containerenv"
	proc1EnvironPath  = "/proc/1/environ"
	devLxcDir         = "/dev/lxc"
	procBeancounters  = "/proc/user_beancounters"
	procBcDir         = "/proc/bc"
	sysHypervisorType = "/sys/hypervisor/type"
	cgroupV2StatPath  = "/sys/fs/cgroup/cpu.stat"
	cgroupV2MaxPath   = "/sys/fs/cgroup/cpu.max"
	cgroupV1UsagePath = "/sys/fs/cgroup/cpu/cpuacct.usage"
	cgroupV1QuotaPath = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us"
	cgroupV1PeriodPath = "/sys/fs/cgroup/cpu/cpu.cfs_period_us"
)

func New(diskPath string, explicitIfacesCSV string) *Collector {
	return NewWithOptions(diskPath, explicitIfacesCSV, false)
}

func NewWithOptions(diskPath string, explicitIfacesCSV string, cgroupCPU bool) *Collector {
	if diskPath == "" {
		diskPath = "/"
	}
	allowed := make(map[string]bool)
	for _, part := range strings.Split(explicitIfacesCSV, ",") {
		name := strings.TrimSpace(part)
		if name != "" {
			allowed[name] = true
		}
	}
	return &Collector{
		diskPath:    diskPath,
		allowedNics: allowed,
		cgroupCPU:   cgroupCPU,
	}
}

func ReadHostMeta() HostMeta {
	osPretty := "Linux"
	if f, err := os.Open("/etc/os-release"); err == nil {
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "PRETTY_NAME=") {
				val := strings.TrimPrefix(line, "PRETTY_NAME=")
				osPretty = strings.Trim(val, `"' `)
				break
			}
		}
	}
	kernel := readFirstLine("/proc/sys/kernel/osrelease")
	return HostMeta{
		OSInfo:     osPretty,
		KernelInfo: kernel,
		Arch:       runtime.GOARCH,
		CPUCores:   runtime.NumCPU(),
		CPUModel:   readCPUModel(),
		VirtType:   readVirtType(),
	}
}

func cleanCPUModelName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "(R)", "")
	s = strings.ReplaceAll(s, "(TM)", "")
	s = strings.ReplaceAll(s, "(tm)", "")
	s = strings.ReplaceAll(s, " CPU ", " ")
	fields := strings.Fields(s)
	return strings.Join(fields, " ")
}

func mapArmCPUModel(implementer, part string) string {
	impl := strings.ToLower(strings.TrimSpace(implementer))
	p := strings.ToLower(strings.TrimSpace(part))
	switch impl {
	case "0x41": // ARM Ltd.
		armParts := map[string]string{
			"0xd03": "ARM Cortex-A53",
			"0xd05": "ARM Cortex-A55",
			"0xd07": "ARM Cortex-A57",
			"0xd08": "ARM Cortex-A72",
			"0xd09": "ARM Cortex-A73",
			"0xd0b": "ARM Cortex-A76",
			"0xd0c": "ARM Neoverse-N1",
			"0xd40": "ARM Neoverse-V1",
			"0xd41": "ARM Cortex-A78",
			"0xd44": "ARM Cortex-X1",
			"0xd49": "ARM Neoverse-N2",
			"0xd4f": "ARM Neoverse-V2",
		}
		if name, ok := armParts[p]; ok {
			return name
		}
		if p != "" {
			return "ARM (" + p + ")"
		}
		return "ARM Processor"
	case "0xc0": // Ampere Computing
		ampereParts := map[string]string{
			"0xac3": "Ampere-1",
			"0xac4": "Ampere-1a",
		}
		if name, ok := ampereParts[p]; ok {
			return name
		}
		return "Ampere ARM"
	case "0x48": // HiSilicon
		if p == "0xd01" {
			return "HiSilicon Kunpeng-920"
		}
		return "HiSilicon ARM"
	case "0x61":
		return "Apple Silicon"
	case "0x51":
		return "Qualcomm ARM"
	default:
		if impl != "" && p != "" {
			return "ARM (" + impl + "/" + p + ")"
		}
		return ""
	}
}

func readCPUModel() string {
	f, err := os.Open(procCpuInfoPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	var modelName, hardware, impl, part string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		val := strings.TrimSpace(line[colon+1:])
		if val == "" {
			continue
		}
		switch key {
		case "model name", "Model":
			if modelName == "" {
				modelName = val
			}
		case "Hardware":
			if hardware == "" {
				hardware = val
			}
		case "CPU implementer":
			if impl == "" {
				impl = val
			}
		case "CPU part":
			if part == "" {
				part = val
			}
		}
		if modelName != "" {
			break
		}
	}
	if modelName != "" {
		return cleanCPUModelName(modelName)
	}
	if arm := mapArmCPUModel(impl, part); arm != "" {
		return arm
	}
	return cleanCPUModelName(hardware)
}

func readProcEnvironContainer(path string) string {
	b, err := os.ReadFile(path)
	if err != nil || len(b) == 0 {
		return ""
	}
	for _, entry := range strings.Split(string(b), "\x00") {
		if strings.HasPrefix(entry, "container=") {
			val := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(entry, "container=")))
			switch {
			case val == "lxc" || strings.HasPrefix(val, "lxc-"):
				return "LXC"
			case val == "podman":
				return "Podman"
			case val == "docker":
				return "Docker"
			case val == "openvz":
				return "OpenVZ"
			}
		}
	}
	return ""
}

func readVirtType() string {
	if _, err := os.Stat(dockerEnvPath); err == nil {
		return "Docker"
	}
	if _, err := os.Stat(podmanEnvPath); err == nil {
		return "Podman"
	}
	if envVirt := readProcEnvironContainer(proc1EnvironPath); envVirt != "" {
		return envVirt
	}
	if info, err := os.Stat(devLxcDir); err == nil && info.IsDir() {
		return "LXC"
	}
	if _, err := os.Stat(procBeancounters); err == nil {
		if _, bcErr := os.Stat(procBcDir); os.IsNotExist(bcErr) {
			return "OpenVZ"
		}
	}
	if strings.EqualFold(readFirstLine(sysHypervisorType), "xen") {
		return "Xen"
	}

	product := readFirstLine(filepath.Join(dmiIdDir, "product_name"))
	vendor := readFirstLine(filepath.Join(dmiIdDir, "sys_vendor"))
	bios := readFirstLine(filepath.Join(dmiIdDir, "bios_vendor"))
	combined := strings.ToLower(product + " " + vendor + " " + bios)
	if strings.TrimSpace(combined) == "" {
		return ""
	}

	switch {
	case strings.Contains(combined, "vmware"):
		return "VMware"
	case strings.Contains(combined, "hyper-v") || (strings.Contains(combined, "microsoft") && strings.Contains(combined, "virtual")):
		return "Hyper-V"
	case strings.Contains(combined, "xen"):
		return "Xen"
	case strings.Contains(combined, "virtualbox") || strings.Contains(combined, "innotek"):
		return "VirtualBox"
	case strings.Contains(combined, "parallels"):
		return "Parallels"
	case strings.Contains(combined, "kvm") ||
		strings.Contains(combined, "qemu") ||
		strings.Contains(combined, "bochs") ||
		strings.Contains(combined, "openstack") ||
		strings.Contains(combined, "standard pc (i440fx") ||
		strings.Contains(combined, "standard pc (q35") ||
		strings.Contains(combined, "alibaba cloud") ||
		strings.Contains(combined, "tencent cloud") ||
		strings.Contains(combined, "huawei cloud") ||
		strings.Contains(combined, "google compute") ||
		strings.Contains(combined, "amazon ec2") ||
		strings.Contains(combined, "digitalocean") ||
		strings.Contains(combined, "vultr") ||
		strings.Contains(combined, "hetzner"):
		return "KVM"
	case strings.Contains(combined, "dell") ||
		strings.Contains(combined, "hewlett") ||
		strings.Contains(combined, "hpe") ||
		strings.Contains(combined, "lenovo") ||
		strings.Contains(combined, "supermicro") ||
		strings.Contains(combined, "inspur"):
		return "Bare-Metal"
	default:
		return ""
	}
}

func (c *Collector) Collect() SamplePoint {
	// Prime CPU baseline(s) on first tick with a single short 250ms window
	needSleep := false
	if !c.hasPrevCPU {
		if snap, ok := readCPURaw(); ok {
			c.prevCPU = snap
			c.hasPrevCPU = true
			needSleep = true
		}
	}
	if c.cgroupCPU && !c.hasPrevCgroup {
		if ns, ok := readCgroupCPUUsageNS(); ok {
			c.prevCgroupNS = ns
			c.prevCgroupTime = time.Now()
			c.hasPrevCgroup = true
			needSleep = true
		}
	}
	if needSleep {
		time.Sleep(250 * time.Millisecond)
	}

	now := time.Now()
	cpuPct := 0.0
	cpuStealPct := 0.0
	if snap, ok := readCPURaw(); ok && c.hasPrevCPU {
		dTotal := snap.total - c.prevCPU.total
		dIdle := snap.idle - c.prevCPU.idle
		if dTotal > 0 && dTotal >= dIdle {
			cpuPct = math.Round((float64(dTotal-dIdle)/float64(dTotal))*1000) / 10
		}
		if dTotal > 0 && snap.steal >= c.prevCPU.steal {
			dSteal := snap.steal - c.prevCPU.steal
			if dSteal <= dTotal {
				cpuStealPct = math.Round((float64(dSteal)/float64(dTotal))*1000) / 10
				if cpuStealPct > 100 {
					cpuStealPct = 100
				}
			}
		}
		c.prevCPU = snap
	}

	if c.cgroupCPU {
		if ns, ok := readCgroupCPUUsageNS(); ok {
			if c.hasPrevCgroup {
				effCores := readCgroupEffectiveCores(runtime.NumCPU())
				if cgPct, valid := computeCgroupCPUPct(c.prevCgroupNS, ns, now.Sub(c.prevCgroupTime), effCores); valid {
					cpuPct = cgPct
				}
			}
			c.prevCgroupNS = ns
			c.prevCgroupTime = now
			c.hasPrevCgroup = true
		}
	}

	load1, load5, load15 := readLoadAvg()
	memUsed, memTotal, swapUsed, swapTotal := readMemInfo()
	diskUsed, diskTotal := readDiskUsage(c.diskPath)
	bootID := readFirstLine("/proc/sys/kernel/random/boot_id")
	uptimeSec := readUptimeSec()
	rxTotal, txTotal, nicNames := c.readNetTotals()

	var rxRate, txRate uint64
	if !c.prevNetTime.IsZero() {
		dt := now.Sub(c.prevNetTime).Seconds()
		if dt >= 0.5 {
			if rxTotal >= c.prevRx {
				rxRate = uint64(float64(rxTotal-c.prevRx) / dt)
			}
			if txTotal >= c.prevTx {
				txRate = uint64(float64(txTotal-c.prevTx) / dt)
			}
		}
	}
	c.prevRx = rxTotal
	c.prevTx = txTotal
	c.prevNetTime = now

	return SamplePoint{
		Ts:             now.Unix(),
		BootID:         bootID,
		UptimeSec:      uptimeSec,
		CPUPct:         cpuPct,
		CPUStealPct:    cpuStealPct,
		Load1:          load1,
		Load5:          load5,
		Load15:         load15,
		MemUsedBytes:   memUsed,
		MemTotalBytes:  memTotal,
		SwapUsedBytes:  swapUsed,
		SwapTotalBytes: swapTotal,
		DiskUsedBytes:  diskUsed,
		DiskTotalBytes: diskTotal,
		RxTotalBytes:   rxTotal,
		TxTotalBytes:   txTotal,
		RxRateBps:      rxRate,
		TxRateBps:      txRate,
		NIC:            nicNames,
	}
}

func readFirstLine(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	line := strings.SplitN(string(b), "\n", 2)[0]
	return strings.TrimSpace(line)
}

func readUptimeSec() uint64 {
	raw := readFirstLine("/proc/uptime")
	if raw == "" {
		return 0
	}
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || v < 0 {
		return 0
	}
	return uint64(v)
}

func readLoadAvg() (float64, float64, float64) {
	raw := readFirstLine("/proc/loadavg")
	fields := strings.Fields(raw)
	if len(fields) < 3 {
		return 0, 0, 0
	}
	l1, _ := strconv.ParseFloat(fields[0], 64)
	l5, _ := strconv.ParseFloat(fields[1], 64)
	l15, _ := strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}

func readCPURaw() (cpuRaw, bool) {
	f, err := os.Open("/proc/stat")
	if err != nil {
		return cpuRaw{}, false
	}
	defer f.Close()
	return parseProcStatCPU(f)
}

func parseProcStatCPU(r io.Reader) (cpuRaw, bool) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "cpu ") {
			fields := strings.Fields(line)
			if len(fields) < 5 {
				return cpuRaw{}, false
			}
			var total, idle, steal uint64
			for i := 1; i < len(fields); i++ {
				val, _ := strconv.ParseUint(fields[i], 10, 64)
				total += val
				// idle (index 4) + iowait (index 5)
				if i == 4 || i == 5 {
					idle += val
				}
				// steal (index 8): hypervisor CPU contention time
				if i == 8 {
					steal = val
				}
			}
			return cpuRaw{idle: idle, steal: steal, total: total}, true
		}
	}
	return cpuRaw{}, false
}

func parseCgroupV2CPUStat(r io.Reader) (uint64, bool) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[0] == "usage_usec" {
			usec, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return 0, false
			}
			return usec * 1000, true
		}
	}
	return 0, false
}

func readCgroupCPUUsageNS() (uint64, bool) {
	if f, err := os.Open(cgroupV2StatPath); err == nil {
		defer f.Close()
		if ns, ok := parseCgroupV2CPUStat(f); ok {
			return ns, true
		}
	}
	if raw := readFirstLine(cgroupV1UsagePath); raw != "" {
		if ns, err := strconv.ParseUint(raw, 10, 64); err == nil {
			return ns, true
		}
	}
	return 0, false
}

func parseCgroupV2CPUMax(raw string, hostCores int) (float64, bool) {
	cores := float64(hostCores)
	if cores < 1 {
		cores = 1
	}
	fields := strings.Fields(raw)
	if len(fields) < 2 {
		return cores, false
	}
	if fields[0] == "max" {
		return cores, true
	}
	quota, err1 := strconv.ParseFloat(fields[0], 64)
	period, err2 := strconv.ParseFloat(fields[1], 64)
	if err1 != nil || err2 != nil || quota <= 0 || period <= 0 {
		return cores, true
	}
	limit := quota / period
	if limit > 0 && limit < cores {
		return limit, true
	}
	return cores, true
}

func readCgroupEffectiveCores(hostCores int) float64 {
	cores := float64(hostCores)
	if cores < 1 {
		cores = 1
	}
	if raw := readFirstLine(cgroupV2MaxPath); raw != "" {
		if eff, ok := parseCgroupV2CPUMax(raw, hostCores); ok {
			return eff
		}
	}
	qRaw := readFirstLine(cgroupV1QuotaPath)
	pRaw := readFirstLine(cgroupV1PeriodPath)
	if qRaw != "" && pRaw != "" {
		quota, err1 := strconv.ParseFloat(qRaw, 64)
		period, err2 := strconv.ParseFloat(pRaw, 64)
		if err1 == nil && err2 == nil && quota > 0 && period > 0 {
			limit := quota / period
			if limit > 0 && limit < cores {
				return limit
			}
		}
	}
	return cores
}

func computeCgroupCPUPct(prevNS, currNS uint64, elapsed time.Duration, effectiveCores float64) (float64, bool) {
	if currNS < prevNS || elapsed <= 0 || effectiveCores <= 0 {
		return 0, false
	}
	denom := float64(elapsed.Nanoseconds()) * effectiveCores
	if denom <= 0 {
		return 0, false
	}
	pct := (float64(currNS-prevNS) / denom) * 100.0
	if pct < 0 {
		pct = 0
	} else if pct > 100 {
		pct = 100
	}
	return math.Round(pct*10) / 10, true
}

func readMemInfo() (memUsed, memTotal, swapUsed, swapTotal uint64) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0, 0, 0
	}
	defer f.Close()
	return parseMemInfo(f)
}

func parseMemInfo(r io.Reader) (memUsed, memTotal, swapUsed, swapTotal uint64) {
	var memFree, buffers, cached, sReclaimable, memAvail, swapFree uint64
	hasAvail := false

	sc := bufio.NewScanner(r)
	for sc.Scan() {
		parts := strings.Fields(sc.Text())
		if len(parts) < 2 {
			continue
		}
		key := strings.TrimSuffix(parts[0], ":")
		valKB, err := strconv.ParseUint(parts[1], 10, 64)
		if err != nil {
			continue
		}
		valBytes := valKB * 1024
		switch key {
		case "MemTotal":
			memTotal = valBytes
		case "MemAvailable":
			memAvail = valBytes
			hasAvail = true
		case "MemFree":
			memFree = valBytes
		case "Buffers":
			buffers = valBytes
		case "Cached":
			cached = valBytes
		case "SReclaimable":
			sReclaimable = valBytes
		case "SwapTotal":
			swapTotal = valBytes
		case "SwapFree":
			swapFree = valBytes
		}
	}

	if hasAvail && memTotal >= memAvail {
		memUsed = memTotal - memAvail
	} else {
		reclaim := memFree + buffers + cached + sReclaimable
		if memTotal >= reclaim {
			memUsed = memTotal - reclaim
		}
	}
	if swapTotal >= swapFree {
		swapUsed = swapTotal - swapFree
	}
	return
}

func computeDiskUsageFromStatfs(blocks, bfree, bavail uint64, frsize, bsize int64) (usedBytes uint64, totalBytes uint64) {
	unit := frsize
	if unit <= 0 {
		unit = bsize
	}
	if unit <= 0 {
		return 0, 0
	}
	u := uint64(unit)
	var used uint64
	if blocks >= bfree {
		used = (blocks - bfree) * u
	}
	avail := bavail * u
	// Align usage ratio with GNU `df` (non-root usable pool = used + avail)
	// so ext4 root-reserved 5% blocks do not mask ENOSPC at 95%.
	usableTotal := used + avail
	if usableTotal > 0 {
		return used, usableTotal
	}
	return used, blocks * u
}

func hasIgnoredUeventDevType(ueventPath string) bool {
	f, err := os.Open(ueventPath)
	if err != nil {
		return false
	}
	defer f.Close()

	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "DEVTYPE=") {
			devType := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(line, "DEVTYPE=")))
			if ignoredSysfsDevTypes[devType] {
				return true
			}
		}
	}
	return false
}

func isVirtualSysfsNIC(name string) bool {
	if sysNetClassDir == "" || name == "" || strings.Contains(name, "/") || strings.Contains(name, "..") {
		return false
	}
	base := filepath.Join(sysNetClassDir, name)
	// Exclude all Linux/Docker/Podman/WAF bridges regardless of custom name (e.g. safeline-ce, 1panel-network)
	if info, err := os.Stat(filepath.Join(base, "bridge")); err == nil && info.IsDir() {
		return true
	}
	// Exclude all TUN/TAP interfaces regardless of custom name (e.g. Meta, singbox_tun, CloudflareWARP)
	if _, err := os.Stat(filepath.Join(base, "tun_flags")); err == nil {
		return true
	}
	// Exclude kernel L2/L3 virtual/overlay devices with custom names (WireGuard, VXLAN, Geneve, MACVLAN, VLAN)
	if hasIgnoredUeventDevType(filepath.Join(base, "uevent")) {
		return true
	}
	// Exclude ARPHRD_LOOPBACK (772)
	if readFirstLine(filepath.Join(base, "type")) == "772" {
		return true
	}
	return false
}

func shouldIncludeNIC(name string, allowed map[string]bool) bool {
	if len(allowed) > 0 {
		return allowed[name]
	}
	for _, pfx := range ignoredNicPrefixes {
		if name == pfx || strings.HasPrefix(name, pfx) {
			return false
		}
	}
	if isVirtualSysfsNIC(name) {
		return false
	}
	return true
}

func (c *Collector) readNetTotals() (rxSum uint64, txSum uint64, matched string) {
	f, err := os.Open("/proc/net/dev")
	if err != nil {
		return 0, 0, ""
	}
	defer f.Close()
	return parseNetDev(f, c.allowedNics)
}

func parseNetDev(r io.Reader, allowed map[string]bool) (rxSum uint64, txSum uint64, matched string) {
	var names []string
	sc := bufio.NewScanner(r)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		if lineNo <= 2 {
			continue // header rows
		}
		line := strings.TrimSpace(sc.Text())
		colonIdx := strings.IndexByte(line, ':')
		if colonIdx <= 0 {
			continue
		}
		iface := strings.TrimSpace(line[:colonIdx])
		if !shouldIncludeNIC(iface, allowed) {
			continue
		}
		fields := strings.Fields(line[colonIdx+1:])
		if len(fields) < 9 {
			continue
		}
		rx, _ := strconv.ParseUint(fields[0], 10, 64)
		tx, _ := strconv.ParseUint(fields[8], 10, 64)
		rxSum += rx
		txSum += tx
		names = append(names, iface)
	}
	return rxSum, txSum, strings.Join(names, ",")
}
