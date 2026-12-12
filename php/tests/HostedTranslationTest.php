<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\HostedTranslation;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HostedTranslationTest extends TestCase
{
    public function test_translation(): void
    {
        $ref = new Process(['node', __DIR__.'/published/hosted-translation.mjs']);
        $spec = json_decode($ref->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $mock = new MockHandler;
        $provider = new HostedTranslation($spec['config'], new Client(['handler' => $mock]));
        self::assertSame($spec['languages'], $provider->getSupportedLanguages());
        self::assertSame($spec['unlimited'], is_infinite($provider->getUsage()['characterLimit']));
        self::assertCount(4, $spec['cases']);
        foreach ($spec['cases'] as $case) {
            $mock->append(new Response($case['status'], [], is_string($case['reply']) ? $case['reply'] : json_encode($case['reply'], JSON_THROW_ON_ERROR)));
            try {
                $result = $provider->translate($case['params']);
                self::assertSame($case['result'], $result);
            } catch (HostedServiceError $e) {
                self::assertSame($case['error'], $e->getMessage());
                self::assertSame($case['status'], $e->status);
                self::assertSame($case['key'] ?? null, $e->errorKey);
            }
            $request = $mock->getLastRequest();
            self::assertNotNull($request);
            self::assertSame('POST', $request->getMethod());
            self::assertSame($case['url'], (string) $request->getUri());
            self::assertSame($case['auth'], $request->getHeaderLine('Authorization'));
            self::assertSame($case['body'], json_decode((string) $request->getBody(), true, flags: JSON_THROW_ON_ERROR));
            self::assertSame($case['count'], $provider->getUsage()['characterCount']);
        }
    }
}
