// Package nethttp bonds Go's standard outbound HTTP client.
package nethttp

import "github.com/molecule-dev/molecule/go/core/httpclient"

type Config = httpclient.NativeConfig

type Client = httpclient.NativeClient

func New(config Config) (*Client, error) {
	return httpclient.NewNative(config)
}
