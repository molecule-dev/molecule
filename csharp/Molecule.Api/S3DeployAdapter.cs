using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using Molecule.Core;

namespace Molecule.Api;

public sealed class AwsS3DeployClient : IS3DeployClient, IDisposable
{
  private readonly AmazonS3Client client;

  public AwsS3DeployClient(S3DeployTargetConfig config)
  {
    var s3Config = new AmazonS3Config
    {
      ForcePathStyle = config.ForcePathStyle,
      MaxErrorRetry = 2,
      RequestChecksumCalculation = RequestChecksumCalculation.WHEN_REQUIRED,
      ResponseChecksumValidation = ResponseChecksumValidation.WHEN_REQUIRED,
    };
    if (!string.IsNullOrEmpty(config.Endpoint))
    {
      s3Config.ServiceURL = config.Endpoint;
      s3Config.AuthenticationRegion = string.IsNullOrEmpty(config.Region) ? "auto" : config.Region;
    }
    else
    {
      s3Config.RegionEndpoint = RegionEndpoint.GetBySystemName(string.IsNullOrEmpty(config.Region) ? "us-east-1" : config.Region);
    }

    client = !string.IsNullOrEmpty(config.AccessKeyId) && !string.IsNullOrEmpty(config.SecretAccessKey)
      ? new AmazonS3Client(new BasicAWSCredentials(config.AccessKeyId, config.SecretAccessKey), s3Config)
      : new AmazonS3Client(s3Config);
  }

  public async Task HeadObjectAsync(string bucket, string key, CancellationToken cancel = default)
  {
    try
    {
      await client.GetObjectMetadataAsync(new GetObjectMetadataRequest { BucketName = bucket, Key = key }, cancel);
    }
    catch (AmazonS3Exception ex)
    {
      throw new S3StorageStatusException((int)ex.StatusCode, ex.Message);
    }
  }

  public async Task PutObjectAsync(string bucket, string key, byte[] body, string contentType, string cacheControl, string? ifNoneMatch, CancellationToken cancel = default)
  {
    try
    {
      using var stream = new MemoryStream(body, writable: false);
      var req = new PutObjectRequest
      {
        BucketName = bucket,
        Key = key,
        InputStream = stream,
        ContentType = contentType,
        AutoCloseStream = false,
      };
      req.Headers.CacheControl = cacheControl;
      if (!string.IsNullOrEmpty(ifNoneMatch)) req.IfNoneMatch = ifNoneMatch;
      await client.PutObjectAsync(req, cancel);
    }
    catch (AmazonS3Exception ex)
    {
      throw new S3StorageStatusException((int)ex.StatusCode, ex.Message);
    }
  }

  public async Task<S3ListPage> ListObjectsV2Async(string bucket, string prefix, string? continuationToken, CancellationToken cancel = default)
  {
    try
    {
      var res = await client.ListObjectsV2Async(new ListObjectsV2Request
      {
        BucketName = bucket,
        Prefix = prefix,
        ContinuationToken = continuationToken,
      }, cancel);
      var keys = res.S3Objects?.Select(o => o.Key).Where(k => !string.IsNullOrEmpty(k)).ToArray() ?? [];
      return new S3ListPage(keys, res.IsTruncated == true, res.NextContinuationToken);
    }
    catch (AmazonS3Exception ex)
    {
      throw new S3StorageStatusException((int)ex.StatusCode, ex.Message);
    }
  }

  public async Task<S3DeleteError[]> DeleteObjectsAsync(string bucket, string[] keys, CancellationToken cancel = default)
  {
    if (keys.Length == 0) return [];
    try
    {
      var res = await client.DeleteObjectsAsync(new DeleteObjectsRequest
      {
        BucketName = bucket,
        Quiet = true,
        Objects = keys.Select(k => new KeyVersion { Key = k }).ToList(),
      }, cancel);
      return res.DeleteErrors?.Select(e => new S3DeleteError(e.Key, e.Code, e.Message)).ToArray() ?? [];
    }
    catch (DeleteObjectsException ex)
    {
      return ex.Response?.DeleteErrors?.Select(e => new S3DeleteError(e.Key, e.Code, e.Message)).ToArray()
        ?? [new S3DeleteError(keys[0], "DeleteError", ex.Message)];
    }
    catch (AmazonS3Exception ex)
    {
      throw new S3StorageStatusException((int)ex.StatusCode, ex.Message);
    }
  }

  public void Dispose() => client.Dispose();
}
