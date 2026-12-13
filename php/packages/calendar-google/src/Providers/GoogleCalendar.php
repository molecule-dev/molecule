<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\BadResponseException;
use Molecule\Contracts\LogWriter;
use RuntimeException;
use SensitiveParameter;
use stdClass;
use Throwable;

/**
 * Google Calendar v3 provider implementation matching `@molecule/api-calendar-google`.
 *
 * @phpstan-type CalendarUserCredentials array{accessToken:string,refreshToken:string,expiresAt?:int|float|null}
 * @phpstan-type CalendarSummary array{id:string,summary:string,description?:string,timeZone?:string,primary?:bool,accessRole?:string}
 * @phpstan-type EventAttendee array{email:string,displayName?:string,optional?:bool,responseStatus?:string}
 * @phpstan-type CalendarEvent array{id?:string,summary:string,description?:string,location?:string,start:string,end:string,timeZone?:string,allDay:bool,attendees?:list<EventAttendee>,status?:string,hangoutLink?:string,metadata:array<string,mixed>}
 * @phpstan-type BusyBlock array{start:string,end:string,calendarId:string}
 * @phpstan-type FreeSlot array{start:string,end:string}
 * @phpstan-type FreeBusyResult array{busy:list<BusyBlock>,freeSlots:list<FreeSlot>}
 */
final readonly class GoogleCalendar
{
    public const string DEFAULT_API_BASE_URL = 'https://www.googleapis.com/calendar/v3';

    public const string DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';

    public const int DEFAULT_TIMEOUT_MS = 15_000;

    private ?string $clientId;

    private ?string $clientSecret;

    private string $apiBaseUrl;

    private string $tokenUrl;

    private float $timeoutMs;

    /** @var (callable(): int)|null */
    private mixed $nowMs;

    /**
     * @param  array{
     *     clientId?: string|null,
     *     clientSecret?: string|null,
     *     apiBaseUrl?: string|null,
     *     tokenUrl?: string|null,
     *     timeoutMs?: int|float|null,
     *     nowMs?: (callable(): int)|null,
     * }  $options
     */
    public function __construct(
        #[SensitiveParameter] array $options = [],
        private ClientInterface $http = new Client,
        private ?LogWriter $logger = null,
    ) {
        $this->clientId = array_key_exists('clientId', $options) && $options['clientId'] !== null
            ? $options['clientId']
            : null;
        $this->clientSecret = array_key_exists('clientSecret', $options) && $options['clientSecret'] !== null
            ? $options['clientSecret']
            : null;
        $this->apiBaseUrl = $options['apiBaseUrl'] ?? self::DEFAULT_API_BASE_URL;
        $this->tokenUrl = $options['tokenUrl'] ?? self::DEFAULT_TOKEN_URL;
        $this->timeoutMs = isset($options['timeoutMs'])
            ? (float) $options['timeoutMs']
            : (float) self::DEFAULT_TIMEOUT_MS;
        $this->nowMs = $options['nowMs'] ?? null;
    }

    /**
     * @param  array{
     *     clientId?: string|null,
     *     clientSecret?: string|null,
     *     apiBaseUrl?: string|null,
     *     tokenUrl?: string|null,
     *     timeoutMs?: int|float|null,
     *     nowMs?: (callable(): int)|null,
     * }  $options
     */
    public static function create(
        #[SensitiveParameter] array $options = [],
        ClientInterface $http = new Client,
        ?LogWriter $logger = null,
    ): self {
        return new self($options, $http, $logger);
    }

    /**
     * Secret definitions required by the Google Calendar bond.
     *
     * @return list<array{key:string,description:string,helpUrl:string,required:bool,example:string}>
     */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'OAUTH_GOOGLE_CLIENT_ID',
                'description' => "Google OAuth client ID \u{2014} Google Cloud Console \u{2192} APIs & Services \u{2192} Credentials \u{2192} Create OAuth 2.0 Client ID (Web application); add your app origin and {apiUrl}/api/users/log-in/oauth as an authorized redirect URI.",
                'helpUrl' => 'https://console.cloud.google.com/apis/credentials',
                'required' => true,
                'example' => '1234567890-abc.apps.googleusercontent.com',
            ],
            [
                'key' => 'OAUTH_GOOGLE_CLIENT_SECRET',
                'description' => "Google OAuth client secret \u{2014} Shown when creating the OAuth 2.0 Client ID in Google Cloud Console.",
                'helpUrl' => 'https://console.cloud.google.com/apis/credentials',
                'required' => true,
                'example' => 'GOCSPX-...',
            ],
        ];
    }

    /**
     * Computes free slots from a list of busy blocks within a search window.
     *
     * @param  list<array{start:string,end:string}>  $busyBlocks
     * @return list<FreeSlot>
     */
    public static function computeFreeSlots(
        array $busyBlocks,
        string $windowStart,
        string $windowEnd,
        int|float $durationMinutes,
    ): array {
        $start = self::parseIsoMs($windowStart);
        $end = self::parseIsoMs($windowEnd);
        $durationFloat = (float) $durationMinutes;
        $durationMs = $durationFloat * 60.0 * 1000.0;

        if ($start === null || $end === null || $end <= $start || ! is_finite($durationMs) || $durationMs <= 0.0) {
            return [];
        }

        $normalized = [];
        foreach ($busyBlocks as $block) {
            $bStart = self::parseIsoMs($block['start']);
            $bEnd = self::parseIsoMs($block['end']);
            if ($bStart === null || $bEnd === null || $bEnd <= $bStart) {
                continue;
            }
            $clampedStart = max($bStart, $start);
            $clampedEnd = min($bEnd, $end);
            if ($clampedEnd > $clampedStart) {
                $normalized[] = ['start' => $clampedStart, 'end' => $clampedEnd];
            }
        }

        usort($normalized, static fn (array $a, array $b): int => $a['start'] <=> $b['start']);

        $merged = [];
        foreach ($normalized as $block) {
            $lastIdx = count($merged) - 1;
            if ($lastIdx >= 0 && $block['start'] <= $merged[$lastIdx]['end']) {
                $merged[$lastIdx]['end'] = max($merged[$lastIdx]['end'], $block['end']);
            } else {
                $merged[] = $block;
            }
        }

        $freeSlots = [];
        $cursor = $start;
        foreach ($merged as $block) {
            if (($block['start'] - $cursor) >= $durationMs) {
                $freeSlots[] = [
                    'start' => self::formatIsoMs($cursor),
                    'end' => self::formatIsoMs($block['start']),
                ];
            }
            $cursor = max($cursor, $block['end']);
        }
        if (($end - $cursor) >= $durationMs) {
            $freeSlots[] = [
                'start' => self::formatIsoMs($cursor),
                'end' => self::formatIsoMs($end),
            ];
        }

        return $freeSlots;
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @return array{data:list<CalendarSummary>,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function listCalendars(#[SensitiveParameter] array $credentials): array
    {
        $result = $this->withAuth(
            'listCalendars',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'GET',
                $this->apiBaseUrl.'/users/me/calendarList',
                $this->authedHeaders($accessToken),
            ),
        );

        $data = $result['data'] ?? [];
        $items = is_array($data['items'] ?? null) ? $data['items'] : [];
        $calendars = [];
        foreach ($items as $item) {
            if (! is_array($item)) {
                continue;
            }
            $summary = [
                'id' => (string) ($item['id'] ?? ''),
                'summary' => (string) ($item['summary'] ?? ''),
            ];
            if (array_key_exists('description', $item) && is_string($item['description'])) {
                $summary['description'] = $item['description'];
            }
            if (array_key_exists('timeZone', $item) && is_string($item['timeZone'])) {
                $summary['timeZone'] = $item['timeZone'];
            }
            if (array_key_exists('primary', $item) && is_bool($item['primary'])) {
                $summary['primary'] = $item['primary'];
            }
            if (array_key_exists('accessRole', $item) && is_string($item['accessRole'])) {
                $summary['accessRole'] = $item['accessRole'];
            }
            $calendars[] = $summary;
        }

        return $this->operationResult($calendars, $result['credentials'] ?? null);
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @param  array{timeMin:string,timeMax:string,maxResults?:int|null,singleEvents?:bool|null,orderBy?:string|null}  $options
     * @return array{data:list<CalendarEvent>,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function listEvents(#[SensitiveParameter] array $credentials, string $calendarId, array $options): array
    {
        $params = [
            'timeMin' => (string) $options['timeMin'],
            'timeMax' => (string) $options['timeMax'],
            'singleEvents' => array_key_exists('singleEvents', $options) && $options['singleEvents'] !== null
                ? (bool) $options['singleEvents']
                : true,
            'orderBy' => $options['orderBy'] ?? 'startTime',
        ];
        if (array_key_exists('maxResults', $options) && $options['maxResults'] !== null) {
            $params['maxResults'] = $options['maxResults'];
        }

        $url = self::appendQuery(
            $this->apiBaseUrl.'/calendars/'.self::encodeUriComponent($calendarId).'/events',
            $params,
        );

        $result = $this->withAuth(
            'listEvents',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'GET',
                $url,
                $this->authedHeaders($accessToken),
            ),
        );

        $data = $result['data'] ?? [];
        $items = is_array($data['items'] ?? null) ? $data['items'] : [];
        $events = [];
        foreach ($items as $item) {
            if (is_array($item)) {
                $events[] = self::fromGoogleEvent($item);
            }
        }

        return $this->operationResult($events, $result['credentials'] ?? null);
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @param  array<string,mixed>  $event
     * @return array{data:CalendarEvent,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function createEvent(#[SensitiveParameter] array $credentials, string $calendarId, array $event): array
    {
        $body = self::toGoogleEvent($event);
        $url = $this->apiBaseUrl.'/calendars/'.self::encodeUriComponent($calendarId).'/events';

        $result = $this->withAuth(
            'createEvent',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'POST',
                $url,
                $this->authedHeaders($accessToken, ['content-type' => 'application/json']),
                $body,
            ),
        );

        return $this->operationResult(
            self::fromGoogleEvent($result['data'] ?? []),
            $result['credentials'] ?? null,
        );
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @param  array<string,mixed>  $updates
     * @return array{data:CalendarEvent,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function updateEvent(#[SensitiveParameter] array $credentials, string $calendarId, string $eventId, array $updates): array
    {
        $body = self::toGoogleEvent($updates);
        $url = $this->apiBaseUrl.'/calendars/'.self::encodeUriComponent($calendarId).'/events/'.self::encodeUriComponent($eventId);

        $result = $this->withAuth(
            'updateEvent',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'PATCH',
                $url,
                $this->authedHeaders($accessToken, ['content-type' => 'application/json']),
                $body,
            ),
        );

        return $this->operationResult(
            self::fromGoogleEvent($result['data'] ?? []),
            $result['credentials'] ?? null,
        );
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @return array{data:null,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function deleteEvent(#[SensitiveParameter] array $credentials, string $calendarId, string $eventId): array
    {
        $url = $this->apiBaseUrl.'/calendars/'.self::encodeUriComponent($calendarId).'/events/'.self::encodeUriComponent($eventId);

        $result = $this->withAuth(
            'deleteEvent',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'DELETE',
                $url,
                $this->authedHeaders($accessToken),
            ),
        );

        return $this->operationResult(null, $result['credentials'] ?? null);
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @param  list<string>  $calendarIds
     * @param  array{timeMin:string,timeMax:string,durationMinutes:int|float,timeZone?:string|null}  $options
     * @return array{data:FreeBusyResult,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function findFreeSlots(#[SensitiveParameter] array $credentials, array $calendarIds, array $options): array
    {
        $requestBody = [
            'timeMin' => (string) $options['timeMin'],
            'timeMax' => (string) $options['timeMax'],
        ];
        if (isset($options['timeZone']) && $options['timeZone'] !== '') {
            $requestBody['timeZone'] = $options['timeZone'];
        }
        $items = [];
        foreach ($calendarIds as $id) {
            $items[] = ['id' => $id];
        }
        $requestBody['items'] = $items;

        $result = $this->withAuth(
            'findFreeSlots',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'POST',
                $this->apiBaseUrl.'/freeBusy',
                $this->authedHeaders($accessToken, ['content-type' => 'application/json']),
                $requestBody,
            ),
        );

        $data = $result['data'] ?? [];
        $calendarsResp = is_array($data['calendars'] ?? null) ? $data['calendars'] : [];
        $busyBlocks = [];
        foreach ($calendarIds as $id) {
            $entry = is_array($calendarsResp[$id] ?? null) ? $calendarsResp[$id] : [];
            $busyList = is_array($entry['busy'] ?? null) ? $entry['busy'] : [];
            foreach ($busyList as $block) {
                if (is_array($block)) {
                    $busyBlocks[] = [
                        'start' => (string) ($block['start'] ?? ''),
                        'end' => (string) ($block['end'] ?? ''),
                        'calendarId' => $id,
                    ];
                }
            }
        }

        $freeSlots = self::computeFreeSlots(
            $busyBlocks,
            (string) $options['timeMin'],
            (string) $options['timeMax'],
            $options['durationMinutes'],
        );

        return $this->operationResult(
            ['busy' => $busyBlocks, 'freeSlots' => $freeSlots],
            $result['credentials'] ?? null,
        );
    }

    /**
     * @template T
     *
     * @param  T  $data
     * @param  array{accessToken:string,refreshToken:string,expiresAt?:int}|null  $credentials
     * @return array{data:T,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    private function operationResult(mixed $data, #[SensitiveParameter] ?array $credentials): array
    {
        $out = ['data' => $data];
        if ($credentials !== null) {
            $out['credentials'] = $credentials;
        }

        return $out;
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @param  callable(string): (array<string,mixed>|null)  $call
     * @return array{data:array<string,mixed>|null,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    private function withAuth(string $scope, #[SensitiveParameter] array $credentials, callable $call): array
    {
        $activeCredentials = [
            'accessToken' => (string) $credentials['accessToken'],
            'refreshToken' => (string) $credentials['refreshToken'],
        ];
        if (array_key_exists('expiresAt', $credentials) && (is_int($credentials['expiresAt']) || is_float($credentials['expiresAt']))) {
            $activeCredentials['expiresAt'] = (int) $credentials['expiresAt'];
        }
        $refreshed = false;

        if (
            array_key_exists('expiresAt', $credentials)
            && (is_int($credentials['expiresAt']) || is_float($credentials['expiresAt']))
            && $credentials['expiresAt'] <= $this->currentTimeMs()
        ) {
            $activeCredentials = $this->refreshAccessToken(
                (string) $credentials['refreshToken'],
                $this->getClientId(),
                $this->getClientSecret(),
            );
            $refreshed = true;
        }

        try {
            $data = $call($activeCredentials['accessToken']);

            return $refreshed
                ? ['data' => $data, 'credentials' => $activeCredentials]
                : ['data' => $data];
        } catch (Throwable $error) {
            if (! self::isUnauthorized($error) || $refreshed) {
                $sanitized = self::sanitizeError($scope, $error);
                $this->logger?->error("Google Calendar {$scope} failed", $sanitized);
                throw $sanitized;
            }

            try {
                $activeCredentials = $this->refreshAccessToken(
                    (string) $credentials['refreshToken'],
                    $this->getClientId(),
                    $this->getClientSecret(),
                );
                $data = $call($activeCredentials['accessToken']);

                return ['data' => $data, 'credentials' => $activeCredentials];
            } catch (Throwable $retryError) {
                if (str_starts_with($retryError->getMessage(), 'Google Calendar bond is missing ')) {
                    $this->logger?->error("Google Calendar {$scope} failed", $retryError);
                    throw $retryError;
                }
                $sanitized = self::sanitizeError($scope, $retryError);
                $this->logger?->error("Google Calendar {$scope} failed", $sanitized);
                throw $sanitized;
            }
        }
    }

    /**
     * @return array{accessToken:string,refreshToken:string,expiresAt?:int}
     */
    private function refreshAccessToken(
        #[SensitiveParameter] string $refreshToken,
        string $clientId,
        #[SensitiveParameter] string $clientSecret,
    ): array {
        try {
            $data = $this->requestJson(
                'POST',
                $this->tokenUrl,
                [
                    'accept' => 'application/json',
                    'content-type' => 'application/json',
                ],
                [
                    'client_id' => $clientId,
                    'client_secret' => $clientSecret,
                    'refresh_token' => $refreshToken,
                    'grant_type' => 'refresh_token',
                ],
            );

            if (! is_array($data)) {
                throw new RuntimeException('Unexpected non-JSON token refresh response');
            }

            $accessToken = $data['access_token'] ?? null;
            if (! is_string($accessToken) || $accessToken === '') {
                throw new RuntimeException('Google Calendar token refresh failed: empty access_token in response');
            }

            $refreshed = [
                'accessToken' => $accessToken,
                'refreshToken' => $refreshToken,
            ];
            $expiresIn = $data['expires_in'] ?? null;
            if (is_int($expiresIn) || is_float($expiresIn)) {
                $refreshed['expiresAt'] = $this->currentTimeMs() + (int) round($expiresIn * 1000);
            }

            return $refreshed;
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), 'Google Calendar token refresh')) {
                throw $error;
            }
            throw self::sanitizeError('token refresh', $error);
        }
    }

    private function getClientId(): string
    {
        $id = $this->clientId ?? self::envVar('OAUTH_GOOGLE_CLIENT_ID');
        if ($id === null || $id === '') {
            throw new RuntimeException(
                'Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_ID (or clientId option).',
            );
        }

        return $id;
    }

    private function getClientSecret(): string
    {
        $secret = $this->clientSecret ?? self::envVar('OAUTH_GOOGLE_CLIENT_SECRET');
        if ($secret === null || $secret === '') {
            throw new RuntimeException(
                'Google Calendar bond is missing OAUTH_GOOGLE_CLIENT_SECRET (or clientSecret option).',
            );
        }

        return $secret;
    }

    /**
     * @param  array<string,string>  $extra
     * @return array<string,string>
     */
    private function authedHeaders(#[SensitiveParameter] string $accessToken, array $extra = []): array
    {
        return array_merge(
            ['accept' => 'application/json'],
            $extra,
            ['authorization' => 'Bearer '.$accessToken],
        );
    }

    /**
     * @param  array<string,string>  $headers
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>|null
     */
    private function requestJson(
        string $method,
        string $url,
        #[SensitiveParameter] array $headers,
        ?array $body = null,
    ): ?array {
        $options = [
            'headers' => $headers,
            'timeout' => $this->timeoutMs / 1000.0,
            'http_errors' => false,
        ];
        if ($body !== null) {
            $options['body'] = json_encode(
                $body === [] ? new stdClass : $body,
                JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR,
            );
        }

        $response = $this->http->request($method, $url, $options);
        $status = $response->getStatusCode();

        if ($status < 200 || $status >= 300) {
            throw new GoogleCalendarHttpException($status);
        }

        if ($status === 204 || $response->getHeaderLine('content-length') === '0') {
            return null;
        }

        $raw = (string) $response->getBody();
        if ($raw === '') {
            return null;
        }

        $decoded = json_decode($raw, true);
        if (json_last_error() !== JSON_ERROR_NONE || ! is_array($decoded)) {
            return null;
        }

        return $decoded;
    }

    private function currentTimeMs(): int
    {
        if ($this->nowMs !== null) {
            return ($this->nowMs)();
        }

        return (int) floor(microtime(true) * 1000.0);
    }

    private static function isUnauthorized(Throwable $error): bool
    {
        return self::extractStatus($error) === 401;
    }

    private static function extractStatus(Throwable $error): ?int
    {
        if ($error instanceof GoogleCalendarHttpException) {
            return $error->status;
        }
        if ($error instanceof BadResponseException) {
            return $error->getResponse()->getStatusCode();
        }

        return null;
    }

    private static function extractErrorCode(Throwable $error): ?string
    {
        if ($error instanceof GoogleCalendarHttpException) {
            return $error->errorCode;
        }

        return null;
    }

    private static function sanitizeError(string $scope, Throwable $error): RuntimeException
    {
        $status = self::extractStatus($error);
        $code = self::extractErrorCode($error);
        $parts = ["Google Calendar {$scope} failed"];
        if ($status !== null) {
            $parts[] = "status={$status}";
        }
        if ($code !== null && $code !== '') {
            $parts[] = "code={$code}";
        }

        return new RuntimeException(implode(' ', $parts));
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return CalendarEvent
     */
    private static function fromGoogleEvent(array $raw): array
    {
        $rawStart = is_array($raw['start'] ?? null) ? $raw['start'] : [];
        $rawEnd = is_array($raw['end'] ?? null) ? $raw['end'] : [];

        $startDate = is_string($rawStart['date'] ?? null) ? $rawStart['date'] : null;
        $startDateTime = is_string($rawStart['dateTime'] ?? null) ? $rawStart['dateTime'] : null;
        $endDate = is_string($rawEnd['date'] ?? null) ? $rawEnd['date'] : null;
        $endDateTime = is_string($rawEnd['dateTime'] ?? null) ? $rawEnd['dateTime'] : null;

        $allDay = ($startDate !== null && $startDate !== '') && ($startDateTime === null || $startDateTime === '');
        $start = $startDateTime ?? $startDate ?? '';
        $end = $endDateTime ?? $endDate ?? '';
        $timeZone = is_string($rawStart['timeZone'] ?? null)
            ? $rawStart['timeZone']
            : (is_string($rawEnd['timeZone'] ?? null) ? $rawEnd['timeZone'] : null);

        $attendees = null;
        if (is_array($raw['attendees'] ?? null)) {
            $attendees = [];
            foreach ($raw['attendees'] as $attendee) {
                if (! is_array($attendee)) {
                    continue;
                }
                $email = $attendee['email'] ?? null;
                if (! is_string($email) || $email === '') {
                    continue;
                }
                $item = ['email' => $email];
                if (array_key_exists('displayName', $attendee) && is_string($attendee['displayName'])) {
                    $item['displayName'] = $attendee['displayName'];
                }
                if (array_key_exists('optional', $attendee) && is_bool($attendee['optional'])) {
                    $item['optional'] = $attendee['optional'];
                }
                if (array_key_exists('responseStatus', $attendee) && is_string($attendee['responseStatus'])) {
                    $item['responseStatus'] = $attendee['responseStatus'];
                }
                $attendees[] = $item;
            }
        }

        $event = [];
        if (array_key_exists('id', $raw) && is_string($raw['id'])) {
            $event['id'] = $raw['id'];
        }
        $event['summary'] = is_string($raw['summary'] ?? null) ? $raw['summary'] : '';
        if (array_key_exists('description', $raw) && is_string($raw['description'])) {
            $event['description'] = $raw['description'];
        }
        if (array_key_exists('location', $raw) && is_string($raw['location'])) {
            $event['location'] = $raw['location'];
        }
        $event['start'] = $start;
        $event['end'] = $end;
        if ($timeZone !== null) {
            $event['timeZone'] = $timeZone;
        }
        $event['allDay'] = $allDay;
        if ($attendees !== null) {
            $event['attendees'] = $attendees;
        }
        if (array_key_exists('status', $raw) && is_string($raw['status'])) {
            $event['status'] = $raw['status'];
        }
        if (array_key_exists('hangoutLink', $raw) && is_string($raw['hangoutLink'])) {
            $event['hangoutLink'] = $raw['hangoutLink'];
        }
        $event['metadata'] = $raw;

        return $event;
    }

    /**
     * @param  array<string,mixed>  $event
     * @return array<string,mixed>
     */
    private static function toGoogleEvent(array $event): array
    {
        $payload = [];
        if (array_key_exists('summary', $event) && $event['summary'] !== null) {
            $payload['summary'] = $event['summary'];
        }
        if (array_key_exists('description', $event) && $event['description'] !== null) {
            $payload['description'] = $event['description'];
        }
        if (array_key_exists('location', $event) && $event['location'] !== null) {
            $payload['location'] = $event['location'];
        }
        $allDay = ! empty($event['allDay']);
        $timeZone = isset($event['timeZone']) && is_string($event['timeZone']) && $event['timeZone'] !== ''
            ? $event['timeZone']
            : null;
        if (array_key_exists('start', $event) && $event['start'] !== null) {
            $payload['start'] = $allDay
                ? ['date' => $event['start']]
                : ($timeZone !== null
                    ? ['dateTime' => $event['start'], 'timeZone' => $timeZone]
                    : ['dateTime' => $event['start']]);
        }
        if (array_key_exists('end', $event) && $event['end'] !== null) {
            $payload['end'] = $allDay
                ? ['date' => $event['end']]
                : ($timeZone !== null
                    ? ['dateTime' => $event['end'], 'timeZone' => $timeZone]
                    : ['dateTime' => $event['end']]);
        }
        if (array_key_exists('attendees', $event) && is_array($event['attendees'])) {
            $mapped = [];
            foreach ($event['attendees'] as $attendee) {
                if (! is_array($attendee)) {
                    continue;
                }
                $item = ['email' => (string) ($attendee['email'] ?? '')];
                if (array_key_exists('displayName', $attendee) && $attendee['displayName'] !== null) {
                    $item['displayName'] = $attendee['displayName'];
                }
                if (array_key_exists('optional', $attendee) && $attendee['optional'] !== null) {
                    $item['optional'] = (bool) $attendee['optional'];
                }
                if (array_key_exists('responseStatus', $attendee) && $attendee['responseStatus'] !== null) {
                    $item['responseStatus'] = $attendee['responseStatus'];
                }
                $mapped[] = $item;
            }
            $payload['attendees'] = $mapped;
        }
        if (array_key_exists('status', $event) && $event['status'] !== null) {
            $payload['status'] = $event['status'];
        }

        return $payload;
    }

    private static function envVar(string $name): ?string
    {
        $value = getenv($name);
        if (is_string($value) && $value !== '') {
            return $value;
        }
        if (isset($_ENV[$name]) && is_string($_ENV[$name]) && $_ENV[$name] !== '') {
            return $_ENV[$name];
        }

        return null;
    }

    private static function encodeUriComponent(string $value): string
    {
        return str_replace(
            ['%21', '%2A', '%27', '%28', '%29'],
            ['!', '*', "'", '(', ')'],
            rawurlencode($value),
        );
    }

    /**
     * @param  array<string,string|int|float|bool>  $params
     */
    private static function appendQuery(string $url, array $params): string
    {
        $pairs = [];
        foreach ($params as $key => $value) {
            $strValue = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
            $pairs[] = self::encodeUriComponent($key).'='.self::encodeUriComponent($strValue);
        }
        if ($pairs === []) {
            return $url;
        }
        $query = implode('&', $pairs);

        return str_contains($url, '?') ? "{$url}&{$query}" : "{$url}?{$query}";
    }

    private static function parseIsoMs(string $value): ?int
    {
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }
        if (preg_match('/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/D', $trimmed) !== 1) {
            return null;
        }
        $normalized = preg_replace_callback('/\.(\d+)/', static function (array $m): string {
            return '.'.str_pad(substr($m[1], 0, 3), 3, '0');
        }, $trimmed);
        if ($normalized === null) {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($normalized, new DateTimeZone('UTC'));
        } catch (Throwable) {
            return null;
        }

        return $dt->getTimestamp() * 1000 + (int) $dt->format('v');
    }

    private static function formatIsoMs(int $ms): string
    {
        $seconds = intdiv($ms, 1000);
        $millis = $ms % 1000;
        if ($millis < 0) {
            $seconds--;
            $millis += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$seconds))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').sprintf('.%03dZ', $millis);
    }
}
