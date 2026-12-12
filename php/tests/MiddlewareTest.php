<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Request;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\CookieParser;
use Molecule\Middleware\Cors;
use Molecule\Middleware\RequestAnalytics;
use Molecule\Middleware\RequestLogging;
use Molecule\Middleware\Validation;
use Molecule\Providers\Analytics;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Process\Process;

final class MiddlewareTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(): array
    {
        $node = new Process(['node', __DIR__.'/published/middleware.mjs']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @param list<mixed> $args */
    private function exercise(object $instance, string $name, string $create, string $factory, array $args): void
    {
        $expected = $this->reference()[$name];
        $events = [$instance->{'has'.$name}()];
        foreach (['get'.$name, $create] as $fn) {
            try {
                $instance->$fn(...$args);
                self::fail('Missing middleware must throw');
            } catch (\LogicException $e) {
                $events[] = $e->getMessage();
            }
        }
        $handler = static fn ($req, $res, $next) => $next();
        $instance->{'set'.$name}($handler);
        $instance->{'set'.$factory.'Factory'}(static function (...$params) use (&$events, $handler) {
            $events[] = $params;

            return $handler;
        });
        $events[] = $instance->{'has'.$name}();
        $events[] = $handler === $instance->{'get'.$name}();
        $actual = $instance->$create(...$args);
        $events[] = $actual === $handler;
        self::assertSame($expected, $events);
        self::assertSame('continued', $instance->{lcfirst($name)}(null, null, static fn () => 'continued'));
    }

    public function test_cookie(): void
    {
        $this->exercise(new CookieParser(new Bonds), 'CookieParser', 'createCookieParserMiddleware', 'CookieParser', [['current', 'previous'], []]);
    }

    public function test_body(): void
    {
        $api = new BodyParser(new Bonds);
        $this->exercise($api, 'BodyParser', 'createJsonParser', 'JsonParser', [['strict' => true, 'limit' => '12kb']]);
        $request = Request::create('/');
        BodyParser::setParsedUploads($request, 'image', [['id' => 'one']]);
        BodyParser::setParsedUploads($request, 'file', [['id' => 'two']]);
        $events = [];
        $parser = $api->createUploadParser(['field' => 'image']);
        $next = static function (?\Throwable $error = null) use (&$events) {
            $events[] = $error?->getMessage() ?? 'next';
        };
        $parser($request, null, $next);
        $api->setUploadParserFactory(static function ($options) use (&$events) {
            $events[] = $options['field'];

            return static fn ($req, $res, $next) => $next();
        });
        $parser($request, null, $next);
        $parser($request, null, $next);
        self::assertSame($this->reference()['uploads'], [$events, BodyParser::getParsedUploads($request), BodyParser::getParsedUploads($request, 'file'), BodyParser::getParsedUploads(null), BodyParser::DEFAULT_MAX_FILE_BYTES, BodyParser::DEFAULT_MAX_FIELDS, BodyParser::DEFAULT_MAX_FIELD_BYTES]);
    }

    public function test_cors(): void
    {
        $this->exercise(new Cors(new Bonds), 'Cors', 'createCorsMiddleware', 'Cors', [['credentials' => true]]);
        foreach ($this->reference()['origins'] as $case) {
            $options = Cors::createDefaultCorsOptions($case['env']);
            $local = in_array(Cors::LOCAL, $options['origin'], true);
            $options['origin'] = array_values(array_diff($options['origin'], [Cors::LOCAL]));
            self::assertSame($case['options'], $options);
            foreach ($case['probes'] as [$url,$allowed]) {
                self::assertSame($allowed, in_array($url, $options['origin'], true) || ($local && preg_match(Cors::LOCAL, $url)));
            }
        }
    }

    public function test_logging(): void
    {
        $this->requests('logs');
    }

    public function test_analytics(): void
    {
        $this->requests('analytics');
    }

    private function requests(string $kind): void
    {
        $bonds = new Bonds;
        $events = [];
        $now = 1000;
        $clock = static function () use (&$now): int {
            return $now;
        };
        if ($kind === 'logs') {
            $writer = $this->createStub(LogWriter::class);
            foreach (['error', 'warn', 'info'] as $level) {
                $writer->method($level)->willReturnCallback(static function (...$args) use (&$events, $level) {
                    $events[] = [$level, ...$args];
                });
            }
            $bonds->bond('logger', $writer);
            $middleware = new RequestLogging($bonds, baseFields: ['service' => 'tests'], resolveFields: static fn ($req, $res) => $res->getStatusCode() === 503 ? throw new \RuntimeException('offline') : ['source' => 'test'], clock: $clock);
        } else {
            $analytics = $this->createStub(Analytics::class);
            $analytics->method('track')->willReturnCallback(static function ($event) use (&$events) {
                $events[] = $event;
            });
            $bonds->bond('analytics', $analytics);
            $middleware = new RequestAnalytics($bonds, clock: $clock);
        }
        foreach (['/health' => 200, '/orders' => 201, '/missing' => 404, '/unavailable' => 503] as $path => $status) {
            $response = new Response('', $status);
            self::assertSame($response, $middleware->handle(Request::create($path.'?query=hidden'), static function () use (&$now, $response) {
                $now += 17;

                return $response;
            }));
        }
        self::assertSame($this->reference()[$kind], $events);
    }

    public function test_validation(): void
    {
        $node = new Process(['node', __DIR__.'/published/validation.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $api = Validation::class;
        foreach ($ref['cases'] as $case) {
            $req = Request::create('/', 'POST');
            $bag = match ($case['target']) {
                'params' => $req->attributes,'query' => $req->query,'body' => $req->request, default => self::fail('Unknown target'),
            };
            $bag->replace($case['input']);
            $validate = $api::{'validate'.ucfirst($case['target'])}([$api, $case['schema']]);
            $res = $validate($req, static fn () => new Response);
            self::assertSame($case['status'], $res->getStatusCode());
            if (isset($case['data'])) {
                self::assertSame($case['data'], $bag->all());
            } else {
                self::assertSame($case['body'], json_decode((string) $res->getContent(), true, flags: JSON_THROW_ON_ERROR));
            }
        }
        self::assertSame($ref['pages'], [$api::paginated([1, 2], 5, 1, 2), $api::paginated([], 0, 1, 10)]);
        self::assertSame($ref['success'], $api::success([1]));
        self::assertSame($ref['errors'], [$api::error('bad'), $api::error('bad', [])]);
    }
}
