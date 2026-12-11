package docker

import (
	"context"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

var _ codesandbox.CapacityProvider = (*Provider)(nil)

// Capacity measures the locally connected daemon's backing resources.
func (p *Provider) Capacity(ctx context.Context) (codesandbox.Capacity, error) {
	if err := ctx.Err(); err != nil {
		return codesandbox.Capacity{}, err
	}
	if !p.localDaemon {
		return codesandbox.Capacity{Detail: "Capacity measurements require a locally connected Docker daemon."}, nil
	}
	result := codesandbox.Capacity{Detail: "Measured resources for the local Docker daemon."}
	var info struct{ DockerRootDir string }
	_, err := p.api(ctx, httpclient.Request{Method: http.MethodGet, URL: dockerOrigin + "/info"}, &info)
	if err := ctx.Err(); err != nil {
		return codesandbox.Capacity{}, err
	}
	var disk syscall.Statfs_t
	if err == nil && filepath.IsAbs(info.DockerRootDir) && syscall.Statfs(info.DockerRootDir, &disk) == nil && disk.Bsize > 0 &&
		uint64(disk.Bavail) <= math.MaxUint64/uint64(disk.Bsize) {
		bytes := uint64(disk.Bavail) * uint64(disk.Bsize)
		result.Headroom.DiskBytes = &bytes
		if nodes := uint64(disk.Ffree); disk.Files != 0 && nodes != math.MaxUint64 {
			result.Headroom.Inodes = &nodes
		}
	} else {
		result.Detail += " Docker storage could not be measured."
	}
	result.Headroom.MemoryBytes = availableMemory()
	if result.Headroom.MemoryBytes == nil {
		result.Detail += " Available memory could not be measured."
	}
	return result, nil
}

func availableMemory() *uint64 {
	content, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return nil
	}
	available := memoryAvailableBytes(string(content))
	if available == nil {
		return nil
	}
	if path := cgroupMemoryPath(); path != "" {
		for {
			limit, limitOK := readMemoryNumber(filepath.Join(path, "memory.max"))
			used, usedOK := readMemoryNumber(filepath.Join(path, "memory.current"))
			if limitOK && usedOK {
				used -= min(used, inactiveFileBytes(filepath.Join(path, "memory.stat")))
				*available = min(*available, limit-min(limit, used))
			}
			if path == "/sys/fs/cgroup" {
				break
			}
			path = filepath.Dir(path)
		}
	}
	return available
}

func memoryAvailableBytes(text string) *uint64 {
	for line := range strings.SplitSeq(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "MemAvailable:" && fields[2] == "kB" {
			amount, err := strconv.ParseUint(fields[1], 10, 64)
			if err == nil && amount <= math.MaxUint64/1024 {
				bytes := amount * 1024
				return &bytes
			}
		}
	}
	return nil
}

func cgroupMemoryPath() string {
	content, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return ""
	}
	for line := range strings.SplitSeq(string(content), "\n") {
		if group, ok := strings.CutPrefix(line, "0::/"); ok {
			return filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(filepath.Clean("/"+group), "/"))
		}
	}
	return ""
}

func readMemoryNumber(path string) (uint64, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	value, err := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
	return value, err == nil
}

func inactiveFileBytes(path string) uint64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		if number, ok := strings.CutPrefix(line, "inactive_file "); ok {
			if value, err := strconv.ParseUint(number, 10, 64); err == nil {
				return value
			}
			return 0
		}
	}
	return 0
}
