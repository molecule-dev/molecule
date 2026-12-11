// Package speechrealtime runs bounded WebSocket audio sessions for speech providers.
package speechrealtime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

var ErrIncomplete = errors.New("speech: realtime stream did not complete")

type Error struct {
	Status int
}

func (e *Error) Error() string {
	if e.Status == 0 {
		return "speech: realtime connection failed"
	}
	return fmt.Sprintf("speech: realtime connection failed (%d)", e.Status)
}

type Config struct {
	URL          string
	Headers      http.Header
	HTTPClient   *http.Client
	FinalTimeout time.Duration
	BlockBytes   int
	Start        func(context.Context, *websocket.Conn) error
	SendBlock    func(context.Context, *websocket.Conn, []byte) error
	Finish       func(context.Context, *websocket.Conn) error
	OnText       func([]byte, bool) (bool, error)
	OnClose      func(websocket.StatusCode, bool) error
}

func URL(raw string) (string, error) {
	target, err := url.Parse(raw)
	if err != nil || target.Opaque != "" {
		return "", hostedwire.ErrEndpoint
	}
	switch target.Scheme {
	case "http", "ws":
		target.Scheme = "http"
	case "https", "wss":
		target.Scheme = "https"
	default:
		return "", hostedwire.ErrEndpoint
	}
	if _, err := hostedwire.BaseURL(target.String()); err != nil {
		return "", err
	}
	if target.Scheme == "https" {
		target.Scheme = "wss"
	} else {
		target.Scheme = "ws"
	}
	return target.String(), nil
}

func Write(ctx context.Context, conn *websocket.Conn, kind websocket.MessageType, payload []byte) error {
	if err := conn.Write(ctx, kind, payload); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &Error{Status: max(0, int(websocket.CloseStatus(err)))}
	}
	return nil
}

func Run(ctx context.Context, audio <-chan []byte, sourceRate int, cfg Config) error {
	if audio == nil || cfg.OnText == nil || cfg.SendBlock == nil || cfg.Finish == nil || cfg.FinalTimeout <= 0 ||
		cfg.BlockBytes < 2 || cfg.BlockBytes > speechpcm.MaxChunk || cfg.BlockBytes%2 != 0 {
		return speechpcm.ErrPCM
	}
	if sourceRate == 0 {
		sourceRate = speechpcm.TargetRate
	}
	if _, err := speechpcm.NewResampler(sourceRate, speechpcm.TargetRate); err != nil {
		return err
	}
	address, err := URL(cfg.URL)
	if err != nil {
		return err
	}
	httpClient := http.Client{}
	if cfg.HTTPClient != nil {
		httpClient = *cfg.HTTPClient
	}
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	session, cancel := context.WithCancel(ctx)
	defer cancel()
	handshake, finish := context.WithTimeout(session, cfg.FinalTimeout)
	socket, response, err := websocket.Dial(handshake, address, &websocket.DialOptions{HTTPClient: &httpClient, HTTPHeader: cfg.Headers})
	finish()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		failed := &Error{}
		if response != nil {
			failed.Status = response.StatusCode
		}
		return failed
	}
	defer socket.CloseNow()
	socket.SetReadLimit(1 << 20)
	if cfg.Start != nil {
		setup, end := context.WithTimeout(session, cfg.FinalTimeout)
		err := cfg.Start(setup, socket)
		end()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
	}
	type frame struct {
		kind websocket.MessageType
		data []byte
		err  error
	}
	incoming := make(chan frame, 4)
	go func() {
		defer close(incoming)
		for {
			kind, data, err := socket.Read(session)
			select {
			case incoming <- frame{kind, data, err}:
			case <-session.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	var committed atomic.Bool
	written := make(chan error, 1)
	go func() {
		err := speechpcm.Blocks(session, audio, sourceRate, cfg.BlockBytes, func(block []byte) error {
			return cfg.SendBlock(session, socket, block)
		})
		if err == nil {
			committed.Store(true)
			err = cfg.Finish(session, socket)
		}
		written <- err
	}()
	var timer *time.Timer
	var deadline <-chan time.Time
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline:
			return ErrIncomplete
		case err := <-written:
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return err
			}
			timer = time.NewTimer(cfg.FinalTimeout)
			deadline = timer.C
		case frame, open := <-incoming:
			if !open || frame.err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if cfg.OnClose != nil {
					return cfg.OnClose(websocket.CloseStatus(frame.err), committed.Load())
				}
				return ErrIncomplete
			}
			if frame.kind != websocket.MessageText {
				continue
			}
			done, err := cfg.OnText(frame.data, committed.Load())
			if err != nil {
				return err
			}
			if done {
				_ = socket.Close(websocket.StatusNormalClosure, "")
				return nil
			}
		}
	}
}

// WAVInput returns finite PCM16 input without leaving a sender blocked on cancellation.
func WAVInput(wav []byte) (<-chan []byte, error) {
	pcm, err := speechpcm.TargetPCM(wav)
	if err != nil {
		return nil, err
	}
	chunks := make(chan []byte, (len(pcm)+speechpcm.MaxChunk-1)/speechpcm.MaxChunk)
	for len(pcm) != 0 {
		length := min(len(pcm), speechpcm.MaxChunk)
		chunks <- pcm[:length]
		pcm = pcm[length:]
	}
	close(chunks)
	return chunks, nil
}
