<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Composer\InstalledVersions;
use Illuminate\Http\Client\Factory;
use Molecule\Providers\Mixpanel;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class MixpanelTest extends TestCase
{
    public function test_events(): void
    {
        $node = new Process(['node', __DIR__.'/published/mixpanel.mjs']);
        $c = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $http = new Factory;
        $http->fake();
        $p = new Mixpanel($http, 'example', 'team');
        $event = $c['event'];
        $event['timestamp'] = new \DateTimeImmutable($event['timestamp']);
        $p->identify($c['user']);
        $p->track($event);
        $p->page($c['page']);
        $p->group('team-1', ['paid' => true]);
        $p->flush();
        $http->assertSentCount(4);
        self::assertCount(4, $c['requests']);
        foreach ($http->recorded() as $i => [$req]) {
            $r = $c['requests'][$i];
            self::assertSame('https://api.mixpanel.com'.$r['path'], $req->url());
            self::assertSame('POST', $req->method());
            $expected = $r['data'];
            if ($r['path'] === '/track') {
                self::assertSame('node', $expected['properties']['mp_lib']);
                self::assertNotEmpty($expected['properties']['$lib_version']);
                $expected['properties']['mp_lib'] = 'php';
                $expected['properties']['$lib_version'] = InstalledVersions::getPrettyVersion('molecule/api-analytics-mixpanel');
            }
            self::assertEquals([$expected], json_decode($req->body(), true, flags: JSON_THROW_ON_ERROR));
        }
        (new Mixpanel($http, ''))->track($event);
        $http->assertSentCount(4);
    }
}
