<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Molecule\Bonds;
use Molecule\Core\Logger;
use Molecule\Providers\ConsoleActivity;
use Molecule\Providers\ConsoleLogger;
use Molecule\Providers\HttpActivity;
use Molecule\Providers\HttpAnalytics;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;
use Throwable;

final class TelemetryTest extends TestCase
{
    public function test_published_logging_activity_and_http_events(): void
    {
        $node = new Process(['node', __DIR__.'/published/telemetry.mjs']);
        $expected = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $logs = [];
        $output = static function (string $level, array $args) use (&$logs): void {
            $logs[] = [$level, $args];
        };
        $logger = new Logger(new Bonds, new ConsoleLogger($output));
        $logger->setLogger(new ConsoleLogger($output));
        $states = [$logger->hasLogger()];
        $levels = ['trace', 'debug', 'info', 'warn', 'error'];
        foreach ([...$levels, 'silent'] as $level) {
            $logger->setLevel($level);
            $states[] = $logger->getLevel();
            foreach ($levels as $name) {
                $logger->$name('test', 12);
            }
        }
        $logger->resetLogger();
        $logger->setLevel('info');
        $states[] = $logger->hasLogger();
        self::assertSame($expected['states'], $states);
        $event = ['id' => 'fixture', 'type' => 'sample', 'status' => 'complete', 'timestamp' => 42, 'other' => 'metadata'];
        (new ConsoleActivity($logger))->record($event);
        $requests = $errors = [];
        $http = new Factory;
        $http->fake(static function (Request $request) use (&$requests) {
            $body = $request->data();
            if (isset($body['sentAt'])) {
                self::assertMatchesRegularExpression('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/', $body['sentAt']);
                unset($body['sentAt']);
            }
            $requests[] = [$request->url(), $request->method(), $request->header('Authorization')[0] ?? null, $request->header('X-Molecule-App-Id')[0] ?? null, $body];

            return Factory::response(null, 503);
        });
        (new HttpActivity($http, $logger, 'https://example.invalid/activity', 'example', 'abc'))->record($event);
        self::assertSame($expected['logs'], $logs);
        $provider = new HttpAnalytics($http, 'https://example.invalid/track', 'application', static function (Throwable $error) use (&$errors): void {
            $errors[] = $error->getMessage();
        });
        $provider->identify(['userId' => 'id']);
        $provider->track(['name' => 'event']);
        $provider->page(['name' => 'page']);
        $provider->group('group', ['key' => 'value']);
        $provider->group('second');
        self::assertSame($expected['requests'], $requests);
        self::assertSame($expected['errors'], $errors);
    }
}
