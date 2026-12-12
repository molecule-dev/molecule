<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use Illuminate\Http\UploadedFile;
use Molecule\Bonds;
use Molecule\Core\UploadRefusedError;
use Molecule\Core\Uploads;
use Molecule\Providers\FilesystemUploads;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class UploadsTest extends TestCase
{
    private string $path;

    private FilesystemUploads $provider;

    private Uploads $uploads;

    protected function setUp(): void
    {
        $this->path = sys_get_temp_dir().'/upload-'.bin2hex(random_bytes(12));
        $this->provider = new FilesystemUploads($this->path);
        $this->uploads = new Uploads(new Bonds);
        $this->uploads->setProvider($this->provider);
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
    private function reference(): array
    {
        return json_decode((new Process(['node', __DIR__.'/published/uploads.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return resource */
    private static function input(string $data)
    {
        $f = fopen('php://temp', 'w+b');
        if (! $f) {
            throw new \RuntimeException;
        }
        fwrite($f, $data);
        rewind($f);

        return $f;
    }

    public function test_uploads(): void
    {
        self::assertSame($this->provider, $this->uploads->storage());
        foreach ($this->reference()['types'] as $case) {
            $type = $case['type'];
            self::assertSame($case['base'], Uploads::baseUploadType($type));
            self::assertSame($case['blocked'], Uploads::isBlockedUploadType($type));
            self::assertSame($case['inline'], Uploads::isInlineUploadType($type));
            $error = null;
            try {
                Uploads::checkType($type);
            } catch (UploadRefusedError $e) {
                $error = [$e->errorKey, $e->status, $e->getMessage()];
            }
            self::assertSame($case['error'], $error);
            $response = Uploads::sendUpload(self::input('abc'), $case['options']);
            foreach ($case['headers'] as $name => $value) {
                self::assertSame($value, $response->headers->get($name));
            }
            ob_start();
            $response->sendContent();
            self::assertSame('abc', ob_get_clean());
        }
    }

    public function test_filesystem(): void
    {
        $data = $this->reference();
        $p = $this->provider;
        $p->ping();
        foreach ($data['files'] as $case) {
            $stream = self::input("abc\0xyz");
            try {
                $file = $p->upload('avatar', $stream, $case['info']);
                self::assertNull($case['error']);
                $id = $file['id'];
                self::assertMatchesRegularExpression('/^[a-f0-9-]{36}$/D', $id);
                unset($file['id']);
                self::assertEquals($case['metadata'], $file);
                $f = $p->getFileStream($id);
                self::assertSame($case['content'], stream_get_contents($f));
                fclose($f);
                $p->deleteFile($id);
                self::assertSame($case['after'], $p->getFile($id));
            } catch (UploadRefusedError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertFalse($case['metadata']['uploaded']);
            } finally {
                fclose($stream);
            }
        }
        $link = $this->path.'/11111111-1111-1111-1111-111111111111';
        symlink($this->path.'/.gitignore', $link);
        foreach ($data['invalid'] as $id => $value) {
            self::assertSame($value, $p->getFile($id));
            $p->deleteFile($id);
        }
        self::assertTrue(is_link($link));
        self::assertSame($data['ignore'], file_get_contents($link));
        $stream = self::input('test');
        $file = $p->upload('a', $stream, ['mimeType' => 'text/plain', 'encoding' => '7bit']);
        fclose($stream);
        $p->abortUpload($file);
        self::assertNull($p->getFile($file['id']));
    }

    public function test_multipart_limits_and_cleanup(): void
    {
        $ok = UploadedFile::fake()->createWithContent('avatar.png', 'abc')->mimeType('image/png');
        $bad = UploadedFile::fake()->createWithContent('avatar.svg', 'svg')->mimeType('image/svg+xml');
        foreach ([
            [[], [], 400, 'middleware.error.fileMissing'],
            [['avatar' => [$ok, $ok]], [], 413, 'middleware.error.tooManyFiles'],
            [['other' => $ok], [], 400, 'middleware.error.unexpectedFile'],
            [['avatar' => $ok], ['maxFileBytes' => 2], 413, 'middleware.error.fileTooLarge'],
            [['avatar' => $ok], ['types' => ['text/*']], 415, 'middleware.error.fileTypeNotAllowed'],
            [['avatar' => [$ok, $bad]], ['maxFiles' => 2], 415, 'uploads.error.fileTypeBlocked'],
            [['avatar' => $ok], ['maxFields' => 0], 413, 'middleware.error.payloadTooLarge'],
            [['avatar' => $ok], ['maxFieldBytes' => 1], 413, 'middleware.error.payloadTooLarge'],
        ] as [$files,$opts,$status,$key]) {
            $r = Request::create('/', 'POST', ['name' => 'abc'], [], $files, ['CONTENT_TYPE' => 'multipart/form-data; boundary=example']);
            $response = ($this->uploads->receiveUploads(['field' => 'avatar'] + $opts))($r, fn () => new Response);
            self::assertSame($status, $response->getStatusCode());
            self::assertSame($key, json_decode($response->getContent(), true, flags: JSON_THROW_ON_ERROR)['errorKey']);
            self::assertSame([], glob($this->path.'/*'));
        }
        $r = Request::create('/', 'POST', [], [], ['avatar' => $ok], ['CONTENT_TYPE' => 'multipart/form-data; boundary=example']);
        ($this->uploads->receiveUploads(['field' => 'avatar', 'types' => ['image/*']]))($r, function ($r) {
            self::assertCount(1, Uploads::getUploads($r, 'avatar'));

            return new Response('', 422);
        });
        self::assertSame([], Uploads::getUploads($r));
        self::assertSame([], glob($this->path.'/*'));
    }
}
