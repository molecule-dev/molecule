package webcrypto_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/encryption/webcrypto"
)

func TestWebCryptoAESKeyring(t *testing.T) {
	first, next := strings.Repeat("01", 32), strings.Repeat("A0", 32)
	version := uint16(0)
	p, err := webcrypto.New(webcrypto.Config{Key: first, KeyVersion: &version, PriorKeys: []webcrypto.Key{{Version: 3, Key: next}}})
	if err != nil {
		t.Fatal(err)
	}
	old, err := p.Encrypt("", "go-aad")
	if err != nil || !strings.HasPrefix(old, "v0:") || !strings.HasSuffix(old, ":") {
		t.Fatalf("empty ciphertext shape failed: %v", err)
	}
	if _, err := p.Decrypt(old, "wrong"); err == nil {
		t.Fatal("ciphertext verified with different associated data")
	}
	if _, err := p.Decrypt(strings.ToUpper(old), "go-aad"); err == nil {
		t.Fatal("accepted a noncanonical wire encoding")
	}
	if err := p.Rotate(first, next); err != nil {
		t.Fatal(err)
	}
	if current, err := p.Encrypt("new", "go-aad"); err != nil || !strings.HasPrefix(current, "v4:") {
		t.Fatalf("rotation did not activate the next version: %v", err)
	}
	if result, err := p.Decrypt(old, "go-aad"); err != nil || result != "" {
		t.Fatalf("rotation lost a historical version: %v", err)
	}
	if hash := p.Hash("go-text"); !p.Verify("go-text", hash) || p.Verify("go-text", strings.ToUpper(hash)) {
		t.Fatal("unexpected digest verification")
	}
	if _, err := webcrypto.New(webcrypto.Config{Key: first, PriorKeys: []webcrypto.Key{{Version: 3, Key: next}, {Version: 3, Key: next}}}); err == nil {
		t.Fatal("accepted duplicate prior versions")
	}
}

func TestWebCryptoAESNodeInterop(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("MOLECULE_TEST_NODE_CRYPTO") != "" {
			t.Fatal("Node.js is required for Web Crypto interoperability")
		}
		t.Skip("Node.js is unavailable")
	}
	key, context, plain := strings.Repeat("67", 32), "go-cipher-aad", "go-Porté🙂"
	p, err := webcrypto.New(webcrypto.Config{Key: key})
	if err != nil {
		t.Fatal(err)
	}
	value, err := p.Encrypt(plain, context)
	if err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal([]string{key, context, plain, value})
	command := exec.CommandContext(t.Context(), node, "--input-type=module", "-e", `
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [hexKey, context, plain, ciphertext] = JSON.parse(readFileSync(0, 'utf8'));
const subtle = webcrypto.subtle;
const key = await subtle.importKey('raw', Buffer.from(hexKey, 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
const [version, ivHex, tagHex, dataHex] = ciphertext.split(':');
const additionalData = Buffer.from(context);
const verified = await subtle.decrypt({name: 'AES-GCM', iv: Buffer.from(ivHex, 'hex'), additionalData}, key, Buffer.from(dataHex + tagHex, 'hex'));
if (version !== 'v1' || Buffer.from(verified).toString('utf8') !== plain) process.exit(2);
const iv = webcrypto.getRandomValues(new Uint8Array(12));
const sealed = Buffer.from(await subtle.encrypt({name: 'AES-GCM', iv, additionalData}, key, Buffer.from(plain)));
process.stdout.write(['v1', Buffer.from(iv).toString('hex'), sealed.subarray(-16).toString('hex'), sealed.subarray(0, -16).toString('hex')].join(':'));
`)
	command.Stdin = strings.NewReader(string(input))
	output, err := command.Output()
	if err != nil {
		t.Fatalf("Node AES-GCM interoperability check failed: %v", err)
	}
	if text, err := p.Decrypt(string(output), context); err != nil || text != plain {
		t.Fatalf("native provider could not open Node AES-GCM ciphertext: %v", err)
	}
}
