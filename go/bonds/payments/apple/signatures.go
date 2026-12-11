package apple

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

// Published Apple Root CA - G3, with SHA-256 63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179.
const rootG3 = "MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS" +
	"QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u" +
	"IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN" +
	"MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS" +
	"b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y" +
	"aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49" +
	"AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf" +
	"TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517" +
	"IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr" +
	"MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA" +
	"MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4" +
	"at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM" +
	"6BgD56KyKA=="

var (
	appStoreLeafOID         = asn1.ObjectIdentifier{1, 2, 840, 113635, 100, 6, 11, 1}
	appStoreIntermediateOID = asn1.ObjectIdentifier{1, 2, 840, 113635, 100, 6, 2, 1}
)

// RootCAG3DER returns the pinned DER bytes of Apple Root CA - G3.
func RootCAG3DER() []byte {
	decoded, err := base64.StdEncoding.DecodeString(rootG3)
	if err != nil {
		return nil
	}
	return decoded
}

// DecodeAndVerifyJWS verifies an ES256 App Store compact JWS and x5c chain against trustedRootDER.
func DecodeAndVerifyJWS(compactJWS string, trustedRootDER []byte, now ...time.Time) ([]byte, error) {
	root, err := x509.ParseCertificate(trustedRootDER)
	if err != nil {
		return nil, payments.ErrInvalidSignature
	}
	at := time.Now()
	if len(now) > 0 && !now[0].IsZero() {
		at = now[0]
	}
	return verifySigned(compactJWS, root, at)
}

func signingRoot() (*x509.Certificate, error) {
	decoded, err := base64.StdEncoding.DecodeString(rootG3)
	if err != nil {
		return nil, err
	}
	return x509.ParseCertificate(decoded)
}

func hasExtension(cert *x509.Certificate, expected asn1.ObjectIdentifier) bool {
	for _, extension := range cert.Extensions {
		if extension.Id.Equal(expected) {
			return true
		}
	}
	return false
}

func verifySigned(compact string, root *x509.Certificate, now time.Time) ([]byte, error) {
	if root == nil || len(compact) == 0 || len(compact) > maxReceiptBytes {
		return nil, payments.ErrInvalidSignature
	}
	parts := strings.SplitN(compact, ".", 4)
	if len(parts) != 3 || len(parts[0]) > 32<<10 || len(parts[2]) != base64.RawURLEncoding.EncodedLen(64) {
		return nil, payments.ErrInvalidSignature
	}
	headerBytes, err := base64.RawURLEncoding.Strict().DecodeString(parts[0])
	var header struct {
		Algorithm string   `json:"alg"`
		Chain     []string `json:"x5c"`
		Critical  []string `json:"crit"`
	}
	if err != nil || json.Unmarshal(headerBytes, &header) != nil || header.Algorithm != "ES256" ||
		len(header.Chain) < 2 || len(header.Chain) > 3 || len(header.Critical) != 0 {
		return nil, payments.ErrInvalidSignature
	}
	chain := make([]*x509.Certificate, 0, len(header.Chain))
	for _, value := range header.Chain {
		if len(value) > 16384 {
			return nil, payments.ErrInvalidSignature
		}
		der, err := base64.StdEncoding.Strict().DecodeString(value)
		if err != nil {
			return nil, payments.ErrInvalidSignature
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			return nil, payments.ErrInvalidSignature
		}
		chain = append(chain, cert)
	}
	leaf, intermediate := chain[0], chain[1]
	if leaf.IsCA || leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 || !hasExtension(leaf, appStoreLeafOID) ||
		!intermediate.IsCA || intermediate.KeyUsage&x509.KeyUsageCertSign == 0 || !hasExtension(intermediate, appStoreIntermediateOID) ||
		!root.IsCA || root.KeyUsage&x509.KeyUsageCertSign == 0 ||
		len(chain) == 3 && !bytes.Equal(chain[2].Raw, root.Raw) ||
		leaf.CheckSignatureFrom(intermediate) != nil || intermediate.CheckSignatureFrom(root) != nil {
		return nil, payments.ErrInvalidSignature
	}
	roots, intermediates := x509.NewCertPool(), x509.NewCertPool()
	roots.AddCert(root)
	intermediates.AddCert(intermediate)
	if _, err = leaf.Verify(x509.VerifyOptions{Roots: roots, Intermediates: intermediates, CurrentTime: now,
		KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}); err != nil {
		return nil, payments.ErrInvalidSignature
	}
	key, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, payments.ErrInvalidSignature
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	signature, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if err != nil || len(signature) != 64 || !ecdsa.Verify(key, digest[:], new(big.Int).SetBytes(signature[:32]), new(big.Int).SetBytes(signature[32:])) {
		return nil, payments.ErrInvalidSignature
	}
	payload, err := base64.RawURLEncoding.Strict().DecodeString(parts[1])
	if err != nil || len(payload) == 0 || payload[0] != '{' || !json.Valid(payload) {
		return nil, payments.ErrInvalidSignature
	}
	return payload, nil
}
