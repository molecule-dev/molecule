//go:build !js

package mysql

import (
	"errors"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
)

// ErrBind means the native prepared statement and supplied values disagree.
var ErrBind = errors.New("mysql: invalid parameter binding")

type binder struct {
	args      []any
	bound     []any
	used      int
	questions int
	server    int
	backslash bool
	ansi      bool
}

func bind(query, mode string, server int, args []any) (string, []any, string, error) {
	modes := "," + mode + ","
	b := binder{args: args, server: server,
		backslash: !strings.Contains(modes, ",NO_BACKSLASH_ESCAPES,"),
		ansi:      strings.Contains(modes, ",ANSI_QUOTES,"),
	}
	var sql, executable strings.Builder
	if err := b.scan(&sql, &executable, query); err != nil {
		return "", nil, "", err
	}
	if b.used != 0 {
		if b.questions != 0 || b.used != len(args) {
			return "", nil, "", ErrBind
		}
		return sql.String(), b.bound, executable.String(), nil
	}
	if b.questions != len(args) {
		return "", nil, "", ErrBind
	}
	return sql.String(), b.bound, executable.String(), nil
}

func (b *binder) scan(output, executable *strings.Builder, text string) error {
	for i := 0; i < len(text); {
		switch {
		case text[i] == '\'' || text[i] == '"' || text[i] == 96:
			escape := b.backslash && (text[i] == '\'' || text[i] == '"' && !b.ansi)
			end := quoteEnd(text, i, escape)
			output.WriteString(text[i:end])
			executable.WriteByte(' ')
			i = end
		case text[i] == '#' || strings.HasPrefix(text[i:], "--") && i+2 < len(text) && text[i+2] <= ' ':
			end := strings.IndexByte(text[i:], '\n')
			if end < 0 {
				end = len(text) - i
			}
			output.WriteString(text[i : i+end])
			executable.WriteByte(' ')
			i += end
		case strings.HasPrefix(text[i:], "/*"):
			end := strings.Index(text[i+2:], "*/")
			if end < 0 {
				output.WriteString(text[i:])
				return nil
			}
			end += i + 2
			if strings.HasPrefix(text[i:], "/*!") {
				sqlStart, version := versionPrefix(text, i+3)
				if version <= b.server {
					output.WriteString(text[i:sqlStart])
					executable.WriteByte(' ')
					if err := b.scan(output, executable, text[sqlStart:end]); err != nil {
						return err
					}
					output.WriteString("*/")
					executable.WriteByte(' ')
					i = end + 2
					continue
				}
			}
			output.WriteString(text[i : end+2])
			executable.WriteByte(' ')
			i = end + 2
		case text[i] == '$' && (i == 0 || !sqlcode.IdentifierByte(text[i-1])):
			end := i + 1
			for end < len(text) && text[end] >= '0' && text[end] <= '9' {
				end++
			}
			if end == i+1 {
				output.WriteByte(text[i])
				executable.WriteByte(text[i])
				i++
				continue
			}
			position, err := strconv.Atoi(text[i+1 : end])
			if err != nil || position < 1 || position > len(b.args) {
				return ErrBind
			}
			b.used = max(b.used, position)
			b.bound = append(b.bound, b.args[position-1])
			output.WriteByte('?')
			executable.WriteByte('?')
			i = end
		case text[i] == '?':
			if b.questions >= len(b.args) {
				return ErrBind
			}
			value := b.args[b.questions]
			b.questions++
			if i+1 < len(text) && text[i+1] == '?' {
				identifier, ok := value.(string)
				if !ok || identifier == "" || strings.ContainsAny(identifier, "\x00\r\n") {
					return ErrBind
				}
				for index, part := range strings.Split(identifier, ".") {
					if part == "" {
						return ErrBind
					}
					if index > 0 {
						output.WriteByte('.')
					}
					output.WriteString("`" + strings.ReplaceAll(part, "`", "``") + "`")
				}
				executable.WriteByte(' ')
				i += 2
				continue
			}
			b.bound = append(b.bound, value)
			output.WriteByte('?')
			executable.WriteByte('?')
			i++
		default:
			output.WriteByte(text[i])
			executable.WriteByte(text[i])
			i++
		}
	}
	return nil
}

func quoteEnd(text string, start int, escape bool) int {
	delimiter := text[start]
	for i := start + 1; i < len(text); i++ {
		if escape && text[i] == '\\' {
			i++
			continue
		}
		if text[i] == delimiter {
			if i+1 < len(text) && text[i+1] == delimiter {
				i++
				continue
			}
			return i + 1
		}
	}
	return len(text)
}

func versionPrefix(text string, start int) (int, int) {
	i := start
	for i < len(text) && text[i] >= '0' && text[i] <= '9' {
		i++
	}
	version, _ := strconv.Atoi(text[start:i])
	return i, version
}
