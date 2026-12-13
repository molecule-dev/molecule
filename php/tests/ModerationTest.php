<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedClassifier;
use Molecule\Providers\OpenaiClassifier;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ModerationTest extends TestCase
{
    public function test_molecule(): void
    {
        $this->compare('molecule', 15);
    }

    public function test_openai(): void
    {
        $this->compare('openai', 15);
    }

    private function compare(string $name, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/mod.mjs']);
        $spec = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount($count, $spec['cases']);
        foreach ($spec['cases'] as $case) {
            $mock = new MockHandler;
            $client = new Client(['handler' => $mock]);
            $provider = $name === 'openai' ? new OpenaiClassifier($spec['config'], $client) : new HostedClassifier($spec['config'], $client);
            $method = $case['method'];
            $args = $case['args'];
            if ($method === 'checkImage') {
                $args[0] = $args[0] === 'oversize' ? str_repeat('x', 4194305) : base64_decode($args[0]);
            }
            if (isset($case['url'])) {
                $mock->append(new Response($case['status'], ['Retry-After' => '1.4'], json_encode($case['data'], JSON_THROW_ON_ERROR)));
            }
            try {
                $result = $provider->$method(...$args);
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
