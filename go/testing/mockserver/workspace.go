package mockserver

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
)

var appSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// ResolveFixturesPath locates an app's fixtures in the Molecule aggregate workspace.
func ResolveFixturesPath(appType, start string) (string, error) {
	if !appSlug.MatchString(appType) {
		return "", errors.New("mock server: use a valid app type or an explicit fixtures path")
	}
	if start == "" {
		var err error
		start, err = os.Getwd()
		if err != nil {
			return "", err
		}
	}
	dir, err := filepath.Abs(start)
	if err != nil {
		return "", err
	}
	for range 10 {
		if directory(filepath.Join(dir, "molecule")) && directory(filepath.Join(dir, "mlcl")) {
			candidate := filepath.Join(dir, "mlcl", "templates", "apps", appType, "api", "fixtures")
			if directory(candidate) {
				return candidate, nil
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return "", errors.New("mock server: no workspace fixtures for this app type; supply --fixtures-path")
}

func directory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
