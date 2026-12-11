//go:build js

package supabase

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule external-auth-supabase") }
