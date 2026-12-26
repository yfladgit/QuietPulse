package collector

import (
	"bufio"
	"encoding/binary"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// DiskMountStat reports per-mount capacity for multi-mount QP_DISK_PATH setups.
type DiskMountStat struct {
	Path       string  `json:"path"`
	UsedBytes  uint64  `json:"used_bytes"`
	TotalBytes uint64  `json:"total_bytes"`
	InodePct   float64 `json:"inode_pct,omitempty"`
	ReadOnly   bool    `json:"read_only,omitempty"`
}

// SamplePoint matches Worker's AgentSamplePoint JSON schema.
type SamplePoint struct {
	Ts               int64           `json:"ts"`
	BootID           string          `json:"boot_id"`
	UptimeSec        uint64          `json:"uptime_sec"`
	CPUPct           float64         `json:"cpu_pct"`
	CPUStealPct      float64         `json:"cpu_steal_pct,omitempty"`
	CPUIowaitPct     float64         `json:"cpu_iowait_pct,omitempty"`
	Load1            float64         `json:"load_1"`
	Load5            float64         `json:"load_5"`
	Load15           float64         `json:"load_15"`
	MemUsedBytes     uint64          `json:"mem_used_bytes"`
	MemTotalBytes    uint64          `json:"mem_total_bytes"`
	SwapUsedBytes    uint64          `json:"swap_used_bytes"`
	SwapTotalBytes   uint64          `json:"swap_total_bytes"`
	DiskUsedBytes    uint64          `json:"disk_used_bytes"`
	DiskTotalBytes   uint64          `json:"disk_total_bytes"`
	DiskInodePct     float64         `json:"disk_inode_pct,omitempty"`
	DiskROMounts     []string        `json:"disk_ro_mounts,omitempty"`
	DiskMounts       []DiskMountStat `json:"disk_mounts,omitempty"`
	TempC            *float64        `json:"temp_c,omitempty"`
	RxTotalBytes     uint64          `json:"rx_total_bytes"`
	NICCountersValid bool            `json:"nic_counters_valid"`
	TxTotalBytes     uint64          `json:"tx_total_bytes"`
	RxRateBps        uint64          `json:"rx_rate_bps"`
	TxRateBps        uint64          `json:"tx_rate_bps"`
	NIC              string          `json:"nic"`
	OOMKills         *uint64         `json:"oom_kills,omitempty"`
	TCPInuse         *uint64         `json:"tcp_inuse,omitempty"`
	TCPTw            *uint64         `json:"tcp_tw,omitempty"`
	TCPOrphan        *uint64         `json:"tcp_orphan,omitempty"`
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
	idle   uint64
	iowait uint64
	steal  uint64
	total  uint64
}

type mountStatInfo struct {
	usedBytes  uint64
	totalBytes uint64
	devID      uint64
	hasDev     bool
	files      uint64
	ffree      uint64
	readOnly   bool
}

type Collector struct {
	diskPath       string
	allowedNics    map[string]bool
	cgroupCPU      bool
	cgroupScope    string
	prevCPU        cpuRaw
	hasPrevCPU     bool
	prevCgroupNS   uint64
	prevCgroupTime time.Time
	hasPrevCgroup  bool
	prevRx         uint64
	prevTx         uint64
	prevNetTime    time.Time
	prevNIC        string
}

var ignoredNicPrefixes = []string{
	"lo", "docker", "veth", "br-", "virbr", "tun", "tap",
	"wg", "tailscale", "cali", "flannel", "cni", "zt",
	"sit", "ip6tnl", "dummy", "ifb", "podman", "kube",
	"cilium", "gre", "vxlan", "utun", "warp", "cfwarp",
	"safeline", "mihomo", "clash",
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

const (
	defaultCgroupV2Stat   = "/sys/fs/cgroup/cpu.stat"
	defaultCgroupV2Max    = "/sys/fs/cgroup/cpu.max"
	defaultCgroupV1Usage  = "/sys/fs/cgroup/cpu/cpuacct.usage"
	defaultCgroupV1Quota  = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us"
	defaultCgroupV1Period = "/sys/fs/cgroup/cpu/cpu.cfs_period_us"
	defaultCgroupV2MemMax = "/sys/fs/cgroup/memory.max"
	defaultCgroupV1MemLim = "/sys/fs/cgroup/memory/memory.limit_in_bytes"
	defaultCgroupV2MemEv  = "/sys/fs/cgroup/memory.events"
)

// Filesystem paths overridden in unit tests for deterministic isolation.
var (
	sysNetClassDir      = "/sys/class/net"
	procCpuInfoPath     = "/proc/cpuinfo"
	dmiIdDir            = "/sys/class/dmi/id"
	dockerEnvPath       = "/.dockerenv"
	podmanEnvPath       = "/run/.containerenv"
	proc1EnvironPath    = "/proc/1/environ"
	devLxcDir           = "/dev/lxc"
	procBeancounters    = "/proc/user_beancounters"
	procBcDir           = "/proc/bc"
	sysHypervisorType   = "/sys/hypervisor/type"
	cgroupV2StatPath    = defaultCgroupV2Stat
	cgroupV2MaxPath     = defaultCgroupV2Max
	cgroupV1UsagePath   = defaultCgroupV1Usage
	cgroupV1QuotaPath   = defaultCgroupV1Quota
	cgroupV1PeriodPath  = defaultCgroupV1Period
	cgroupV2MemMaxPath  = defaultCgroupV2MemMax
	cgroupV2MemCurPath  = "/sys/fs/cgroup/memory.current"
	cgroupV2MemStatPath = "/sys/fs/cgroup/memory.stat"
	cgroupV2MemEvPath   = defaultCgroupV2MemEv
	cgroupV1MemLimPath  = defaultCgroupV1MemLim
	cgroupV1MemUsePath  = "/sys/fs/cgroup/memory/memory.usage_in_bytes"
	cgroupV1MemStatPath = "/sys/fs/cgroup/memory/memory.stat"
	proc1CgroupPath     = "/proc/1/cgroup"
	procSelfCgroupPath  = "/proc/self/cgroup"
	cgroupRootDir       = "/sys/fs/cgroup"
	procMountsPath      = "/proc/mounts"
	procVmstatPath      = "/proc/vmstat"
	procSockstatPath    = "/proc/net/sockstat"
	procSockstat6Path   = "/proc/net/sockstat6"
	sysThermalDir       = "/sys/class/thermal"
)

func normalizeCgroupScope(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "self", "user":
		return "self"
	default:
		return "container"
	}
}

func New(diskPath string, explicitIfacesCSV string) *Collector {
	return NewWithConfig(diskPath, explicitIfacesCSV, false, "container")
}

func NewWithOptions(diskPath string, explicitIfacesCSV string, cgroupCPU bool) *Collector {
	return NewWithConfig(diskPath, explicitIfacesCSV, cgroupCPU, "container")
}

func NewWithConfig(diskPath string, explicitIfacesCSV string, cgroupCPU bool, cgroupScope string) *Collector {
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
		cgroupScope: normalizeCgroupScope(cgroupScope),
	}
}

// EffectiveCPUCores returns the integer CPU core count to report to QuietPulse.
// When --cgroup-cpu is enabled and a container CPU quota restricts cores below hostCores,
// it reports max(1, round(effectiveCores)) while Collect() still uses exact float64 cores for cpu_pct.
func (c *Collector) EffectiveCPUCores(hostCores int) int {
	if hostCores < 1 {
		hostCores = 1
	}
	if !c.cgroupCPU {
		return hostCores
	}
	eff := readCgroupEffectiveCoresWithScope(hostCores, c.cgroupScope)
	if eff > 0 && eff < float64(hostCores) {
		rounded := int(math.Round(eff))
		if rounded < 1 {
			rounded = 1
		}
		return rounded
	}
	return hostCores
}

func ReadHostMeta() HostMeta {
	osPretty := ""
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
	if osPretty == "" {
		// OpenWrt fallback (/etc/openwrt_release)
		if f, err := os.Open("/etc/openwrt_release"); err == nil {
			defer f.Close()
			sc := bufio.NewScanner(f)
			for sc.Scan() {
				line := sc.Text()
				if strings.HasPrefix(line, "DISTRIB_DESCRIPTION=") {
					val := strings.TrimPrefix(line, "DISTRIB_DESCRIPTION=")
					osPretty = strings.Trim(val, `"' `)
					break
				}
			}
		}
	}
	kernel := readFirstLine("/proc/sys/kernel/osrelease")
	cpuModel := readCPUModel()
	virtType := readVirtType()

	if fbOS, fbKernel, fbCPU, fbVirt := readOSHostMetaFallback(); fbOS != "" || fbKernel != "" {
		if osPretty == "" {
			osPretty = fbOS
		}
		if kernel == "" {
			kernel = fbKernel
		}
		if cpuModel == "" {
			cpuModel = fbCPU
		}
		if virtType == "" {
			virtType = fbVirt
		}
	}
	if osPretty == "" {
		osPretty = "Linux"
	}

	return HostMeta{
		OSInfo:     osPretty,
		KernelInfo: kernel,
		Arch:       runtime.GOARCH,
		CPUCores:   runtime.NumCPU(),
		CPUModel:   cpuModel,
		VirtType:   virtType,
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
		if ns, ok := readCgroupCPUUsageNSWithScope(c.cgroupScope); ok {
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
	cpuIowaitPct := 0.0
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
		if dTotal > 0 && snap.iowait >= c.prevCPU.iowait {
			dIowait := snap.iowait - c.prevCPU.iowait
			if dIowait <= dTotal {
				cpuIowaitPct = math.Round((float64(dIowait)/float64(dTotal))*1000) / 10
				if cpuIowaitPct > 100 {
					cpuIowaitPct = 100
				}
			}
		}
		c.prevCPU = snap
	}

	if c.cgroupCPU {
		if ns, ok := readCgroupCPUUsageNSWithScope(c.cgroupScope); ok {
			if c.hasPrevCgroup {
				effCores := readCgroupEffectiveCoresWithScope(runtime.NumCPU(), c.cgroupScope)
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
	if c.cgroupCPU {
		if cgUsed, cgLimit, ok := readCgroupMemoryWithScope(memTotal, c.cgroupScope); ok {
			memUsed = cgUsed
			memTotal = cgLimit
		}
	}
	diskUsed, diskTotal, diskInodePct, diskROMounts, diskMounts := readDiskUsageMulti(c.diskPath)
	tempC := readTemperatureC()
	bootID := readFirstLine("/proc/sys/kernel/random/boot_id")
	uptimeSec := readUptimeSec()
	if bootID == "" && uptimeSec == 0 {
		bootID, uptimeSec = readOSBootAndUptimeFallback()
	}
	rxTotal, txTotal, nicNames, nicValid := c.readNetTotals()
	oomKills := readOOMKillsWithScope(c.cgroupCPU, c.cgroupScope)
	tcpInuse, tcpTw, tcpOrphan := readTCPSockstat()

	var rxRate, txRate uint64
	if nicValid && nicNames == c.prevNIC && !c.prevNetTime.IsZero() {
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
	if nicValid {
		c.prevRx = rxTotal
		c.prevTx = txTotal
		c.prevNetTime = now
		c.prevNIC = nicNames
	}

	return SamplePoint{
		Ts:               now.Unix(),
		BootID:           bootID,
		UptimeSec:        uptimeSec,
		CPUPct:           cpuPct,
		CPUStealPct:      cpuStealPct,
		CPUIowaitPct:     cpuIowaitPct,
		Load1:            load1,
		Load5:            load5,
		Load15:           load15,
		MemUsedBytes:     memUsed,
		MemTotalBytes:    memTotal,
		SwapUsedBytes:    swapUsed,
		SwapTotalBytes:   swapTotal,
		DiskUsedBytes:    diskUsed,
		DiskTotalBytes:   diskTotal,
		DiskInodePct:     diskInodePct,
		DiskROMounts:     diskROMounts,
		DiskMounts:       diskMounts,
		TempC:            tempC,
		RxTotalBytes:     rxTotal,
		NICCountersValid: nicValid,
		TxTotalBytes:     txTotal,
		RxRateBps:        rxRate,
		TxRateBps:        txRate,
		NIC:              nicNames,
		OOMKills:         oomKills,
		TCPInuse:         tcpInuse,
		TCPTw:            tcpTw,
		TCPOrphan:        tcpOrphan,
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
		return readOSLoadAvgFallback()
	}
	l1, _ := strconv.ParseFloat(fields[0], 64)
	l5, _ := strconv.ParseFloat(fields[1], 64)
	l15, _ := strconv.ParseFloat(fields[2], 64)
	return l1, l5, l15
}

func readCPURaw() (cpuRaw, bool) {
	f, err := os.Open("/proc/stat")
	if err != nil {
		return readOSCPURawFallback()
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
			var total, idle, iowait, steal uint64
			for i := 1; i < len(fields); i++ {
				val, _ := strconv.ParseUint(fields[i], 10, 64)
				total += val
				// idle (index 4) + iowait (index 5)
				if i == 4 || i == 5 {
					idle += val
				}
				if i == 5 {
					iowait = val
				}
				// steal (index 8): hypervisor CPU contention time
				if i == 8 {
					steal = val
				}
			}
			return cpuRaw{idle: idle, iowait: iowait, steal: steal, total: total}, true
		}
	}
	return cpuRaw{}, false
}

type procCgroupPaths struct {
	unified string
	cpu     string
	cpuacct string
	memory  string
	hasAny  bool
}

func isQPAgentServiceSeg(seg string) bool {
	return seg == "qp-agent.service" || (strings.HasPrefix(seg, "qp-agent") && strings.HasSuffix(seg, ".service"))
}

func isSystemdIntraContainerTail(seg string) bool {
	if seg == "init.scope" || seg == "system.slice" || seg == "user.slice" || seg == "app.slice" {
		return true
	}
	if strings.HasPrefix(seg, "user-") && strings.HasSuffix(seg, ".slice") {
		return true
	}
	if strings.HasPrefix(seg, "user@") && strings.HasSuffix(seg, ".service") {
		return true
	}
	if strings.HasPrefix(seg, "session-") && strings.HasSuffix(seg, ".scope") {
		return true
	}
	return false
}

func sanitizeCgroupRelPath(raw string, scope string, fromPID1 bool) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "/" {
		return ""
	}
	parts := strings.Split(s, "/")
	segs := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" || p == "." || p == ".." {
			continue
		}
		segs = append(segs, p)
	}
	// Never include qp-agent.service's own systemd sandbox (MemoryMax=32M / CPUQuota=5%)
	for len(segs) > 0 && isQPAgentServiceSeg(segs[len(segs)-1]) {
		segs = segs[:len(segs)-1]
	}
	if normalizeCgroupScope(scope) == "container" {
		if fromPID1 {
			for len(segs) > 0 && segs[len(segs)-1] == "init.scope" {
				segs = segs[:len(segs)-1]
			}
		} else {
			for len(segs) > 0 && isSystemdIntraContainerTail(segs[len(segs)-1]) {
				segs = segs[:len(segs)-1]
			}
		}
	}
	return strings.Join(segs, "/")
}

func parseProcCgroup(r io.Reader) procCgroupPaths {
	var out procCgroupPaths
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		// Format: <hierarchy-ID>:<controller-list>:<cgroup-path>
		c1 := strings.IndexByte(line, ':')
		if c1 <= 0 {
			continue
		}
		rest := line[c1+1:]
		c2 := strings.IndexByte(rest, ':')
		if c2 < 0 {
			continue
		}
		hier := line[:c1]
		ctrls := rest[:c2]
		path := rest[c2+1:]
		out.hasAny = true
		if hier == "0" && ctrls == "" {
			out.unified = path
			continue
		}
		for _, ctrl := range strings.Split(ctrls, ",") {
			switch strings.TrimSpace(ctrl) {
			case "cpu":
				out.cpu = path
			case "cpuacct":
				out.cpuacct = path
			case "memory":
				out.memory = path
			}
		}
	}
	return out
}

func resolveProcCgroupPaths(scope string) procCgroupPaths {
	norm := normalizeCgroupScope(scope)
	readFile := func(path string, fromPID1 bool) (procCgroupPaths, bool) {
		f, err := os.Open(path)
		if err != nil {
			return procCgroupPaths{}, false
		}
		defer f.Close()
		parsed := parseProcCgroup(f)
		if !parsed.hasAny {
			return procCgroupPaths{}, false
		}
		parsed.unified = sanitizeCgroupRelPath(parsed.unified, norm, fromPID1)
		parsed.cpu = sanitizeCgroupRelPath(parsed.cpu, norm, fromPID1)
		parsed.cpuacct = sanitizeCgroupRelPath(parsed.cpuacct, norm, fromPID1)
		parsed.memory = sanitizeCgroupRelPath(parsed.memory, norm, fromPID1)
		return parsed, true
	}
	if norm == "container" {
		if p, ok := readFile(proc1CgroupPath, true); ok {
			return p
		}
	}
	if p, ok := readFile(procSelfCgroupPath, false); ok {
		return p
	}
	return procCgroupPaths{}
}

// walkCgroupAncestors returns cgroup directories ordered from leaf target up to rootDir.
func walkCgroupAncestors(rootDir, relPath string) []string {
	cleanRoot := filepath.Clean(rootDir)
	if relPath == "" {
		return []string{cleanRoot}
	}
	parts := strings.Split(relPath, "/")
	segs := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			continue
		}
		segs = append(segs, p)
	}
	dirs := make([]string, 0, len(segs)+1)
	for i := len(segs); i >= 1; i-- {
		elems := append([]string{cleanRoot}, segs[:i]...)
		dirs = append(dirs, filepath.Join(elems...))
	}
	dirs = append(dirs, cleanRoot)
	return dirs
}

func resolveCgroupV1ControllerRoot(candidates ...string) string {
	for _, name := range candidates {
		dir := filepath.Join(cgroupRootDir, name)
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
	}
	return ""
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
	return readCgroupCPUUsageNSWithScope("container")
}

func readCgroupCPUUsageNSWithScope(scope string) (uint64, bool) {
	paths := resolveProcCgroupPaths(scope)
	for _, dir := range walkCgroupAncestors(cgroupRootDir, paths.unified) {
		if f, err := os.Open(filepath.Join(dir, "cpu.stat")); err == nil {
			ns, ok := parseCgroupV2CPUStat(f)
			_ = f.Close()
			if ok {
				return ns, true
			}
		}
	}
	if cgroupV2StatPath != defaultCgroupV2Stat {
		if f, err := os.Open(cgroupV2StatPath); err == nil {
			ns, ok := parseCgroupV2CPUStat(f)
			_ = f.Close()
			if ok {
				return ns, true
			}
		}
	}
	v1Rel := paths.cpuacct
	if v1Rel == "" {
		v1Rel = paths.cpu
	}
	if v1Root := resolveCgroupV1ControllerRoot("cpuacct", "cpu,cpuacct", "cpu"); v1Root != "" {
		for _, dir := range walkCgroupAncestors(v1Root, v1Rel) {
			if raw := readFirstLine(filepath.Join(dir, "cpuacct.usage")); raw != "" {
				if ns, err := strconv.ParseUint(raw, 10, 64); err == nil {
					return ns, true
				}
			}
		}
	}
	if cgroupV1UsagePath != defaultCgroupV1Usage {
		if raw := readFirstLine(cgroupV1UsagePath); raw != "" {
			if ns, err := strconv.ParseUint(raw, 10, 64); err == nil {
				return ns, true
			}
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
	return readCgroupEffectiveCoresWithScope(hostCores, "container")
}

func readCgroupEffectiveCoresWithScope(hostCores int, scope string) float64 {
	cores := float64(hostCores)
	if cores < 1 {
		cores = 1
	}
	paths := resolveProcCgroupPaths(scope)
	minCores := cores
	foundV2 := false
	for _, dir := range walkCgroupAncestors(cgroupRootDir, paths.unified) {
		if raw := readFirstLine(filepath.Join(dir, "cpu.max")); raw != "" {
			if eff, ok := parseCgroupV2CPUMax(raw, hostCores); ok {
				foundV2 = true
				if eff > 0 && eff < minCores {
					minCores = eff
				}
			}
		}
	}
	if !foundV2 && cgroupV2MaxPath != defaultCgroupV2Max {
		if raw := readFirstLine(cgroupV2MaxPath); raw != "" {
			if eff, ok := parseCgroupV2CPUMax(raw, hostCores); ok {
				foundV2 = true
				if eff > 0 && eff < minCores {
					minCores = eff
				}
			}
		}
	}
	if foundV2 {
		return minCores
	}

	v1Found := false
	if v1Root := resolveCgroupV1ControllerRoot("cpu", "cpu,cpuacct"); v1Root != "" {
		for _, dir := range walkCgroupAncestors(v1Root, paths.cpu) {
			qRaw := readFirstLine(filepath.Join(dir, "cpu.cfs_quota_us"))
			pRaw := readFirstLine(filepath.Join(dir, "cpu.cfs_period_us"))
			if qRaw != "" && pRaw != "" {
				quota, err1 := strconv.ParseFloat(qRaw, 64)
				period, err2 := strconv.ParseFloat(pRaw, 64)
				if err1 == nil && err2 == nil && period > 0 {
					v1Found = true
					if quota > 0 {
						limit := quota / period
						if limit > 0 && limit < minCores {
							minCores = limit
						}
					}
				}
			}
		}
	}
	if !v1Found && (cgroupV1QuotaPath != defaultCgroupV1Quota || cgroupV1PeriodPath != defaultCgroupV1Period) {
		qRaw := readFirstLine(cgroupV1QuotaPath)
		pRaw := readFirstLine(cgroupV1PeriodPath)
		if qRaw != "" && pRaw != "" {
			quota, err1 := strconv.ParseFloat(qRaw, 64)
			period, err2 := strconv.ParseFloat(pRaw, 64)
			if err1 == nil && err2 == nil && quota > 0 && period > 0 {
				limit := quota / period
				if limit > 0 && limit < minCores {
					minCores = limit
				}
			}
		}
	}
	return minCores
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
		return readOSMemInfoFallback()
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

const minValidCgroupMemLimitBytes = 64 * 1024 * 1024

func parseCgroupMemoryUsage(maxRaw, currentRaw string, statReader io.Reader, hostMemTotal uint64) (usedBytes uint64, limitBytes uint64, ok bool) {
	limStr := strings.TrimSpace(maxRaw)
	curStr := strings.TrimSpace(currentRaw)
	if limStr == "" || limStr == "max" || curStr == "" {
		return 0, 0, false
	}
	limit, err1 := strconv.ParseUint(limStr, 10, 64)
	cur, err2 := strconv.ParseUint(curStr, 10, 64)
	if err1 != nil || err2 != nil || limit < minValidCgroupMemLimitBytes || limit >= (1<<60) {
		return 0, 0, false
	}
	// Never override /proc/meminfo when cgroup limit is >= physical host RAM (unconstrained root cgroup)
	if hostMemTotal > 0 && limit >= hostMemTotal {
		return 0, 0, false
	}
	var inactiveFile uint64
	if statReader != nil {
		sc := bufio.NewScanner(statReader)
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) >= 2 && (fields[0] == "inactive_file" || fields[0] == "total_inactive_file") {
				if v, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
					inactiveFile = v
					if fields[0] == "total_inactive_file" {
						break
					}
				}
			}
		}
	}
	used := cur
	if used > inactiveFile {
		used -= inactiveFile
	} else {
		used = 0
	}
	if used > limit {
		used = limit
	}
	return used, limit, true
}

func parseFiniteCgroupMemLimit(raw string, hostMemTotal uint64) (uint64, bool) {
	limStr := strings.TrimSpace(raw)
	if limStr == "" || limStr == "max" {
		return 0, false
	}
	limit, err := strconv.ParseUint(limStr, 10, 64)
	if err != nil || limit < minValidCgroupMemLimitBytes || limit >= (1<<60) {
		return 0, false
	}
	if hostMemTotal > 0 && limit >= hostMemTotal {
		return 0, false
	}
	return limit, true
}

func readCgroupMemory(hostMemTotal uint64) (usedBytes uint64, limitBytes uint64, ok bool) {
	return readCgroupMemoryWithScope(hostMemTotal, "container")
}

func readCgroupMemoryWithScope(hostMemTotal uint64, scope string) (usedBytes uint64, limitBytes uint64, ok bool) {
	paths := resolveProcCgroupPaths(scope)

	// cgroup v2: take minimum finite memory.max across ancestors; memory.current/memory.stat from target layer (falling back to nearest ancestor).
	var minV2Limit uint64
	var v2CurDir, v2CurRaw string
	for _, dir := range walkCgroupAncestors(cgroupRootDir, paths.unified) {
		if maxRaw := readFirstLine(filepath.Join(dir, "memory.max")); maxRaw != "" {
			if lim, valid := parseFiniteCgroupMemLimit(maxRaw, hostMemTotal); valid {
				if minV2Limit == 0 || lim < minV2Limit {
					minV2Limit = lim
				}
			}
		}
		if v2CurRaw == "" {
			if cur := readFirstLine(filepath.Join(dir, "memory.current")); cur != "" {
				v2CurRaw = cur
				v2CurDir = dir
			}
		}
	}
	if minV2Limit > 0 && v2CurRaw != "" {
		var r io.Reader
		if f, err := os.Open(filepath.Join(v2CurDir, "memory.stat")); err == nil {
			defer f.Close()
			r = f
		}
		if used, lim, valid := parseCgroupMemoryUsage(strconv.FormatUint(minV2Limit, 10), v2CurRaw, r, hostMemTotal); valid {
			return used, lim, true
		}
	}

	if cgroupV2MemMaxPath != defaultCgroupV2MemMax {
		if maxRaw := readFirstLine(cgroupV2MemMaxPath); maxRaw != "" && maxRaw != "max" {
			curRaw := readFirstLine(cgroupV2MemCurPath)
			var r io.Reader
			if f, err := os.Open(cgroupV2MemStatPath); err == nil {
				defer f.Close()
				r = f
			}
			if used, lim, valid := parseCgroupMemoryUsage(maxRaw, curRaw, r, hostMemTotal); valid {
				return used, lim, true
			}
		}
	}

	// cgroup v1: walk memory controller ancestors
	if v1Root := resolveCgroupV1ControllerRoot("memory"); v1Root != "" {
		var minV1Limit uint64
		var v1CurDir, v1CurRaw string
		for _, dir := range walkCgroupAncestors(v1Root, paths.memory) {
			if limRaw := readFirstLine(filepath.Join(dir, "memory.limit_in_bytes")); limRaw != "" {
				if lim, valid := parseFiniteCgroupMemLimit(limRaw, hostMemTotal); valid {
					if minV1Limit == 0 || lim < minV1Limit {
						minV1Limit = lim
					}
				}
			}
			if v1CurRaw == "" {
				if cur := readFirstLine(filepath.Join(dir, "memory.usage_in_bytes")); cur != "" {
					v1CurRaw = cur
					v1CurDir = dir
				}
			}
		}
		if minV1Limit > 0 && v1CurRaw != "" {
			var r io.Reader
			if f, err := os.Open(filepath.Join(v1CurDir, "memory.stat")); err == nil {
				defer f.Close()
				r = f
			}
			if used, lim, valid := parseCgroupMemoryUsage(strconv.FormatUint(minV1Limit, 10), v1CurRaw, r, hostMemTotal); valid {
				return used, lim, true
			}
		}
	}

	if cgroupV1MemLimPath != defaultCgroupV1MemLim {
		if limRaw := readFirstLine(cgroupV1MemLimPath); limRaw != "" {
			useRaw := readFirstLine(cgroupV1MemUsePath)
			var r io.Reader
			if f, err := os.Open(cgroupV1MemStatPath); err == nil {
				defer f.Close()
				r = f
			}
			if used, lim, valid := parseCgroupMemoryUsage(limRaw, useRaw, r, hostMemTotal); valid {
				return used, lim, true
			}
		}
	}
	return 0, 0, false
}

type rawMountEntry struct {
	path     string
	used     uint64
	total    uint64
	devID    uint64
	hasDev   bool
	inodePct float64
	readOnly bool
	fsType   string
	source   string
}

func computeInodePct(files uint64, ffree uint64) float64 {
	if files == 0 || ffree > files {
		return 0
	}
	pct := math.Round((float64(files-ffree)/float64(files))*1000) / 10
	if pct < 0 {
		return 0
	}
	if pct > 100 {
		return 100
	}
	return pct
}

type procMountInfo struct {
	source     string
	mountPoint string
	fsType     string
}

func unescapeProcMountPath(raw string) string {
	if !strings.ContainsRune(raw, '\\') {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+3 < len(raw) &&
			raw[i+1] >= '0' && raw[i+1] <= '3' &&
			raw[i+2] >= '0' && raw[i+2] <= '7' &&
			raw[i+3] >= '0' && raw[i+3] <= '7' {
			v := (raw[i+1]-'0')*64 + (raw[i+2]-'0')*8 + (raw[i+3] - '0')
			b.WriteByte(v)
			i += 3
			continue
		}
		b.WriteByte(raw[i])
	}
	return b.String()
}

func parseProcMounts(r io.Reader) []procMountInfo {
	var out []procMountInfo
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 3 {
			continue
		}
		out = append(out, procMountInfo{
			source:     unescapeProcMountPath(fields[0]),
			mountPoint: cleanMountPath(unescapeProcMountPath(fields[1])),
			fsType:     strings.ToLower(strings.TrimSpace(fields[2])),
		})
	}
	return out
}

func readProcMounts() []procMountInfo {
	f, err := os.Open(procMountsPath)
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseProcMounts(f)
}

func matchProcMount(targetPath string, mounts []procMountInfo) (procMountInfo, bool) {
	cleanTarget := cleanMountPath(targetPath)
	if cleanTarget == "" || len(mounts) == 0 {
		return procMountInfo{}, false
	}
	bestLen := -1
	var best procMountInfo
	found := false
	for _, m := range mounts {
		mp := m.mountPoint
		if mp == "" {
			continue
		}
		matched := cleanTarget == mp || mp == "/" || strings.HasPrefix(cleanTarget, mp+"/")
		if !matched {
			continue
		}
		// Use >= so stacked mounts on the same mountpoint prefer the topmost (later) entry.
		if len(mp) >= bestLen {
			bestLen = len(mp)
			best = m
			found = true
		}
	}
	return best, found
}

func isVirtualAggregateFS(fsType string) bool {
	switch strings.ToLower(strings.TrimSpace(fsType)) {
	case "trimafs", "mergerfs", "fuse.mergerfs":
		return true
	default:
		return false
	}
}

func zfsPoolName(source string) string {
	s := strings.TrimSpace(source)
	if s == "" {
		return ""
	}
	if idx := strings.IndexByte(s, '/'); idx > 0 {
		return s[:idx]
	}
	return s
}

func cleanMountPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if s == "/" {
		return "/"
	}
	s = strings.TrimRight(s, "/")
	if s == "" {
		return "/"
	}
	return s
}

func parseMountPathList(rawCSV string) []string {
	var paths []string
	seen := make(map[string]bool)
	for _, part := range strings.Split(rawCSV, ",") {
		clean := cleanMountPath(part)
		if clean == "" || seen[clean] {
			continue
		}
		seen[clean] = true
		paths = append(paths, clean)
	}
	if len(paths) == 0 {
		return []string{"/"}
	}
	return paths
}

func aggregateDiskMounts(entries []rawMountEntry) (totalUsed uint64, totalCap uint64, maxInodePct float64, roMounts []string, mounts []DiskMountStat) {
	// Skip virtual aggregation layers (e.g. trimafs / mergerfs) only when real underlying mounts are also present.
	hasNonVirtual := false
	for _, e := range entries {
		if e.total > 0 && !isVirtualAggregateFS(e.fsType) {
			hasNonVirtual = true
			break
		}
	}

	type zfsPoolAgg struct {
		used  uint64
		avail uint64
	}
	zfsPools := make(map[string]*zfsPoolAgg)
	seenZFSSource := make(map[string]bool)
	seenDev := make(map[uint64]bool)
	var unique []DiskMountStat

	recordHealth := func(e rawMountEntry) {
		if e.inodePct > maxInodePct {
			maxInodePct = e.inodePct
		}
		if e.readOnly && len(roMounts) < 8 {
			roMounts = append(roMounts, e.path)
		}
	}

	for _, e := range entries {
		if e.total == 0 {
			continue
		}
		if len(entries) > 1 && hasNonVirtual && isVirtualAggregateFS(e.fsType) {
			continue
		}
		if e.hasDev {
			if seenDev[e.devID] {
				continue
			}
			seenDev[e.devID] = true
		}

		if strings.EqualFold(e.fsType, "zfs") {
			srcKey := strings.TrimSpace(e.source)
			if pool := zfsPoolName(srcKey); pool != "" {
				if seenZFSSource[srcKey] {
					continue
				}
				seenZFSSource[srcKey] = true
				recordHealth(e)
				unique = append(unique, DiskMountStat{
					Path:       e.path,
					UsedBytes:  e.used,
					TotalBytes: e.total,
					InodePct:   e.inodePct,
					ReadOnly:   e.readOnly,
				})
				var avail uint64
				if e.total > e.used {
					avail = e.total - e.used
				}
				agg, ok := zfsPools[pool]
				if !ok {
					zfsPools[pool] = &zfsPoolAgg{used: e.used, avail: avail}
				} else {
					agg.used += e.used
					if avail > agg.avail {
						agg.avail = avail
					}
				}
				continue
			}
		}

		totalUsed += e.used
		totalCap += e.total
		recordHealth(e)
		unique = append(unique, DiskMountStat{
			Path:       e.path,
			UsedBytes:  e.used,
			TotalBytes: e.total,
			InodePct:   e.inodePct,
			ReadOnly:   e.readOnly,
		})
	}

	for _, agg := range zfsPools {
		totalUsed += agg.used
		totalCap += agg.used + agg.avail
	}

	if len(unique) > 1 {
		return totalUsed, totalCap, maxInodePct, roMounts, unique
	}
	return totalUsed, totalCap, maxInodePct, roMounts, nil
}

func readDiskUsageMulti(rawCSV string) (usedBytes uint64, totalBytes uint64, maxInodePct float64, roMounts []string, mounts []DiskMountStat) {
	paths := parseMountPathList(rawCSV)
	var procMounts []procMountInfo
	if len(paths) > 1 {
		procMounts = readProcMounts()
	}
	entries := make([]rawMountEntry, 0, len(paths))
	for _, p := range paths {
		st, ok := readSingleMountStat(p)
		if !ok {
			continue
		}
		entry := rawMountEntry{
			path:     p,
			used:     st.usedBytes,
			total:    st.totalBytes,
			devID:    st.devID,
			hasDev:   st.hasDev,
			inodePct: computeInodePct(st.files, st.ffree),
			readOnly: st.readOnly,
		}
		if len(procMounts) > 0 {
			if m, matched := matchProcMount(p, procMounts); matched {
				entry.fsType = m.fsType
				entry.source = m.source
			}
		}
		entries = append(entries, entry)
	}
	return aggregateDiskMounts(entries)
}

func thermalZonePriority(zoneType string) int {
	t := strings.ToLower(strings.TrimSpace(zoneType))
	switch t {
	case "x86_pkg_temp", "cpu-thermal", "cpu_thermal", "soc-thermal", "soc_thermal",
		"coretemp", "k10temp", "zenpower", "bcm2835_thermal", "mtktscpu":
		return 1
	}
	if strings.Contains(t, "cpu") || strings.Contains(t, "soc") || strings.Contains(t, "pkg") {
		return 2
	}
	if t == "acpitz" {
		return 3
	}
	if t != "" {
		return 4
	}
	return 5
}

func readLinuxThermalDir(dir string) *float64 {
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		return nil
	}
	bestPrio := 99
	var bestVal float64
	found := false
	scanned := 0

	for _, de := range entries {
		name := de.Name()
		if !strings.HasPrefix(name, "thermal_zone") {
			continue
		}
		scanned++
		if scanned > 16 {
			break
		}
		base := filepath.Join(dir, name)
		rawTemp := readFirstLine(filepath.Join(base, "temp"))
		if rawTemp == "" {
			continue
		}
		milli, err := strconv.ParseInt(rawTemp, 10, 64)
		if err != nil {
			continue
		}
		zoneType := readFirstLine(filepath.Join(base, "type"))
		prio := thermalZonePriority(zoneType)
		// Skip dummy 0-millidegree sensors on virtualized hosts when type is unknown/generic
		if milli == 0 && prio >= 4 {
			continue
		}
		c := float64(milli) / 1000.0
		if c < -20.0 || c > 125.0 {
			continue
		}
		c = math.Round(c*10) / 10
		if !found || prio < bestPrio {
			bestPrio = prio
			bestVal = c
			found = true
			if bestPrio == 1 {
				break
			}
		}
	}
	if !found {
		return nil
	}
	val := bestVal
	return &val
}

func readTemperatureC() *float64 {
	if t := readLinuxThermalDir(sysThermalDir); t != nil {
		return t
	}
	return readOSTemperatureFallback()
}

func parseKeyedUintCounter(r io.Reader, targetKey string) (uint64, bool) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[0] == targetKey {
			if v, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
				return v, true
			}
		}
	}
	return 0, false
}

func readOOMKills(preferCgroup bool) *uint64 {
	return readOOMKillsWithScope(preferCgroup, "container")
}

func readOOMKillsWithScope(preferCgroup bool, scope string) *uint64 {
	if preferCgroup {
		paths := resolveProcCgroupPaths(scope)
		for _, dir := range walkCgroupAncestors(cgroupRootDir, paths.unified) {
			if f, err := os.Open(filepath.Join(dir, "memory.events")); err == nil {
				v, ok := parseKeyedUintCounter(f, "oom_kill")
				_ = f.Close()
				if ok {
					val := v
					return &val
				}
			}
		}
		if cgroupV2MemEvPath != defaultCgroupV2MemEv {
			if f, err := os.Open(cgroupV2MemEvPath); err == nil {
				v, ok := parseKeyedUintCounter(f, "oom_kill")
				_ = f.Close()
				if ok {
					val := v
					return &val
				}
			}
		}
	}
	f, err := os.Open(procVmstatPath)
	if err != nil {
		return nil
	}
	defer f.Close()
	if v, ok := parseKeyedUintCounter(f, "oom_kill"); ok {
		val := v
		return &val
	}
	return nil
}

func parseProcSockstat(v4Reader io.Reader, v6Reader io.Reader) (inuse uint64, tw uint64, orphan uint64, ok bool) {
	var v4Inuse, v6Inuse uint64
	foundTCP := false

	if v4Reader != nil {
		sc := bufio.NewScanner(v4Reader)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if !strings.HasPrefix(line, "TCP:") {
				continue
			}
			fields := strings.Fields(strings.TrimPrefix(line, "TCP:"))
			for i := 0; i+1 < len(fields); i += 2 {
				val, err := strconv.ParseUint(fields[i+1], 10, 64)
				if err != nil {
					continue
				}
				switch fields[i] {
				case "inuse":
					v4Inuse = val
					foundTCP = true
				case "tw":
					tw = val
				case "orphan":
					orphan = val
				}
			}
		}
	}

	if v6Reader != nil {
		sc := bufio.NewScanner(v6Reader)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if !strings.HasPrefix(line, "TCP6:") {
				continue
			}
			fields := strings.Fields(strings.TrimPrefix(line, "TCP6:"))
			for i := 0; i+1 < len(fields); i += 2 {
				if fields[i] == "inuse" {
					if val, err := strconv.ParseUint(fields[i+1], 10, 64); err == nil {
						v6Inuse = val
						foundTCP = true
					}
				}
			}
		}
	}

	if !foundTCP {
		return 0, 0, 0, false
	}
	return v4Inuse + v6Inuse, tw, orphan, true
}

func readTCPSockstat() (inuse *uint64, tw *uint64, orphan *uint64) {
	f4, err4 := os.Open(procSockstatPath)
	if err4 != nil {
		return nil, nil, nil
	}
	defer f4.Close()

	var r6 io.Reader
	if f6, err6 := os.Open(procSockstat6Path); err6 == nil {
		defer f6.Close()
		r6 = f6
	}

	inVal, twVal, orphVal, ok := parseProcSockstat(f4, r6)
	if !ok {
		return nil, nil, nil
	}
	return &inVal, &twVal, &orphVal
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

func (c *Collector) readNetTotals() (rxSum uint64, txSum uint64, matched string, valid bool) {
	f, err := os.Open("/proc/net/dev")
	if err != nil {
		rx, tx, names := readOSNetTotalsFallback(c.allowedNics)
		return rx, tx, names, names != ""
	}
	defer f.Close()
	return parseNetDev(f, c.allowedNics)
}

// A larger JSON number cannot be represented exactly by the Worker. Mark
// only the NIC reading invalid so the rest of the batch can still be sent.
const maxNetworkCounter = 1<<53 - 1

func parseNetDev(r io.Reader, allowed map[string]bool) (rxSum uint64, txSum uint64, matched string, valid bool) {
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
			return 0, 0, "", false
		}
		rx, rxErr := strconv.ParseUint(fields[0], 10, 64)
		tx, txErr := strconv.ParseUint(fields[8], 10, 64)
		if rxErr != nil || txErr != nil || rx > maxNetworkCounter-rxSum || tx > maxNetworkCounter-txSum {
			return 0, 0, "", false
		}
		rxSum += rx
		txSum += tx
		names = append(names, iface)
	}
	if sc.Err() != nil || len(names) == 0 {
		return 0, 0, "", false
	}
	return rxSum, txSum, strings.Join(names, ","), true
}

// parseFreeBSDIfList decodes FreeBSD 64-bit NET_RT_IFLIST routing messages (`RTM_IFINFO` + `sockaddr_dl`).
func parseFreeBSDIfList(buf []byte, allowed map[string]bool) (rxSum uint64, txSum uint64, matched string) {
	const rtmIfInfo = 0x0e // RTM_IFINFO on FreeBSD
	var names []string
	seen := make(map[string]bool)

	pos := 0
	for pos+4 <= len(buf) {
		msgLen := int(binary.LittleEndian.Uint16(buf[pos : pos+2]))
		if msgLen < 16 || pos+msgLen > len(buf) {
			return 0, 0, ""
		}
		msgType := buf[pos+3]
		if msgType == rtmIfInfo && msgLen >= 152 {
			msg := buf[pos : pos+msgLen]
			// FreeBSD 12+/13/14 64-bit `struct if_msghdr`:
			// ifm_msglen(2), ifm_version(1), ifm_type(1), ifm_addrs(4), ifm_flags(4), ifm_index(2), _pad(2) = 16 bytes
			// followed by `struct if_data`:
			// ifi_type(1), ifi_physical(1), ifi_addrlen(1), ifi_hdrlen(1), ifi_link_state(1), ifi_vhid(1), ifi_datalen(2) = 8 bytes (offset 16..24)
			// ifi_mtu(4), ifi_metric(4), ifi_baudrate(8) = 16 bytes (offset 24..40)
			// ifi_ipackets(8), ifi_ierrors(8), ifi_opackets(8), ifi_oerrors(8), ifi_collisions(8) = 40 bytes (offset 40..80)
			// ifi_ibytes(8) @ offset 80, ifi_obytes(8) @ offset 88
			ifFlags := binary.LittleEndian.Uint32(msg[8:12])
			const iffLoopback = 0x8
			ifiDataLen := int(binary.LittleEndian.Uint16(msg[22:24]))
			sdlOffset := 16 + ifiDataLen
			if ifiDataLen >= 72 && sdlOffset+8 <= len(msg) && (ifFlags&iffLoopback) == 0 {
				ibytes := binary.LittleEndian.Uint64(msg[80:88])
				obytes := binary.LittleEndian.Uint64(msg[88:96])
				// sockaddr_dl: sdl_len(1), sdl_family(1 == AF_LINK 18), sdl_index(2), sdl_type(1), sdl_nlen(1), sdl_alen(1), sdl_slen(1), sdl_data[...]
				sdl := msg[sdlOffset:]
				if len(sdl) >= 8 && sdl[1] == 18 {
					nlen := int(sdl[5])
					if nlen > 0 && 8+nlen <= len(sdl) {
						ifName := strings.TrimSpace(string(sdl[8 : 8+nlen]))
						if ifName != "" && !seen[ifName] && shouldIncludeBSDNIC(ifName, allowed) {
							if ibytes > maxNetworkCounter-rxSum || obytes > maxNetworkCounter-txSum {
								return 0, 0, ""
							}
							seen[ifName] = true
							rxSum += ibytes
							txSum += obytes
							names = append(names, ifName)
						}
					}
				}
			}
		}
		pos += msgLen
	}
	if pos != len(buf) {
		return 0, 0, ""
	}
	return rxSum, txSum, strings.Join(names, ",")
}

func shouldIncludeBSDNIC(name string, allowed map[string]bool) bool {
	if len(allowed) > 0 {
		return allowed[name]
	}
	bsdIgnored := []string{
		"lo", "pflog", "pfsync", "enc", "gif", "gre", "faith",
		"tap", "tun", "vmnet", "bridge", "epair", "wg", "tailscale",
		"utun", "vboxnet", "docker", "mihomo", "clash",
	}
	for _, pfx := range bsdIgnored {
		if name == pfx || strings.HasPrefix(name, pfx) {
			return false
		}
	}
	return true
}
