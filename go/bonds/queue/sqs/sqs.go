// Package sqs implements Molecule queues on Amazon SQS.
package sqs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/aws/arn"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	"github.com/aws/aws-sdk-go-v2/service/sqs/types"

	"github.com/molecule-dev/molecule/go/core/queue"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// Config selects the AWS region and optional custom API endpoint.
type Config struct {
	Region           string
	Endpoint         string
	Prefix           string
	AccountID        string
	Credentials      aws.CredentialsProvider
	AutoCreateQueues bool
}

func (Config) String() string     { return "SQS provider configuration" }
func (c Config) GoString() string { return c.String() }

// Provider owns the SDK client and scopes queue enumeration to its configured prefix.
type Provider struct {
	client     *sqs.Client
	prefix     string
	account    string
	autoCreate bool
}

func (*Provider) String() string     { return "SQS queue provider" }
func (p *Provider) GoString() string { return p.String() }

var _ queue.Provider = (*Provider)(nil)

// Open loads the environment's AWS identity and creates a client.
func Open(ctx context.Context, settings Config) (*Provider, error) {
	if settings.AccountID != "" && (len(settings.AccountID) != 12 || strings.IndexFunc(settings.AccountID, func(value rune) bool {
		return value < '0' || value > '9'
	}) >= 0) {
		return nil, errors.New("sqs: expected a 12-digit AWS account ID")
	}
	environmentEndpoint := os.Getenv("SQS_ENDPOINT")
	if settings.Endpoint == "" {
		settings.Endpoint = environmentEndpoint
	}
	if settings.Endpoint != "" {
		endpoint, err := url.Parse(settings.Endpoint)
		if err != nil || !validEndpoint(endpoint) {
			return nil, errors.New("sqs: invalid endpoint")
		}
		if settings.Credentials == nil && settings.Endpoint != environmentEndpoint &&
			settings.Endpoint != os.Getenv("AWS_ENDPOINT_URL_SQS") && settings.Endpoint != os.Getenv("AWS_ENDPOINT_URL") {
			return nil, errors.New("sqs: an explicit endpoint override requires scoped credentials")
		}
	}
	options := []func(*config.LoadOptions) error{config.WithDefaultRegion("us-east-1")}
	if settings.Region != "" {
		options = append(options, config.WithRegion(settings.Region))
	}
	if settings.Credentials != nil {
		options = append(options, config.WithCredentialsProvider(settings.Credentials))
	}
	cfg, err := config.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return nil, errors.New("sqs: AWS configuration could not be loaded")
	}
	if cfg.Region == "" {
		return nil, errors.New("sqs: AWS region is required")
	}
	client := sqs.NewFromConfig(cfg, func(options *sqs.Options) {
		if settings.Endpoint != "" {
			options.BaseEndpoint = aws.String(settings.Endpoint)
		}
	})
	return &Provider{client: client, prefix: settings.Prefix, account: settings.AccountID, autoCreate: settings.AutoCreateQueues}, nil
}

// New assembles a provider using a preconfigured AWS client.
func New(client *sqs.Client, prefix string) *Provider {
	return &Provider{client: client, prefix: prefix}
}

func (p *Provider) name(name string) (string, error) {
	if name == "" || len(name) > 80 || p.prefix != "" && !strings.HasPrefix(name, p.prefix) {
		return "", errors.New("sqs: queue name is outside the configured scope")
	}
	base := strings.TrimSuffix(name, ".fifo")
	if base == "" || strings.IndexFunc(base, func(r rune) bool {
		return !(r == '-' || r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9')
	}) >= 0 {
		return "", errors.New("sqs: invalid queue name")
	}
	return name, nil
}

func validEndpoint(endpoint *url.URL) bool {
	if endpoint.Hostname() == "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.Fragment != "" || endpoint.ForceQuery || endpoint.Opaque != "" {
		return false
	}
	host := endpoint.Hostname()
	ip := net.ParseIP(host)
	return endpoint.Scheme == "https" || endpoint.Scheme == "http" && (strings.EqualFold(host, "localhost") || ip != nil && ip.IsLoopback())
}

func (p *Provider) identify(name, raw string) error {
	address, err := url.Parse(raw)
	if err != nil || !validEndpoint(address) || !strings.HasSuffix(address.Path, "/"+name) ||
		p.account != "" && !strings.HasSuffix(address.Path, "/"+p.account+"/"+name) {
		return errors.New("sqs: response did not identify the requested queue")
	}
	return nil
}

// Queue resolves a named queue within the configured scope.
func (p *Provider) Queue(ctx context.Context, name string) (queue.Queue, error) {
	found, err := p.lookup(ctx, name)
	var missing *types.QueueDoesNotExist
	if p.autoCreate && !strings.HasSuffix(name, ".fifo") && errors.As(err, &missing) {
		return p.Create(ctx, name, queue.Options{})
	}
	if err != nil {
		return nil, err
	}
	return found, nil
}

func (p *Provider) lookup(ctx context.Context, name string) (*handle, error) {
	name, err := p.name(name)
	if err != nil {
		return nil, err
	}
	request := &sqs.GetQueueUrlInput{QueueName: aws.String(name)}
	if p.account != "" {
		request.QueueOwnerAWSAccountId = aws.String(p.account)
	}
	out, err := p.client.GetQueueUrl(ctx, request)
	if err != nil {
		return nil, err
	}
	address := aws.ToString(out.QueueUrl)
	if err = p.identify(name, address); err != nil {
		return nil, err
	}
	return &handle{client: p.client, name: name, url: address}, nil
}

// Create prepares an SQS queue and verifies the returned resource identity.
func (p *Provider) Create(ctx context.Context, name string, options queue.Options) (queue.Queue, error) {
	if options.FIFO && !strings.HasSuffix(name, ".fifo") {
		name += ".fifo"
	}
	name, err := p.name(name)
	if err != nil {
		return nil, err
	}
	attributes := make(map[string]string)
	if strings.HasSuffix(name, ".fifo") {
		attributes["FifoQueue"] = "true"
	}
	for _, duration := range []struct {
		Name     string
		Duration time.Duration
		Max      time.Duration
	}{{"VisibilityTimeout", options.Visibility, 12 * time.Hour}, {"MessageRetentionPeriod", options.Retention, 14 * 24 * time.Hour}} {
		value, err := seconds(duration.Duration, duration.Max)
		if err != nil {
			return nil, err
		}
		if duration.Duration != 0 {
			attributes[duration.Name] = strconv.Itoa(int(value))
		}
	}
	if options.MaxBytes < 0 || options.MaxDeliveries < 0 {
		return nil, errors.New("sqs: invalid queue options")
	}
	if options.MaxBytes > 0 {
		attributes["MaximumMessageSize"] = strconv.Itoa(options.MaxBytes)
	}
	if options.DeadLetter != "" {
		if options.MaxDeliveries < 1 {
			return nil, errors.New("sqs: dead-letter queue requires a delivery limit")
		}
		dead, err := p.lookup(ctx, options.DeadLetter)
		if err != nil {
			return nil, err
		}
		out, err := p.client.GetQueueAttributes(ctx, &sqs.GetQueueAttributesInput{
			QueueUrl: aws.String(dead.url), AttributeNames: []types.QueueAttributeName{types.QueueAttributeNameQueueArn},
		})
		if err != nil {
			return nil, err
		}
		address := out.Attributes["QueueArn"]
		target, err := arn.Parse(address)
		if err != nil || target.Service != "sqs" || target.Resource != dead.Name() || p.account != "" && target.AccountID != p.account {
			return nil, errors.New("sqs: dead-letter queue ARN did not identify the requested queue")
		}
		payload, err := json.Marshal(map[string]any{"deadLetterTargetArn": address, "maxReceiveCount": options.MaxDeliveries})
		if err != nil {
			return nil, err
		}
		attributes["RedrivePolicy"] = string(payload)
	}
	result, err := p.client.CreateQueue(ctx, &sqs.CreateQueueInput{QueueName: aws.String(name), Attributes: attributes})
	if err != nil {
		return nil, err
	}
	address := aws.ToString(result.QueueUrl)
	if err = p.identify(name, address); err != nil {
		return nil, err
	}
	return &handle{client: p.client, name: name, url: address}, nil
}

// Delete removes a scoped queue after resolving its exact URL.
func (p *Provider) Delete(ctx context.Context, name string) error {
	q, err := p.lookup(ctx, name)
	if err != nil {
		return err
	}
	_, err = p.client.DeleteQueue(ctx, &sqs.DeleteQueueInput{QueueUrl: aws.String(q.url)})
	return err
}

// List enumerates queues by the configured prefix.
func (p *Provider) List(ctx context.Context) ([]string, error) {
	request := &sqs.ListQueuesInput{MaxResults: aws.Int32(1000)}
	if p.prefix != "" {
		request.QueueNamePrefix = aws.String(p.prefix)
	}
	paginator := sqs.NewListQueuesPaginator(p.client, request)
	names := make([]string, 0)
	for paginator.HasMorePages() {
		result, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, raw := range result.QueueUrls {
			address, parseErr := url.Parse(raw)
			if parseErr != nil {
				continue
			}
			lastSlash := strings.LastIndexByte(address.Path, '/')
			if lastSlash < 0 {
				continue
			}
			name := address.Path[lastSlash+1:]
			if name, err = p.name(name); err == nil && p.identify(name, raw) == nil {
				names = append(names, name)
			}
		}
	}
	return names, nil
}

// Ping makes a scoped service request.
func (p *Provider) Ping(ctx context.Context) error {
	request := &sqs.ListQueuesInput{MaxResults: aws.Int32(1)}
	if p.prefix != "" {
		request.QueueNamePrefix = aws.String(p.prefix)
	}
	_, err := p.client.ListQueues(ctx, request)
	return err
}

// Close does not close shared AWS HTTP transports.
func (p *Provider) Close() error { return nil }

type handle struct {
	client    *sqs.Client
	name, url string
}

var _ queue.Queue = (*handle)(nil)
var _ queue.Subscriber = (*handle)(nil)

func (h *handle) Name() string { return h.name }

func seconds(value, max time.Duration) (int32, error) {
	if value < 0 || value > max || value%time.Second != 0 {
		return 0, errors.New("sqs: duration is outside SQS bounds")
	}
	return int32(value / time.Second), nil
}

func attributes(input map[string]any) (map[string]types.MessageAttributeValue, error) {
	result := make(map[string]types.MessageAttributeValue, len(input))
	for key, value := range input {
		kind := "String"
		var text string
		switch typed := value.(type) {
		case string:
			text = typed
		case bool:
			kind = "String.Boolean"
			text = strconv.FormatBool(typed)
		case float64:
			if math.IsNaN(typed) || math.IsInf(typed, 0) {
				return nil, errors.New("sqs: invalid numeric attribute")
			}
			text, kind = strconv.FormatFloat(typed, 'g', -1, 64), "Number"
		case int, int64, json.Number:
			text, kind = fmt.Sprint(value), "Number"
		default:
			return nil, errors.New("sqs: unsupported message attribute type")
		}
		result[key] = types.MessageAttributeValue{DataType: aws.String(kind), StringValue: aws.String(text)}
	}
	return result, nil
}

func (h *handle) message(message queue.Message) (*sqs.SendMessageInput, error) {
	if !json.Valid(message.Body) {
		return nil, errors.New("sqs: message body must be valid JSON")
	}
	delay, err := seconds(message.Delay, 15*time.Minute)
	if err != nil {
		return nil, err
	}
	attr, err := attributes(message.Attributes)
	if err != nil {
		return nil, err
	}
	input := &sqs.SendMessageInput{QueueUrl: aws.String(h.url), MessageBody: aws.String(string(message.Body)),
		DelaySeconds: delay, MessageAttributes: attr,
	}
	if message.ID != "" {
		input.MessageAttributes["moleculeMessageId"] = types.MessageAttributeValue{DataType: aws.String("String"), StringValue: aws.String(message.ID)}
	}
	if message.GroupID != "" {
		input.MessageGroupId = aws.String(message.GroupID)
	}
	if message.DeduplicationID != "" {
		input.MessageDeduplicationId = aws.String(message.DeduplicationID)
	} else if strings.HasSuffix(h.name, ".fifo") {
		id := message.ID
		if id == "" {
			id = uuid.New()
		}
		input.MessageDeduplicationId = aws.String(id)
	}
	return input, nil
}

func (h *handle) Send(ctx context.Context, message queue.Message) (string, error) {
	input, err := h.message(message)
	if err != nil {
		return "", err
	}
	result, err := h.client.SendMessage(ctx, input)
	if err != nil {
		return "", err
	}
	return aws.ToString(result.MessageId), nil
}

func (h *handle) SendBatch(ctx context.Context, messages []queue.Message) ([]string, error) {
	inputs := make([]*sqs.SendMessageInput, len(messages))
	for i, message := range messages {
		var err error
		inputs[i], err = h.message(message)
		if err != nil {
			return nil, err
		}
	}
	result := make([]string, 0, len(messages))
	for start := 0; start < len(inputs); start += 10 {
		part := inputs[start:min(len(inputs), start+10)]
		batch := make([]types.SendMessageBatchRequestEntry, len(part))
		for i, entry := range part {
			batch[i] = types.SendMessageBatchRequestEntry{
				Id: aws.String(strconv.Itoa(i)), MessageBody: entry.MessageBody, DelaySeconds: entry.DelaySeconds,
				MessageAttributes: entry.MessageAttributes, MessageGroupId: entry.MessageGroupId,
				MessageDeduplicationId: entry.MessageDeduplicationId,
			}
		}
		out, err := h.client.SendMessageBatch(ctx, &sqs.SendMessageBatchInput{QueueUrl: aws.String(h.url), Entries: batch})
		if err != nil {
			return result, &queue.BatchError{Confirmed: len(result), Cause: err}
		}
		ids := make([]string, len(part))
		for _, success := range out.Successful {
			index, err := strconv.Atoi(aws.ToString(success.Id))
			if err != nil || index < 0 || index >= len(part) || ids[index] != "" {
				return result, &queue.BatchError{Confirmed: len(result), Cause: errors.New("sqs: invalid batch confirmation")}
			}
			ids[index] = aws.ToString(success.MessageId)
		}
		for _, id := range ids {
			if id != "" {
				result = append(result, id)
			}
		}
		if len(out.Failed) > 0 || len(out.Successful) != len(part) {
			return result, &queue.BatchError{Confirmed: len(result), Cause: errors.New("sqs: one or more batch entries failed")}
		}
	}
	return result, nil
}

func (h *handle) Receive(ctx context.Context, options queue.ReceiveOptions) ([]queue.Delivery, error) {
	limit, wait, visibility, err := receiveOptions(options)
	if err != nil {
		return nil, err
	}
	out, err := h.client.ReceiveMessage(ctx, &sqs.ReceiveMessageInput{
		QueueUrl: aws.String(h.url), MaxNumberOfMessages: limit, WaitTimeSeconds: wait,
		VisibilityTimeout: visibility, MessageAttributeNames: []string{"All"},
		MessageSystemAttributeNames: []types.MessageSystemAttributeName{types.MessageSystemAttributeNameAll},
	})
	if err != nil {
		return nil, err
	}
	result := make([]queue.Delivery, 0, len(out.Messages))
	for _, item := range out.Messages {
		result = append(result, h.delivery(item))
	}
	return result, nil
}

func receiveOptions(options queue.ReceiveOptions) (int32, int32, int32, error) {
	limit := options.Limit
	if limit == 0 {
		limit = 1
	}
	if limit < 1 || limit > 10 {
		return 0, 0, 0, errors.New("sqs: receive count must be between 1 and 10")
	}
	wait, err := seconds(options.Wait, 20*time.Second)
	if err != nil {
		return 0, 0, 0, err
	}
	visibility, err := seconds(options.Visibility, 12*time.Hour)
	if err != nil {
		return 0, 0, 0, err
	}
	return int32(limit), wait, visibility, nil
}

func (h *handle) delivery(item types.Message) *delivery {
	payload := json.RawMessage(aws.ToString(item.Body))
	if !json.Valid(payload) {
		payload, _ = json.Marshal(aws.ToString(item.Body))
	}
	message := queue.Message{Body: payload, ID: aws.ToString(item.MessageId), Attributes: make(map[string]any),
		GroupID: item.Attributes["MessageGroupId"], DeduplicationID: item.Attributes["MessageDeduplicationId"]}
	for key, value := range item.MessageAttributes {
		text := aws.ToString(value.StringValue)
		switch aws.ToString(value.DataType) {
		case "Number":
			message.Attributes[key] = json.Number(text)
		case "String.Boolean":
			message.Attributes[key] = text == "true"
		default:
			message.Attributes[key] = text
		}
	}
	if id, ok := message.Attributes["moleculeMessageId"].(string); ok {
		message.ID = id
		delete(message.Attributes, "moleculeMessageId")
	}
	count, _ := strconv.Atoi(item.Attributes["ApproximateReceiveCount"])
	var sent time.Time
	if millis, err := strconv.ParseInt(item.Attributes["SentTimestamp"], 10, 64); err == nil {
		sent = time.UnixMilli(millis).UTC()
	}
	return &delivery{handle: h, message: message, receipt: aws.ToString(item.ReceiptHandle), count: max(1, count), sent: sent}
}

func (h *handle) Size(ctx context.Context) (int64, error) {
	out, err := h.client.GetQueueAttributes(ctx, &sqs.GetQueueAttributesInput{
		QueueUrl: aws.String(h.url), AttributeNames: []types.QueueAttributeName{types.QueueAttributeNameApproximateNumberOfMessages},
	})
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(out.Attributes["ApproximateNumberOfMessages"], 10, 64)
}

func (h *handle) Purge(ctx context.Context) error {
	_, err := h.client.PurgeQueue(ctx, &sqs.PurgeQueueInput{QueueUrl: aws.String(h.url)})
	return err
}

type delivery struct {
	handle    *handle
	message   queue.Message
	receipt   string
	count     int
	sent      time.Time
	mu        sync.Mutex
	settled   bool
	attempted bool
	ack       bool
}

func (d *delivery) Message() queue.Message         { return d.message }
func (d *delivery) Receipt() string                { return d.receipt }
func (d *delivery) ReceiveCount() int              { return d.count }
func (d *delivery) SentAt() time.Time              { return d.sent }
func (d *delivery) Ack(ctx context.Context) error  { return d.settle(ctx, true) }
func (d *delivery) Nack(ctx context.Context) error { return d.settle(ctx, false) }

func (d *delivery) settle(ctx context.Context, ack bool) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settled || d.attempted && d.ack != ack {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Retry the same settlement after a failed request. Switching from a
	// potentially committed nack to an ack could delete redelivered work.
	d.attempted, d.ack = true, ack
	var err error
	if ack {
		_, err = d.handle.client.DeleteMessage(ctx, &sqs.DeleteMessageInput{QueueUrl: aws.String(d.handle.url), ReceiptHandle: aws.String(d.receipt)})
	} else {
		_, err = d.handle.client.ChangeMessageVisibility(ctx, &sqs.ChangeMessageVisibilityInput{
			QueueUrl: aws.String(d.handle.url), ReceiptHandle: aws.String(d.receipt), VisibilityTimeout: 0,
		})
	}
	if err == nil {
		d.settled = true
	}
	return err
}
