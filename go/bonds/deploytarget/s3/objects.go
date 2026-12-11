package s3

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/core/deploytarget"
)

const (
	ownerMetadata = "molecule-operation"
	lockFilename  = ".molecule-publish"
	manifestFile  = "manifest.json"
	immutable     = "public, max-age=31536000, immutable"
)

func (p *Provider) requestContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if p.timeout > 0 {
		return context.WithTimeout(ctx, p.timeout)
	}
	return context.WithCancel(ctx)
}

type ownership uint8

const (
	unknown ownership = iota
	absent
	ours
	foreign
)

func (p *Provider) put(ctx context.Context, key, token, contentType, cacheControl string, body []byte) error {
	request, done := p.requestContext(ctx)
	defer done()
	_, err := p.client.PutObject(request, &native.PutObjectInput{
		Bucket: aws.String(p.bucket), Key: aws.String(key), ContentType: aws.String(contentType), CacheControl: aws.String(cacheControl),
		Body: bytes.NewReader(body), ContentLength: aws.Int64(int64(len(body))), IfNoneMatch: aws.String("*"), Metadata: map[string]string{ownerMetadata: token},
	}, checksum)
	if err == nil {
		return nil
	}
	// A failed acknowledgement can follow a committed write. Only this operation's
	// marker can confirm it without mistaking another creator for our retry.
	recovery, cancel := cleanupContext(ctx)
	defer cancel()
	switch state := p.owner(recovery, key, token); state {
	case ours:
		return nil
	case foreign:
		return deploytarget.ErrExists
	}
	if status(err, 409, 412) {
		return deploytarget.ErrExists
	}
	if ctx.Err() != nil {
		return errors.Join(deploytarget.ErrCancelled, ctx.Err())
	}
	return deploytarget.ErrRemote
}

func (p *Provider) owner(ctx context.Context, key, token string) ownership {
	request, done := p.requestContext(ctx)
	defer done()
	output, err := p.client.HeadObject(request, &native.HeadObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(key)}, checksum)
	if status(err, 404) {
		return absent
	}
	if err != nil || output == nil {
		return unknown
	}
	for key, value := range output.Metadata {
		if strings.EqualFold(key, ownerMetadata) && value == token {
			return ours
		}
	}
	return foreign
}

func status(err error, statuses ...int) bool {
	var response interface{ HTTPStatusCode() int }
	if errors.As(err, &response) {
		for _, code := range statuses {
			if response.HTTPStatusCode() == code {
				return true
			}
		}
	}
	var service smithy.APIError
	if !errors.As(err, &service) {
		return false
	}
	for _, code := range statuses {
		switch code {
		case 404:
			if service.ErrorCode() == "NoSuchKey" || service.ErrorCode() == "NotFound" {
				return true
			}
		case 409, 412:
			if service.ErrorCode() == "PreconditionFailed" || service.ErrorCode() == "ConditionalRequestConflict" {
				return true
			}
		}
	}
	return false
}

func (p *Provider) list(ctx context.Context, prefix string) ([]string, error) {
	var result []string
	var token *string
	tokens := make(map[string]bool)
	for {
		request, done := p.requestContext(ctx)
		page, err := p.client.ListObjectsV2(request, &native.ListObjectsV2Input{
			Bucket: aws.String(p.bucket), Prefix: aws.String(prefix), ContinuationToken: token,
		}, checksum)
		done()
		if err != nil || page == nil {
			return nil, remoteError(ctx)
		}
		for _, object := range page.Contents {
			key := aws.ToString(object.Key)
			if !strings.HasPrefix(key, prefix) {
				return nil, deploytarget.ErrRemote
			}
			result = append(result, key)
		}
		if !aws.ToBool(page.IsTruncated) {
			return result, nil
		}
		token = page.NextContinuationToken
		value := aws.ToString(token)
		if value == "" || tokens[value] {
			return nil, deploytarget.ErrRemote
		}
		tokens[value] = true
	}
}

func (p *Provider) deleteKeys(ctx context.Context, keys []string) error {
	for from := 0; from < len(keys); from += 1000 {
		batch := keys[from:min(from+1000, len(keys))]
		objects := make([]types.ObjectIdentifier, 0, len(batch))
		for _, key := range batch {
			if !strings.HasPrefix(key, p.prefix) {
				return deploytarget.ErrCleanup
			}
			objects = append(objects, types.ObjectIdentifier{Key: aws.String(key)})
		}
		request, done := p.requestContext(ctx)
		output, err := p.client.DeleteObjects(request, &native.DeleteObjectsInput{
			Bucket: aws.String(p.bucket), Delete: &types.Delete{Objects: objects, Quiet: aws.Bool(true)},
		}, checksum)
		done()
		if err != nil || output == nil || len(output.Errors) != 0 {
			return errors.Join(deploytarget.ErrCleanup, remoteError(ctx))
		}
	}
	return nil
}

func (p *Provider) deleteOwned(ctx context.Context, token string, keys []string) error {
	owned := make([]string, 0, len(keys))
	var err error
	for _, key := range keys {
		switch p.owner(ctx, key, token) {
		case ours:
			owned = append(owned, key)
		case unknown:
			err = deploytarget.ErrCleanup
		}
	}
	return errors.Join(err, p.deleteKeys(ctx, owned))
}

func remoteError(ctx context.Context) error {
	if ctx.Err() != nil {
		return errors.Join(deploytarget.ErrCancelled, ctx.Err())
	}
	return deploytarget.ErrRemote
}

func cleanupContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
}
