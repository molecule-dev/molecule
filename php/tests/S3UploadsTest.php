<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Aws\S3\Exception\S3Exception;
use Aws\S3\S3Client;
use Molecule\Providers\S3Uploads;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class S3UploadsTest extends TestCase
{
    public function test_s3(): void
    {
        $key = getenv('DEPLOY_TARGET_S3_ACCESS_KEY_ID');
        $secret = getenv('DEPLOY_TARGET_S3_SECRET_ACCESS_KEY');
        if (! $key || ! $secret) {
            self::markTestSkipped('Requires local MinIO.');
        }
        $client = new S3Client(['version' => 'latest', 'region' => 'us-east-1', 'endpoint' => 'http://127.0.0.1:9000', 'use_path_style_endpoint' => true, 'credentials' => compact('key', 'secret')]);
        $bucket = 'contract-'.bin2hex(random_bytes(10));
        $p = new S3Uploads($client, $bucket, 'fixture/');
        $client->createBucket(['Bucket' => $bucket]);
        try {
            $node = new Process(['node', __DIR__.'/published/s3.mjs', $bucket]);
            self::assertSame(0, $node->run(), 'The published S3 reference could not complete its MinIO round trip.');
            $case = json_decode($node->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            $p->ping();
            $actual = $p->describeBucketProtection();
            self::assertMatchesRegularExpression('/Z$/', $actual['checkedAt']);
            unset($actual['checkedAt']);
            self::assertEquals($case['protection'], $actual);
            foreach ($case['policies'] as $i => $policy) {
                self::assertSame($case['decisions'][$i], S3Uploads::bucketProtectionMeets($policy, $case['want']));
            }
            foreach ([['bad', 1], ['COMPLIANCE', 0], ['GOVERNANCE', 1]] as $i => [$mode,$retainDays]) {
                try {
                    new S3Uploads($client, $bucket, 'fixture/', compact('mode', 'retainDays'), 'none');
                    self::fail('Invalid object lock accepted');
                } catch (\InvalidArgumentException $e) {
                    self::assertSame($case['checks'][$i], $e->getMessage());
                }
            }
            $body = fopen('php://temp', 'w+b');
            self::assertIsResource($body);
            fwrite($body, "data\0bytes");
            rewind($body);
            $file = $p->upload('asset', $body, $case['info']);
            if (is_resource($body)) {
                fclose($body);
            }
            $id = $file['id'];
            self::assertStringStartsWith('fixture/', $id);
            unset($file['id'],$file['location']);
            self::assertEquals($case['metadata'], $file);
            $head = $p->headFile($id);
            self::assertNotNull($head);
            self::assertSame($case['bytes'], $head['bytes']);
            self::assertSame($case['etag'], $head['etag']);
            self::assertSame('attachment', $client->headObject(['Bucket' => $bucket, 'Key' => $id])['ContentDisposition']);
            $stream = $p->getFile($id);
            self::assertIsResource($stream);
            self::assertSame($case['body'], stream_get_contents($stream));
            fclose($stream);
            foreach (['../'.$id, substr($id, 8), $id."\n"] as $bad) {
                self::assertNull($p->getFile($bad));
                self::assertNull($p->headFile($bad));
                $p->deleteFile($bad);
            }
            $p->abortUpload(['id' => $id]);
            self::assertSame($case['after'], [$p->getFile($id), $p->headFile($id)]);
        } finally {
            foreach ($client->listObjectsV2(['Bucket' => $bucket])['Contents'] ?? [] as $o) {
                $client->deleteObject(['Bucket' => $bucket, 'Key' => $o['Key']]);
            }
            $client->deleteBucket(['Bucket' => $bucket]);
        }
        $this->expectException(S3Exception::class);
        $p->headFile($id);
    }
}
