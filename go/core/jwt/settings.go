package jwt

import (
	"context"
	"os"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/logger"
)

type Algorithm string

const (
	RS256 Algorithm = "RS256"
	RS384 Algorithm = "RS384"
	RS512 Algorithm = "RS512"
	HS256 Algorithm = "HS256"
	HS384 Algorithm = "HS384"
	HS512 Algorithm = "HS512"
	ES256 Algorithm = "ES256"
	ES384 Algorithm = "ES384"
	ES512 Algorithm = "ES512"
	PS256 Algorithm = "PS256"
	PS384 Algorithm = "PS384"
	PS512 Algorithm = "PS512"
)

const (
	DefaultExpiration = 7 * 24 * time.Hour
	DefaultRefresh    = time.Hour
)

func (algorithm Algorithm) Valid() bool {
	switch algorithm {
	case RS256, RS384, RS512, HS256, HS384, HS512, ES256, ES384, ES512, PS256, PS384, PS512:
		return true
	}
	return false
}

type Settings struct {
	Algorithm  Algorithm
	Expiration time.Duration
	Refresh    time.Duration
}

// SettingsFromEnv reads the current application's JWT defaults without reading any key values.
func SettingsFromEnv(log logger.Logger) Settings {
	algorithm := Algorithm(os.Getenv("JWT_ALGORITHM"))
	if !algorithm.Valid() {
		if algorithm != "" && log != nil {
			log.Log(context.Background(), logger.Warn, "JWT_ALGORITHM is unsupported. RS256 will be used.")
		}
		algorithm = RS256
	}
	return Settings{
		Algorithm:  algorithm,
		Expiration: durationFromEnv("JWT_EXPIRES_TIME", DefaultExpiration),
		Refresh:    durationFromEnv("JWT_REFRESH_TIME", DefaultRefresh),
	}
}

func durationFromEnv(name string, fallback time.Duration) time.Duration {
	const maxSeconds = int64((1<<63 - 1) / time.Second)
	seconds, err := strconv.ParseInt(os.Getenv(name), 10, 64)
	if err != nil || seconds <= 0 || seconds > maxSeconds {
		return fallback
	}
	return time.Duration(seconds) * time.Second
}
