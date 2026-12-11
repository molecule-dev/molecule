package csv

import (
	"bytes"
	"context"
	standardcsv "encoding/csv"
	"errors"
	"io"
	"slices"

	"github.com/molecule-dev/molecule/go/core/database"
)

var (
	ErrByteLimit = errors.New("import/export: CSV exceeds the configured byte limit")
	ErrRowLimit  = errors.New("import/export: input exceeds the configured row limit")
)

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(output []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(output)
}

func parse(ctx context.Context, source io.Reader, config Config) ([]database.Record, error) {
	if source == nil {
		return nil, errors.New("import/export: CSV reader required")
	}
	data, err := io.ReadAll(io.LimitReader(contextReader{ctx, source}, config.MaxImportBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > config.MaxImportBytes {
		return nil, ErrByteLimit
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	reader := standardcsv.NewReader(bytes.NewReader(data))
	reader.Comma, reader.FieldsPerRecord = config.Delimiter, -1
	var header []string
	result := []database.Record{}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		values, err := reader.Read()
		if errors.Is(err, io.EOF) {
			return result, nil
		}
		if err != nil {
			return nil, err
		}
		if !slices.ContainsFunc(values, func(value string) bool { return value != "" }) {
			continue
		}
		if header == nil {
			seen := make(map[string]bool, len(values))
			for _, column := range values {
				if column == "" || seen[column] {
					return nil, errors.New("import/export: headers must be unique and nonempty")
				}
				seen[column] = true
			}
			header = values
			continue
		}
		if len(result) == config.MaxImportRows {
			return nil, ErrRowLimit
		}
		row := make(database.Record, len(header))
		for i, column := range header {
			value := ""
			if i < len(values) {
				value = values[i]
			}
			row[column] = value
		}
		result = append(result, row)
	}
}
