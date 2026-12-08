package relational

import (
	"context"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

type Config struct {
	DatabaseURLs func(context.Context, string) ([]string, error)
	Run          dumptool.Runner
	Limit        dumptool.Limit
}

type Connection struct {
	Database string
	Host     string
	Port     string
	User     string
	Password string
	Query    url.Values
}

type Definition struct {
	Kind    string
	Suffix  string
	Parse   func(string) (Connection, error)
	Dump    func(Connection) dumptool.Invocation
	Restore func(Connection) dumptool.Invocation
}

type Provider struct {
	config     Config
	definition Definition
}

var databaseName = regexp.MustCompile("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")

func Parse(raw string, defaultPort string, schemes ...string) (Connection, error) {
	address, err := url.Parse(raw)
	if err != nil || address.Hostname() == "" || address.Fragment != "" || address.User == nil {
		return Connection{}, projectarchive.ErrInput
	}
	var allowed bool
	for _, schema := range schemes {
		if schema == address.Scheme {
			allowed = true
			break
		}
	}
	name := strings.TrimPrefix(address.Path, "/")
	if !allowed || !databaseName.MatchString(name) || !safeConnectionField(address.Hostname()) ||
		address.User.Username() == "" || !safeConnectionField(address.User.Username()) {
		return Connection{}, projectarchive.ErrInput
	}
	password, _ := address.User.Password()
	if !safeConnectionField(password) {
		return Connection{}, projectarchive.ErrInput
	}
	port := address.Port()
	if port == "" {
		port = defaultPort
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return Connection{}, projectarchive.ErrInput
	}
	query, err := url.ParseQuery(address.RawQuery)
	if err != nil {
		return Connection{}, projectarchive.ErrInput
	}
	return Connection{Database: name, Host: address.Hostname(), Port: port, User: address.User.Username(), Password: password, Query: query}, nil
}

func safeConnectionField(value string) bool {
	return len(value) <= 2048 && !strings.ContainsAny(value, "\x00\r\n")
}

func New(config Config, definition Definition) (*Provider, error) {
	if config.DatabaseURLs == nil {
		return nil, projectarchive.ErrInput
	}
	limit, err := config.Limit.Resolve()
	if err != nil {
		return nil, err
	}
	config.Limit = limit
	return &Provider{config: config, definition: definition}, nil
}

func (p *Provider) Kind() string { return p.definition.Kind }

func (p *Provider) connections(ctx context.Context, project string) ([]Connection, error) {
	if strings.TrimSpace(project) == "" {
		return nil, projectarchive.ErrInput
	}
	raw, err := p.config.DatabaseURLs(ctx, project)
	if err != nil || raw == nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, projectarchive.ErrInput
	}
	configured := make([]Connection, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, value := range raw {
		connection, err := p.definition.Parse(value)
		if err != nil || seen[connection.Database] {
			return nil, projectarchive.ErrInput
		}
		seen[connection.Database] = true
		configured = append(configured, connection)
	}
	return configured, nil
}

func (p *Provider) member(id string) string {
	return "database/" + p.Kind() + "/" + dumptool.EncodeSegment(id) + p.definition.Suffix
}

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	if !filepath.IsAbs(input.WorkDir) {
		return projectarchive.ExternalCapture{}, projectarchive.ErrInput
	}
	connections, err := p.connections(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	result := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	for _, connection := range connections {
		command := p.definition.Dump(connection)
		command.Directory = input.WorkDir
		data, err := dumptool.Capture(ctx, p.config.Run, p.config.Limit, command)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		member := p.member(connection.Database)
		label := "database"
		result.Parts = append(result.Parts, projectarchive.Part{Path: member, Content: data, Kind: &label,
			Meta: map[string]string{"engine": p.Kind(), "database": connection.Database}})
		result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: p.Kind(), ID: connection.Database, Part: member})
	}
	return result, nil
}

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	connections, err := p.connections(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	if len(input.Records) == 0 {
		return nil
	}
	if input.PartPath == nil {
		return projectarchive.ErrInput
	}
	byID := make(map[string]Connection, len(connections))
	for _, connection := range connections {
		byID[connection.Database] = connection
	}
	type transfer struct {
		target Connection
		file   string
	}
	plan := make([]transfer, 0, len(input.Records))
	seen := make(map[string]bool, len(input.Records))
	for _, record := range input.Records {
		target, ok := byID[record.ID]
		if !ok || seen[record.ID] || record.Kind != p.Kind() || record.Part != p.member(record.ID) {
			return projectarchive.ErrInput
		}
		location, err := input.PartPath(record.Part)
		if err != nil {
			return projectarchive.ErrInput
		}
		file, err := dumptool.OpenDump(location, p.config.Limit.MaxBytes)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return dumptool.ErrData
		}
		seen[record.ID] = true
		plan = append(plan, transfer{target, location})
	}
	for _, task := range plan {
		command := p.definition.Restore(task.target)
		command.Directory = filepath.Dir(task.file)
		if err := dumptool.Restore(ctx, p.config.Run, p.config.Limit, command, task.file); err != nil {
			return err
		}
	}
	return nil
}
