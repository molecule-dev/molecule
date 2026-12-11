// Package chi contains the default net/http server adapter.
package chi

import (
	"net/http"
	"time"

	router "github.com/go-chi/chi/v5"
)

// NewRouter returns a standard net/http-compatible router.
func NewRouter() *router.Mux { return router.NewRouter() }

// Server configures a net/http server with bounded header and idle reads.
func Server(address string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              address,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    64 << 10,
	}
}
