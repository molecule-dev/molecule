package pglite

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"path/filepath"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

//go:embed datadir.mjs
var nodeProgram string

// NodeConfig uses PGlite from a trusted, deployment-owned node_modules directory.
// Quiesce must keep every other instance closed until the callback returns.
type NodeConfig struct {
	ModulesDir string
	Quiesce    func(context.Context, string, func(context.Context) error) error
	Limit      dumptool.Limit
}

type NodeEngine struct {
	config NodeConfig
}

var _ Engine = (*NodeEngine)(nil)

func NewNodeEngine(config NodeConfig) (*NodeEngine, error) {
	if !filepath.IsAbs(config.ModulesDir) || config.Quiesce == nil {
		return nil, projectarchive.ErrInput
	}
	limit, err := config.Limit.Resolve()
	if err != nil {
		return nil, err
	}
	config.Limit = limit
	return &NodeEngine{config}, nil
}

type nodeMetadata struct {
	Tables  map[string]string `json:"tables"`
	Version string            `json:"version"`
}

func (e *NodeEngine) invoke(ctx context.Context, action, directory string, stdin []byte) ([]byte, error) {
	return dumptool.Capture(ctx, nil, e.config.Limit, dumptool.Invocation{
		Program: "node", Directory: e.config.ModulesDir,
		Args: []string{"--input-type=module", "-e", nodeProgram, action, directory}, Stdin: bytes.NewReader(stdin),
	})
}

func (e *NodeEngine) Dump(ctx context.Context, directory string) (Dump, error) {
	ctx, cancel := context.WithTimeout(ctx, e.config.Limit.Timeout)
	defer cancel()
	dump := Dump{}
	err := e.config.Quiesce(ctx, directory, func(ctx context.Context) error {
		if !filepath.IsAbs(directory) || !dataDirectory(directory) {
			return dumptool.ErrData
		}
		output, err := e.invoke(ctx, "dump", directory, nil)
		if err != nil {
			return err
		}
		metadata, content, found := bytes.Cut(output, []byte("\n"))
		header := nodeMetadata{}
		if !found || len(content) == 0 || json.Unmarshal(metadata, &header) != nil || header.Tables == nil || header.Version == "" {
			return dumptool.ErrData
		}
		dump = Dump{Contents: content, Tables: header.Tables, Version: header.Version}
		return nil
	})
	if err == nil && len(dump.Contents) == 0 {
		return Dump{}, dumptool.ErrData
	}
	return dump, err
}

func (e *NodeEngine) Load(ctx context.Context, directory string, contents []byte) (map[string]string, error) {
	if directory != "" && (!filepath.IsAbs(directory) || !emptyTarget(directory)) {
		return nil, projectarchive.ErrInput
	}
	if !validDataTar(contents) {
		return nil, dumptool.ErrData
	}
	output, err := e.invoke(ctx, "load", directory, contents)
	if err != nil {
		return nil, err
	}
	header := nodeMetadata{}
	if err := json.Unmarshal(output, &header); err != nil || header.Tables == nil {
		return nil, dumptool.ErrData
	}
	return header.Tables, nil
}
