//go:build !js

package mysql

import (
	"errors"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

// ErrUnsupportedDDL reports a construct whose semantics would change in MySQL.
var ErrUnsupportedDDL = errors.New("mysql: migration uses an unsupported SQL feature")

type migrationStatement struct {
	sql       string
	skipError uint16
}

const ddlIdentifier = "(?:`[A-Za-z_][A-Za-z0-9_-]*`|\"[A-Za-z_][A-Za-z0-9_-]*\"|[A-Za-z_][A-Za-z0-9_]*)"
const foreignAction = `(?:CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION)`

var (
	createTableDDL     = regexp.MustCompile(`(?i)^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?` + ddlIdentifier + `\s*\(`)
	columnDDL          = regexp.MustCompile(`(?i)^\s*(` + ddlIdentifier + `)\s+(\w+)(?:\s*\(\s*(\d+)\s*\))?`)
	referencesDDL      = regexp.MustCompile(`(?i)\bREFERENCES\s+` + ddlIdentifier + `\s*\(\s*` + ddlIdentifier + `\s*\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+` + foreignAction + `){0,2}`)
	inlineReferenceDDL = regexp.MustCompile(`(?i)\bREFERENCES\b`)
	indexDDL           = regexp.MustCompile(`(?i)^CREATE\s+(UNIQUE\s+)?INDEX\s+`)
	whereDDL           = regexp.MustCompile(`(?i)\bWHERE\b`)
	unsafeFKDDL        = regexp.MustCompile(`(?i)\bON\s+(?:DELETE|UPDATE)\s+SET\s+DEFAULT\b`)
	addColumnDDL       = regexp.MustCompile(`(?i)^(ALTER\s+TABLE\s+` + ddlIdentifier + `\s+ADD\s+COLUMN)\s+IF\s+NOT\s+EXISTS\b`)
	dropColumnDDL      = regexp.MustCompile(`(?i)^(ALTER\s+TABLE\s+` + ddlIdentifier + `\s+DROP\s+COLUMN)\s+IF\s+EXISTS\b`)
	makeIndexDDL       = regexp.MustCompile(`(?i)^(CREATE\s+(?:UNIQUE\s+)?INDEX)\s+IF\s+NOT\s+EXISTS\b`)
	castDDL            = regexp.MustCompile(`(?i)::\s*(?:[A-Za-z_][\w$]*\.)*[A-Za-z_][\w$]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\s*\])*`)
	uuidTypeDDL        = regexp.MustCompile(`(?i)\bUUID\b(?:\s*\()?`)
	uuidDefaultDDL     = regexp.MustCompile(`(?i)\bDEFAULT\s+gen_random_uuid\(\)`)
	timeTypeDDL        = regexp.MustCompile(`(?i)\bTIMESTAMPTZ\b`)
	jsonTypeDDL        = regexp.MustCompile(`(?i)\bJSONB\b`)
	bytesTypeDDL       = regexp.MustCompile(`(?i)\bBYTEA\b`)
	indexMethodDDL     = regexp.MustCompile(`(?i)\s+USING\s+(?:GIN|BTREE|HASH|GIST)\b`)
	currentDDL         = regexp.MustCompile(`(?i)\bDEFAULT\s+(CURRENT_DATE|CURRENT_TIME)\b`)
	defaultTailDDL     = regexp.MustCompile(`(?i)\bDEFAULT\s*$`)
)

func compileMySQLMigration(script string) ([]migrationStatement, error) {
	if err := transaction.CheckSQL(script); err != nil {
		return nil, err
	}
	var plan []migrationStatement
	for statement := range sqlcode.Statements(script) {
		sql := script[statement.CodeOffset:statement.End]
		command := sqlcode.FirstWord(statement.Command)
		switch command {
		case "USE", "SET", "LOCK", "UNLOCK", "DELIMITER":
			return nil, errors.Join(ErrUnsupportedDDL, errors.New("migration cannot change the connection or database session"))
		}
		if unsafeFKDDL.MatchString(statement.Command) {
			return nil, errors.Join(ErrUnsupportedDDL, errors.New("foreign-key SET DEFAULT action"))
		}
		compiled := migrationStatement{}
		if head := indexDDL.FindStringSubmatch(statement.Command); head != nil {
			if predicate := whereDDL.FindStringIndex(sqlMask(sql, false)); predicate != nil {
				if strings.TrimSpace(head[1]) != "" {
					return nil, errors.Join(ErrUnsupportedDDL, errors.New(string(database.UniquePartialIndex)))
				}
				sql = strings.TrimSpace(sql[:predicate[0]]) + ";"
			}
			sql = mapDDL(sql, func(code string) string { return indexMethodDDL.ReplaceAllString(code, "") })
		}
		switch {
		case addColumnDDL.MatchString(sql):
			sql, compiled.skipError = addColumnDDL.ReplaceAllString(sql, "$1"), 1060
		case dropColumnDDL.MatchString(sql):
			sql, compiled.skipError = dropColumnDDL.ReplaceAllString(sql, "$1"), 1091
		case makeIndexDDL.MatchString(sql):
			sql, compiled.skipError = makeIndexDDL.ReplaceAllString(sql, "$1"), 1061
		}
		sql = mapDDL(sql, translateTypes)
		if tableHead := createTableDDL.FindStringIndex(sql); tableHead != nil {
			var err error
			sql, err = translateMySQLCreateTable(sql, tableHead[1])
			if err != nil {
				return nil, err
			}
		}
		compiled.sql = sql
		plan = append(plan, compiled)
	}
	return plan, nil
}

func translateTypes(code string) string {
	code = castDDL.ReplaceAllString(code, "")
	code = uuidTypeDDL.ReplaceAllStringFunc(code, func(token string) string {
		if strings.HasSuffix(token, "(") {
			return token
		}
		return "CHAR(36)"
	})
	code = uuidDefaultDDL.ReplaceAllString(code, "DEFAULT (UUID())")
	code = timeTypeDDL.ReplaceAllString(code, "TIMESTAMP")
	code = jsonTypeDDL.ReplaceAllString(code, "JSON")
	code = bytesTypeDDL.ReplaceAllString(code, "LONGBLOB")
	return currentDDL.ReplaceAllString(code, "DEFAULT ($1)")
}

func translateMySQLCreateTable(sql string, bodyStart int) (string, error) {
	mask := sqlMask(sql, false)
	depth, start := 0, bodyStart
	var columns, foreignKeys []string
	for index := bodyStart; index < len(mask); index++ {
		switch mask[index] {
		case '(':
			depth++
		case ')':
			if depth == 0 {
				column, foreignKey, err := translateMySQLColumn(sql[start:index])
				if err != nil {
					return "", err
				}
				columns = append(columns, column)
				if foreignKey != "" {
					foreignKeys = append(foreignKeys, foreignKey)
				}
				return sql[:bodyStart] + strings.Join(append(columns, foreignKeys...), ", ") + sql[index:], nil
			}
			depth--
		case ',':
			if depth == 0 {
				column, foreignKey, err := translateMySQLColumn(sql[start:index])
				if err != nil {
					return "", err
				}
				columns = append(columns, column)
				if foreignKey != "" {
					foreignKeys = append(foreignKeys, foreignKey)
				}
				start = index + 1
			}
		}
	}
	return "", errors.New("mysql: unclosed CREATE TABLE column list")
}

func translateMySQLColumn(definition string) (string, string, error) {
	visible := sqlMask(definition, true)
	fields := columnDDL.FindStringSubmatch(visible)
	if fields == nil {
		return definition, "", nil
	}
	switch strings.ToUpper(fields[1]) {
	case "PRIMARY", "FOREIGN", "UNIQUE", "CONSTRAINT", "CHECK", "KEY", "INDEX":
		return definition, "", nil
	}
	if location := referencesDDL.FindStringIndex(visible); location != nil {
		fk := "FOREIGN KEY (" + fields[1] + ") " + definition[location[0]:location[1]]
		definition = definition[:location[0]] + definition[location[1]:]
		return wrapMySQLDefault(definition, fields[2]), fk, nil
	}
	if inlineReferenceDDL.MatchString(sqlMask(definition, false)) {
		return "", "", errors.Join(ErrUnsupportedDDL, errors.New("unrecognized inline foreign-key syntax"))
	}
	return wrapMySQLDefault(definition, fields[2]), "", nil
}

// SQLCapabilities reports the migration features the active bond can preserve.
func (*Pool) SQLCapabilities() database.SQLCapabilities {
	return database.SQLCapabilities{
		database.ForeignKeyAction: {Support: database.SQLNative,
			Note: "MySQL enforces supported referential actions using table-level constraints."},
		database.PartialIndex: {Support: database.SQLTranslated,
			Note: "MySQL creates a full non-unique index on the same columns."},
		database.UniquePartialIndex: {Support: database.SQLUnsupported,
			Note: "MySQL cannot preserve a uniqueness constraint scoped to a predicate."},
	}
}

func wrapMySQLDefault(definition, columnType string) string {
	switch strings.ToUpper(columnType) {
	case "TEXT", "TINYTEXT", "MEDIUMTEXT", "LONGTEXT", "BLOB", "TINYBLOB", "MEDIUMBLOB", "LONGBLOB", "JSON":
	default:
		return definition
	}
	for span := range sqlcode.Spans(definition) {
		if !span.Code && strings.HasPrefix(span.Text, "'") && defaultTailDDL.MatchString(sqlMask(definition[:span.Offset], false)) {
			end := span.Offset + len(span.Text)
			return definition[:span.Offset] + "(" + span.Text + ")" + definition[end:]
		}
	}
	return definition
}

func sqlMask(input string, keepIdentifiers bool) string {
	visible := []byte(input)
	for span := range sqlcode.Spans(input) {
		if span.Code || keepIdentifiers && (strings.HasPrefix(span.Text, "\"") || strings.HasPrefix(span.Text, "`")) {
			continue
		}
		for index := span.Offset; index < span.Offset+len(span.Text); index++ {
			if visible[index] != '\n' {
				visible[index] = ' '
			}
		}
	}
	return string(visible)
}

func mapDDL(input string, convert func(string) string) string {
	var result strings.Builder
	result.Grow(len(input))
	for span := range sqlcode.Spans(input) {
		if span.Code {
			result.WriteString(convert(span.Text))
		} else {
			result.WriteString(span.Text)
		}
	}
	return result.String()
}
