package bullmq

import (
	"crypto/tls"
	"crypto/x509"
	"strings"
)

// TLSOptions enables verified TLS and optionally supplies a private CA or client identity.
type TLSOptions struct {
	ServerName    string
	RootCAPEM     []byte `json:"-"`
	ClientCertPEM []byte `json:"-"`
	ClientKeyPEM  []byte `json:"-"`
}

func (TLSOptions) String() string           { return "BullMQ Redis TLS configuration" }
func (options TLSOptions) GoString() string { return options.String() }

func redisTLS(options *TLSOptions) (map[string]string, error) {
	if options == nil {
		return nil, nil
	}
	if len(options.ServerName) > 253 || strings.ContainsAny(options.ServerName, "/\\\x00\r\n\t ") ||
		len(options.RootCAPEM) > 64<<10 || len(options.ClientCertPEM) > 64<<10 || len(options.ClientKeyPEM) > 64<<10 ||
		(len(options.ClientCertPEM) == 0) != (len(options.ClientKeyPEM) == 0) {
		return nil, ErrConfig
	}
	result := map[string]string{}
	if options.ServerName != "" {
		result["servername"] = options.ServerName
	}
	if len(options.RootCAPEM) != 0 {
		if !x509.NewCertPool().AppendCertsFromPEM(options.RootCAPEM) {
			return nil, ErrConfig
		}
		result["ca"] = string(options.RootCAPEM)
	}
	if len(options.ClientCertPEM) != 0 {
		if _, err := tls.X509KeyPair(options.ClientCertPEM, options.ClientKeyPEM); err != nil {
			return nil, ErrConfig
		}
		result["cert"], result["key"] = string(options.ClientCertPEM), string(options.ClientKeyPEM)
	}
	return result, nil
}
