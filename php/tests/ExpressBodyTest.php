<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\ExpressBodyParser;
use Molecule\Middleware\JsonBodyError;
use Molecule\Providers\FilesystemUploads;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\File\UploadedFile;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class ExpressBodyTest extends TestCase
{
    public function test_express(): void
    {
        $node = new Process(['node', __DIR__.'/published/express-body.mjs']);
        $spec = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(14, $spec['cases']);
        self::assertCount(9, $spec['files']);
        $parser = new ExpressBodyParser;
        $core = new BodyParser(new Bonds);
        $core->setBodyParser($parser);
        $core->setJsonParserFactory($parser->jsonParserFactory(...));
        $core->setUploadParserFactory($parser->uploadParserFactory(...));
        foreach ($spec['limits'] as [$n,$formatted]) {
            self::assertSame($formatted, $parser::formatByteLimit($n));
        }
        foreach ($spec['cases'] as $c) {
            self::assertSame($c['multipart'], $parser::isMultipartBody($c['type']));
            self::assertSame($c['form'], $parser::isUrlEncoded($c['type']));
            $request = Request::create('/', 'POST', [], [], [], ['CONTENT_TYPE' => $c['type']], $c['body']);
            $handler = isset($c['options']) ? $core->createJsonParser($c['options']) : $core->getBodyParser();
            $result = $handler($request, null, static function (?JsonBodyError $error = null) use ($request) {
                if ($error) {
                    return ['status' => $error->statusCode, 'key' => $error->errorKey];
                }
                $out = ['body' => $request->attributes->get('body')];
                if ($request->attributes->has('rawBody')) {
                    $out['raw'] = $request->attributes->get('rawBody');
                }
                $out['files'] = BodyParser::getParsedUploads($request);

                return $out;
            });
            if ($result instanceof Response) {
                $result = ['status' => $result->getStatusCode(), 'payload' => json_decode((string) $result->getContent(), true, flags: JSON_THROW_ON_ERROR)];
            }
            self::assertSame($c['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }
        $dir = sys_get_temp_dir().'/express-'.bin2hex(random_bytes(9));
        $storage = new FilesystemUploads($dir);
        $path = $dir.'/input';
        try {
            foreach ($spec['files'] as $c) {
                self::assertSame($c['accept'], $parser::acceptsType($c['opts']['types'], 'text/plain'));
                file_put_contents($path, str_repeat('a', $c['size']));
                clearstatcache(true, $path);
                $files = [];
                for ($i = 0; $i < $c['count']; $i++) {
                    $files[$c['field']][] = new UploadedFile($path, 'a.txt', 'text/plain', null, true);
                }
                $request = Request::create('/', 'POST', ['info' => 'abc'], [], $files, ['CONTENT_TYPE' => $c['type']]);
                $handler = $core->createUploadParser($c['opts'] + ['storage' => static fn () => $storage]);
                $result = $handler($request, null, static fn () => ['body' => (array) $request->attributes->get('body'), 'files' => array_column(BodyParser::getParsedUploads($request), 'filename')]);
                if ($result instanceof Response) {
                    $result = ['status' => $result->getStatusCode(), 'payload' => json_decode((string) $result->getContent(), true, flags: JSON_THROW_ON_ERROR)];
                }
                self::assertSame($c['result'], $result);
                foreach (BodyParser::getParsedUploads($request) as $file) {
                    self::assertSame($c['size'], $file['size']);
                    $storage->deleteFile($file['id']);
                }
                self::assertSame([$path], glob($dir.'/*'));
            }
            $request = Request::create('/', 'POST', [], [], ['file' => new UploadedFile($path, 'a.txt', 'text/plain', null, true)], ['CONTENT_TYPE' => 'multipart/form-data; boundary=sep']);
            $reject = $core->createUploadParser(['field' => 'file', 'storage' => static fn () => $storage]);
            self::assertSame(422, $reject($request, null, static fn () => new Response('', 422))->getStatusCode());
            self::assertSame([$path], glob($dir.'/*'));
        } finally {
            foreach (glob($dir.'/*') ?: [] as $entry) {
                unlink($entry);
            }
            unlink($dir.'/.gitignore');
            rmdir($dir);
        }
    }
}
