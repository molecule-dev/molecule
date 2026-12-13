<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedDocumentText;
use Molecule\Providers\HostedOcr;
use Molecule\Providers\HostedScreenshots;
use Molecule\Providers\HostedWebContent;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HostedPagesTest extends TestCase
{
    public function test_webcontent(): void
    {
        $this->compare('web-content', 17);
    }

    public function test_screenshots(): void
    {
        $this->compare('screenshots', 22);
    }

    public function test_documenttext(): void
    {
        $this->compare('document-text', 18);
    }

    public function test_ocr(): void
    {
        $this->compare('ocr', 12);
    }

    private function compare(string $name, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/pages.mjs']);
        $spec = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount($count, $spec['cases']);
        foreach ($spec['cases'] as $case) {
            $mock = new MockHandler;
            $client = new Client(['handler' => $mock]);
            $provider = match ($name) {
                'web-content' => new HostedWebContent($spec['config'], $client),
                'screenshots' => new HostedScreenshots($spec['config'], $client),
                'document-text' => new HostedDocumentText($spec['config'], $client),
                'ocr' => new HostedOcr($spec['config'], $client),
                default => throw new \LogicException('Unknown service'),
            };
            $method = $case['method'];
            $args = $case['args'];
            if (isset($args[0]['data'])) {
                $args[0]['data'] = $args[0]['data'] === 'oversize' ? str_repeat('x', 8388609) : base64_decode($args[0]['data']);
            }
            if (isset($case['url'])) {
                $mock->append(new Response($case['status'], ['Retry-After' => '2.4'], json_encode($case['data'], JSON_THROW_ON_ERROR)));
            }
            try {
                $result = $provider->$method(...$args);
                if ($method === 'capture') {
                    $result = base64_encode($result);
                }
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (HostedServiceError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['code'], $e->status);
                self::assertSame($case['retry'] ?? null, $e->retryAfterSeconds);
                self::assertSame($case['key'] ?? null, $e->errorKey);
            }
            $request = $mock->getLastRequest();
            if (! isset($case['url'])) {
                self::assertNull($request);

                continue;
            }
            self::assertNotNull($request);
            self::assertSame('POST', $request->getMethod());
            self::assertSame($case['url'], (string) $request->getUri());
            self::assertSame($case['authorization'], $request->getHeaderLine('Authorization'));
            self::assertSame($case['body'], json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR));
        }
    }
}
