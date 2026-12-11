//go:build js

package sendgrid

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule emails-sendgrid") }
