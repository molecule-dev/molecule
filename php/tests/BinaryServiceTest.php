<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedImage;
use Molecule\Providers\HostedPdf;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class BinaryServiceTest extends TestCase
{
    public function test_image(): void
    {
        $this->compare('image', 19);
    }

    public function test_pdf(): void
    {
        $this->compare('pdf', 20);
    }

    private function compare(string $kind, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/binary.mjs']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        self::assertCount($count, $cases);
        foreach ($cases as $case) {
            $mock = new MockHandler([new Response($case['status'], [], json_encode($case['response'], JSON_THROW_ON_ERROR))]);
            $client = new Client(['handler' => $mock]);
            $config = ['apiKey' => 'fixture', 'servicesUrl' => 'https://media.example.test/v1'];
            $api = $kind === 'pdf' ? new HostedPdf($config, $client) : new HostedImage($config, $client);
            $method = $case['method'];
            $args = $case['args'];
            if ($kind === 'pdf' && str_starts_with($method, 'get')) {
                $args[0] = base64_decode($args[0], true);
            }
            try {
                $result = $api->$method(...$args);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], is_string($result) ? base64_encode($result) : $result);
            } catch (HostedServiceError $e) {
                self::assertSame($case['error'] ?? null, [$e->getMessage(), $e->status, $e->errorKey]);
            }
            $request = $mock->getLastRequest();
            if (! isset($case['request'])) {
                self::assertNull($request);

                continue;
            }
            self::assertNotNull($request);
            self::assertSame('Bearer fixture', $request->getHeaderLine('Authorization'));
            self::assertSame('POST', $request->getMethod());
            self::assertSame($case['request'], ['url' => (string) $request->getUri(), 'body' => json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR)]);
        }
    }
}
