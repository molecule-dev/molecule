package ses

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sns"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	sqstypes "github.com/aws/aws-sdk-go-v2/service/sqs/types"
	"github.com/aws/aws-sdk-go-v2/service/sts"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var liveRegion = regexp.MustCompile(`^[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+$`)

func TestLiveSESReceiptRulesPermission(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SES_RECEIPT_RULES") != "1" {
		t.Skip("requires an opted-in read-only SES capability check")
	}
	region := os.Getenv("AWS_SES_REGION")
	if !liveRegion.MatchString(region) || os.Getenv("AWS_ACCESS_KEY_ID") == "" || os.Getenv("AWS_SECRET_ACCESS_KEY") == "" {
		t.Skip("requires a configured SES region and sandbox credentials")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	config, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(region), awsconfig.WithRetryMaxAttempts(1))
	if err != nil {
		t.Fatal("could not load the configured SES client")
	}
	credential, err := config.Credentials.Retrieve(ctx)
	if err != nil {
		t.Fatal("could not retrieve the configured SES credential")
	}
	suffix := ".amazonaws.com"
	if strings.HasPrefix(region, "cn-") {
		suffix = ".amazonaws.com.cn"
	}
	const body = "Action=ListReceiptRuleSets&Version=2010-12-01"
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://email."+region+suffix+"/", strings.NewReader(body))
	if err != nil {
		t.Fatal("could not create the SES receipt-rules request")
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	hash := sha256.Sum256([]byte(body))
	if err := v4.NewSigner().SignHTTP(ctx, credential, request, hex.EncodeToString(hash[:]), "ses", region, time.Now()); err != nil {
		t.Fatal("could not sign the SES receipt-rules request")
	}
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal("the SES receipt-rules endpoint was unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("SES receipt-rules permission probe returned HTTP %d", response.StatusCode)
	}
	var reply struct {
		Result *struct{} `xml:"ListReceiptRuleSetsResult"`
	}
	if xml.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&reply) != nil || reply.Result == nil {
		t.Fatal("SES did not return a receipt-rules response")
	}
}

func TestLiveSESVerifiesAWSNotifications(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SES_SNS") != "1" {
		t.Skip("requires an opted-in AWS sandbox")
	}
	region := os.Getenv("AWS_SES_REGION")
	if !liveRegion.MatchString(region) || os.Getenv("AWS_ACCESS_KEY_ID") == "" || os.Getenv("AWS_SECRET_ACCESS_KEY") == "" {
		t.Skip("requires a configured SES region and sandbox credentials")
	}
	suffix, partition := ".amazonaws.com", "aws"
	if strings.HasPrefix(region, "cn-") {
		suffix, partition = ".amazonaws.com.cn", "aws-cn"
	} else if strings.HasPrefix(region, "us-gov-") {
		partition = "aws-us-gov"
	}
	topicHost := "sns." + region + suffix
	queueHost := "sqs." + region + suffix
	identityHost := "sts." + region + suffix
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		host := r.URL.Hostname()
		if r.URL.Scheme != "https" || (host != topicHost && host != queueHost && host != identityHost) {
			return nil, errors.New("SES test requires an AWS regional endpoint")
		}
		return http.DefaultTransport.RoundTrip(r)
	})
	client := &http.Client{Timeout: 12 * time.Second, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	config, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(region), awsconfig.WithHTTPClient(client), awsconfig.WithRetryMaxAttempts(1))
	if err != nil {
		t.Fatal("could not configure the sandbox AWS clients")
	}
	identity, err := sts.NewFromConfig(config).GetCallerIdentity(ctx, &sts.GetCallerIdentityInput{})
	failAWS(t, "identify the AWS sandbox", err)
	account := aws.ToString(identity.Account)
	if !accountPattern.MatchString(account) {
		t.Fatal("AWS did not return a valid sandbox account identity")
	}
	marker := strings.ReplaceAll(uuid.New(), "-", "")
	topicName, queueName := "go-ses-inbound-"+marker, "codex-test-go-ses-"+marker
	topicARN := "arn:" + partition + ":sns:" + region + ":" + account + ":" + topicName
	queueARN := "arn:" + partition + ":sqs:" + region + ":" + account + ":" + queueName
	snsClient, sqsClient := sns.NewFromConfig(config), sqs.NewFromConfig(config)
	_, err = sqsClient.GetQueueUrl(ctx, &sqs.GetQueueUrlInput{
		QueueName: aws.String(queueName), QueueOwnerAWSAccountId: aws.String(account),
	})
	if err == nil {
		t.Fatal("the proposed fixture queue already exists")
	}
	var missing *sqstypes.QueueDoesNotExist
	if !errors.As(err, &missing) {
		t.Fatalf("could not establish that the proposed fixture queue is absent: %s", awsErrorCode(err))
	}
	queue, err := sqsClient.CreateQueue(ctx, &sqs.CreateQueueInput{
		QueueName: aws.String(queueName),
		Attributes: map[string]string{
			string(sqstypes.QueueAttributeNameMessageRetentionPeriod): "300",
			string(sqstypes.QueueAttributeNameVisibilityTimeout):      "15",
		},
	})
	failAWS(t, "create the owned SQS fixture", err)
	queueURL := aws.ToString(queue.QueueUrl)
	parsed, err := url.Parse(queueURL)
	if err != nil || parsed.Scheme != "https" || parsed.Host != queueHost || parsed.Path != "/"+account+"/"+queueName || parsed.RawQuery != "" {
		t.Fatal("AWS returned an unexpected fixture queue identity")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, err := sqsClient.DeleteQueue(cleanup, &sqs.DeleteQueueInput{QueueUrl: aws.String(queueURL)})
		checkAWSCleanup(t, "remove the owned SQS fixture", err)
	})
	topic, err := snsClient.CreateTopic(ctx, &sns.CreateTopicInput{
		Name:       aws.String(topicName),
		Attributes: map[string]string{"SignatureVersion": "2"},
	})
	failAWS(t, "create the owned SNS fixture", err)
	if aws.ToString(topic.TopicArn) != topicARN {
		t.Fatal("AWS returned an unexpected fixture topic identity")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, err := snsClient.DeleteTopic(cleanup, &sns.DeleteTopicInput{TopicArn: aws.String(topicARN)})
		checkAWSCleanup(t, "remove the owned SNS fixture", err)
	})
	policy := map[string]any{
		"Version": "2012-10-17",
		"Statement": []any{map[string]any{
			"Effect": "Allow", "Action": "sqs:SendMessage", "Resource": queueARN, "Principal": map[string]string{"Service": "sns.amazonaws.com"},
			"Condition": map[string]any{"ArnEquals": map[string]string{"aws:SourceArn": topicARN}, "StringEquals": map[string]string{"aws:SourceAccount": account}},
		}},
	}
	_, err = sqsClient.SetQueueAttributes(ctx, &sqs.SetQueueAttributesInput{
		QueueUrl: aws.String(queueURL), Attributes: map[string]string{string(sqstypes.QueueAttributeNamePolicy): string(jsonBytes(t, policy))},
	})
	failAWS(t, "allow the owned topic to deliver to the owned queue", err)
	subscription, err := snsClient.Subscribe(ctx, &sns.SubscribeInput{
		TopicArn: aws.String(topicARN), Protocol: aws.String("sqs"), Endpoint: aws.String(queueARN),
		Attributes: map[string]string{"RawMessageDelivery": "false"},
	})
	failAWS(t, "subscribe the owned SQS fixture", err)
	if !strings.HasPrefix(aws.ToString(subscription.SubscriptionArn), topicARN+":") {
		t.Fatal("AWS did not attach the expected queue subscription")
	}
	message := map[string]any{"mail": map[string]any{
		"messageId": "go-ses-" + marker, "source": "go-probe@example.invalid", "destination": []string{"go-inbox@example.invalid"},
		"timestamp": time.Now().UTC().Format(time.RFC3339), "commonHeaders": map[string]string{"subject": "go-ses-sns-fixture"},
	}}
	published, err := snsClient.Publish(ctx, &sns.PublishInput{TopicArn: aws.String(topicARN), Message: aws.String(string(jsonBytes(t, message)))})
	failAWS(t, "publish synthetic inbound data to the owned SNS topic", err)
	publishedID := aws.ToString(published.MessageId)
	if publishedID == "" {
		t.Fatal("the owned SNS topic did not accept the synthetic message")
	}
	provider := New(Config{TopicARN: topicARN})
	for ctx.Err() == nil {
		response, err := sqsClient.ReceiveMessage(ctx, &sqs.ReceiveMessageInput{
			QueueUrl: aws.String(queueURL), MaxNumberOfMessages: 1, WaitTimeSeconds: 5,
		})
		failAWS(t, "receive the owned signed SNS delivery", err)
		for _, delivery := range response.Messages {
			body := []byte(aws.ToString(delivery.Body))
			var envelope notification
			if err := json.Unmarshal(body, &envelope); err != nil || envelope.MessageID != publishedID || envelope.TopicARN != topicARN || envelope.SignatureVersion != "2" {
				t.Fatal("owned queue received an unexpected SNS envelope")
			}
			verified, err := provider.VerifySignature(ctx, nil, body)
			if err != nil || !verified {
				t.Fatal("native inbound SES rejected the authentic AWS signature")
			}
			parsed, err := provider.ParseWebhookPayload(ctx, nil, body)
			if err != nil || parsed.ID != "go-ses-"+marker || parsed.Subject != "go-ses-sns-fixture" || parsed.From != "go-probe@example.invalid" {
				t.Fatal("native inbound SES lost the signed synthetic email metadata")
			}
			_, err = sqsClient.DeleteMessage(ctx, &sqs.DeleteMessageInput{QueueUrl: aws.String(queueURL), ReceiptHandle: delivery.ReceiptHandle})
			failAWS(t, "acknowledge only the owned test notification", err)
			return
		}
	}
	t.Fatal("the owned SNS delivery did not arrive before timeout")
}

func failAWS(t *testing.T, operation string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("could not %s: %s", operation, awsErrorCode(err))
	}
}

func checkAWSCleanup(t *testing.T, operation string, err error) {
	t.Helper()
	if err != nil {
		t.Errorf("could not %s: %s", operation, awsErrorCode(err))
	}
}

func awsErrorCode(err error) string {
	var api smithy.APIError
	if errors.As(err, &api) {
		switch code := api.ErrorCode(); code {
		case "AccessDenied", "AccessDeniedException", "AuthorizationError", "AuthorizationErrorException", "InvalidClientTokenId",
			"InvalidParameter", "InvalidParameterValue", "NotFound", "QueueDoesNotExist", "Throttling", "ThrottlingException":
			return code
		default:
			return "AWS API error"
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "deadline"
	}
	return "transport or configuration error"
}
