// Package walletpass builds signed Apple and Google Wallet passes.
package walletpass

import (
	"archive/zip"
	"bytes"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"hash/crc32"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/smallstep/pkcs7"
	"github.com/youmark/pkcs8"
)

const AppleContentType = "application/vnd.apple.pkpass"
const maxArchiveBytes = 64 << 20

var (
	ErrInput      = errors.New("wallet pass: invalid pass data")
	ErrSigningKey = errors.New("wallet pass: invalid private signing key")
	ErrCertChain  = errors.New("wallet pass: invalid Apple signing certificate chain")
	ErrSignature  = errors.New("wallet pass: could not sign the pass")
)

type AppleBarcode struct {
	Format          string `json:"format"`
	Message         string `json:"message"`
	MessageEncoding string `json:"messageEncoding"`
	AltText         string `json:"altText,omitempty"`
}

type AppleField struct {
	Key           string `json:"key"`
	Label         string `json:"label,omitempty"`
	Value         any    `json:"value"`
	TextAlignment string `json:"textAlignment,omitempty"`
	CurrencyCode  string `json:"currencyCode,omitempty"`
	DateStyle     string `json:"dateStyle,omitempty"`
	TimeStyle     string `json:"timeStyle,omitempty"`
	NumberStyle   string `json:"numberStyle,omitempty"`
	ChangeMessage string `json:"changeMessage,omitempty"`
}

type AppleStyle struct {
	Header    []AppleField `json:"headerFields,omitempty"`
	Primary   []AppleField `json:"primaryFields,omitempty"`
	Secondary []AppleField `json:"secondaryFields,omitempty"`
	Auxiliary []AppleField `json:"auxiliaryFields,omitempty"`
	Back      []AppleField `json:"backFields,omitempty"`
}

type ApplePass struct {
	FormatVersion       int            `json:"formatVersion"`
	PassTypeIdentifier  string         `json:"passTypeIdentifier"`
	TeamIdentifier      string         `json:"teamIdentifier"`
	SerialNumber        string         `json:"serialNumber"`
	OrganizationName    string         `json:"organizationName"`
	Description         string         `json:"description"`
	BackgroundColor     string         `json:"backgroundColor,omitempty"`
	ForegroundColor     string         `json:"foregroundColor,omitempty"`
	LabelColor          string         `json:"labelColor,omitempty"`
	LogoText            string         `json:"logoText,omitempty"`
	Barcodes            []AppleBarcode `json:"barcodes,omitempty"`
	Barcode             *AppleBarcode  `json:"barcode,omitempty"`
	BoardingPass        *AppleStyle    `json:"boardingPass,omitempty"`
	Coupon              *AppleStyle    `json:"coupon,omitempty"`
	EventTicket         *AppleStyle    `json:"eventTicket,omitempty"`
	Generic             *AppleStyle    `json:"generic,omitempty"`
	StoreCard           *AppleStyle    `json:"storeCard,omitempty"`
	WebServiceURL       string         `json:"webServiceURL,omitempty"`
	AuthenticationToken string         `json:"authenticationToken,omitempty"`
	Additional          map[string]any `json:"-"`
}

type AppleCertificates struct {
	SignerCertPEM, SignerKeyPEM, WWDRCertPEM, Password string
}

func (ApplePass) String() string                       { return "Apple Wallet pass" }
func (p ApplePass) GoString() string                   { return p.String() }
func (AppleCertificates) String() string               { return "Apple Wallet certificates" }
func (c AppleCertificates) GoString() string           { return c.String() }
func (AppleCertificates) MarshalJSON() ([]byte, error) { return []byte("{}"), nil }

type Entry struct {
	Name string
	Data []byte
}

func SHA1Hex(data []byte) string {
	sum := sha1.Sum(data)
	return hex.EncodeToString(sum[:])
}

func CRC32(data []byte) uint32 { return crc32.ChecksumIEEE(data) }

func safeEntry(name string) bool {
	return name != "" && len(name) <= 1024 && !strings.ContainsAny(name, "\\:\x00\r\n") &&
		!strings.HasSuffix(name, "/") && !path.IsAbs(name) && path.Clean(name) == name && name != "." &&
		name != ".." && !strings.HasPrefix(name, "../")
}

func BuildZip(entries []Entry) ([]byte, error) {
	var output bytes.Buffer
	w := zip.NewWriter(&output)
	seen := make(map[string]bool, len(entries))
	total := 0
	for _, entry := range entries {
		total += len(entry.Data)
		fold := strings.ToLower(entry.Name)
		if total > maxArchiveBytes || !safeEntry(entry.Name) || seen[fold] {
			_ = w.Close()
			return nil, ErrInput
		}
		seen[fold] = true
		file, err := w.CreateHeader(&zip.FileHeader{Name: entry.Name, Method: zip.Store})
		if err != nil {
			return nil, ErrInput
		}
		if _, err = file.Write(entry.Data); err != nil {
			return nil, ErrInput
		}
	}
	if err := w.Close(); err != nil {
		return nil, ErrInput
	}
	return output.Bytes(), nil
}

func parseRSA(raw, password string) (*rsa.PrivateKey, error) {
	block, remaining := pem.Decode([]byte(raw))
	if block == nil || len(bytes.TrimSpace(remaining)) != 0 {
		return nil, ErrSigningKey
	}
	if block.Type == "ENCRYPTED PRIVATE KEY" {
		if password == "" {
			return nil, ErrSigningKey
		}
		keys, err := pkcs8.ParsePKCS8PrivateKeyRSA(block.Bytes, []byte(password))
		return checkedRSA(keys, err)
	}
	if x509.IsEncryptedPEMBlock(block) {
		// Existing PassKit keys can use the traditional encrypted RSA PEM format.
		if password == "" {
			return nil, ErrSigningKey
		}
		plain, err := x509.DecryptPEMBlock(block, []byte(password))
		if err != nil {
			return nil, ErrSigningKey
		}
		block.Bytes = plain
		defer clear(plain)
	}
	switch block.Type {
	case "RSA PRIVATE KEY":
		key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
		return checkedRSA(key, err)
	case "PRIVATE KEY":
		value, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		key, _ := value.(*rsa.PrivateKey)
		return checkedRSA(key, err)
	default:
		return nil, ErrSigningKey
	}
}

func checkedRSA(key *rsa.PrivateKey, err error) (*rsa.PrivateKey, error) {
	if err != nil || key == nil || key.N.BitLen() < 2048 || key.Validate() != nil {
		return nil, ErrSigningKey
	}
	return key, nil
}

func parseCert(raw string) (*x509.Certificate, error) {
	block, rest := pem.Decode([]byte(raw))
	if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) != 0 {
		return nil, ErrCertChain
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, ErrCertChain
	}
	return cert, nil
}

func manifestSignature(manifest []byte, certificates AppleCertificates) ([]byte, error) {
	signer, err := parseCert(certificates.SignerCertPEM)
	if err != nil {
		return nil, err
	}
	issuer, err := parseCert(certificates.WWDRCertPEM)
	if err != nil || signer.IsCA || signer.CheckSignatureFrom(issuer) != nil {
		return nil, ErrCertChain
	}
	now := time.Now()
	if now.Before(signer.NotBefore) || now.After(signer.NotAfter) || now.Before(issuer.NotBefore) || now.After(issuer.NotAfter) {
		return nil, ErrCertChain
	}
	key, err := parseRSA(certificates.SignerKeyPEM, certificates.Password)
	if err != nil {
		return nil, err
	}
	if !key.PublicKey.Equal(signer.PublicKey) {
		return nil, ErrSigningKey
	}
	data, err := pkcs7.NewSignedData(manifest)
	if err != nil {
		return nil, ErrSignature
	}
	data.SetDigestAlgorithm(pkcs7.OIDDigestAlgorithmSHA256)
	if err := data.AddSignerChain(signer, key, []*x509.Certificate{issuer}, pkcs7.SignerInfoConfig{}); err != nil {
		return nil, ErrSignature
	}
	data.Detach()
	der, err := data.Finish()
	if err != nil {
		return nil, ErrSignature
	}
	return der, nil
}

var appleType = regexp.MustCompile(`^pass\.[A-Za-z0-9.-]+$`)

func appleJSON(pass ApplePass) ([]byte, error) {
	if pass.FormatVersion == 0 {
		pass.FormatVersion = 1
	}
	if pass.FormatVersion != 1 || !appleType.MatchString(pass.PassTypeIdentifier) ||
		strings.TrimSpace(pass.TeamIdentifier) == "" || strings.TrimSpace(pass.SerialNumber) == "" ||
		strings.TrimSpace(pass.OrganizationName) == "" || strings.TrimSpace(pass.Description) == "" {
		return nil, ErrInput
	}
	count := 0
	for _, style := range []*AppleStyle{pass.BoardingPass, pass.Coupon, pass.EventTicket, pass.Generic, pass.StoreCard} {
		if style != nil {
			count++
		}
	}
	if count != 1 || pass.AuthenticationToken != "" && (len(pass.AuthenticationToken) < 16 || !httpsURL(pass.WebServiceURL)) {
		return nil, ErrInput
	}
	result, err := json.Marshal(pass)
	if err != nil {
		return nil, ErrInput
	}
	if len(pass.Additional) == 0 {
		return result, nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(result, &fields) != nil {
		return nil, ErrInput
	}
	for key, value := range pass.Additional {
		if _, exists := fields[key]; exists {
			return nil, ErrInput
		}
		switch key {
		case "eventTicket", "boardingPass", "coupon", "generic", "storeCard", "webServiceURL", "authenticationToken":
			return nil, ErrInput
		}
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, ErrInput
		}
		fields[key] = encoded
	}
	return json.Marshal(fields)
}

func CreateApplePass(pass ApplePass, certificates AppleCertificates, assets map[string][]byte) ([]byte, error) {
	data, err := appleJSON(pass)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(assets))
	total := len(data)
	for name, data := range assets {
		switch strings.ToLower(name) {
		case "pass.json", "manifest.json", "signature":
			return nil, ErrInput
		}
		total += len(data)
		if !safeEntry(name) || total > maxArchiveBytes {
			return nil, ErrInput
		}
		names = append(names, name)
	}
	slices.Sort(names)
	files := []Entry{{Name: "pass.json", Data: data}}
	manifest := map[string]string{"pass.json": SHA1Hex(data)}
	for _, name := range names {
		data := assets[name]
		files = append(files, Entry{Name: name, Data: data})
		manifest[name] = SHA1Hex(data)
	}
	content, err := json.Marshal(manifest)
	if err != nil {
		return nil, ErrInput
	}
	signature, err := manifestSignature(content, certificates)
	if err != nil {
		return nil, err
	}
	return BuildZip(append(files, Entry{Name: "manifest.json", Data: content}, Entry{Name: "signature", Data: signature}))
}
