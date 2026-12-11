package bullmq

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/cron"
	"github.com/redis/go-redis/v9"
)

func TestBullMQCustomCARedisLive(t *testing.T) {
	directory, endpoint := os.Getenv("MOLECULE_TEST_BULLMQ_NODE_DIR"), os.Getenv("MOLECULE_TEST_BULLMQ_REDIS_URL")
	if directory == "" || endpoint == "" {
		t.Skip("requires the pinned BullMQ runtime and local Redis")
	}
	redisOptions, err := redis.ParseURL(endpoint)
	if err != nil {
		t.Fatal("invalid configured Redis test URL")
	}
	host, _, err := net.SplitHostPort(redisOptions.Addr)
	if err != nil || host != "localhost" && !net.ParseIP(host).IsLoopback() || redisOptions.TLSConfig != nil {
		t.Skip("the dedicated TLS fixture forwards to a plaintext loopback Redis service")
	}
	client := redis.NewClient(redisOptions)
	defer client.Close()
	queue := "go-bullmq-tls-" + uuid.NewString()
	defer removeRedisPrefix(client, queue)
	defer removeRedisPrefix(client, "bull:"+queue)

	certificateHost := httptest.NewTLSServer(http.NotFoundHandler())
	certificate := certificateHost.TLS.Certificates[0]
	certificateHost.Close()
	clientRoots, clientCertificate, clientKey := testClientIdentity(t)
	listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12,
		ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: clientRoots,
	})
	if err != nil {
		t.Fatal("could not start the private Redis TLS listener")
	}
	defer listener.Close()
	go serveRedisTLS(listener, redisOptions.Addr)
	address, err := url.Parse(endpoint)
	if err != nil {
		t.Fatal("could not parse the local Redis connection")
	}
	address.Host = listener.Addr().String()
	rootCA := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate.Certificate[0]})
	options := Config{RedisURL: address.String(), NodeDir: directory, QueueName: queue,
		TLS: &TLSOptions{RootCAPEM: rootCA, ServerName: "example.com", ClientCertPEM: clientCertificate, ClientKeyPEM: clientKey}}
	withoutIdentity := options
	withoutIdentity.TLS = &TLSOptions{RootCAPEM: rootCA, ServerName: options.TLS.ServerName}
	withoutIdentity.RequestTimeout = time.Second
	if unverified, err := New(t.Context(), withoutIdentity); err == nil {
		_ = unverified.Close(t.Context())
		t.Fatal("the mutual TLS listener accepted a worker without a client identity")
	}
	provider, err := New(t.Context(), options)
	if err != nil {
		t.Fatal("the BullMQ worker did not connect through the configured private CA")
	}
	defer provider.Close(t.Context())
	job, err := provider.Schedule(t.Context(), "go-tls-cron", "0 0 1 1 *", func(context.Context) error { return nil }, cron.Options{})
	if err != nil || job != "go-tls-cron" {
		t.Fatal("the authenticated TLS worker could not schedule a Redis job")
	}
	jobs, err := provider.ListContext(t.Context())
	if err != nil || len(jobs) != 1 || jobs[0].ID != job {
		t.Fatal("the private TLS connection could not read the persisted schedule")
	}
	input, err := json.Marshal(map[string]string{"endpoint": address.String(), "queue": queue, "ca": string(rootCA),
		"cert": string(clientCertificate), "key": string(clientKey), "servername": options.TLS.ServerName})
	if err != nil {
		t.Fatal("could not encode the private Redis TLS fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-cron-bullmq';
const {endpoint,queue,ca,cert,key,servername} = JSON.parse(readFileSync(0));
const provider = createProvider({connection:{url:endpoint,tls:{ca,cert,key,servername}},queueName:queue});
try {
  await provider.cancel('go-tls-cron');
  await provider.schedule('go-tls-cron-ts','0 0 1 1 *',async()=>{});
  assert.equal((await provider.list())[0].id,'go-tls-cron-ts');
} finally {
  await provider.close();
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
	command.Stdin = bytes.NewReader(input)
	if err := command.Run(); err != nil {
		t.Fatal("the published BullMQ provider did not share the scheduler through the private CA")
	}
	if err := provider.Cancel("go-tls-cron-ts"); err != nil {
		t.Fatal("the Go worker could not remove the published provider's Redis scheduler through TLS")
	}
}

func testClientIdentity(t *testing.T) (*x509.CertPool, []byte, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("could not generate a synthetic Redis client key")
	}
	issued := time.Now()
	identity := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "go-cron-tls-client"},
		NotBefore: issued.Add(-time.Minute), NotAfter: issued.Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	certificate, err := x509.CreateCertificate(rand.Reader, identity, identity, &key.PublicKey, key)
	if err != nil {
		t.Fatal("could not create the trusted synthetic Redis client identity")
	}
	encodedKey, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal("could not encode the synthetic Redis client key")
	}
	encodedCertificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate})
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(encodedCertificate) {
		t.Fatal("could not trust the synthetic Redis client identity")
	}
	return roots, encodedCertificate, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: encodedKey})
}

func serveRedisTLS(listener net.Listener, address string) {
	for {
		front, err := listener.Accept()
		if err != nil {
			return
		}
		go func() {
			defer front.Close()
			back, err := net.DialTimeout("tcp", address, time.Second)
			if err != nil {
				return
			}
			defer back.Close()
			done := make(chan struct{})
			go func() {
				defer close(done)
				_, _ = io.Copy(front, back)
				_ = front.Close()
			}()
			_, _ = io.Copy(back, front)
			_ = back.Close()
			<-done
		}()
	}
}

func removeRedisPrefix(client *redis.Client, prefix string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	keys := client.Scan(ctx, 0, prefix+":*", 100).Iterator()
	for keys.Next(ctx) {
		if key := keys.Val(); strings.HasPrefix(key, prefix+":") {
			_ = client.Del(ctx, key).Err()
		}
	}
}
