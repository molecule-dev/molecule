package memcached

import (
	"crypto/md5"
	"encoding/binary"
	"net"
	"sort"
	"strconv"
	"strings"

	"github.com/bradfitz/gomemcache/memcache"
)

type ketamaPoint struct {
	hash   uint32
	server net.Addr
}

type ketamaSelector struct {
	servers *memcache.ServerList
	points  []ketamaPoint
}

// newKetamaSelector matches the default Memcached 2.2.2 client routing used by
// the TypeScript bond. Hash the configured server names before DNS resolution.
func newKetamaSelector(labels []string, servers *memcache.ServerList) *ketamaSelector {
	selector := &ketamaSelector{servers: servers, points: make([]ketamaPoint, 0, len(labels)*160)}
	index := 0
	_ = servers.Each(func(resolved net.Addr) error {
		label := labels[index]
		index++
		host, port, _ := net.SplitHostPort(label)
		if port == "11211" && !strings.Contains(host, ":") {
			label = host
		}
		for virtual := range 40 {
			// MD5 is the upstream Ketama distribution function, never a security check.
			digest := md5.Sum([]byte(label + "-" + strconv.Itoa(virtual)))
			for offset := 0; offset < len(digest); offset += 4 {
				selector.points = append(selector.points, ketamaPoint{binary.LittleEndian.Uint32(digest[offset:]), resolved})
			}
		}
		return nil
	})
	sort.SliceStable(selector.points, func(i, j int) bool { return selector.points[i].hash < selector.points[j].hash })
	return selector
}

func (s *ketamaSelector) PickServer(key string) (net.Addr, error) {
	if len(s.points) == 0 {
		return nil, memcache.ErrNoServers
	}
	digest := md5.Sum([]byte(key))
	hash := binary.LittleEndian.Uint32(digest[:4])
	index := sort.Search(len(s.points), func(i int) bool { return s.points[i].hash >= hash })
	if index == len(s.points) {
		index = 0
	}
	return s.points[index].server, nil
}

func (s *ketamaSelector) Each(visit func(net.Addr) error) error { return s.servers.Each(visit) }
