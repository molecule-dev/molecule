<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Providers\FileAudit;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class FileAuditTest extends TestCase
{
    public function test_file_audit(): void
    {
        $dir = sys_get_temp_dir().'/audit-'.bin2hex(random_bytes(12));
        mkdir($dir, 0700);
        try {
            $provider = new FileAudit($dir, 1);
            $provider->log(['actor' => 'alice', 'action' => 'read', 'resource' => 'task', 'details' => ['name' => 'a,b', 'ratio' => 0.25], 'userAgent' => "hello, \"there\"\n"]);
            $provider->log(['actor' => 'alice', 'action' => 'edit', 'resource' => 'task', 'resourceId' => 'file', 'ip' => '127.0.0.1']);
            $files = glob($dir.'/*.ndjson') ?: [];
            self::assertCount(2, $files);
            foreach ($files as $path) {
                self::assertSame(0600, fileperms($path) & 0777);
            }
            $fixture = ['actor' => 'alice', 'action' => 'edit', 'resource' => 'user', 'timestamp' => '2023-01-01T00:00:00.000Z'];
            file_put_contents($dir.'/audit-old.ndjson', "corrupt\n{}\n".json_encode(['id' => 'a'] + $fixture)."\n".json_encode(['id' => 'b'] + $fixture)."\n");
            symlink($dir.'/audit-old.ndjson', $dir.'/audit-link.ndjson');
            $node = new Process(['node', __DIR__.'/published/file-audit.mjs', $dir]);
            $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::assertCount(8, $ref['cases']);
            self::assertSame(6, $ref['cases'][0]['result']['total']);
            foreach ($ref['cases'] as $case) {
                self::assertSame($case['result'], $provider->query($case['options']));
                self::assertSame($case['csv'], $provider->export($case['options'], 'csv'));
                self::assertSame($case['json'], $provider->export($case['options'], 'json'));
            }
            self::assertCount(3, $ref['errors']);
            foreach ($ref['errors'] as [$config,$message]) {
                try {
                    new FileAudit($dir, ...$config);
                    self::fail('Invalid file configuration accepted');
                } catch (InvalidArgumentException $e) {
                    self::assertSame($message, $e->getMessage());
                }
            }
            $link = $dir.'/linked-'.gmdate('Y-m-d').'.ndjson';
            symlink($dir.'/audit-old.ndjson', $link);
            $before = file_get_contents($link);
            try {
                (new FileAudit($dir, filePrefix: 'linked'))->log($fixture);
                self::fail('Followed a symlink');
            } catch (RuntimeException $e) {
                self::assertSame('Unsafe audit file.', $e->getMessage());
            }
            self::assertSame($before, file_get_contents($link));
        } finally {
            foreach (glob($dir.'/*') ?: [] as $file) {
                unlink($file);
            }
            rmdir($dir);
        }
    }
}
