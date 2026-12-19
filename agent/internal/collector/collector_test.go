package collector

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	defer func() {
		procCpuInfoPath = origCpu
		dmiIdDir = origDmi
	}()

	tmp := t.TempDir()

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
