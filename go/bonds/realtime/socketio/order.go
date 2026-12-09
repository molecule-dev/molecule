package socketio

import (
	"context"
	"sync"

	"github.com/zishang520/socket.io-go-parser/v2/parser"
)

type orderedParser struct {
	parser.Parser
	namespace string
}

// The native server starts a goroutine for every decoded event. Record order
// before that handoff so a later room message cannot overtake an earlier leave.
func (p orderedParser) NewDecoder() parser.Decoder {
	decoder := p.Parser.NewDecoder()
	var mu sync.Mutex
	var previous <-chan struct{}
	_ = decoder.On("decoded", func(args ...any) {
		if len(args) == 0 {
			return
		}
		packet, ok := args[0].(*parser.Packet)
		if !ok || packet.Nsp != p.namespace {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		switch packet.Type {
		case parser.CONNECT:
			previous = nil
		case parser.EVENT, parser.BINARY_EVENT:
			payload, ok := packet.Data.([]any)
			if !ok {
				return
			}
			ticket := &dispatchTicket{previous: previous, done: make(chan struct{})}
			previous = ticket.done
			packet.Data = append(payload, ticket)
		}
	})
	return decoder
}

type dispatchTicket struct {
	previous <-chan struct{}
	done     chan struct{}
}

func (ticket *dispatchTicket) wait(ctx context.Context) bool {
	if ticket.previous != nil {
		select {
		case <-ticket.previous:
		case <-ctx.Done():
			return false
		}
	}
	return ctx.Err() == nil
}
