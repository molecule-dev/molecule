package s3

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/core/uploads"
)

// ObjectLock applies retention to each uploaded object.
type ObjectLock struct {
	Mode       types.ObjectLockMode
	RetainDays int
}

func (lock ObjectLock) valid() bool {
	return (lock.Mode == types.ObjectLockModeCompliance || lock.Mode == types.ObjectLockModeGovernance) &&
		lock.RetainDays > 0 && lock.RetainDays <= 365_000
}

type FileHead struct {
	Bytes        int64
	ETag         string
	LastModified time.Time
}

// HeadFile retrieves metadata within this store's namespace without downloading the object.
func (p *Provider) HeadFile(ctx context.Context, id string) (FileHead, error) {
	if err := ctx.Err(); err != nil {
		return FileHead{}, err
	}
	key, valid := p.key(id)
	if !valid {
		return FileHead{}, uploads.ErrMissing
	}
	out, err := p.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(key)})
	if err != nil {
		var service smithy.APIError
		if errors.As(err, &service) {
			switch service.ErrorCode() {
			case "NotFound", "NoSuchKey", "404":
				return FileHead{}, uploads.ErrMissing
			}
		}
		return FileHead{}, err
	}
	return FileHead{Bytes: aws.ToInt64(out.ContentLength), ETag: aws.ToString(out.ETag), LastModified: aws.ToTime(out.LastModified)}, nil
}

type BucketProtection struct {
	Versioning string
	ObjectLock BucketObjectLock
	CheckedAt  time.Time
}

type BucketObjectLock struct {
	Enabled bool
	Mode    types.ObjectLockRetentionMode
	Days    int
	Years   int
}

// DescribeBucketProtection reads the remote versioning and Object Lock settings.
func (p *Provider) DescribeBucketProtection(ctx context.Context) (BucketProtection, error) {
	bucket := aws.String(p.bucket)
	versioning, err := p.client.GetBucketVersioning(ctx, &s3.GetBucketVersioningInput{Bucket: bucket})
	if err != nil {
		return BucketProtection{}, err
	}
	result := BucketProtection{Versioning: string(versioning.Status), CheckedAt: time.Now().UTC()}
	if result.Versioning == "" {
		result.Versioning = "off"
	}
	out, err := p.client.GetObjectLockConfiguration(ctx, &s3.GetObjectLockConfigurationInput{Bucket: bucket})
	if err != nil {
		var service smithy.APIError
		if errors.As(err, &service) && service.ErrorCode() == "ObjectLockConfigurationNotFoundError" {
			return result, nil
		}
		return BucketProtection{}, err
	}
	if cfg := out.ObjectLockConfiguration; cfg != nil {
		result.ObjectLock.Enabled = cfg.ObjectLockEnabled == types.ObjectLockEnabledEnabled
		if cfg.Rule != nil && cfg.Rule.DefaultRetention != nil {
			retention := cfg.Rule.DefaultRetention
			result.ObjectLock.Mode = retention.Mode
			result.ObjectLock.Days = int(aws.ToInt32(retention.Days))
			result.ObjectLock.Years = int(aws.ToInt32(retention.Years))
		}
	}
	return result, nil
}

// BucketProtectionMeets reports each unmet versioning or retention requirement.
func BucketProtectionMeets(protection BucketProtection, minimum ObjectLock) (bool, []string) {
	if !minimum.valid() {
		return false, []string{"the required retention mode and duration are invalid"}
	}
	var reasons []string
	if protection.Versioning != string(types.BucketVersioningStatusEnabled) {
		reasons = append(reasons, fmt.Sprintf("versioning is %s, expected Enabled", protection.Versioning))
	}
	lock := protection.ObjectLock
	switch {
	case !lock.Enabled:
		reasons = append(reasons, "object lock is disabled")
	case lock.Mode != types.ObjectLockRetentionModeCompliance && lock.Mode != types.ObjectLockRetentionModeGovernance:
		reasons = append(reasons, "the bucket has no default retention rule")
	default:
		if minimum.Mode == types.ObjectLockModeCompliance && lock.Mode != types.ObjectLockRetentionModeCompliance {
			reasons = append(reasons, "COMPLIANCE retention is required")
		}
		if total := lock.Days + 365*lock.Years; total < minimum.RetainDays {
			reasons = append(reasons, fmt.Sprintf("default retention is %d days, at least %d days are required", total, minimum.RetainDays))
		}
	}
	return len(reasons) == 0, reasons
}
