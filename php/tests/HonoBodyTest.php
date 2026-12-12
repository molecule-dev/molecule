<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Middleware\BodyParser;
use Molecule\Middleware\HonoBodyParser;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Process\Process;
use Throwable;

final class HonoBodyTest extends TestCase
{
    public function test_hono(): void
    {
        $node = new Process(['node', __DIR__.'/published/body-hono.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), false, flags: JSON_THROW_ON_ERROR);
        $registry = new BodyParser(new Bonds);
        $adapter = new HonoBodyParser;
        $registry->setBodyParser($adapter);
        $registry->setJsonParserFactory($adapter->jsonParserFactory(...));
        self::assertCount(30, $ref->cases);
        foreach ($ref->cases as $case) {
            $request = Request::create('/', 'POST', [], [], [], ['CONTENT_TYPE' => $case->type, 'CONTENT_LENGTH' => $case->length ?? strlen($case->text)], $case->text);
            if (isset($case->initial)) {
                $request->attributes->set('body', $case->initial);
            }
            $result = [];
            $next = static function (?Throwable $error = null) use (&$result) {
                $result['next'] = $error?->getMessage() ?? true;
            };
            $handler = isset($case->options) ? $registry->createJsonParser((array) $case->options) : $registry->getBodyParser();
            $response = $handler($request, null, $next);
            if ($response instanceof JsonResponse) {
                $result['status'] = $response->getStatusCode();
                $result['sent'] = json_decode((string) $response->getContent(), false, flags: JSON_THROW_ON_ERROR);
            }
            foreach (['body', 'rawBody'] as $key) {
                if ($request->attributes->has($key)) {
                    $result[$key] = $request->attributes->get($key);
                }
            }
            self::assertJsonStringEqualsJsonString(json_encode($case->result, JSON_THROW_ON_ERROR), json_encode($result, JSON_THROW_ON_ERROR));
        }
        self::assertCount(5, $ref->errors);
        foreach ($ref->errors as [$limit,$message]) {
            try {
                $registry->createJsonParser(compact('limit'));
                self::fail('Invalid limit accepted');
            } catch (InvalidArgumentException $error) {
                self::assertSame($message, $error->getMessage());
            }
        }
    }
}
