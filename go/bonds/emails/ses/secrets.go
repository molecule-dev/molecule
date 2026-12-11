package ses

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions describes the AWS settings used for SES delivery.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{
		{Key: "AWS_ACCESS_KEY_ID", Required: &required,
			Description: "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
			HelpURL:     "https://console.aws.amazon.com/iam/", Example: "AKIA..."},
		{Key: "AWS_SECRET_ACCESS_KEY", Required: &required,
			Description: "AWS secret access key — Shown once when creating the IAM access key — store it immediately.", HelpURL: "https://console.aws.amazon.com/iam/"},
		{Key: "AWS_SES_REGION", Required: &required,
			Description: "AWS SES region — The AWS region where SES is set up (and out of sandbox for production sending).", Example: "us-east-1"},
	}
}
