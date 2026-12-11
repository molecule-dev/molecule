//go:build js && wasm

package vllmomni

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-image-generation-vllm-omni") }
