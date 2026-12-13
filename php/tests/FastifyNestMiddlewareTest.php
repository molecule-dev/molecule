<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\FastifyBodyError;
use Molecule\Middleware\FastifyBodyParser;
use Molecule\Middleware\FastifyCookies;
use Molecule\Middleware\FastifyCors;
use Molecule\Middleware\NestBodyError;
use Molecule\Middleware\NestBodyParser;
use Molecule\Middleware\NestCookies;
use Molecule\Middleware\NestCors;
use Molecule\Providers\FilesystemUploads;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\File\UploadedFile;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class FastifyNestMiddlewareTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        if (! is_dir(__DIR__.'/../../packages/api')) {
            self::markTestSkipped('Requires monorepo workspace sources for unpublished Fastify/NestJS packages');
        }
        static $ref;

        return $ref ??= json_decode(
            (new Process(['node', __DIR__.'/published/fastify-nestjs-middleware.mjs'], null, ['LOG_LEVEL' => 'silent', 'NODE_NO_WARNINGS' => '1']))->mustRun()->getOutput(),
            true,
            flags: JSON_THROW_ON_ERROR,
        );
    }

    public function test_body_parser_fastify(): void
    {
        $this->assertBodyParser('fastify', new FastifyBodyParser, self::reference()['bodyParserFastify']);
    }

    public function test_body_parser_nestjs(): void
    {
        $this->assertBodyParser('nestjs', new NestBodyParser, self::reference()['bodyParserNestjs']);
    }

    public function test_cookie_parser_fastify(): void
    {
        $this->assertCookieParser(new FastifyCookies, self::reference()['cookieParserFastify']);
    }

    public function test_cookie_parser_nestjs(): void
    {
        $this->assertCookieParser(new NestCookies, self::reference()['cookieParserNestjs']);
    }

    public function test_cors_fastify(): void
    {
        $this->assertCors(new FastifyCors, self::reference()['corsFastify']);
    }

    public function test_cors_nestjs(): void
    {
        $this->assertCors(new NestCors, self::reference()['corsNestjs']);
    }

    /** @param array<string,mixed> $spec */
    private function assertBodyParser(string $label, FastifyBodyParser|NestBodyParser $parser, array $spec): void
    {
        self::assertCount(14, $spec['cases']);
        self::assertCount(3, $spec['rawCases']);
        self::assertCount(5, $spec['limitErrors']);
        self::assertCount(9, $spec['files']);

        $core = new BodyParser(new Bonds);
        $core->setBodyParser($parser);
        $core->setJsonParserFactory($parser->jsonParserFactory(...));
        $core->setUploadParserFactory($parser->uploadParserFactory(...));

        foreach ($spec['limits'] as [$n, $formatted]) {
            self::assertSame($formatted, $parser::formatByteLimit($n));
        }

        foreach ($spec['cases'] as $c) {
            self::assertSame($c['multipart'], $parser::isMultipartBody($c['type']));
            self::assertSame($c['form'], $parser::isUrlEncoded($c['type']));
            $server = ['CONTENT_TYPE' => $c['type']];
            if (isset($c['declaredLength'])) {
                $server['CONTENT_LENGTH'] = (string) $c['declaredLength'];
            }
            $request = Request::create('/', 'POST', [], [], [], $server, $c['body']);
            $handler = isset($c['options']) ? $core->createJsonParser($c['options']) : $core->getBodyParser();
            $result = $handler($request, null, static function (FastifyBodyError|NestBodyError|null $error = null) use ($request): array {
                if ($error !== null) {
                    return ['status' => $error->statusCode, 'key' => $error->errorKey, 'message' => $error->getMessage()];
                }
                $out = ['body' => $request->attributes->get('body'), 'files' => BodyParser::getParsedUploads($request)];
                if ($request->attributes->has('rawBody')) {
                    $out['raw'] = $request->attributes->get('rawBody');
                }

                return $out;
            });
            if ($result instanceof Response) {
                $result = ['status' => $result->getStatusCode(), 'payload' => json_decode((string) $result->getContent(), true, flags: JSON_THROW_ON_ERROR)];
            }
            self::assertSame($c['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }

        foreach ($spec['rawCases'] as $c) {
            $request = Request::create('/', 'POST', [], [], [], ['CONTENT_TYPE' => $c['type']], $c['body']);
            $handler = $parser->rawParserFactory($c['options']);
            $result = $handler($request, null, static function (FastifyBodyError|NestBodyError|null $error = null) use ($request): array {
                if ($error !== null) {
                    return ['status' => $error->statusCode, 'key' => $error->errorKey, 'message' => $error->getMessage()];
                }
                $out = [];
                if ($request->attributes->has('body')) {
                    $out['body'] = $request->attributes->get('body');
                }
                $out['files'] = BodyParser::getParsedUploads($request);
                if ($request->attributes->has('rawBody')) {
                    $out['raw'] = $request->attributes->get('rawBody');
                }

                return $out;
            });
            self::assertSame($c['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
        }

        foreach ($spec['limitErrors'] as [$limit, $message]) {
            try {
                $core->createJsonParser(['limit' => $limit]);
                self::fail("Invalid limit accepted for {$label}");
            } catch (InvalidArgumentException $error) {
                self::assertSame($message, $error->getMessage());
            }
        }

        $dir = sys_get_temp_dir().'/'.$label.'-body-'.bin2hex(random_bytes(8));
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
                $result = $handler($request, null, static fn (): array => [
                    'body' => (array) $request->attributes->get('body'),
                    'files' => array_column(BodyParser::getParsedUploads($request), 'filename'),
                ]);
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
            self::assertSame(422, $reject($request, null, static fn (): Response => new Response('', 422))->getStatusCode());
            self::assertSame([$path], glob($dir.'/*'));
        } finally {
            foreach (glob($dir.'/*') ?: [] as $entry) {
                unlink($entry);
            }
            if (is_file($dir.'/.gitignore')) {
                unlink($dir.'/.gitignore');
            }
            if (is_dir($dir)) {
                rmdir($dir);
            }
        }
    }

    /** @param array<string,mixed> $ref */
    private function assertCookieParser(FastifyCookies|NestCookies $api, array $ref): void
    {
        $registry = new CookieParser(new Bonds);
        $registry->setCookieParser($api);
        $registry->setCookieParserFactory($api->cookieParserFactory(...));

        $signed = $api->signCookie('molecule', 'previous');
        self::assertSame($ref['signedValue'], $signed);
        self::assertSame($ref['unsignOk'], $api->unsignCookie(substr($signed, 2), ['current', 'previous']));
        self::assertSame($ref['unsignBad'], $api->unsignCookie(substr($signed, 2), ['current']));
        self::assertSame($ref['unsignMalformed'], $api->unsignCookie('no-dot', ['previous']));
        self::assertSame($ref['line'], $api->serializeCookie('example', 'j:{"role":"test"}', $ref['options'], 'previous', 1769904000000));

        $handler = $registry->createCookieParserMiddleware(['current', 'previous']);
        foreach ($ref['cookies'] as $case) {
            $req = Request::create('/');
            $req->headers->set('cookie', $case['header']);
            self::assertTrue($handler($req, null, static fn (): bool => true));
            self::assertSame($case['cookies'], $req->cookies->all());
            self::assertSame($case['signed'], $req->attributes->get('signedCookies'));
            self::assertSame($case['secret'], $req->attributes->get('secret'));
        }

        try {
            $api->serializeCookie('a', 'b', ['signed' => true]);
            self::fail('Expected missing secret error');
        } catch (InvalidArgumentException $e) {
            self::assertSame($ref['missingSecret'], $e->getMessage());
        }

        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage($ref['invalid']);
        $api->cookieParserFactory(['']);
    }

    /** @param list<array<string,mixed>> $cases */
    private function assertCors(FastifyCors|NestCors $api, array $cases): void
    {
        $registry = new Cors(new Bonds);
        $registry->setCors($api);
        $registry->setCorsFactory($api->corsFactory(...));
        self::assertCount(20, $cases);

        foreach ($cases as $case) {
            $req = Request::create('/', $case['method']);
            $req->headers->set('origin', $case['origin']);
            $req->headers->set('access-control-request-headers', 'Content-Type');
            $res = new Response;
            $called = false;
            try {
                $handler = $registry->createCorsMiddleware($case['options']);
                $handler($req, $res, static function () use (&$called): void {
                    $called = true;
                });
                self::assertArrayNotHasKey('error', $case);
            } catch (InvalidArgumentException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
            self::assertSame($case['next'], $called);
            self::assertSame($case['status'] ?? 200, $res->getStatusCode());
            $headers = [];
            foreach ($res->headers->all() as $name => $values) {
                if (! in_array($name, ['date', 'cache-control'], true)) {
                    $headers[$name] = implode(', ', $values);
                }
            }
            ksort($headers);
            ksort($case['headers']);
            self::assertSame($case['headers'], $headers);
        }
    }
}
