// Package logger defines structured logging for backend providers.
package logger

import "context"

// Category is the logger provider bond category.
const Category = "logger"

// Level is the minimum severity accepted by a logger.
type Level int

const (
	Trace  Level = -8
	Debug  Level = -4
	Info   Level = 0
	Warn   Level = 4
	Error  Level = 8
	Silent Level = 100
)

// Field is a structured log field.
type Field struct {
	Key   string
	Value any
}

// Logger receives structured events with explicitly chosen fields.
type Logger interface {
	Log(context.Context, Level, string, ...Field)
}
