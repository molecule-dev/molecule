<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Core\UploadStorage;
use Molecule\Providers\Aes;
use Molecule\Providers\EncryptedUploads;
use Molecule\Providers\FilesystemUploads;
use Molecule\Providers\MirrorUploads;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class StorageTest extends TestCase
{
    private const INFO = ['mimeType' => 'application/octet-stream', 'encoding' => 'binary', 'filename' => 'test.bin'];

    private FilesystemUploads $fs;

    private string $path;

    private string $bytes;

    protected function setUp(): void
    {
        $this->path = sys_get_temp_dir().'/storage-'.bin2hex(random_bytes(12));
        $this->fs = new FilesystemUploads($this->path);
        $this->bytes = random_bytes(9213);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->path.'/*') ?: [] as $p) {
            unlink($p);
        }
        unlink($this->path.'/.gitignore');
        rmdir($this->path);
    }

    /** @return array<string,mixed> */
    private function reference(?string $key = null, ?string $phpId = null): array
    {
        $input = ['folder' => $this->path, 'body' => base64_encode($this->bytes), 'info' => self::INFO] + compact('key', 'phpId');
        $node = new Process(['node', __DIR__.'/published/storage.mjs']);
        $node->setInput(json_encode($input, JSON_THROW_ON_ERROR));

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array{id:string,size:int} */
    private function send(UploadStorage $p): array
    {
        $stream = fopen('php://temp', 'w+b');
        self::assertIsResource($stream);
        fwrite($stream, $this->bytes);
        rewind($stream);
        try {
            return $p->upload('résumé', $stream, self::INFO);
        } finally {
            fclose($stream);
        }
    }

    public function test_encrypted(): void
    {
        $key = bin2hex(random_bytes(32));
        $p = new EncryptedUploads($this->fs, new Aes($key), chunkBytes: 4096);
        $file = $this->send($p);
        $case = $this->reference($key, $file['id']);
        self::assertSame($case['size'], $file['size']);
        self::assertSame(base64_encode($this->bytes), $case['plaintext']);
        foreach ($case['ids'] as $i => $id) {
            self::assertSame($case['parsed'][$i], $p::parseId($id));
        }
        $f = $p->getFile($case['id'], ['expectContext' => 'résumé']);
        self::assertIsResource($f);
        self::assertSame($this->bytes, stream_get_contents($f));
        fclose($f);
        try {
            $p->getFile($file['id'], ['expectContext' => 'other']);
            self::fail('Context mismatch accepted');
        } catch (RuntimeException $e) {
            self::assertSame($case['error'], $e->getMessage());
        }
        $p->deleteFile($case['id']);
        $p->abortUpload($file);
        self::assertNull($p->getFile($file['id']));
        self::assertSame([], glob($this->path.'/*'));
    }

    public function test_mirror(): void
    {
        $case = $this->reference();
        $first = ['name' => 'a', 'provider' => $this->fs];
        $p = new MirrorUploads([$first, ['name' => 'b', 'provider' => $this->fs]]);
        self::assertSame($case['targets'], $p->targets);
        foreach ($case['ids'] as $i => $id) {
            $parsed = $p::parseId($id);
            self::assertSame($case['parsed'][$i], $parsed);
            if ($parsed) {
                self::assertSame($id, $p::encodeMirrorId($parsed));
            }
        }
        self::assertSame($case['locations'], $p->locate($case['ids'][0]));
        $file = $this->send($p);
        $copies = $p::parseId($file['id']);
        self::assertNotNull($copies);
        self::assertCount(2, $copies);
        $this->fs->deleteFile($copies[0]['id']);
        $f = $p->getFile($file['id']);
        self::assertIsResource($f);
        self::assertSame($case['fallback'], base64_encode((string) stream_get_contents($f)));
        fclose($f);
        $this->fs->deleteFile($copies[1]['id']);
        $bad = $this->createStub(UploadStorage::class);
        $bad->method('upload')->willThrowException(new RuntimeException('offline'));
        $events = [];
        foreach ([false, true] as $required) {
            $m = new MirrorUploads([$first, ['name' => 'b', 'provider' => $bad, 'required' => $required]], static function ($e) use (&$events) {
                $events[] = [$e['target'], $e['operation']];
            });
            try {
                $stored = $this->send($m);
                self::assertFalse($required);
                self::assertSame($case['success'], array_column($m::parseId($stored['id']) ?? [], 'target'));
                $m->deleteFile($stored['id']);
            } catch (RuntimeException $e) {
                self::assertTrue($required);
                self::assertSame($case['error'], $e->getMessage());
            }
        }
        self::assertSame($case['events'], $events);
        self::assertSame([], glob($this->path.'/*'));
    }
}
