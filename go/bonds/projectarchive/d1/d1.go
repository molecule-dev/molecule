// Package d1 captures and restores declared Cloudflare D1 databases through Wrangler.
package d1

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "d1"

type Config struct {
	DatabaseNames func(context.Context, string) ([]string, error)
	Wrangler      string
	// ConfigFile and Environment are trusted deployment selectors.
	ConfigFile  string
	Environment string
	Local       bool
	AccountID   string
	APIToken    string
	Run         dumptool.Runner
	Limit       dumptool.Limit
}

type Provider struct {
	config     Config
	projectDir string
}

var _ projectarchive.ExternalStateProvider = (*Provider)(nil)

var nameSyntax = regexp.MustCompile("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")

func New(config Config) (*Provider, error) {
	if config.DatabaseNames == nil || config.ConfigFile != "" && !filepath.IsAbs(config.ConfigFile) ||
		config.Environment != "" && !nameSyntax.MatchString(config.Environment) ||
		strings.ContainsAny(config.AccountID+config.APIToken, "\x00\r\n") {
		return nil, projectarchive.ErrInput
	}
	limit, err := config.Limit.Resolve()
	if err != nil {
		return nil, err
	}
	config.Limit = limit
	if config.Wrangler == "" {
		config.Wrangler = "wrangler"
	}
	var projectDir string
	if config.Local {
		if config.ConfigFile != "" {
			projectDir = filepath.Dir(config.ConfigFile)
		} else if projectDir, err = os.Getwd(); err != nil {
			return nil, projectarchive.ErrInput
		}
	}
	return &Provider{config: config, projectDir: projectDir}, nil
}

func (*Provider) Kind() string { return Kind }

func (p *Provider) names(ctx context.Context, project string) ([]string, error) {
	if strings.TrimSpace(project) == "" {
		return nil, projectarchive.ErrInput
	}
	result, err := p.config.DatabaseNames(ctx, project)
	if err != nil || result == nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, projectarchive.ErrInput
	}
	seen := map[string]bool{}
	for _, name := range result {
		if !nameSyntax.MatchString(name) || seen[name] {
			return nil, projectarchive.ErrInput
		}
		seen[name] = true
	}
	return result, nil
}

func (p *Provider) invocation(action, name, directory, option, path string) dumptool.Invocation {
	args := []string{"d1", action, name}
	if p.config.Local {
		args = append(args, "--local")
		// Wrangler locates its local database store relative to its project.
		// Archive output and extracted files may reside in separate directories.
		directory = p.projectDir
	} else {
		args = append(args, "--remote")
	}
	if p.config.ConfigFile != "" {
		args = append(args, "--config", p.config.ConfigFile)
	}
	if p.config.Environment != "" {
		args = append(args, "--env", p.config.Environment)
	}
	args = append(args, option, path)
	environment := []string{"CI=1", "WRANGLER_SEND_METRICS=false"}
	if !p.config.Local {
		credentials := []struct{ key, value string }{{"CLOUDFLARE_ACCOUNT_ID", p.config.AccountID}, {"CLOUDFLARE_API_TOKEN", p.config.APIToken}}
		for _, credential := range credentials {
			value := credential.value
			if value == "" {
				value = os.Getenv(credential.key)
			}
			if value != "" {
				environment = append(environment, credential.key+"="+value)
			}
		}
	}
	return dumptool.Invocation{Program: p.config.Wrangler, Args: args, Directory: directory, Environment: environment}
}

func member(name string) string { return "database/d1/" + dumptool.EncodeSegment(name) + ".sql" }

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	if !filepath.IsAbs(input.WorkDir) {
		return projectarchive.ExternalCapture{}, projectarchive.ErrInput
	}
	names, err := p.names(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	result := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	for _, name := range names {
		content, err := p.export(ctx, input.WorkDir, name)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		label := "database"
		result.Parts = append(result.Parts, projectarchive.Part{
			Path: member(name), Content: content, Kind: &label, Meta: map[string]string{"engine": Kind, "source": name},
		})
		result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: Kind, ID: name, Part: member(name)})
	}
	return result, nil
}

func (p *Provider) export(ctx context.Context, work, name string) ([]byte, error) {
	directory, err := os.MkdirTemp(work, ".molecule-d1-")
	if err != nil {
		return nil, dumptool.ErrData
	}
	defer os.RemoveAll(directory)
	file := filepath.Join(directory, "export.sql")
	command := p.invocation("export", name, work, "--output", file)
	if err := dumptool.Execute(ctx, p.config.Run, p.config.Limit, command); err != nil {
		return nil, err
	}
	opened, err := dumptool.OpenDump(file, p.config.Limit.MaxBytes)
	if err != nil {
		return nil, err
	}
	defer opened.Close()
	data, err := io.ReadAll(io.LimitReader(opened, p.config.Limit.MaxBytes+1))
	if err != nil || len(data) == 0 {
		return nil, dumptool.ErrData
	}
	if int64(len(data)) > p.config.Limit.MaxBytes {
		return nil, dumptool.ErrTooLarge
	}
	return data, nil
}

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	names, err := p.names(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	if len(input.Records) == 0 {
		return nil
	}
	if input.PartPath == nil {
		return projectarchive.ErrInput
	}
	type restore struct{ name, path string }
	plan := make([]restore, 0, len(input.Records))
	seen := map[string]bool{}
	for _, record := range input.Records {
		if !slices.Contains(names, record.ID) || seen[record.ID] || record.Kind != Kind || record.Part != member(record.ID) {
			return projectarchive.ErrInput
		}
		path, err := input.PartPath(record.Part)
		if err != nil {
			return projectarchive.ErrInput
		}
		file, err := dumptool.OpenDump(path, p.config.Limit.MaxBytes)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return dumptool.ErrData
		}
		seen[record.ID] = true
		plan = append(plan, restore{record.ID, path})
	}
	for _, task := range plan {
		command := p.invocation("execute", task.name, filepath.Dir(task.path), "--file", task.path)
		if err := dumptool.Execute(ctx, p.config.Run, p.config.Limit, command); err != nil {
			return err
		}
	}
	return nil
}
