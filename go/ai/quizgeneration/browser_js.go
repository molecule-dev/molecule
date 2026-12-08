//go:build js && wasm

package quizgeneration

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-quiz-generation") }
