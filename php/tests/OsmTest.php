<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\Geolocation;
use Molecule\Providers\Nominatim;
use Molecule\Providers\Photon;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class OsmTest extends TestCase
{
    public function test_photon(): void
    {
        $this->compare('photon');
    }

    public function test_nominatim(): void
    {
        $this->compare('nominatim');
    }

    private function compare(string $name): void
    {
        $node = new Process(['node', __DIR__.'/published/osm.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount(8, $ref['cases']);
        $mock = new MockHandler;
        $client = new Client(['handler' => $mock]);
        $geo = new Geolocation(new Bonds);
        $geo->setProvider($name === 'photon' ? new Photon($ref['config'], $client) : new Nominatim($ref['config'], $client));
        foreach ($ref['cases'] as $case) {
            $method = $case['method'];
            if ($method === 'distance') {
                self::assertEqualsWithDelta($case['result'], $geo->distance(...$case['args']), 1e-8);

                continue;
            }
            $mock->append(new Response($case['status'], [], json_encode($case['data'], JSON_THROW_ON_ERROR)));
            try {
                $result = $geo->$method(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], json_decode(json_encode($result, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
            } catch (RuntimeException $error) {
                self::assertSame($case['error'], $error->getMessage());
            }
            $request = $mock->getLastRequest();
            self::assertNotNull($request);
            self::assertSame('GET', $request->getMethod());
            self::assertSame($case['url'], (string) $request->getUri());
            foreach ($case['headers'] as $key => $value) {
                self::assertSame($value, $request->getHeaderLine($key));
            }
            self::assertEquals(2, $mock->getLastOptions()['timeout']);
        }
    }
}
