//go:build js

package hellosign

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule esign-hellosign") }
