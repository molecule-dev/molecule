package publicnet

import (
	"net/netip"
	"testing"
)

func TestPublicUnicastAddressPolicy(t *testing.T) {
	for _, raw := range []string{
		"0.1.2.3", "100.100.100.100", "169.254.169.254", "192.0.2.1", "198.18.0.2", "224.1.1.1",
		"::ffff:7f00:1", "::ffff:192.168.10.1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1", "2001:2::1",
		"2001:db8::1", "100::1", "fc00::1", "fe80::1%eth0", "ff00::1",
	} {
		if PublicIP(netip.MustParseAddr(raw)) {
			t.Errorf("non-public address was accepted: %s", raw)
		}
	}
	for _, raw := range []string{"1.1.1.1", "::ffff:8.8.8.8", "2606:4700:4700::1111"} {
		if !PublicIP(netip.MustParseAddr(raw)) {
			t.Errorf("public address was refused: %s", raw)
		}
	}
}
