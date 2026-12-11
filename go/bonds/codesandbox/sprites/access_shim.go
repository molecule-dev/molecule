package sprites

import (
	"context"
	"encoding/base64"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

// AccessShimPath is the path inside a Sprite where the access(2) EACCES workaround preload is stored.
const AccessShimPath = "/etc/mol/sprites-access-shim.cjs"

// PlatformEnvPath is the path inside a Sprite where platform-managed environment exports are stored.
const PlatformEnvPath = "/etc/mol/env"

// AccessShimSource is the CommonJS preload written to AccessShimPath to work around
// Sprites cold-restore returning EACCES on access(2) existence checks.
const AccessShimSource = `// Sprites access(2) EACCES workaround — REMOVE when Fly fixes cold-restore.
'use strict'
const fs = require('fs')

const origAccessSync = fs.accessSync
const origAccess = fs.access
const origPromisesAccess = fs.promises.access
const origExistsSync = fs.existsSync

const isBuggedEacces = (err) => !!err && err.code === 'EACCES'
const isExistenceCheck = (mode) => mode == null || mode === fs.constants.F_OK

fs.accessSync = function accessSync(path, mode) {
  try {
    return origAccessSync.call(fs, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    fs.statSync(path)
    return undefined
  }
}

fs.access = function access(path, mode, callback) {
  if (typeof mode === 'function') {
    callback = mode
    mode = undefined
  }
  origAccess.call(fs, path, mode, (err) => {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) return callback(err)
    fs.stat(path, (statErr) => callback(statErr ? err : null))
  })
}

fs.promises.access = async function access(path, mode) {
  try {
    return await origPromisesAccess.call(fs.promises, path, mode)
  } catch (err) {
    if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
    await fs.promises.stat(path)
    return undefined
  }
}

fs.existsSync = function existsSync(path) {
  if (origExistsSync.call(fs, path)) return true
  try {
    fs.statSync(path)
    return true
  } catch {
    return false
  }
}
`

// MapSpriteStatus normalizes a Sprites API status string to a core codesandbox.Status.
func MapSpriteStatus(status string) codesandbox.Status {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "running":
		return codesandbox.Running
	case "warm":
		return codesandbox.Sleeping
	case "cold":
		return codesandbox.Stopped
	default:
		return codesandbox.Creating
	}
}

// SpriteNameFor derives a DNS-safe Sprite name from prefix and projectID (<= 63 chars).
func SpriteNameFor(prefix, projectID string) (string, error) {
	safe := strings.Trim(invalidSlug.ReplaceAllString(strings.ToLower(projectID), "-"), "-")
	if safe == "" {
		return "", fmt.Errorf("%w: invalid sprite name for project %q", codesandbox.ErrInput, projectID)
	}
	maxRest := 63 - len(prefix)
	if maxRest <= 0 {
		return "", codesandbox.ErrInput
	}
	if len(safe) > maxRest {
		safe = strings.TrimRight(safe[:maxRest], "-")
	}
	if safe == "" {
		return "", fmt.Errorf("%w: invalid sprite name for project %q", codesandbox.ErrInput, projectID)
	}
	return prefix + safe, nil
}

// RenderPlatformEnv renders a POSIX shell export script for /etc/mol/env.
// Refuses invalid shell identifier names; strips CR/LF and single-quotes values.
func RenderPlatformEnv(env map[string]string) (string, error) {
	var b strings.Builder
	for _, key := range slices.Sorted(maps.Keys(env)) {
		if !envKey.MatchString(key) {
			return "", fmt.Errorf("%w: invalid environment variable name %q", codesandbox.ErrInput, key)
		}
		val := strings.ReplaceAll(strings.ReplaceAll(env[key], "\r", ""), "\n", "")
		escaped := strings.ReplaceAll(val, "'", `'"'"'`)
		b.WriteString("export ")
		b.WriteString(key)
		b.WriteString("='")
		b.WriteString(escaped)
		b.WriteString("'\n")
	}
	return b.String(), nil
}

func buildPlatformEnv(callerEnv map[string]string, extraViteAllowedHosts []string) map[string]string {
	merged := make(map[string]string, len(callerEnv)+2)
	maps.Copy(merged, callerEnv)

	hosts := []string{".sprites.app"}
	for _, h := range extraViteAllowedHosts {
		h = strings.TrimSpace(h)
		if h != "" && !slices.Contains(hosts, h) {
			hosts = append(hosts, h)
		}
	}
	if existing := strings.TrimSpace(merged["VITE_ALLOWED_HOSTS"]); existing != "" {
		for part := range strings.SplitSeq(existing, ",") {
			part = strings.TrimSpace(part)
			if part != "" && !slices.Contains(hosts, part) {
				hosts = append(hosts, part)
			}
		}
	}
	merged["VITE_ALLOWED_HOSTS"] = strings.Join(hosts, ",")

	preload := "--require " + AccessShimPath
	if existing := strings.TrimSpace(merged["NODE_OPTIONS"]); existing != "" {
		if !strings.Contains(existing, AccessShimPath) {
			merged["NODE_OPTIONS"] = existing + " " + preload
		}
	} else {
		merged["NODE_OPTIONS"] = preload
	}
	return merged
}

// ApplyPlatformEnv writes the access shim and /etc/mol/env exports inside the Sprite.
func (s *sandbox) ApplyPlatformEnv(ctx context.Context, callerEnv map[string]string) error {
	merged := buildPlatformEnv(callerEnv, s.provider.config.ExtraViteAllowedHosts)
	rendered, err := RenderPlatformEnv(merged)
	if err != nil {
		return err
	}
	shimB64 := base64.StdEncoding.EncodeToString([]byte(AccessShimSource))
	envB64 := base64.StdEncoding.EncodeToString([]byte(rendered))
	cmd := fmt.Sprintf(
		"mkdir -p /etc/mol && printf %%s '%s' | base64 -d > %s && printf %%s '%s' | base64 -d > %s",
		shimB64, AccessShimPath, envB64, PlatformEnvPath,
	)
	res, err := s.Exec(ctx, cmd, codesandbox.ExecOptions{})
	if err != nil {
		return fmt.Errorf("write /etc/mol platform env: %w", err)
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("%w: failed to write /etc/mol platform env (exit %d): %s", codesandbox.ErrUpstream, res.ExitCode, strings.TrimSpace(res.Stderr))
	}
	return nil
}
