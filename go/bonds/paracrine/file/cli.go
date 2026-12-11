package file

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/core/paracrine"
)

var ErrUsage = errors.New("usage: paracrine <send|recv|ack|reads|status>")

// RunCLI executes one mailbox command and returns its output lines.
func RunCLI(ctx context.Context, args []string, config Config) (lines []string, err error) {
	if len(args) == 0 {
		return nil, ErrUsage
	}
	command := args[0]
	var flagSet string
	switch command {
	case "send":
		flagSet = "from to subject thread"
	case "recv":
		flagSet = "for since unread prefix"
	case "ack":
		flagSet = "for"
	case "reads", "status":
	default:
		return nil, ErrUsage
	}
	flags, rest, err := parseFlags(args[1:], flagSet)
	if err != nil {
		return nil, err
	}
	_, asText := flags["text"]
	store, err := Open(ctx, config)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, store.Close()) }()
	switch command {
	case "send":
		body := strings.Join(rest, " ")
		if flags["from"] == "" || flags["to"] == "" || body == "" {
			return nil, fmt.Errorf("%w: send needs --from, --to and a message body", ErrUsage)
		}
		input := paracrine.SendInput{From: paracrine.AgentID(flags["from"]), To: paracrine.AgentID(flags["to"]), Body: body}
		if value, exists := flags["subject"]; exists {
			input.Subject = &value
		}
		if value, exists := flags["thread"]; exists {
			input.ThreadID = &value
		}
		message, err := store.Send(ctx, input)
		if err != nil {
			return nil, err
		}
		line, err := cliLine(asText, message, "sent "+message.ID+" -> "+string(message.To))
		return []string{line}, err
	case "recv":
		query := paracrine.Query{For: paracrine.AgentID(flags["for"]), SubjectPrefix: flags["prefix"]}
		_, query.UnreadOnly = flags["unread"]
		if query.For == "" || len(rest) != 0 {
			return nil, fmt.Errorf("%w: recv needs --for", ErrUsage)
		}
		if raw, exists := flags["since"]; exists {
			parsed, ok := legacyTime(raw)
			if !ok {
				return nil, fmt.Errorf("%w: --since requires an ISO timestamp", ErrUsage)
			}
			query.Since = parsed
		}
		messages, err := store.Receive(ctx, query)
		if err != nil {
			return nil, err
		}
		if len(messages) == 0 {
			return emptyList(asText, "(no messages)"), nil
		}
		for _, message := range messages {
			text := message.SentAt + " " + string(message.From) + " -> " + string(message.To)
			if message.Subject != nil {
				text += " — " + *message.Subject
			}
			line, err := cliLine(asText, message, text+"\n"+message.Body)
			if err != nil {
				return nil, err
			}
			lines = append(lines, line)
		}
		return lines, nil
	case "ack":
		by := paracrine.AgentID(flags["for"])
		if by == "" || len(rest) == 0 {
			return nil, fmt.Errorf("%w: ack needs --for and at least one message id", ErrUsage)
		}
		for _, id := range rest {
			if !messageID.MatchString(id) {
				return nil, fmt.Errorf("%w: invalid message id", ErrUsage)
			}
		}
		for _, id := range rest {
			if err := store.Ack(ctx, id, by); err != nil {
				return nil, err
			}
		}
		return []string{fmt.Sprintf("acked %d message(s) for %s", len(rest), by)}, nil
	case "reads":
		if len(rest) != 1 {
			return nil, fmt.Errorf("%w: reads needs one message id", ErrUsage)
		}
		reads, err := store.Reads(ctx, rest[0])
		if err != nil {
			return nil, err
		}
		if len(reads) == 0 {
			return emptyList(asText, "(no receipts)"), nil
		}
		for _, read := range reads {
			line, err := cliLine(asText, read, "read by "+string(read.By)+" at "+read.At)
			if err != nil {
				return nil, err
			}
			lines = append(lines, line)
		}
		return lines, nil
	default: // status
		if len(rest) != 0 {
			return nil, fmt.Errorf("%w: status takes no message ids", ErrUsage)
		}
		status, err := store.Status(ctx)
		if err != nil {
			return nil, err
		}
		text := "(no unreadable legacy files)"
		if len(status.UnreadableLegacyFiles) > 0 {
			text = strings.Join(status.UnreadableLegacyFiles, "\n")
		}
		line, err := cliLine(asText, status, text)
		return []string{line}, err
	}
}

func parseFlags(args []string, commandFlags string) (map[string]string, []string, error) {
	flags := make(map[string]string)
	allowed := " " + commandFlags + " text "
	var rest []string
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		if arg == "--" {
			return flags, append(rest, args...), nil
		}
		flag, isFlag := strings.CutPrefix(arg, "--")
		if !isFlag {
			rest = append(rest, arg)
			continue
		}
		if flag == "" || strings.ContainsAny(flag, " \t\r\n") || !strings.Contains(allowed, " "+flag+" ") {
			return nil, nil, fmt.Errorf("%w: unknown flag %q", ErrUsage, arg)
		}
		if flag == "text" || flag == "unread" {
			flags[flag] = ""
			continue
		}
		if len(args) == 0 || strings.HasPrefix(args[0], "--") {
			return nil, nil, fmt.Errorf("%w: %s needs a value", ErrUsage, arg)
		}
		flags[flag] = args[0]
		args = args[1:]
	}
	return flags, rest, nil
}

func cliLine(asText bool, value any, text string) (string, error) {
	if asText {
		return text, nil
	}
	raw, err := json.Marshal(value)
	return string(raw), err
}

func emptyList(asText bool, text string) []string {
	if asText {
		return []string{text}
	}
	return []string{"[]"}
}
