package collector

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShouldIncludeNIC(t *testing.T) {
	origDir := sysNetClassDir
	tmpSys := t.TempDir()
	sysNetClassDir = tmpSys
	defer func() { sysNetClassDir = origDir }()

	// Simulate custom-named Docker/WAF bridge, custom TUN, and custom WireGuard / VXLAN / MACVLAN / VLAN interfaces
	if err := os.MkdirAll(filepath.Join(tmpSys, "custom-waf-br", "bridge"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(tmpSys, "Meta"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpSys, "Meta", "tun_flags"), []byte("0x1001\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		name    string
		devType string
	}{
		{"hk0", "wireguard"},
		{"exit0", "wireguard"},
		{"overlay0", "vxlan"},
		{"mvlan0", "macvlan"},
		{"eth0.100", "vlan"},
		{"gnv0", "geneve"},
	} {
		dir := filepath.Join(tmpSys, item.name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		uevent := "DEVTYPE=" + item.devType + "\nINTERFACE=" + item.name + "\nIFINDEX=9\n"
		if err := os.WriteFile(filepath.Join(dir, "uevent"), []byte(uevent), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Normal KVM/LXC eth0 with uevent lacking a virtual DEVTYPE must remain included
	if err := os.MkdirAll(filepath.Join(tmpSys, "eth0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpSys, "eth0", "type"), []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpSys, "eth0", "uevent"), []byte("INTERFACE=eth0\nIFINDEX=2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	empty := map[string]bool{}
	excluded := []string{
		"lo", "docker0", "veth9ab12", "br-1234", "tun0", "wg0",
		"tailscale0", "virbr0", "dummy0", "safeline-ce", "podman0",
		"mihomo", "clash0",
		"custom-waf-br", "Meta", "hk0", "exit0", "overlay0", "mvlan0", "eth0.100", "gnv0",
	}
	for _, nic := range excluded {
		if shouldIncludeNIC(nic, empty) {
			t.Errorf("expected virtual/bridge/overlay/loopback NIC %q to be excluded", nic)
		}
	}

	included := []string{"eth0", "ens3", "enp1s0", "eno1"}
	for _, nic := range included {
		if !shouldIncludeNIC(nic, empty) {
			t.Errorf("expected physical NIC %q to be included", nic)
		}
	}

	explicit := map[string]bool{"ens3": true, "custom-waf-br": true, "hk0": true}
	if !shouldIncludeNIC("ens3", explicit) {
		t.Errorf("expected explicit NIC ens3 to be included")
	}
	if !shouldIncludeNIC("custom-waf-br", explicit) {
		t.Errorf("expected explicit override NIC custom-waf-br to be included")
	}
	if !shouldIncludeNIC("hk0", explicit) {
		t.Errorf("expected explicit override NIC hk0 to be included")
	}
	if shouldIncludeNIC("eth0", explicit) {
		t.Errorf("expected non-selected NIC eth0 to be excluded when explicit list is set")
	}
}

func TestReadCPUModelAndVirtType(t *testing.T) {
	origCpu := procCpuInfoPath
	origDmi := dmiIdDir
	origDocker := dockerEnvPath
	origPodman := podmanEnvPath
	origEnv := proc1EnvironPath
	origDevLxc := devLxcDir
	origBean := procBeancounters
	origBc := procBcDir
	origHyp := sysHypervisorType
	defer func() {
		procCpuInfoPath = origCpu
		dmiIdDir = origDmi
		dockerEnvPath = origDocker
		podmanEnvPath = origPodman
		proc1EnvironPath = origEnv
		devLxcDir = origDevLxc
		procBeancounters = origBean
		procBcDir = origBc
		sysHypervisorType = origHyp
	}()

	tmp := t.TempDir()
	// Isolate container/hypervisor probe paths from the test runner's real host
	dockerEnvPath = filepath.Join(tmp, "no-dockerenv")
	podmanEnvPath = filepath.Join(tmp, "no-containerenv")
	proc1EnvironPath = filepath.Join(tmp, "no-environ")
	devLxcDir = filepath.Join(tmp, "no-dev-lxc")
	procBeancounters = filepath.Join(tmp, "no-beancounters")
	procBcDir = filepath.Join(tmp, "no-bc")
	sysHypervisorType = filepath.Join(tmp, "no-hypervisor")

	// 1. x86_64 model name cleaning
	x86File := filepath.Join(tmp, "cpuinfo_x86")
	if err := os.WriteFile(x86File, []byte("processor\t: 0\nmodel name\t: Intel(R) Xeon(R) Gold 6240 CPU @ 2.60GHz\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	procCpuInfoPath = x86File
	if got := readCPUModel(); got != "Intel Xeon Gold 6240 @ 2.60GHz" {
		t.Errorf("x86 cpu model = %q, want %q", got, "Intel Xeon Gold 6240 @ 2.60GHz")
	}

	// 2. arm64 implementer + part mapping (Oracle Ampere Neoverse-N1)
	armFile := filepath.Join(tmp, "cpuinfo_arm")
	if err := os.WriteFile(armFile, []byte("processor\t: 0\nCPU implementer\t: 0x41\nCPU part\t: 0xd0c\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	procCpuInfoPath = armFile
	if got := readCPUModel(); got != "ARM Neoverse-N1" {
		t.Errorf("arm64 cpu model = %q, want %q", got, "ARM Neoverse-N1")
	}

	// 3. Virt detection via DMI
	dmiDir := filepath.Join(tmp, "dmi")
	if err := os.MkdirAll(dmiDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dmiDir, "product_name"), []byte("Standard PC (i440FX + PIIX, 1996)\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dmiIdDir = dmiDir
	if got := readVirtType(); got != "KVM" {
		t.Errorf("virt type = %q, want %q", got, "KVM")
	}

	// 4. LXC detection via /proc/1/environ
	lxcEnv := filepath.Join(tmp, "lxc_environ")
	if err := os.WriteFile(lxcEnv, []byte("PATH=/usr/sbin\x00container=lxc\x00HOME=/root\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
	proc1EnvironPath = lxcEnv
	if got := readVirtType(); got != "LXC" {
		t.Errorf("lxc environ virt type = %q, want %q", got, "LXC")
	}
	proc1EnvironPath = filepath.Join(tmp, "no-environ")

	// 5. OpenVZ detection via /proc/user_beancounters without /proc/bc
	beanFile := filepath.Join(tmp, "user_beancounters")
	if err := os.WriteFile(beanFile, []byte("Version: 2.5\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	procBeancounters = beanFile
	if got := readVirtType(); got != "OpenVZ" {
		t.Errorf("openvz virt type = %q, want %q", got, "OpenVZ")
	}
	procBeancounters = filepath.Join(tmp, "no-beancounters")

	// 6. Xen detection via /sys/hypervisor/type
	xenFile := filepath.Join(tmp, "hypervisor_type")
	if err := os.WriteFile(xenFile, []byte("xen\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sysHypervisorType = xenFile
	if got := readVirtType(); got != "Xen" {
		t.Errorf("xen virt type = %q, want %q", got, "Xen")
	}
}

func TestParseProcStatCPUSteal(t *testing.T) {
	sample := "cpu  1000 50 300 8000 100 10 40 500 0 0\ncpu0 500 25 150 4000 50 5 20 250 0 0\n"
	snap, ok := parseProcStatCPU(strings.NewReader(sample))
	if !ok {
		t.Fatal("parseProcStatCPU returned ok=false")
	}
	if snap.total != 10000 || snap.idle != 8100 || snap.steal != 500 {
		t.Errorf("got total=%d idle=%d steal=%d, want 10000/8100/500", snap.total, snap.idle, snap.steal)
	}
}

func TestCgroupCPUAccounting(t *testing.T) {
	stat := "usage_usec 2500000\nuser_usec 2000000\nsystem_usec 500000\n"
	ns, ok := parseCgroupV2CPUStat(strings.NewReader(stat))
	if !ok || ns != 2_500_000_000 {
		t.Fatalf("parseCgroupV2CPUStat got ns=%d ok=%v, want 2500000000/true", ns, ok)
	}

	eff, ok := parseCgroupV2CPUMax("150000 100000\n", 4)
	if !ok || eff != 1.5 {
		t.Errorf("parseCgroupV2CPUMax capped got eff=%v ok=%v, want 1.5/true", eff, ok)
	}

	effMax, ok := parseCgroupV2CPUMax("max 100000\n", 4)
	if !ok || effMax != 4 {
		t.Errorf("parseCgroupV2CPUMax unlimited got eff=%v ok=%v, want 4/true", effMax, ok)
	}

	// 1.5 cores effective, 1 second elapsed, 750ms CPU time consumed => 50.0%
	pct, valid := computeCgroupCPUPct(1_000_000_000, 1_750_000_000, time.Second, 1.5)
	if !valid || pct != 50.0 {
		t.Errorf("computeCgroupCPUPct got pct=%v valid=%v, want 50.0/true", pct, valid)
	}
}

func TestParseMemInfo(t *testing.T) {
	modern := `MemTotal:        2048000 kB
MemFree:          100000 kB
MemAvailable:    1536000 kB
Buffers:           50000 kB
Cached:           400000 kB
SwapTotal:       1024000 kB
SwapFree:         768000 kB
`
	memUsed, memTotal, swapUsed, swapTotal := parseMemInfo(strings.NewReader(modern))
	if memTotal != 2048000*1024 || memUsed != 512000*1024 {
		t.Errorf("modern meminfo got used=%d total=%d", memUsed, memTotal)
	}
	if swapTotal != 1024000*1024 || swapUsed != 256000*1024 {
		t.Errorf("modern swap got used=%d total=%d", swapUsed, swapTotal)
	}

	legacy := `MemTotal:        1000000 kB
MemFree:          200000 kB
Buffers:          100000 kB
Cached:           300000 kB
SReclaimable:      50000 kB
SwapTotal:             0 kB
SwapFree:              0 kB
`
	memUsed, memTotal, swapUsed, swapTotal = parseMemInfo(strings.NewReader(legacy))
	if memTotal != 1000000*1024 || memUsed != 350000*1024 || swapUsed != 0 || swapTotal != 0 {
		t.Errorf("legacy meminfo got used=%d total=%d swapUsed=%d swapTotal=%d", memUsed, memTotal, swapUsed, swapTotal)
	}
}

func TestParseNetDev(t *testing.T) {
	origDir := sysNetClassDir
	tmpSys := t.TempDir()
	sysNetClassDir = tmpSys
	defer func() { sysNetClassDir = origDir }()

	if err := os.MkdirAll(filepath.Join(tmpSys, "hk0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmpSys, "hk0", "uevent"), []byte("DEVTYPE=wireguard\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	sample := `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000000 100 0 0 0 0 0 0 1000000 100 0 0 0 0 0 0
  eth0: 5000000 500 0 0 0 0 0 0 3000000 300 0 0 0 0 0 0
   hk0: 4900000 490 0 0 0 0 0 0 2900000 290 0 0 0 0 0 0
docker0: 200000 20 0 0 0 0 0 0 100000 10 0 0 0 0 0 0
`
	rx, tx, matched := parseNetDev(strings.NewReader(sample), map[string]bool{})
	if rx != 5000000 || tx != 3000000 || matched != "eth0" {
		t.Errorf("auto net/dev got rx=%d tx=%d matched=%q, want 5000000/3000000/eth0", rx, tx, matched)
	}

	rx2, tx2, matched2 := parseNetDev(strings.NewReader(sample), map[string]bool{"hk0": true})
	if rx2 != 4900000 || tx2 != 2900000 || matched2 != "hk0" {
		t.Errorf("explicit net/dev got rx=%d tx=%d matched=%q, want 4900000/2900000/hk0", rx2, tx2, matched2)
	}
}

func TestComputeDiskUsageFromStatfs(t *testing.T) {
	// ext4 5% root-reserved blocks: non-root ENOSPC (bavail=0, bfree=50 out of 1000) must report 100% (used == total)
	used, total := computeDiskUsageFromStatfs(1000, 50, 0, 4096, 4096)
	if used != 950*4096 || total != 950*4096 {
		t.Errorf("ext4 full non-root got used=%d total=%d, want %d/%d", used, total, 950*4096, 950*4096)
	}

	// Half full non-root volume (used=475, avail=475, reserved=50) -> 50%
	used, total = computeDiskUsageFromStatfs(1000, 525, 475, 4096, 4096)
	if used != 475*4096 || total != 950*4096 {
		t.Errorf("ext4 half full got used=%d total=%d, want %d/%d", used, total, 475*4096, 950*4096)
	}

	// Fallback to bsize when frsize == 0
	used, total = computeDiskUsageFromStatfs(100, 40, 35, 0, 1024)
	if used != 60*1024 || total != 95*1024 {
		t.Errorf("bsize fallback got used=%d total=%d, want %d/%d", used, total, 60*1024, 95*1024)
	}
}

func TestCgroupMemoryUsageAccounting(t *testing.T) {
	const mib = 1024 * 1024
	const gib = 1024 * 1024 * 1024
	statV2 := "anon 180000000\nfile 120000000\ninactive_file 104857600\n"

	// 512 MiB container on 16 GiB host, current=300 MiB, inactive_file=100 MiB => working set 200 MiB
	used, limit, ok := parseCgroupMemoryUsage(
		"536870912\n",
		"314572800\n",
		strings.NewReader(statV2),
		16*gib,
	)
	if !ok || used != 200*mib || limit != 512*mib {
		t.Errorf("cgroup v2 mem got used=%d limit=%d ok=%v, want %d/%d/true", used, limit, ok, 200*mib, 512*mib)
	}

	// Uncapped "max" or limit >= host RAM must NOT override /proc/meminfo
	if _, _, okMax := parseCgroupMemoryUsage("max\n", "314572800\n", nil, 16*gib); okMax {
		t.Errorf("expected uncapped cgroup memory.max=max to return ok=false")
	}
	if _, _, okHost := parseCgroupMemoryUsage("34359738368\n", "314572800\n", nil, 16*gib); okHost {
		t.Errorf("expected cgroup limit >= host RAM to return ok=false")
	}
	// Sub-64MiB service slice limit (e.g. MemoryMax=32M) must never be mistaken for container RAM
	if _, _, okSmall := parseCgroupMemoryUsage("33554432\n", "8388608\n", nil, 16*gib); okSmall {
		t.Errorf("expected <64MiB slice limit to return ok=false")
	}
}

func TestMultiMountDeduplicationAndParsing(t *testing.T) {
	paths := parseMountPathList(" / , /data/ , /var , /data ")
	if len(paths) != 3 || paths[0] != "/" || paths[1] != "/data" || paths[2] != "/var" {
		t.Fatalf("parseMountPathList got %#v", paths)
	}

	// / and /var share st_dev=66305 -> deduplicated; /data on st_dev=2065 -> included
	used, total, mounts := aggregateDiskMounts([]rawMountEntry{
		{path: "/", used: 10 * 1024, total: 40 * 1024, devID: 66305, hasDev: true},
		{path: "/var", used: 10 * 1024, total: 40 * 1024, devID: 66305, hasDev: true},
		{path: "/data", used: 90 * 1024, total: 100 * 1024, devID: 2065, hasDev: true},
	})
	if used != 100*1024 || total != 140*1024 || len(mounts) != 2 {
		t.Fatalf("aggregateDiskMounts got used=%d total=%d mounts=%#v", used, total, mounts)
	}
	if mounts[0].Path != "/" || mounts[1].Path != "/data" {
		t.Errorf("unexpected mount paths: %#v", mounts)
	}

	// Single unique mount omits DiskMounts slice to keep single-disk payloads compact
	u1, t1, m1 := aggregateDiskMounts([]rawMountEntry{
		{path: "/", used: 10 * 1024, total: 40 * 1024, devID: 66305, hasDev: true},
		{path: "/var", used: 10 * 1024, total: 40 * 1024, devID: 66305, hasDev: true},
	})
	if u1 != 10*1024 || t1 != 40*1024 || m1 != nil {
		t.Errorf("single deduplicated mount got u=%d t=%d m=%#v", u1, t1, m1)
	}
}

func TestParseOOMAndDualStackSockstat(t *testing.T) {
	vmstat := "nr_free_pages 42110\npgfault 998123\noom_kill 3\n"
	oom, ok := parseKeyedUintCounter(strings.NewReader(vmstat), "oom_kill")
	if !ok || oom != 3 {
		t.Errorf("parseKeyedUintCounter(oom_kill) got %d/%v, want 3/true", oom, ok)
	}

	sock4 := "sockets: used 412\nTCP: inuse 120 orphan 2 tw 45 alloc 130 mem 18\nUDP: inuse 8 mem 4\n"
	sock6 := "TCP6: inuse 85\nUDP6: inuse 4\n"
	inuse, tw, orphan, ok := parseProcSockstat(strings.NewReader(sock4), strings.NewReader(sock6))
	if !ok || inuse != 205 || tw != 45 || orphan != 2 {
		t.Errorf("parseProcSockstat got inuse=%d tw=%d orphan=%d ok=%v, want 205/45/2/true", inuse, tw, orphan, ok)
	}
}

func TestParseFreeBSDIfList(t *testing.T) {
	buildIfMsg := func(ifName string, flags uint32, rx, tx uint64) []byte {
		const ifiDataLen = 152
		sdlLen := 8 + len(ifName) + 6 // name + MAC
		msgLen := 16 + ifiDataLen + sdlLen
		if msgLen%8 != 0 {
			msgLen += 8 - (msgLen % 8)
		}
		b := make([]byte, msgLen)
		binary.LittleEndian.PutUint16(b[0:2], uint16(msgLen))
		b[2] = 5    // RTM_VERSION
		b[3] = 0x0e // RTM_IFINFO
		binary.LittleEndian.PutUint32(b[8:12], flags)
		binary.LittleEndian.PutUint16(b[22:24], ifiDataLen)
		binary.LittleEndian.PutUint64(b[80:88], rx)
		binary.LittleEndian.PutUint64(b[88:96], tx)
		sdl := b[16+ifiDataLen:]
		sdl[0] = byte(sdlLen)
		sdl[1] = 18 // AF_LINK
		sdl[5] = byte(len(ifName))
		copy(sdl[8:], []byte(ifName))
		return b
	}

	var stream []byte
	stream = append(stream, buildIfMsg("lo0", 0x8, 999999, 999999)...)      // IFF_LOOPBACK excluded
	stream = append(stream, buildIfMsg("wg0", 0x1, 500000, 400000)...)      // WireGuard tunnel excluded
	stream = append(stream, buildIfMsg("vtnet0", 0x1, 8000000, 3500000)...) // VirtIO physical NIC included

	rx, tx, matched := parseFreeBSDIfList(stream, map[string]bool{})
	if rx != 8000000 || tx != 3500000 || matched != "vtnet0" {
		t.Errorf("parseFreeBSDIfList auto got rx=%d tx=%d matched=%q, want 8000000/3500000/vtnet0", rx, tx, matched)
	}

	rx2, tx2, matched2 := parseFreeBSDIfList(stream, map[string]bool{"wg0": true})
	if rx2 != 500000 || tx2 != 400000 || matched2 != "wg0" {
		t.Errorf("parseFreeBSDIfList explicit got rx=%d tx=%d matched=%q, want 500000/400000/wg0", rx2, tx2, matched2)
	}
}
