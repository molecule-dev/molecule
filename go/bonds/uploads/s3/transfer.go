package s3

import (
	"context"
	"errors"
	"io"
	"os"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

const (
	minPartBytes int64 = 5 << 20
	maxPartBytes int64 = 5 << 30
	maxParts     int64 = 10_000
)

func (p *Provider) put(ctx context.Context, key string, source *os.File, size int64, mimeType string) error {
	started := time.Now().UTC()
	if size > p.partBytes {
		return p.multipart(ctx, key, source, size, mimeType, started)
	}
	request := &s3.PutObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(key), Body: source,
		ContentLength: aws.Int64(size), ContentType: aws.String(mimeType), ContentDisposition: aws.String("attachment"),
		StorageClass: p.storageClass, ChecksumAlgorithm: p.checksum}
	if p.lock.Mode != "" {
		request.ObjectLockMode = p.lock.Mode
		request.ObjectLockRetainUntilDate = aws.Time(started.AddDate(0, 0, p.lock.RetainDays))
	}
	_, err := p.client.PutObject(ctx, request)
	return err
}

func (p *Provider) multipart(ctx context.Context, key string, source io.ReaderAt, size int64, mimeType string, started time.Time) (err error) {
	bucket, object := aws.String(p.bucket), aws.String(key)
	request := &s3.CreateMultipartUploadInput{Bucket: bucket, Key: object, ContentType: aws.String(mimeType),
		ContentDisposition: aws.String("attachment"), StorageClass: p.storageClass, ChecksumAlgorithm: p.checksum}
	if p.lock.Mode != "" {
		request.ObjectLockMode = p.lock.Mode
		request.ObjectLockRetainUntilDate = aws.Time(started.AddDate(0, 0, p.lock.RetainDays))
	}
	startedUpload, err := p.client.CreateMultipartUpload(ctx, request)
	if err != nil {
		return err
	}
	if aws.ToString(startedUpload.UploadId) == "" {
		return errors.New("s3 uploads: multipart response has no upload identifier")
	}
	uploadID := startedUpload.UploadId
	defer func() {
		if err != nil {
			cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer stop()
			_, abortErr := p.client.AbortMultipartUpload(cleanup, &s3.AbortMultipartUploadInput{Bucket: bucket, Key: object, UploadId: uploadID})
			err = errors.Join(err, abortErr)
		}
	}()
	parts := make([]types.CompletedPart, 0, (size+p.partBytes-1)/p.partBytes)
	for offset := int64(0); offset < size; offset += p.partBytes {
		length := min(size-offset, p.partBytes)
		number := aws.Int32(int32(len(parts)) + 1)
		part, err := p.client.UploadPart(ctx, &s3.UploadPartInput{Bucket: bucket, Key: object, UploadId: uploadID,
			PartNumber: number, Body: io.NewSectionReader(source, offset, length), ContentLength: aws.Int64(length), ChecksumAlgorithm: p.checksum})
		if err != nil {
			return err
		}
		parts = append(parts, types.CompletedPart{PartNumber: number, ETag: part.ETag, ChecksumCRC32: part.ChecksumCRC32,
			ChecksumCRC32C: part.ChecksumCRC32C, ChecksumSHA1: part.ChecksumSHA1, ChecksumSHA256: part.ChecksumSHA256})
	}
	_, err = p.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{Bucket: bucket, Key: object, UploadId: uploadID,
		MultipartUpload: &types.CompletedMultipartUpload{Parts: parts}})
	return err
}
