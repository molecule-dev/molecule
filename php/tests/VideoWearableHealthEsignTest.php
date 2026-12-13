<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Providers\DailyCoVideoRooms;
use Molecule\Providers\FitbitWearable;
use Molecule\Providers\HelloSignEsign;
use Molecule\Providers\LiveKitVideoRooms;
use Molecule\Providers\OpenFoodFactsNutrition;
use Molecule\Providers\OpenFoodFactsRateLimitedError;
use Molecule\Providers\OuraWearable;
use Molecule\Providers\RxNormDrugDatabase;
use Molecule\Providers\ZoomVideoMeetings;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Psr\Http\Message\ResponseInterface;
use RuntimeException;
use Symfony\Component\Process\Process;

final class VideoWearableHealthEsignTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/video-wearable-health-esign.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /**
     * @param  list<Response>  $responses
     * @param  array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>  $history
     *
     * @param-out array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>|\ArrayAccess<int,array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}> $history
     */
    private function mockClient(array $responses, array &$history): Client
    {
        $stack = HandlerStack::create(new MockHandler($responses));
        $stack->push(Middleware::history($history));

        return new Client(['handler' => $stack]);
    }

    /**
     * @param  array<array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>|\ArrayAccess<int,array{request:RequestInterface,response:ResponseInterface|null,error:mixed,options:array<mixed>}>  $history
     * @return list<array{method:string,url:string,headers:array<string,string>,body:?string}>
     */
    private function extractCalls(array|\ArrayAccess $history): array
    {
        $calls = [];
        if (is_array($history)) {
            foreach ($history as $entry) {
                $req = $entry['request'];
                $headers = [];
                foreach ($req->getHeaders() as $k => $vals) {
                    $lk = strtolower($k);
                    if (in_array($lk, ['authorization', 'accept', 'accept-language', 'content-type', 'user-agent'], true)) {
                        $headers[$lk] = implode(', ', $vals);
                    }
                }
                $raw = (string) $req->getBody();
                $calls[] = [
                    'method' => $req->getMethod(),
                    'url' => (string) $req->getUri(),
                    'headers' => $headers,
                    'body' => $raw !== '' ? $raw : null,
                ];
            }
        }

        return $calls;
    }

    public function test_video_meetings_zoom(): void
    {
        $ref = $this->reference('video-meetings-zoom');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"zm_tok_1","expires_in":3600}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'id' => 123456, 'topic' => 'Sprint Planning', 'agenda' => 'Q4 roadmap', 'type' => 2,
                'start_time' => '2026-12-20T15:00:00Z', 'duration' => 45, 'timezone' => 'UTC', 'password' => 'pw1',
                'join_url' => 'https://zoom.test/j/123456', 'start_url' => 'https://zoom.test/s/123456',
                'settings' => ['host_video' => true, 'waiting_room' => true, 'auto_recording' => 'cloud', 'custom_flag' => 1],
            ], JSON_THROW_ON_ERROR)),
            new Response(404, ['Content-Type' => 'application/json'], '{"message":"Meeting not found"}'),
            new Response(204, [], ''),
            new Response(200, ['Content-Type' => 'application/json'], '{"id":123456,"topic":"Updated Sprint","join_url":"https://zoom.test/j/123456","type":2}'),
            new Response(204, [], ''),
            new Response(200, ['Content-Type' => 'application/json'], '{"meetings":[{"id":777,"topic":"Standup","join_url":"https://zoom.test/j/777","type":8}],"next_page_token":"pg2"}'),
        ], $history);

        $p = new ZoomVideoMeetings([
            'accountId' => 'acc1', 'clientId' => 'cid1', 'clientSecret' => 'csec1',
            'baseUrl' => 'https://zoom.test/v2', 'oauthUrl' => 'https://zoom.test/oauth/token',
            'now' => static fn (): int => 1700000000000,
        ], $client);

        $created = $p->createMeeting([
            'topic' => 'Sprint Planning', 'agenda' => 'Q4 roadmap',
            'startTime' => new \DateTimeImmutable('2026-12-20T15:00:00.000Z'),
            'durationMinutes' => 45, 'timezone' => 'UTC', 'password' => 'pw1',
            'settings' => ['hostVideo' => true, 'waitingRoom' => true, 'autoRecording' => 'cloud', 'extra' => ['custom_flag' => 1]],
        ], 'host@example.com');
        $missing = $p->getMeeting('999');
        $updated = $p->updateMeeting('123456', ['topic' => 'Updated Sprint']);
        $p->deleteMeeting('123456');
        $listed = $p->listMeetings('host@example.com', ['type' => 'instant', 'pageSize' => 10, 'pageToken' => 'pg1']);

        self::assertSame($ref['created'], $created);
        self::assertNull($missing);
        self::assertSame($ref['updated'], $updated);
        self::assertSame($ref['listed'], $listed);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
        }
    }

    public function test_video_rooms_daily_co(): void
    {
        $ref = $this->reference('video-rooms-daily-co');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'name' => 'standup-1', 'url' => 'https://demo.daily.co/standup-1', 'privacy' => 'private',
                'config' => ['exp' => 1800000000, 'max_participants' => 8, 'enable_recording' => 'cloud'],
            ], JSON_THROW_ON_ERROR)),
            new Response(404, ['Content-Type' => 'application/json'], '{"error":"not-found"}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"token":"daily_tok_xyz"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [[
                    'id' => 'rec_1', 'room_name' => 'standup-1', 'start_ts' => 1700000000,
                    'duration' => 120, 'status' => 'finished', 'download_link' => 'https://daily.test/rec_1.mp4',
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(404, ['Content-Type' => 'application/json'], '{"error":"not-found"}'),
        ], $history);

        $p = new DailyCoVideoRooms(['apiKey' => 'daily_key_1', 'baseUrl' => 'https://daily.test/v1'], $client);
        $room = $p->createRoom([
            'name' => 'standup-1', 'privacy' => 'private',
            'expiresAt' => new \DateTimeImmutable('@1800000000'), 'maxParticipants' => 8, 'recording' => true,
        ]);
        $missing = $p->getRoom('ghost');
        $token = $p->createMeetingToken('standup-1', ['isOwner' => true, 'userName' => 'Alice', 'expiresAt' => new \DateTimeImmutable('@1800000000')]);
        $recordings = $p->listRecordings('standup-1');
        $p->deleteRoom('ghost');

        self::assertSame($ref['room'], $room);
        self::assertNull($missing);
        self::assertSame($ref['token'], $token);
        self::assertSame($ref['recordings'], $recordings);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
        }
    }

    public function test_video_rooms_livekit(): void
    {
        $ref = $this->reference('video-rooms-livekit');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"name":"lk-room","max_participants":12,"active_recording":false}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"rooms":[{"name":"lk-room","max_participants":12,"active_recording":true}]}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'items' => [[
                    'egressId' => 'EG_1', 'roomName' => 'lk-room', 'status' => 3,
                    'startedAt' => 1700000000 * 1000000000,
                    'fileResults' => [['location' => 's3://bucket/EG_1.mp4', 'duration' => 65 * 1000000000]],
                ]],
            ], JSON_THROW_ON_ERROR)),
        ], $history);

        $secret = 'super_secret_livekit_key_1234567890';
        $p = new LiveKitVideoRooms([
            'host' => 'https://lk.example.com', 'apiKey' => 'lk_key', 'apiSecret' => $secret,
        ], $client);
        $created = $p->createRoom(['name' => 'lk-room', 'maxParticipants' => 12]);
        $hasToken = is_string($created['token'] ?? null) && count(explode('.', $created['token'])) === 3;
        unset($created['token']);
        $fetched = $p->getRoom('lk-room');
        $tok = $p->createMeetingToken('lk-room', ['isOwner' => true, 'userName' => 'Bob']);
        $decoded = (array) JWT::decode($tok, new Key($secret, 'HS256'));
        $recordings = $p->listRecordings('lk-room');

        $pubErr = '';
        try {
            $p->createRoom(['name' => 'bad', 'privacy' => 'public']);
        } catch (RuntimeException $e) {
            $pubErr = $e->getMessage();
        }
        $recErr = '';
        try {
            $p->createRoom(['name' => 'bad2', 'recording' => true]);
        } catch (RuntimeException $e) {
            $recErr = $e->getMessage();
        }

        self::assertSame($ref['created'], $created);
        self::assertSame($ref['hasToken'], $hasToken);
        self::assertSame($ref['fetched'], $fetched);
        self::assertEquals($ref['tokClaims'], [
            'iss' => $decoded['iss'],
            'sub' => $decoded['sub'],
            'name' => $decoded['name'],
            'video' => (array) $decoded['video'],
        ]);
        self::assertEquals($ref['recordings'], $recordings);
        self::assertSame($ref['pubErr'], $pubErr);
        self::assertSame($ref['recErr'], $recErr);
    }

    public function test_wearable_fitbit(): void
    {
        $ref = $this->reference('wearable-fitbit');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"fb_at_1","refresh_token":"fb_rt_1","expires_in":3600,"scope":"activity sleep","user_id":"FB123"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'summary' => ['steps' => 9500, 'distances' => [['activity' => 'total', 'distance' => 7.2]], 'caloriesOut' => 2200, 'fairlyActiveMinutes' => 20, 'veryActiveMinutes' => 15, 'lightlyActiveMinutes' => 45, 'floors' => 10, 'elevation' => 30, 'restingHeartRate' => 58],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'sleep' => [['logId' => 55, 'dateOfSleep' => '2026-12-10', 'startTime' => '2026-12-09T23:00:00.000Z', 'endTime' => '2026-12-10T07:00:00.000Z', 'duration' => 28800000, 'efficiency' => 94, 'isMainSleep' => true, 'minutesAsleep' => 450, 'timeInBed' => 480, 'levels' => ['summary' => ['wake' => ['minutes' => 30], 'deep' => ['minutes' => 90], 'rem' => ['minutes' => 100], 'light' => ['minutes' => 260]], 'data' => [['dateTime' => '2026-12-09T23:00:00.000Z', 'level' => 'light', 'seconds' => 600]]]]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'activities-heart' => [['dateTime' => '2026-12-10', 'value' => ['restingHeartRate' => 58, 'heartRateZones' => [['name' => 'Fat Burn', 'min' => 100, 'max' => 135, 'minutes' => 32, 'caloriesOut' => 210]]]]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'weight' => [['logId' => 99, 'date' => '2026-12-10', 'time' => '08:00:00', 'weight' => 74.5, 'bmi' => 22.8, 'fat' => 16.2]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
        ], $history);

        $creds = new class
        {
            /** @var array<string,array<string,mixed>> */
            public array $items = [];

            /** @return array<string,mixed>|null */
            public function read(string $uid, string $prov): ?array
            {
                return $this->items["{$uid}:{$prov}"] ?? null;
            }

            /** @param array<string,mixed> $c */
            public function write(string $prov, array $c): void
            {
                $this->items[$c['userId'].':'.$prov] = $c;
            }

            public function remove(string $uid, string $prov): void
            {
                unset($this->items["{$uid}:{$prov}"]);
            }
        };
        $verifiers = new class
        {
            /** @var array<string,string> */
            public array $items = [];

            public function put(string $k, string $v): void
            {
                $this->items[$k] = $v;
            }

            public function take(string $k): ?string
            {
                $v = $this->items[$k] ?? null;
                unset($this->items[$k]);

                return $v;
            }
        };

        $p = new FitbitWearable([
            'clientId' => 'fb_cid', 'clientSecret' => 'fb_sec', 'redirectUri' => 'https://app.test/cb',
            'credentialsStore' => $creds, 'codeVerifierStore' => $verifiers,
            'randomBytes' => static fn (int $n): string => str_repeat("\x07", $n),
            'now' => static fn (): int => 1700000000000,
        ], $client);

        $auth = $p->startAuthorize();
        $verifiers->put('code_1', $verifiers->items[$auth['state']]);
        $conn = $p->connect('u1', 'code_1');
        $activity = $p->getDailyActivity('u1', '2026-12-10');
        $sleep = $p->getDailySleep('u1', '2026-12-10');
        $hr = $p->getDailyHeartRate('u1', '2026-12-10');
        $weight = $p->getWeight('u1', ['start' => '2026-12-01', 'end' => '2026-12-10']);
        $p->disconnect('u1');

        self::assertSame($ref['auth'], $auth);
        self::assertEquals($ref['conn'], $conn);
        self::assertEquals($ref['activity'], $activity);
        self::assertEquals($ref['sleep'], $sleep);
        self::assertEquals($ref['hr'], $hr);
        self::assertEquals($ref['weight'], $weight);
        self::assertSame($ref['remaining'], count($creds->items));

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
        }
    }

    public function test_wearable_oura(): void
    {
        $ref = $this->reference('wearable-oura');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], '{"access_token":"ou_at_1","refresh_token":"ou_rt_1","expires_in":3600,"scope":"daily heartrate"}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [['day' => '2026-12-10', 'steps' => 8100, 'equivalent_walking_distance' => 6200, 'total_calories' => 2100, 'high_activity_time' => 600, 'medium_activity_time' => 1200, 'low_activity_time' => 1800]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [['id' => 'sl_1', 'day' => '2026-12-10', 'bedtime_start' => '2026-12-09T23:00:00.000Z', 'bedtime_end' => '2026-12-10T06:30:00.000Z', 'type' => 'long_sleep', 'total_sleep_duration' => 24000, 'time_in_bed' => 27000, 'awake_time' => 1800, 'light_sleep_duration' => 12000, 'deep_sleep_duration' => 6000, 'rem_sleep_duration' => 6000, 'efficiency' => 89, 'sleep_phase_5_min' => '221134']],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'data' => [['bpm' => 72, 'timestamp' => '2026-12-10T08:00:00Z'], ['bpm' => 54, 'timestamp' => '2026-12-10T04:00:00Z']],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
        ], $history);

        $creds = new class
        {
            /** @var array<string,array<string,mixed>> */
            public array $items = [];

            /** @return array<string,mixed>|null */
            public function read(string $uid, string $prov): ?array
            {
                return $this->items["{$uid}:{$prov}"] ?? null;
            }

            /** @param array<string,mixed> $c */
            public function write(string $prov, array $c): void
            {
                $this->items[$c['userId'].':'.$prov] = $c;
            }

            public function remove(string $uid, string $prov): void
            {
                unset($this->items["{$uid}:{$prov}"]);
            }
        };

        $p = new OuraWearable([
            'clientId' => 'ou_cid', 'clientSecret' => 'ou_sec', 'redirectUri' => 'https://app.test/oura',
            'credentialsStore' => $creds,
            'randomBytes' => static fn (int $n): string => str_repeat("\x05", $n),
            'now' => static fn (): int => 1700000000000,
        ], $client);

        $auth = $p->startAuthorize();
        $conn = $p->connect('u1', 'code_2');
        $activity = $p->getDailyActivity('u1', '2026-12-10');
        $sleep = $p->getDailySleep('u1', '2026-12-10');
        $hr = $p->getDailyHeartRate('u1', '2026-12-10');
        $weight = $p->getWeight('u1', ['start' => '2026-12-01', 'end' => '2026-12-10']);
        $p->disconnect('u1');

        self::assertSame($ref['auth'], $auth);
        self::assertEquals($ref['conn'], $conn);
        self::assertEquals($ref['activity'], $activity);
        self::assertEquals($ref['sleep'], $sleep);
        self::assertEquals($ref['hr'], $hr);
        self::assertSame($ref['weight'], $weight);
        self::assertSame($ref['remaining'], count($creds->items));

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
        }
    }

    public function test_drug_database_rxnorm(): void
    {
        $ref = $this->reference('drug-database-rxnorm');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'drugGroup' => [
                    'conceptGroup' => [
                        ['tty' => 'SCD', 'conceptProperties' => [['rxcui' => '860975', 'name' => 'metformin 500 MG Oral Tablet', 'tty' => 'SCD']]],
                        ['tty' => 'SBD', 'conceptProperties' => [['rxcui' => '860976', 'name' => 'Glucophage 500 MG', 'tty' => 'SBD']]],
                    ],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"properties":{"rxcui":"860975","name":"metformin 500 MG Oral Tablet","tty":"SCD"}}'),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'relatedGroup' => [
                    'conceptGroup' => [
                        ['tty' => 'IN', 'conceptProperties' => [['rxcui' => '6809', 'name' => 'metformin', 'tty' => 'IN']]],
                        ['tty' => 'BN', 'conceptProperties' => [['rxcui' => '151392', 'name' => 'Glucophage', 'tty' => 'BN']]],
                        ['tty' => 'DF', 'conceptProperties' => [['rxcui' => '317541', 'name' => 'Oral Tablet', 'tty' => 'DF']]],
                    ],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'fullInteractionTypeGroup' => [[
                    'sourceName' => 'DrugBank',
                    'fullInteractionType' => [[
                        'minConcept' => [['rxcui' => '6809'], ['rxcui' => '11289']],
                        'interactionPair' => [['severity' => 'high', 'description' => 'Increased risk of bleeding']],
                    ]],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(404, [], '{}'),
            new Response(200, ['Content-Type' => 'application/json'], '{"ndcGroup":{"ndcList":{"ndc":["00087-6060-05","00087-6060-10"]}}}'),
        ], $history);

        $p = new RxNormDrugDatabase(['baseUrl' => 'https://rxnav.test/REST'], $client);
        $search = $p->searchDrug('metformin');
        $detail = $p->getDrug('860975');
        $interactions = $p->checkInteractions(['6809', '11289']);
        $deprecated = $p->checkInteractions(['6809', '9999']);
        $ndcs = $p->getNDCs('860975');

        self::assertSame($ref['search'], $search);
        self::assertSame($ref['detail'], $detail);
        self::assertSame($ref['interactions'], $interactions);
        self::assertSame($ref['deprecated'], $deprecated);
        self::assertSame($ref['ndcs'], $ndcs);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
        }
    }

    public function test_esign_hellosign(): void
    {
        $ref = $this->reference('esign-hellosign');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'signature_request' => [
                    'signature_request_id' => 'sr_1', 'is_complete' => false,
                    'signatures' => [['signer_name' => 'Alice', 'signer_email_address' => 'alice@example.com', 'signer_role' => 'Client', 'status_code' => 'awaiting_signature']],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'signature_request' => [
                    'signature_request_id' => 'sr_1', 'is_complete' => true,
                    'signatures' => [['signer_name' => 'Alice', 'signer_email_address' => 'alice@example.com', 'status_code' => 'signed', 'signed_at' => 1700000000]],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/pdf'], '%PDF-1.4-signed'),
            new Response(200, ['Content-Type' => 'application/json'], '{}'),
        ], $history);

        $p = new HelloSignEsign(['apiKey' => 'hs_test_secret_key'], $client);
        $created = $p->createSignatureRequest([
            'title' => 'NDA', 'message' => 'Please sign',
            'document' => ['url' => 'https://docs.test/nda.pdf'],
            'signers' => [['name' => 'Alice', 'email' => 'alice@example.com', 'role' => 'Client']],
            'ccs' => ['legal@example.com'],
        ]);
        $fetched = $p->getSignatureRequest('sr_1');
        $pdf = $p->getSignedDocument('sr_1');
        $p->cancelSignatureRequest('sr_1');

        $eventTime = '1700000001';
        $eventType = 'signature_request_all_signed';
        $eventHash = hash_hmac('sha256', $eventTime.$eventType, 'hs_test_secret_key');
        $webhook = $p->processWebhook([], [
            'json' => json_encode([
                'event' => ['event_time' => $eventTime, 'event_type' => $eventType, 'event_hash' => $eventHash],
                'signature_request' => ['signature_request_id' => 'sr_1', 'signatures' => [['signer_email_address' => 'alice@example.com', 'status_code' => 'signed']]],
            ], JSON_THROW_ON_ERROR),
        ]);
        $badHashErr = '';
        try {
            $p->processWebhook([], ['event' => ['event_time' => $eventTime, 'event_type' => $eventType, 'event_hash' => str_repeat('00', 32)]]);
        } catch (RuntimeException $e) {
            $badHashErr = $e->getMessage();
        }

        self::assertSame($ref['created'], $created);
        self::assertSame($ref['fetched'], $fetched);
        self::assertSame($ref['pdf'], $pdf);
        self::assertSame($ref['webhook'], $webhook);
        self::assertSame($ref['badHashErr'], $badHashErr);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['method'], $calls[$i]['method']);
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['authorization'], $calls[$i]['headers']['authorization']);
        }
    }

    public function test_nutrition_database_open_food_facts(): void
    {
        $ref = $this->reference('nutrition-database-open-food-facts');
        $history = [];
        $client = $this->mockClient([
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'products' => [[
                    'code' => '3017620422003', 'product_name' => 'Nutella', 'brands' => 'Ferrero, Nutella',
                    'image_front_url' => 'https://img.test/nutella.jpg',
                    'ingredients_text' => 'Sugar, palm oil, hazelnuts',
                    'serving_size' => '15 g', 'serving_quantity' => 15,
                    'nutriments' => [
                        'energy-kcal_100g' => 539, 'proteins_100g' => 6.3, 'fat_100g' => 30.9,
                        'saturated-fat_100g' => 10.6, 'carbohydrates_100g' => 57.5, 'sugars_100g' => 56.3,
                        'fiber_100g' => 3.4, 'salt_100g' => 0.107,
                        'energy-kcal_serving' => 80, 'proteins_serving' => 0.9,
                    ],
                ]],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], json_encode([
                'status' => 1,
                'product' => [
                    'code' => '5449000000996', 'product_name_en' => 'Coca-Cola', 'brands' => 'Coca-Cola',
                    'quantity' => '330 ml',
                    'nutriments' => ['energy-kcal_100g' => 42, 'sugars_100g' => 10.6, 'sodium_100g' => 0.01],
                ],
            ], JSON_THROW_ON_ERROR)),
            new Response(200, ['Content-Type' => 'application/json'], '{"status":0}'),
            new Response(429, ['Retry-After' => '12'], '{}'),
        ], $history);

        $p = new OpenFoodFactsNutrition(['baseUrl' => 'https://off.test', 'userAgent' => 'TestApp/1.0'], $client);
        $search = $p->searchFood('nutella', ['limit' => 5, 'page' => 2]);
        $byBarcode = $p->getFoodByBarcode('5449000000996');
        $missing = $p->getFood('000000');
        $rateErr = null;
        try {
            $p->getFood('999');
        } catch (OpenFoodFactsRateLimitedError $e) {
            $rateErr = ['code' => $e->errorCode, 'retryAfterSeconds' => $e->retryAfterSeconds];
        }

        self::assertEquals($ref['search'], $search);
        self::assertEquals($ref['byBarcode'], $byBarcode);
        self::assertNull($missing);
        self::assertSame($ref['rateErr'], $rateErr);

        $calls = $this->extractCalls($history);
        self::assertCount(count($ref['calls']), $calls);
        foreach ($ref['calls'] as $i => $expectedCall) {
            self::assertSame($expectedCall['url'], $calls[$i]['url']);
            self::assertSame($expectedCall['headers']['user-agent'], $calls[$i]['headers']['user-agent']);
        }
    }
}
