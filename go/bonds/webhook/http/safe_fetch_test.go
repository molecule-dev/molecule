package webhookhttp

import (
	"errors"
	"net/http"
	"testing"
)

func TestSafeFetchRejectsNonpublicDestinations(t *testing.T) {
	for _, target := range []string{"http://localhost/go-hook", "https://127.0.0.1/go-hook", "https://[::1]/go-hook"} {
		request, err := http.NewRequest(http.MethodGet, target, nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := SafeFetch(t.Context(), request)
		if response != nil {
			response.Body.Close()
		}
		if !errors.Is(err, ErrDestination) {
			t.Fatal("safe fetch did not reject a nonpublic destination")
		}
	}
	if !IsPrivateIPv4("10.0.0.1") || !IsPrivateIPv6("fc00::1") || !IsPrivateAddress("invalid") ||
		IsPrivateIPv4("1.1.1.1") || IsPrivateIPv6("2606:4700:4700::1111") {
		t.Fatal("public address utility disagrees with the transport policy")
	}
}
