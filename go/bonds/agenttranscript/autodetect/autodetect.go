// Package autodetect selects the first transcript reader that recognizes the input.
package autodetect

import (
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/aider"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/claudecode"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/cline"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/codex"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/copilotchat"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/cursor"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/markdownchat"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/moleculeide"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/opencode"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/pi"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct {
	readers []agenttranscript.Reader
	labels  string
}

func New(readers ...agenttranscript.Reader) *Reader {
	result := &Reader{}
	var labels []string
	for _, reader := range readers {
		if reader != nil {
			result.readers = append(result.readers, reader)
			labels = append(labels, reader.Label())
		}
	}
	result.labels = strings.Join(labels, ", ")
	return result
}

func Default() *Reader {
	return New(claudecode.Reader{}, codex.Reader{}, moleculeide.Reader{}, cline.Reader{}, opencode.Reader{}, pi.Reader{}, copilotchat.Reader{}, cursor.Reader{}, aider.Reader{}, markdownchat.Reader{})
}

func (*Reader) Format() string  { return "autodetect" }
func (r *Reader) Label() string { return r.labels }

func (r *Reader) pick(input agenttranscript.Input) agenttranscript.Reader {
	for _, reader := range r.readers {
		if reader.Detect(input) {
			return reader
		}
	}
	return nil
}

func (r *Reader) Detect(input agenttranscript.Input) bool { return r.pick(input) != nil }

func (r *Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	if reader := r.pick(input); reader != nil {
		return reader.Read(input)
	}
	return agenttranscript.Session{}, fmt.Errorf("%w; readers tried: %s", agenttranscript.ErrUnrecognized, r.labels)
}
