package sqlite

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/core/database"
)

const isoNow = `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

var ddlReplacements = []struct {
	pattern *regexp.Regexp
	value   string
}{
	{regexp.MustCompile(`(?i)\bDEFAULT\s+gen_random_uuid\(\)`), `DEFAULT (lower(hex(randomblob(16))))`},
	{regexp.MustCompile(`(?i)\bnow\(\)`), isoNow},
	{regexp.MustCompile(`(?i)\bDEFAULT\s+current_timestamp\b`), "DEFAULT " + isoNow},
	{regexp.MustCompile(`(?i)::\s*(?:[a-z_][\w$]*\.)*[a-z_][\w$]*(?:\s+(?:precision|varying)\b)?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s+(?:with|without)\s+time\s+zone\b)?(?:\s*\[\])*`), ""},
	{regexp.MustCompile(`(?i)\s+USING\s+(?:gin|btree|hash|gist)\b`), ""},
	{regexp.MustCompile(`(?i)\bADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b`), "ADD COLUMN"},
	{regexp.MustCompile(`(?i)\bDROP\s+COLUMN\s+IF\s+EXISTS\b`), "DROP COLUMN"},
}

// TranslateDDL converts the PostgreSQL syntax used by Molecule resources into
// SQLite expressions. Conditional column changes are resolved against the live
// schema by RunMigrations before it translates their syntax.
func TranslateDDL(sql string) string {
	var result strings.Builder
	result.Grow(len(sql))
	for span := range sqlcode.Spans(sql) {
		text := span.Text
		if span.Code {
			for _, replacement := range ddlReplacements {
				text = replacement.pattern.ReplaceAllLiteralString(text, replacement.value)
			}
		}
		result.WriteString(text)
	}
	return result.String()
}

const ddlIdentifier = `(?:"(?:""|[^"])+"|[a-z_][a-z_0-9$-]*)`

var conditionalColumn = regexp.MustCompile(`(?i)^ALTER\s+TABLE\s+(` + ddlIdentifier + `)\s+(ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS|DROP\s+COLUMN\s+IF\s+EXISTS)\s+(` + ddlIdentifier + `)`)

func executeDDL(ctx context.Context, tx database.Transaction, sql string) error {
	var pending strings.Builder
	for statement := range sqlcode.Statements(sql) {
		original := sql[statement.CodeOffset:statement.End]
		action := conditionalColumn.FindStringSubmatch(original)
		if action != nil {
			inspection, ok := tx.(database.SchemaInspector)
			if !ok {
				return errors.New("sqlite: cannot inspect columns within the migration transaction")
			}
			// Earlier commands in the file may have created or changed this table.
			if pending.Len() > 0 {
				if _, err := tx.Exec(ctx, TranslateDDL(pending.String())); err != nil {
					return err
				}
				pending.Reset()
			}
			columns, err := inspection.TableColumns(ctx, unquoteIdentifier(action[1]))
			if err != nil {
				return err
			}
			column := unquoteIdentifier(action[3])
			exists := slices.ContainsFunc(columns, func(name string) bool { return strings.EqualFold(name, column) })
			add := strings.EqualFold(action[2][:3], "ADD")
			if len(columns) > 0 && add == exists {
				continue
			}
		}
		pending.WriteString(sql[statement.Offset:statement.End])
	}
	if pending.Len() == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, TranslateDDL(pending.String()))
	return err
}

func unquoteIdentifier(value string) string {
	if value[0] == '"' {
		return strings.ReplaceAll(value[1:len(value)-1], `""`, `"`)
	}
	return value
}
