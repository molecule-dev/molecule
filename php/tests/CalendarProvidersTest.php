<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Calendar;
use Molecule\Providers\GoogleCalendar;
use Molecule\Providers\MicrosoftCalendar;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;
use Throwable;

final class CalendarProvidersTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $ref = null;

    /** @return array<string,mixed> */
    private static function ref(): array
    {
        if (self::$ref === null) {
            $process = new Process(['node', __DIR__.'/published/calendar-providers.mjs']);
            /** @var array<string,mixed> $decoded */
            $decoded = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
            self::$ref = $decoded;
        }

        return self::$ref;
    }

    /**
     * @param  list<Response|Throwable>  $responses
     * @param  callable(Client): mixed  $runner
     * @return array{ok:true,result:mixed,requests:list<array{url:string,method:string,headers:array<string,string>,body:?string}>,timeouts:list<float|null>}|array{ok:false,error:string,requests:list<array{url:string,method:string,headers:array<string,string>,body:?string}>,timeouts:list<float|null>}
     */
    private static function runWithMocks(array $responses, callable $runner): array
    {
        $history = [];
        $stack = HandlerStack::create(new MockHandler($responses));
        $stack->push(Middleware::history($history));
        $client = new Client(['handler' => $stack]);

        $ok = true;
        $result = null;
        $error = null;
        try {
            $result = $runner($client);
        } catch (Throwable $e) {
            $ok = false;
            $error = $e->getMessage();
        }

        $requests = [];
        $timeouts = [];
        self::assertIsArray($history);
        foreach ($history as $tx) {
            /** @var Request $req */
            $req = $tx['request'];
            $headers = [];
            foreach ($req->getHeaders() as $name => $values) {
                $lower = strtolower($name);
                if ($lower === 'host' || $lower === 'user-agent' || $lower === 'content-length') {
                    continue;
                }
                $headers[$lower] = implode(', ', $values);
            }
            ksort($headers);
            $rawBody = (string) $req->getBody();
            $requests[] = [
                'url' => (string) $req->getUri(),
                'method' => strtoupper($req->getMethod()),
                'headers' => $headers,
                'body' => $rawBody === '' ? null : $rawBody,
            ];
            $timeout = $tx['options']['timeout'] ?? null;
            $timeouts[] = is_int($timeout) || is_float($timeout) ? (float) $timeout : null;
        }

        if ($ok) {
            return ['ok' => true, 'result' => $result, 'requests' => $requests, 'timeouts' => $timeouts];
        }

        return ['ok' => false, 'error' => (string) $error, 'requests' => $requests, 'timeouts' => $timeouts];
    }

    /** @param array<string,mixed> $body */
    private static function jsonResponse(array $body, int $status = 200): Response
    {
        return new Response($status, ['content-type' => 'application/json'], json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    }

    /** @return array<string,array{list<array{start:string,end:string}>,string,string,int|float}> */
    private static function freeSlotFixtures(): array
    {
        return [
            'emptyBusy' => [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', 30],
            'tooShortWindow' => [[], '2026-05-02T09:00:00Z', '2026-05-02T09:15:00Z', 30],
            'overlappingUnsorted' => [
                [
                    ['start' => '2026-05-02T10:30:00Z', 'end' => '2026-05-02T11:30:00Z'],
                    ['start' => '2026-05-02T10:00:00Z', 'end' => '2026-05-02T11:00:00Z'],
                    ['start' => '2026-05-02T11:30:00Z', 'end' => '2026-05-02T12:00:00Z'],
                ],
                '2026-05-02T09:00:00Z',
                '2026-05-02T13:00:00Z',
                30,
            ],
            'shortMiddleGapDropped' => [
                [
                    ['start' => '2026-05-02T09:30:00Z', 'end' => '2026-05-02T10:00:00Z'],
                    ['start' => '2026-05-02T10:15:00Z', 'end' => '2026-05-02T11:00:00Z'],
                ],
                '2026-05-02T09:00:00Z',
                '2026-05-02T11:30:00Z',
                30,
            ],
            'shortEndGapsDropped' => [
                [['start' => '2026-05-02T09:10:00Z', 'end' => '2026-05-02T10:50:00Z']],
                '2026-05-02T09:00:00Z',
                '2026-05-02T11:00:00Z',
                30,
            ],
            'clampedAndOutside' => [
                [
                    ['start' => '2026-05-02T08:00:00Z', 'end' => '2026-05-02T09:30:00Z'],
                    ['start' => '2026-05-02T10:30:00Z', 'end' => '2026-05-02T12:00:00Z'],
                    ['start' => '2026-05-02T06:00:00Z', 'end' => '2026-05-02T07:00:00Z'],
                    ['start' => '2026-05-02T13:00:00Z', 'end' => '2026-05-02T14:00:00Z'],
                ],
                '2026-05-02T09:00:00Z',
                '2026-05-02T11:00:00Z',
                30,
            ],
            'invalidAndInverted' => [
                [
                    ['start' => 'invalid', 'end' => '2026-05-02T10:00:00Z'],
                    ['start' => '2026-05-02T11:00:00Z', 'end' => '2026-05-02T10:00:00Z'],
                    ['start' => '2026-05-02T09:30:00.0000000Z', 'end' => '2026-05-02T10:00:00.0000000Z'],
                ],
                '2026-05-02T09:00:00-00:00',
                '2026-05-02T10:30:00+00:00',
                30,
            ],
            'invalidWindowStrings' => [[], 'a', 'b', 30],
            'zeroDuration' => [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', 0],
            'negativeDuration' => [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', -15],
            'invertedWindow' => [[], '2026-05-02T11:00:00Z', '2026-05-02T10:00:00Z', 30],
        ];
    }

    /** @return LogWriter&object{errors:list<list<mixed>>} */
    private static function spyLogger(): LogWriter
    {
        return new class implements LogWriter
        {
            /** @var list<list<mixed>> */
            public array $errors = [];

            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void
            {
                $this->errors[] = array_values($args);
            }
        };
    }

    private static function setEnv(string $name, ?string $value): void
    {
        if ($value === null) {
            putenv($name);
            unset($_ENV[$name]);
        } else {
            putenv("{$name}={$value}");
            $_ENV[$name] = $value;
        }
    }

    public function test_calendar_google(): void
    {
        $all = self::ref();
        /** @var int $fixedNow */
        $fixedNow = $all['fixedNow'];
        /** @var array{secrets:list<array<string,mixed>>,freeSlots:array<string,mixed>,cases:array<string,array<string,mixed>>} $ref */
        $ref = $all['google'];

        self::assertSame($ref['secrets'], GoogleCalendar::secretDefinitions());

        $actualFreeSlots = [];
        foreach (self::freeSlotFixtures() as $name => [$busy, $start, $end, $duration]) {
            $actualFreeSlots[$name] = GoogleCalendar::computeFreeSlots($busy, $start, $end, $duration);
        }
        self::assertSame($ref['freeSlots'], $actualFreeSlots);

        $creds = ['accessToken' => 'access-1', 'refreshToken' => 'refresh-1'];
        $baseOpts = [
            'clientId' => 'g-client-id',
            'clientSecret' => 'g-client-secret',
            'nowMs' => static fn (): int => $fixedNow,
        ];

        $wire = static function (Client $client, array $opts = [], ?LogWriter $logger = null): Calendar {
            $calendar = new Calendar(new Bonds);
            $calendar->setProvider(GoogleCalendar::create($opts, $client, $logger));

            return $calendar;
        };

        $actualCases = [];

        $actualCases['listCalendars'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'items' => [
                        [
                            'id' => 'primary',
                            'summary' => 'Me',
                            'description' => 'Personal',
                            'timeZone' => 'America/Los_Angeles',
                            'primary' => true,
                            'accessRole' => 'owner',
                        ],
                        ['id' => 'work@example.com', 'summary' => 'Work'],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertSame([15.0], $actualCases['listCalendars']['timeouts']);

        $actualCases['listCalendarsEmpty'] = self::runWithMocks(
            [self::jsonResponse([])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['listEvents'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'items' => [
                        [
                            'id' => 'evt-1',
                            'summary' => 'Lunch',
                            'description' => 'tasty',
                            'location' => 'Diner',
                            'start' => ['dateTime' => '2026-05-02T12:00:00Z', 'timeZone' => 'UTC'],
                            'end' => ['dateTime' => '2026-05-02T13:00:00Z', 'timeZone' => 'UTC'],
                            'status' => 'confirmed',
                            'hangoutLink' => 'https://meet.google.com/abc',
                            'attendees' => [
                                ['email' => 'a@example.com', 'displayName' => 'A', 'responseStatus' => 'accepted'],
                                ['email' => 'b@example.com', 'optional' => true, 'responseStatus' => 'tentative'],
                                ['email' => '', 'displayName' => 'noemail'],
                            ],
                        ],
                        [
                            'id' => 'evt-2',
                            'summary' => 'Holiday',
                            'start' => ['date' => '2026-05-04'],
                            'end' => ['date' => '2026-05-05'],
                            'attendees' => [],
                        ],
                        [
                            'id' => 'evt-3',
                            'start' => ['dateTime' => '2026-05-06T08:00:00-07:00'],
                            'end' => ['dateTime' => '2026-05-06T09:00:00-07:00', 'timeZone' => 'America/Los_Angeles'],
                        ],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listEvents($creds, 'work+team@example.com', [
                'timeMin' => '2026-05-01T00:00:00Z',
                'timeMax' => '2026-05-08T00:00:00Z',
                'maxResults' => 50,
            ]),
        );

        $actualCases['listEventsDefaultsAndOverrides'] = self::runWithMocks(
            [self::jsonResponse(['items' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->listEvents($creds, 'primary', [
                'timeMin' => '2026-05-01T00:00:00Z',
                'timeMax' => '2026-05-08T00:00:00Z',
                'singleEvents' => false,
                'orderBy' => 'updated',
            ]),
        );

        $actualCases['createEventTimed'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-new',
                    'summary' => 'Meeting',
                    'description' => 'Discuss Q2',
                    'location' => 'Room 4',
                    'start' => ['dateTime' => '2026-05-02T10:00:00Z', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-02T11:00:00Z', 'timeZone' => 'UTC'],
                    'status' => 'confirmed',
                    'attendees' => [['email' => 'a@example.com', 'displayName' => 'A', 'optional' => false]],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'primary', [
                'summary' => 'Meeting',
                'description' => 'Discuss Q2',
                'location' => 'Room 4',
                'start' => '2026-05-02T10:00:00Z',
                'end' => '2026-05-02T11:00:00Z',
                'timeZone' => 'UTC',
                'status' => 'confirmed',
                'attendees' => [['email' => 'a@example.com', 'displayName' => 'A', 'optional' => false]],
            ]),
        );

        $actualCases['createEventAllDay'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-allday',
                    'summary' => 'Holiday',
                    'start' => ['date' => '2026-05-04'],
                    'end' => ['date' => '2026-05-05'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'primary', [
                'summary' => 'Holiday',
                'start' => '2026-05-04',
                'end' => '2026-05-05',
                'allDay' => true,
            ]),
        );

        $actualCases['createEventNoTz'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-notz',
                    'summary' => 'Quick sync',
                    'start' => ['dateTime' => '2026-05-02T10:00:00Z'],
                    'end' => ['dateTime' => '2026-05-02T10:30:00Z'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'primary', [
                'summary' => 'Quick sync',
                'start' => '2026-05-02T10:00:00Z',
                'end' => '2026-05-02T10:30:00Z',
            ]),
        );

        $actualCases['updateEvent'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => "evt/1+2!(a)'*",
                    'summary' => 'New title',
                    'start' => ['dateTime' => '2026-05-02T12:00:00Z'],
                    'end' => ['dateTime' => '2026-05-02T13:00:00Z'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->updateEvent($creds, 'work@example.com', "evt/1+2!(a)'*", ['summary' => 'New title']),
        );

        $actualCases['updateEventEmpty'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-1',
                    'summary' => 'Unchanged',
                    'start' => ['dateTime' => '2026-05-02T12:00:00Z'],
                    'end' => ['dateTime' => '2026-05-02T13:00:00Z'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->updateEvent($creds, 'primary', 'evt-1', []),
        );

        $actualCases['deleteEvent'] = self::runWithMocks(
            [new Response(204)],
            static fn (Client $c) => $wire($c, $baseOpts)->deleteEvent($creds, 'work@example.com', 'evt/1+2'),
        );

        $actualCases['findFreeSlots'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'calendars' => [
                        'primary' => [
                            'busy' => [['start' => '2026-05-02T10:00:00Z', 'end' => '2026-05-02T11:00:00Z']],
                        ],
                        'work@example.com' => [
                            'busy' => [['start' => '2026-05-02T12:00:00Z', 'end' => '2026-05-02T13:00:00Z']],
                        ],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->findFreeSlots($creds, ['primary', 'work@example.com'], [
                'timeMin' => '2026-05-02T09:00:00Z',
                'timeMax' => '2026-05-02T14:00:00Z',
                'durationMinutes' => 30,
            ]),
        );

        $actualCases['findFreeSlotsWithTimeZoneAndInvalidWindow'] = self::runWithMocks(
            [self::jsonResponse(['calendars' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->findFreeSlots($creds, ['primary'], [
                'timeMin' => 'a',
                'timeMax' => 'b',
                'durationMinutes' => 30,
                'timeZone' => 'America/New_York',
            ]),
        );

        $actualCases['reactiveRefresh401'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'invalid_grant'], 401),
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600, 'token_type' => 'Bearer']),
                self::jsonResponse(['items' => [['id' => 'primary', 'summary' => 'Me']]]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['proactiveRefreshPast'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-fresh', 'expires_in' => 3600]),
                self::jsonResponse(['items' => []]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1000]),
        );

        $actualCases['proactiveRefreshExactBoundary'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-boundary']),
                self::jsonResponse(['items' => []]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow]),
        );

        $actualCases['futureExpiresNoRefresh'] = self::runWithMocks(
            [self::jsonResponse(['items' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow + 60_000]),
        );

        $spyLogger = self::spyLogger();
        $actualCases['non401ServerError'] = self::runWithMocks(
            [self::jsonResponse(['error_description' => 'Bearer access-1 leaked'], 500)],
            static fn (Client $c) => $wire($c, $baseOpts, $spyLogger)->listCalendars($creds),
        );
        self::assertCount(1, $spyLogger->errors);
        self::assertSame('Google Calendar listCalendars failed', $spyLogger->errors[0][0]);
        self::assertInstanceOf(Throwable::class, $spyLogger->errors[0][1]);
        self::assertStringNotContainsString('access-1', $spyLogger->errors[0][1]->getMessage());
        self::assertStringNotContainsString('Bearer', $spyLogger->errors[0][1]->getMessage());

        $actualCases['reactiveRefreshHttpFailure'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['error_description' => 'refresh-1 revoked'], 400),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertStringNotContainsString('refresh-1', $actualCases['reactiveRefreshHttpFailure']['error'] ?? '');

        $actualCases['proactiveRefreshHttpFailure'] = self::runWithMocks(
            [self::jsonResponse(['error_description' => 'refresh-1 revoked'], 400)],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );
        self::assertStringNotContainsString('refresh-1', $actualCases['proactiveRefreshHttpFailure']['error'] ?? '');

        $actualCases['proactiveRefreshEmptyToken'] = self::runWithMocks(
            [self::jsonResponse(['token_type' => 'Bearer'])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['proactiveRefreshNonJson'] = self::runWithMocks(
            [new Response(200, ['content-type' => 'text/plain'], 'not-json')],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['deleteEventWith401Refresh'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['access_token' => 'access-del', 'expires_in' => 1200]),
                new Response(204),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->deleteEvent($creds, 'primary', 'evt-del'),
        );

        $actualCases['noDoubleRefreshOnSecond401'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600]),
                self::jsonResponse(['error' => 'still_unauthorized'], 401),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['proactiveRefreshThen401NoSecondRefresh'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600]),
                self::jsonResponse(['error' => 'rejected'], 401),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['networkError'] = self::runWithMocks(
            [new ConnectException('socket hang up access-1', new Request('GET', 'https://www.googleapis.com/calendar/v3/users/me/calendarList'))],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertStringNotContainsString('access-1', $actualCases['networkError']['error'] ?? '');

        $prevId = getenv('OAUTH_GOOGLE_CLIENT_ID');
        $prevSecret = getenv('OAUTH_GOOGLE_CLIENT_SECRET');
        try {
            self::setEnv('OAUTH_GOOGLE_CLIENT_ID', null);
            self::setEnv('OAUTH_GOOGLE_CLIENT_SECRET', null);

            $actualCases['missingClientIdOn401'] = self::runWithMocks(
                [self::jsonResponse([], 401)],
                static fn (Client $c) => $wire($c, ['nowMs' => static fn (): int => $fixedNow])->listCalendars($creds),
            );

            $actualCases['missingClientSecretOnProactive'] = self::runWithMocks(
                [],
                static fn (Client $c) => $wire($c, ['clientId' => 'only-id', 'nowMs' => static fn (): int => $fixedNow])->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
            );

            $actualCases['customUrls'] = self::runWithMocks(
                [
                    self::jsonResponse(['access_token' => 'custom-access', 'expires_in' => 1800]),
                    self::jsonResponse(['items' => []]),
                ],
                static fn (Client $c) => $wire($c, [
                    'clientId' => 'custom-id',
                    'clientSecret' => 'custom-secret',
                    'apiBaseUrl' => 'https://fake-google.test/calendar/v3',
                    'tokenUrl' => 'https://fake-google.test/token',
                    'timeoutMs' => 1234,
                    'nowMs' => static fn (): int => $fixedNow,
                ])->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
            );
            self::assertSame([1.234, 1.234], $actualCases['customUrls']['timeouts']);

            // Verify lazy environment variable fallback and real wall-clock expiresAt.
            self::setEnv('OAUTH_GOOGLE_CLIENT_ID', 'env-g-id');
            self::setEnv('OAUTH_GOOGLE_CLIENT_SECRET', 'env-g-secret');
            $beforeMs = (int) floor(microtime(true) * 1000.0);
            $envRun = self::runWithMocks(
                [
                    self::jsonResponse(['access_token' => 'env-access', 'expires_in' => 600]),
                    self::jsonResponse(['items' => []]),
                ],
                static fn (Client $c) => $wire($c)->listCalendars($creds + ['expiresAt' => 1]),
            );
            $afterMs = (int) ceil(microtime(true) * 1000.0);
            self::assertTrue($envRun['ok']);
            $tokenBody = json_decode((string) $envRun['requests'][0]['body'], true, flags: JSON_THROW_ON_ERROR);
            self::assertSame('env-g-id', $tokenBody['client_id']);
            self::assertSame('env-g-secret', $tokenBody['client_secret']);
            /** @var array{credentials:array{expiresAt:int}} $envRes */
            $envRes = $envRun['result'];
            self::assertGreaterThanOrEqual($beforeMs + 600_000, $envRes['credentials']['expiresAt']);
            self::assertLessThanOrEqual($afterMs + 600_000, $envRes['credentials']['expiresAt']);
        } finally {
            self::setEnv('OAUTH_GOOGLE_CLIENT_ID', is_string($prevId) ? $prevId : null);
            self::setEnv('OAUTH_GOOGLE_CLIENT_SECRET', is_string($prevSecret) ? $prevSecret : null);
        }

        self::assertSame(array_keys($ref['cases']), array_keys($actualCases));
        foreach ($ref['cases'] as $name => $expected) {
            $actual = $actualCases[$name];
            unset($actual['timeouts']);
            self::assertSame($expected, $actual, "Google Calendar parity mismatch on case '{$name}'");
        }
    }

    public function test_calendar_microsoft(): void
    {
        $all = self::ref();
        /** @var int $fixedNow */
        $fixedNow = $all['fixedNow'];
        /** @var array{secrets:list<array<string,mixed>>,freeSlots:array<string,mixed>,cases:array<string,array<string,mixed>>} $ref */
        $ref = $all['microsoft'];

        self::assertSame($ref['secrets'], MicrosoftCalendar::secretDefinitions());

        $actualFreeSlots = [];
        foreach (self::freeSlotFixtures() as $name => [$busy, $start, $end, $duration]) {
            $actualFreeSlots[$name] = MicrosoftCalendar::computeFreeSlots($busy, $start, $end, $duration);
        }
        self::assertSame($ref['freeSlots'], $actualFreeSlots);

        $creds = ['accessToken' => 'access-1', 'refreshToken' => 'refresh-1'];
        $baseOpts = [
            'clientId' => 'm-client-id',
            'clientSecret' => 'm-client-secret',
            'nowMs' => static fn (): int => $fixedNow,
        ];

        $wire = static function (Client $client, array $opts = [], ?LogWriter $logger = null): Calendar {
            $calendar = new Calendar(new Bonds);
            $calendar->setProvider(MicrosoftCalendar::create($opts, $client, $logger));

            return $calendar;
        };

        $actualCases = [];

        $actualCases['listCalendars'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'value' => [
                        ['id' => 'cal-1', 'name' => 'Calendar', 'isDefaultCalendar' => true, 'canEdit' => true],
                        ['id' => 'cal-2', 'name' => 'Shared', 'description' => 'Team', 'canEdit' => false],
                        ['id' => 'cal-3'],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertSame([15.0], $actualCases['listCalendars']['timeouts']);

        $actualCases['listCalendarsEmpty'] = self::runWithMocks(
            [self::jsonResponse([])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['listEvents'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'value' => [
                        [
                            'id' => 'evt-1',
                            'subject' => 'Lunch',
                            'bodyPreview' => 'tasty',
                            'location' => ['displayName' => 'Diner'],
                            'start' => ['dateTime' => '2026-05-02T12:00:00.0000000', 'timeZone' => 'UTC'],
                            'end' => ['dateTime' => '2026-05-02T13:00:00.0000000', 'timeZone' => 'UTC'],
                            'showAs' => 'busy',
                            'isAllDay' => false,
                            'onlineMeeting' => ['joinUrl' => 'https://teams.microsoft.com/abc'],
                            'attendees' => [
                                [
                                    'type' => 'required',
                                    'emailAddress' => ['address' => 'a@example.com', 'name' => 'A'],
                                    'status' => ['response' => 'accepted'],
                                ],
                                [
                                    'type' => 'optional',
                                    'emailAddress' => ['address' => 'b@example.com', 'name' => 'B'],
                                    'status' => ['response' => 'tentative'],
                                ],
                                [
                                    'type' => 'required',
                                    'emailAddress' => ['name' => 'no-email'],
                                ],
                            ],
                        ],
                        [
                            'id' => 'evt-2',
                            'subject' => 'Holiday',
                            'isAllDay' => true,
                            'showAs' => 'oof',
                            'start' => ['dateTime' => '2026-05-04T00:00:00.0000000', 'timeZone' => 'UTC'],
                            'end' => ['dateTime' => '2026-05-05T00:00:00.0000000', 'timeZone' => 'UTC'],
                            'attendees' => [['type' => 'required', 'emailAddress' => ['name' => 'only-missing']]],
                        ],
                        [
                            'id' => 'evt-3',
                            'subject' => 'Local Event',
                            'body' => ['contentType' => 'text', 'content' => 'Full body'],
                            'bodyPreview' => 'Preview ignored',
                            'showAs' => 'workingElsewhere',
                            'onlineMeetingUrl' => 'https://teams.microsoft.com/legacy',
                            'start' => ['dateTime' => '2026-05-06T09:00:00', 'timeZone' => 'America/New_York'],
                            'end' => ['dateTime' => '2026-05-06T10:00:00+00:00', 'timeZone' => 'UTC'],
                        ],
                        [
                            'id' => 'evt-4',
                            'body' => ['contentType' => 'text', 'content' => ''],
                            'bodyPreview' => 'Preview must not override empty body.content',
                            'showAs' => 'free',
                            'start' => ['dateTime' => '2026-05-07T09:00:00Z', 'timeZone' => 'UTC'],
                            'end' => ['dateTime' => '2026-05-07T10:00:00Z', 'timeZone' => 'UTC'],
                        ],
                        [
                            'id' => 'evt-5',
                            'showAs' => 'unknown',
                            'start' => [],
                            'end' => ['dateTime' => '2026-05-07T11:00:00', 'timeZone' => 'Europe/London'],
                        ],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listEvents($creds, 'cal/1+a', [
                'timeMin' => '2026-05-01T00:00:00Z',
                'timeMax' => '2026-05-08T00:00:00Z',
                'maxResults' => 50,
            ]),
        );

        $actualCases['listEventsOrderUpdatedNoTop'] = self::runWithMocks(
            [self::jsonResponse(['value' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->listEvents($creds, 'cal-1', [
                'timeMin' => '2026-05-01T00:00:00Z',
                'timeMax' => '2026-05-08T00:00:00Z',
                'orderBy' => 'updated',
            ]),
        );

        $actualCases['createEventTimed'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-new',
                    'subject' => 'Meeting',
                    'body' => ['contentType' => 'text', 'content' => 'Agenda'],
                    'location' => ['displayName' => 'Room 1'],
                    'start' => ['dateTime' => '2026-05-02T10:00:00.0000000', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-02T11:00:00.0000000', 'timeZone' => 'UTC'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'cal-1', [
                'summary' => 'Meeting',
                'description' => 'Agenda',
                'location' => 'Room 1',
                'start' => '2026-05-02T10:00:00Z',
                'end' => '2026-05-02T11:00:00Z',
                'timeZone' => 'America/New_York',
                'status' => 'confirmed',
                'attendees' => [
                    ['email' => 'r@example.com', 'displayName' => 'Req'],
                    ['email' => 'o@example.com', 'optional' => true],
                ],
            ]),
        );

        $actualCases['createEventAllDay'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-allday',
                    'subject' => 'Holiday',
                    'isAllDay' => true,
                    'start' => ['dateTime' => '2026-05-04T00:00:00.0000000', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-05T00:00:00.0000000', 'timeZone' => 'UTC'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'cal-1', [
                'summary' => 'Holiday',
                'start' => '2026-05-04',
                'end' => '2026-05-05',
                'timeZone' => 'America/Los_Angeles',
                'allDay' => true,
            ]),
        );

        $actualCases['createEventDefaultUtc'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-utc',
                    'subject' => 'Sync',
                    'start' => ['dateTime' => '2026-05-02T10:00:00.0000000', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-02T11:00:00.0000000', 'timeZone' => 'UTC'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->createEvent($creds, 'cal-1', [
                'summary' => 'Sync',
                'start' => '2026-05-02T10:00:00Z',
                'end' => '2026-05-02T11:00:00Z',
            ]),
        );

        $actualCases['updateEvent'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => "evt/1+2!(a)'*",
                    'subject' => 'New title',
                    'start' => ['dateTime' => '2026-05-02T12:00:00.0000000', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-02T13:00:00.0000000', 'timeZone' => 'UTC'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->updateEvent($creds, 'cal-1', "evt/1+2!(a)'*", ['summary' => 'New title']),
        );

        $actualCases['updateEventEmpty'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'id' => 'evt-1',
                    'subject' => 'Same',
                    'start' => ['dateTime' => '2026-05-02T12:00:00.0000000', 'timeZone' => 'UTC'],
                    'end' => ['dateTime' => '2026-05-02T13:00:00.0000000', 'timeZone' => 'UTC'],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->updateEvent($creds, 'cal-1', 'evt-1', []),
        );

        $actualCases['deleteEvent'] = self::runWithMocks(
            [new Response(204)],
            static fn (Client $c) => $wire($c, $baseOpts)->deleteEvent($creds, 'cal-1', 'evt/1+2'),
        );

        $actualCases['findFreeSlots'] = self::runWithMocks(
            [
                self::jsonResponse([
                    'value' => [
                        [
                            'scheduleId' => 'a@example.com',
                            'scheduleItems' => [
                                [
                                    'status' => 'busy',
                                    'start' => ['dateTime' => '2026-05-02T10:00:00.0000000', 'timeZone' => 'UTC'],
                                    'end' => ['dateTime' => '2026-05-02T11:00:00.0000000', 'timeZone' => 'UTC'],
                                ],
                                [
                                    'status' => 'free',
                                    'start' => ['dateTime' => '2026-05-02T11:00:00.0000000', 'timeZone' => 'UTC'],
                                    'end' => ['dateTime' => '2026-05-02T11:30:00.0000000', 'timeZone' => 'UTC'],
                                ],
                                [
                                    'status' => 'busy',
                                    'start' => [],
                                    'end' => ['dateTime' => '2026-05-02T11:45:00.0000000', 'timeZone' => 'UTC'],
                                ],
                            ],
                        ],
                        [
                            'scheduleItems' => [
                                [
                                    'status' => 'tentative',
                                    'start' => ['dateTime' => '2026-05-02T12:00:00.0000000', 'timeZone' => 'UTC'],
                                    'end' => ['dateTime' => '2026-05-02T13:00:00.0000000', 'timeZone' => 'UTC'],
                                ],
                            ],
                        ],
                    ],
                ]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->findFreeSlots($creds, ['a@example.com', 'b@example.com'], [
                'timeMin' => '2026-05-02T09:00:00Z',
                'timeMax' => '2026-05-02T14:00:00Z',
                'durationMinutes' => 30,
            ]),
        );

        $actualCases['findFreeSlotsCustomTimeZone'] = self::runWithMocks(
            [self::jsonResponse(['value' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->findFreeSlots($creds, ['a@example.com'], [
                'timeMin' => 'a',
                'timeMax' => 'b',
                'durationMinutes' => 30,
                'timeZone' => 'America/New_York',
            ]),
        );

        $actualCases['reactiveRefresh401RotatedRefreshToken'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'invalid_grant'], 401),
                self::jsonResponse([
                    'access_token' => 'access-2',
                    'refresh_token' => 'refresh-2',
                    'expires_in' => 3600,
                    'token_type' => 'Bearer',
                ]),
                self::jsonResponse(['value' => [['id' => 'cal-1', 'name' => 'Default']]]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['reactiveRefresh401KeepsRefreshToken'] = self::runWithMocks(
            [
                self::jsonResponse([], 401),
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600]),
                self::jsonResponse(['value' => []]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['proactiveRefreshPast'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-fresh', 'expires_in' => 3600]),
                self::jsonResponse(['value' => []]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1000]),
        );

        $actualCases['proactiveRefreshExactBoundaryNoExpiresIn'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-boundary']),
                self::jsonResponse(['value' => []]),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow]),
        );

        $actualCases['futureExpiresNoRefresh'] = self::runWithMocks(
            [self::jsonResponse(['value' => []])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow + 60_000]),
        );

        $spyLogger = self::spyLogger();
        $actualCases['non401ServerError'] = self::runWithMocks(
            [self::jsonResponse(['error_description' => 'Bearer access-1 leaked'], 500)],
            static fn (Client $c) => $wire($c, $baseOpts, $spyLogger)->listCalendars($creds),
        );
        self::assertCount(1, $spyLogger->errors);
        self::assertSame('Microsoft Calendar listCalendars failed', $spyLogger->errors[0][0]);
        self::assertInstanceOf(Throwable::class, $spyLogger->errors[0][1]);
        self::assertStringNotContainsString('access-1', $spyLogger->errors[0][1]->getMessage());
        self::assertStringNotContainsString('Bearer', $spyLogger->errors[0][1]->getMessage());

        $actualCases['reactiveRefreshHttpFailure'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['error_description' => 'refresh-1 revoked'], 400),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertStringNotContainsString('refresh-1', $actualCases['reactiveRefreshHttpFailure']['error'] ?? '');

        $actualCases['proactiveRefreshHttpFailure'] = self::runWithMocks(
            [self::jsonResponse(['error_description' => 'refresh-1 revoked'], 400)],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );
        self::assertStringNotContainsString('refresh-1', $actualCases['proactiveRefreshHttpFailure']['error'] ?? '');

        $actualCases['proactiveRefreshEmptyToken'] = self::runWithMocks(
            [self::jsonResponse(['token_type' => 'Bearer'])],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['proactiveRefreshNonJson'] = self::runWithMocks(
            [new Response(200, ['content-type' => 'text/plain'], 'not-json')],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['deleteEventWith401Refresh'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['access_token' => 'access-del', 'refresh_token' => 'refresh-del', 'expires_in' => 1200]),
                new Response(204),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->deleteEvent($creds, 'cal-1', 'evt-del'),
        );

        $actualCases['noDoubleRefreshOnSecond401'] = self::runWithMocks(
            [
                self::jsonResponse(['error' => 'expired'], 401),
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600]),
                self::jsonResponse(['error' => 'still_unauthorized'], 401),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );

        $actualCases['proactiveRefreshThen401NoSecondRefresh'] = self::runWithMocks(
            [
                self::jsonResponse(['access_token' => 'access-2', 'expires_in' => 3600]),
                self::jsonResponse(['error' => 'rejected'], 401),
            ],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
        );

        $actualCases['networkError'] = self::runWithMocks(
            [new ConnectException('socket hang up access-1', new Request('GET', 'https://graph.microsoft.com/v1.0/me/calendars'))],
            static fn (Client $c) => $wire($c, $baseOpts)->listCalendars($creds),
        );
        self::assertStringNotContainsString('access-1', $actualCases['networkError']['error'] ?? '');

        $prevId = getenv('OAUTH_MICROSOFT_CLIENT_ID');
        $prevSecret = getenv('OAUTH_MICROSOFT_CLIENT_SECRET');
        try {
            self::setEnv('OAUTH_MICROSOFT_CLIENT_ID', null);
            self::setEnv('OAUTH_MICROSOFT_CLIENT_SECRET', null);

            $actualCases['missingClientIdOn401'] = self::runWithMocks(
                [self::jsonResponse([], 401)],
                static fn (Client $c) => $wire($c, ['nowMs' => static fn (): int => $fixedNow])->listCalendars($creds),
            );

            $actualCases['missingClientSecretOnProactive'] = self::runWithMocks(
                [],
                static fn (Client $c) => $wire($c, ['clientId' => 'only-id', 'nowMs' => static fn (): int => $fixedNow])->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
            );

            $actualCases['customUrlsAndScope'] = self::runWithMocks(
                [
                    self::jsonResponse(['access_token' => 'custom-access', 'expires_in' => 1800]),
                    self::jsonResponse(['value' => []]),
                ],
                static fn (Client $c) => $wire($c, [
                    'clientId' => 'custom-id',
                    'clientSecret' => 'custom-secret',
                    'apiBaseUrl' => 'https://fake-graph.test/v1',
                    'tokenUrl' => 'https://fake-graph.test/token',
                    'scope' => 'Calendars.ReadWrite offline_access',
                    'timeoutMs' => 1234,
                    'nowMs' => static fn (): int => $fixedNow,
                ])->listCalendars($creds + ['expiresAt' => $fixedNow - 1]),
            );
            self::assertSame([1.234, 1.234], $actualCases['customUrlsAndScope']['timeouts']);

            // Verify lazy environment variable fallback and real wall-clock expiresAt.
            self::setEnv('OAUTH_MICROSOFT_CLIENT_ID', 'env-m-id');
            self::setEnv('OAUTH_MICROSOFT_CLIENT_SECRET', 'env-m-secret');
            $beforeMs = (int) floor(microtime(true) * 1000.0);
            $envRun = self::runWithMocks(
                [
                    self::jsonResponse(['access_token' => 'env-access', 'refresh_token' => 'env-refresh', 'expires_in' => 600]),
                    self::jsonResponse(['value' => []]),
                ],
                static fn (Client $c) => $wire($c)->listCalendars($creds + ['expiresAt' => 1]),
            );
            $afterMs = (int) ceil(microtime(true) * 1000.0);
            self::assertTrue($envRun['ok']);
            $tokenBody = json_decode((string) $envRun['requests'][0]['body'], true, flags: JSON_THROW_ON_ERROR);
            self::assertSame('env-m-id', $tokenBody['client_id']);
            self::assertSame('env-m-secret', $tokenBody['client_secret']);
            /** @var array{credentials:array{refreshToken:string,expiresAt:int}} $envRes */
            $envRes = $envRun['result'];
            self::assertSame('env-refresh', $envRes['credentials']['refreshToken']);
            self::assertGreaterThanOrEqual($beforeMs + 600_000, $envRes['credentials']['expiresAt']);
            self::assertLessThanOrEqual($afterMs + 600_000, $envRes['credentials']['expiresAt']);
        } finally {
            self::setEnv('OAUTH_MICROSOFT_CLIENT_ID', is_string($prevId) ? $prevId : null);
            self::setEnv('OAUTH_MICROSOFT_CLIENT_SECRET', is_string($prevSecret) ? $prevSecret : null);
        }

        self::assertSame(array_keys($ref['cases']), array_keys($actualCases));
        foreach ($ref['cases'] as $name => $expected) {
            $actual = $actualCases[$name];
            unset($actual['timeouts']);
            self::assertSame($expected, $actual, "Microsoft Calendar parity mismatch on case '{$name}'");
        }
    }
}
