<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Bonds;
use Molecule\Core\Activity;
use Molecule\Core\ActivityCapture;
use Molecule\Core\ActivitySink;
use Molecule\Core\Logger;
use Molecule\Providers\EmailCapture;
use Molecule\Providers\SmsCapture;
use PHPUnit\Framework\Attributes\RunInSeparateProcess;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class CaptureTest extends TestCase
{
    private function normalize(string $json): string
    {
        $ids = [];
        $json = preg_replace_callback('/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/', static function (array $m) use (&$ids): string {
            return $ids[$m[0]] ??= 'id'.count($ids);
        }, $json);
        self::assertNotNull($json);
        self::assertGreaterThanOrEqual(10, count($ids));

        return (string) preg_replace('/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/', 'timestamp', $json);
    }

    #[RunInSeparateProcess]
    public function test_interception_and_failures(): void
    {
        $email = ['to' => ['sam@example.test', ['address' => 'user@example.test']], 'subject' => 'demo'];
        $batch = [['to' => 'ok', 'message' => 'Text'], ['to' => 'bad', 'message' => 'Other', 'options' => ['from' => 'test']]];
        $subs = [['endpoint' => 'https://example.test/push']];
        $node = new Process(['node', __DIR__.'/published/capture.mjs']);
        $node->setInput(json_encode(compact('email', 'batch', 'subs'), JSON_THROW_ON_ERROR))->mustRun();
        $registry = new Bonds;
        $names = ['email', 'sms', 'channel', 'push-notifications', 'webhook'];
        foreach ($names as $name) {
            $registry->bond($name, new \stdClass);
        }
        $_ENV['MOLECULE_ACTIVITY_URL'] = 'https://example.invalid';
        $_ENV['MOLECULE_ACTIVITY_MODE'] = 'capture';
        $http = new Factory;
        $http->preventStrayRequests();
        (new ActivityCapture($registry, $http, new Logger($registry)))->setupActivityCapture();
        $sink = new class implements ActivitySink
        {
            /** @var list<array<string,mixed>> */
            public array $events = [];

            public function record(array $event): void
            {
                $this->events[] = $event;
            }
        };
        (new Activity($registry))->setSink($sink);
        [$mail,$sms,$channel,$push,$hook] = array_map($registry->require(...), $names);
        $results = [$mail->sendMail($email), $sms->sendBulk($batch), $sms->getStatus('id'), $channel->name, $channel->sendMessage('test', ['text' => 'Hello']), $channel->listSupportedFeatures(), $channel->verifyWebhookSignature([], 'body'), $channel->parseInbound('demo'), $push->sendMany($subs, ['title' => 'Notice'], ['ttl' => 1]), $hook->register('https://example.test', ['order']), $hook->dispatch('order', ['id' => 1]), $hook->list(), $hook->getDeliveryLog('a'), $hook->retry('delivery')];
        try {
            $push->generateVapidKeys();
            self::fail('Intercepted VAPID generation');
        } catch (\LogicException $e) {
            $results[] = $e->getMessage();
        }
        $real = new class
        {
            /** @return array<string,string> */
            public function send(string $to): array
            {
                if ($to === 'bad') {
                    throw new \RuntimeException('Rejected');
                }

                return ['to' => $to, 'status' => 'sent', 'id' => 'ok'];
            }

            public function sendMail(): never
            {
                throw new \RuntimeException('vendor detail');
            }
        };
        $results[] = (new SmsCapture($registry, $real))->sendBulk($batch);
        try {
            (new EmailCapture($registry, $real))->sendMail($email);
            self::fail('Expected failure');
        } catch (\RuntimeException $e) {
            $results[] = $e->getMessage();
        }
        $events = $sink->events;
        self::assertStringNotContainsString('vendor detail', json_encode($events, JSON_THROW_ON_ERROR));
        self::assertJsonStringEqualsJsonString($this->normalize($node->getOutput()), $this->normalize(json_encode(compact('events', 'results'), JSON_THROW_ON_ERROR)));
    }
}
