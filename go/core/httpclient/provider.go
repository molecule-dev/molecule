package httpclient

import (
	"context"
	"net/http"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var defaultClient, _ = NewNative(NativeConfig{})

func SetClient(registry *bond.Registry, client Client) error {
	return bond.Replace(registry, Category, client)
}

// GetClient uses the application's explicit client or the bounded native client.
func GetClient(registry *bond.Registry) Client {
	if client, found := bond.GetSingleton[Client](registry, Category); found {
		return client
	}
	return defaultClient
}

func HasClient(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Client](registry, Category)
	return found
}

func Do(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	return GetClient(registry).Do(ctx, request)
}

func Get(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	request.Method, request.Body = http.MethodGet, nil
	return Do(ctx, registry, request)
}

func Post(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	request.Method = http.MethodPost
	return Do(ctx, registry, request)
}

func Put(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	request.Method = http.MethodPut
	return Do(ctx, registry, request)
}

func Patch(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	request.Method = http.MethodPatch
	return Do(ctx, registry, request)
}

func Delete(ctx context.Context, registry *bond.Registry, request Request) (Response, error) {
	request.Method = http.MethodDelete
	return Do(ctx, registry, request)
}
