package bullmq

import (
	"context"
	_ "embed"
	"errors"

	"github.com/molecule-dev/molecule/go/internal/bullmqbridge"
)

//go:embed bridge.mjs
var bridgeScript string

var errBridge = errors.New("bullmq cron: Redis or the runtime is unavailable")

type cronResult struct {
	Paused  bool `json:"paused"`
	Removed bool `json:"removed"`
	Jobs    []struct {
		Paused bool  `json:"paused"`
		Next   int64 `json:"next"`
	} `json:"jobs"`
}

type response = bullmqbridge.Reply[cronResult]
type bridge = bullmqbridge.Process[cronResult]

type bridgeTransport interface {
	Invoke(context.Context, map[string]any) (response, error)
	Write(context.Context, any) error
}

func startBridge(life context.Context, dir string, onTick func(string, string), onError func(string)) (*bridge, error) {
	process, err := bullmqbridge.Start[cronResult](life, dir, bridgeScript, 16<<10, 64<<10, onTick, onError)
	if err != nil {
		return nil, errBridge
	}
	return process, nil
}
