package webhook

import "testing"

func TestWebhookSignature(t *testing.T) {
	key := []byte("Jefe")
	data := []byte("what do ya want for nothing?")
	const expected = "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
	signature := Sign(data, key)
	if signature != expected || !Verify(data, key, signature) || Verify(data[:len(data)-1], key, signature) ||
		Verify(data, nil, signature) || Verify(data, key, "invalid") {
		t.Fatal("HMAC signature validation failed")
	}
}
