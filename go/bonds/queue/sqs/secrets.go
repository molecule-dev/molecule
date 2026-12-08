package sqs

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the AWS settings for this bond.
func SecretDefinitions() []secrets.Definition {
	regionRequired, keyRequired, secretRequired, endpointRequired := true, true, true, false
	defaultRegion := "us-east-1"
	return []secrets.Definition{
		{Key: "AWS_REGION", Required: &regionRequired, Description: "AWS region — The AWS region your resources live in.", Example: "us-east-1", Default: &defaultRegion},
		{Key: "AWS_ACCESS_KEY_ID", Required: &keyRequired,
			Description: "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
			HelpURL:     "https://console.aws.amazon.com/iam/", Example: "AKIA..."},
		{Key: "AWS_SECRET_ACCESS_KEY", Required: &secretRequired,
			Description: "AWS secret access key — Shown once when creating the IAM access key — store it immediately.", HelpURL: "https://console.aws.amazon.com/iam/"},
		{Key: "SQS_ENDPOINT", Required: &endpointRequired,
			Description: "SQS endpoint override — Only for LocalStack or a custom SQS-compatible endpoint. Leave unset for real AWS — queues are addressed by NAME (the queue must exist, or pass { autoCreateQueues: true } to createProvider()).",
			Example:     "http://localhost:4566"},
	}
}
