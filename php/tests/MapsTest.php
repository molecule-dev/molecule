<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\Geolocation;
use Molecule\Core\HostedServiceError;
use Molecule\Providers\GoogleMaps;
use Molecule\Providers\HostedGeolocation;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class MapsTest extends TestCase
{
    public function test_google(): void
    {
        $this->compare('google');
    }

    public function test_hosted(): void
    {
        $this->compare('molecule');
        foreach (['http://example.net', 'https://user:pass@example.org', 'http://127.example.org', 'https://example.org?key=x'] as $url) {
            try {
                new HostedGeolocation(['servicesUrl' => $url]);
                self::fail('The endpoint is unsafe');
            } catch (HostedServiceError $e) {
                self::assertSame(400, $e->status);
            }
        }
    }

    private function compare(string $name): void
    {
        $node = new Process(['node', __DIR__.'/published/maps.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        $google = $name === 'google';
        self::assertCount($google ? 11 : 14, $ref['cases']);
        $geo = new Geolocation(new Bonds);
        foreach ($ref['cases'] as $case) {
            $mock = new MockHandler;
            $client = new Client(['handler' => $mock]);
            $geo->setProvider($google ? new GoogleMaps($ref['config'], $client) : new HostedGeolocation($ref['config'], $client));
            $method = $case['method'];
            if ($method === 'distance') {
                self::assertEqualsWithDelta($case['result'], $geo->distance(...$case['args']), 1e-8);

                continue;
            }
            if (isset($case['url'])) {
                $mock->append(new Response($case['status'], [], json_encode($case['data'], JSON_THROW_ON_ERROR)));
            }
            try {
                $result = $geo->$method(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
            } catch (RuntimeException $e) {
                self::assertSame($case['error'], $e->getMessage());
                if (! $google) {
                    self::assertInstanceOf(HostedServiceError::class, $e);
                    self::assertSame($case['code'], $e->status);
                    self::assertSame($case['key'] ?? null, $e->errorKey);
                }
            }
            $request = $mock->getLastRequest();
            if (! isset($case['url'])) {
                self::assertNull($request);

                continue;
            }
            self::assertNotNull($request);
            self::assertSame($google ? 'GET' : 'POST', $request->getMethod());
            self::assertSame($case['url'], preg_replace('/timestamp=\d+/', 'timestamp=TIME', (string) $request->getUri()));
            self::assertSame($case['auth'], $request->getHeaderLine('Authorization'));
            self::assertSame($case['body'], json_decode((string) $request->getBody(), true));
        }
    }
}
