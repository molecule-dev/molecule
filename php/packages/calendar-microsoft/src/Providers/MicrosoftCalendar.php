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
 * Microsoft Graph v1.0 Calendar provider implementation matching `@molecule/api-calendar-microsoft`.
 *
 * @phpstan-type CalendarUserCredentials array{accessToken:string,refreshToken:string,expiresAt?:int|float|null}
 * @phpstan-type CalendarSummary array{id:string,summary:string,description?:string,primary?:bool,accessRole:string}
 * @phpstan-type EventAttendee array{email:string,displayName?:string,optional?:bool,responseStatus?:string}
 * @phpstan-type CalendarEvent array{id?:string,summary:string,description?:string,location?:string,start:string,end:string,timeZone?:string,allDay:bool,attendees?:list<EventAttendee>,status?:string,hangoutLink?:string,metadata:array<string,mixed>}
 * @phpstan-type BusyBlock array{start:string,end:string,calendarId:string}
 * @phpstan-type FreeSlot array{start:string,end:string}
 * @phpstan-type FreeBusyResult array{busy:list<BusyBlock>,freeSlots:list<FreeSlot>}
 */
final readonly class MicrosoftCalendar
{
    public const string DEFAULT_API_BASE_URL = 'https://graph.microsoft.com/v1.0';

    public const string DEFAULT_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

    public const string DEFAULT_SCOPE = 'https://graph.microsoft.com/.default offline_access';

    public const int DEFAULT_TIMEOUT_MS = 15_000;

    private ?string $clientId;

    private ?string $clientSecret;

    private string $apiBaseUrl;

    private string $tokenUrl;

    private string $scope;

    private float $timeoutMs;

    /** @var (callable(): int)|null */
    private mixed $nowMs;

    /**
     * @param  array{
     *     clientId?: string|null,
     *     clientSecret?: string|null,
     *     apiBaseUrl?: string|null,
     *     tokenUrl?: string|null,
     *     scope?: string|null,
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
        $this->scope = $options['scope'] ?? self::DEFAULT_SCOPE;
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
     *     scope?: string|null,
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
     * Secret definitions required by the Microsoft Calendar bond.
     *
     * @return list<array{key:string,description:string,helpUrl:string,required:bool}>
     */
    public static function secretDefinitions(): array
    {
        return [
            [
                'key' => 'OAUTH_MICROSOFT_CLIENT_ID',
                'description' => "Microsoft application (client) ID \u{2014} Microsoft Entra ID \u{2192} App registrations \u{2192} New registration; copy the Application (client) ID.",
                'helpUrl' => 'https://entra.microsoft.com/',
                'required' => true,
            ],
            [
                'key' => 'OAUTH_MICROSOFT_CLIENT_SECRET',
                'description' => "Microsoft client secret \u{2014} App registration \u{2192} Certificates & secrets \u{2192} New client secret; copy the Value.",
                'helpUrl' => 'https://entra.microsoft.com/',
                'required' => true,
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
                $this->apiBaseUrl.'/me/calendars',
                $this->authedHeaders($accessToken),
            ),
        );

        $data = $result['data'] ?? [];
        $items = is_array($data['value'] ?? null) ? $data['value'] : [];
        $calendars = [];
        foreach ($items as $item) {
            if (! is_array($item)) {
                continue;
            }
            $summary = [
                'id' => (string) ($item['id'] ?? ''),
                'summary' => is_string($item['name'] ?? null) ? $item['name'] : '',
            ];
            if (array_key_exists('description', $item) && is_string($item['description'])) {
                $summary['description'] = $item['description'];
            }
            if (array_key_exists('isDefaultCalendar', $item) && is_bool($item['isDefaultCalendar'])) {
                $summary['primary'] = $item['isDefaultCalendar'];
            }
            $summary['accessRole'] = ! empty($item['canEdit']) ? 'writer' : 'reader';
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
            'startDateTime' => (string) $options['timeMin'],
            'endDateTime' => (string) $options['timeMax'],
        ];
        if (array_key_exists('maxResults', $options) && $options['maxResults'] !== null) {
            $params['$top'] = $options['maxResults'];
        }
        $orderBy = $options['orderBy'] ?? null;
        if ($orderBy === 'startTime') {
            $params['$orderby'] = 'start/dateTime';
        } elseif ($orderBy === 'updated') {
            $params['$orderby'] = 'lastModifiedDateTime';
        } else {
            $params['$orderby'] = 'start/dateTime';
        }

        $url = self::appendQuery(
            $this->apiBaseUrl.'/me/calendars/'.self::encodeUriComponent($calendarId).'/calendarView',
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
        $items = is_array($data['value'] ?? null) ? $data['value'] : [];
        $events = [];
        foreach ($items as $item) {
            if (is_array($item)) {
                $events[] = self::fromGraphEvent($item);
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
        $body = self::toGraphEvent($event);
        $url = $this->apiBaseUrl.'/me/calendars/'.self::encodeUriComponent($calendarId).'/events';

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
            self::fromGraphEvent($result['data'] ?? []),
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
        $body = self::toGraphEvent($updates);
        $url = $this->apiBaseUrl.'/me/calendars/'.self::encodeUriComponent($calendarId).'/events/'.self::encodeUriComponent($eventId);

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
            self::fromGraphEvent($result['data'] ?? []),
            $result['credentials'] ?? null,
        );
    }

    /**
     * @param  CalendarUserCredentials  $credentials
     * @return array{data:null,credentials?:array{accessToken:string,refreshToken:string,expiresAt?:int}}
     */
    public function deleteEvent(#[SensitiveParameter] array $credentials, string $calendarId, string $eventId): array
    {
        $url = $this->apiBaseUrl.'/me/calendars/'.self::encodeUriComponent($calendarId).'/events/'.self::encodeUriComponent($eventId);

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
        $requestTimeZone = array_key_exists('timeZone', $options) && is_string($options['timeZone'])
            ? $options['timeZone']
            : 'UTC';

        $requestBody = [
            'schedules' => $calendarIds,
            'startTime' => ['dateTime' => (string) $options['timeMin'], 'timeZone' => $requestTimeZone],
            'endTime' => ['dateTime' => (string) $options['timeMax'], 'timeZone' => $requestTimeZone],
            'availabilityViewInterval' => 30,
        ];

        $result = $this->withAuth(
            'findFreeSlots',
            $credentials,
            fn (string $accessToken): ?array => $this->requestJson(
                'POST',
                $this->apiBaseUrl.'/me/calendar/getSchedule',
                $this->authedHeaders($accessToken, ['content-type' => 'application/json']),
                $requestBody,
            ),
        );

        $data = $result['data'] ?? [];
        $entries = is_array($data['value'] ?? null) ? array_values($data['value']) : [];
        $busyBlocks = [];

        foreach ($calendarIds as $index => $calendarId) {
            $entry = null;
            foreach ($entries as $candidate) {
                if (is_array($candidate) && ($candidate['scheduleId'] ?? null) === $calendarId) {
                    $entry = $candidate;
                    break;
                }
            }
            if ($entry === null && isset($entries[$index]) && is_array($entries[$index])) {
                $entry = $entries[$index];
            }

            $items = is_array($entry['scheduleItems'] ?? null) ? $entry['scheduleItems'] : [];
            foreach ($items as $item) {
                if (! is_array($item)) {
                    continue;
                }
                if (($item['status'] ?? null) === 'free') {
                    continue;
                }
                $start = self::fromGraphDateTime(is_array($item['start'] ?? null) ? $item['start'] : null);
                $end = self::fromGraphDateTime(is_array($item['end'] ?? null) ? $item['end'] : null);
                if ($start === '' || $end === '') {
                    continue;
                }
                $busyBlocks[] = [
                    'start' => $start,
                    'end' => $end,
                    'calendarId' => $calendarId,
                ];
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
    private function withAuth(string $scopeLabel, #[SensitiveParameter] array $credentials, callable $call): array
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
                $sanitized = self::sanitizeError($scopeLabel, $error);
                $this->logger?->error("Microsoft Calendar {$scopeLabel} failed", $sanitized);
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
                if (str_starts_with($retryError->getMessage(), 'Microsoft Calendar bond is missing ')) {
                    $this->logger?->error("Microsoft Calendar {$scopeLabel} failed", $retryError);
                    throw $retryError;
                }
                $sanitized = self::sanitizeError($scopeLabel, $retryError);
                $this->logger?->error("Microsoft Calendar {$scopeLabel} failed", $sanitized);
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
                    'content-type' => 'application/x-www-form-urlencoded',
                ],
                [
                    'client_id' => $clientId,
                    'client_secret' => $clientSecret,
                    'refresh_token' => $refreshToken,
                    'grant_type' => 'refresh_token',
                    'scope' => $this->scope,
                ],
            );

            if (! is_array($data)) {
                throw new RuntimeException('Unexpected non-JSON token refresh response');
            }

            $accessToken = $data['access_token'] ?? null;
            if (! is_string($accessToken) || $accessToken === '') {
                throw new RuntimeException('Microsoft Calendar token refresh failed: empty access_token in response');
            }

            $newRefreshToken = isset($data['refresh_token']) && is_string($data['refresh_token'])
                ? $data['refresh_token']
                : $refreshToken;

            $refreshed = [
                'accessToken' => $accessToken,
                'refreshToken' => $newRefreshToken,
            ];
            $expiresIn = $data['expires_in'] ?? null;
            if (is_int($expiresIn) || is_float($expiresIn)) {
                $refreshed['expiresAt'] = $this->currentTimeMs() + (int) round($expiresIn * 1000);
            }

            return $refreshed;
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), 'Microsoft Calendar token refresh')) {
                throw $error;
            }
            throw self::sanitizeError('token refresh', $error);
        }
    }

    private function getClientId(): string
    {
        $id = $this->clientId ?? self::envVar('OAUTH_MICROSOFT_CLIENT_ID');
        if ($id === null || $id === '') {
            throw new RuntimeException(
                'Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_ID (or clientId option).',
            );
        }

        return $id;
    }

    private function getClientSecret(): string
    {
        $secret = $this->clientSecret ?? self::envVar('OAUTH_MICROSOFT_CLIENT_SECRET');
        if ($secret === null || $secret === '') {
            throw new RuntimeException(
                'Microsoft Calendar bond is missing OAUTH_MICROSOFT_CLIENT_SECRET (or clientSecret option).',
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
            throw new MicrosoftCalendarHttpException($status);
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
        if ($error instanceof MicrosoftCalendarHttpException) {
            return $error->status;
        }
        if ($error instanceof BadResponseException) {
            return $error->getResponse()->getStatusCode();
        }

        return null;
    }

    private static function extractErrorCode(Throwable $error): ?string
    {
        if ($error instanceof MicrosoftCalendarHttpException) {
            return $error->errorCode;
        }

        return null;
    }

    private static function sanitizeError(string $scopeLabel, Throwable $error): RuntimeException
    {
        $status = self::extractStatus($error);
        $code = self::extractErrorCode($error);
        $parts = ["Microsoft Calendar {$scopeLabel} failed"];
        if ($status !== null) {
            $parts[] = "status={$status}";
        }
        if ($code !== null && $code !== '') {
            $parts[] = "code={$code}";
        }

        return new RuntimeException(implode(' ', $parts));
    }

    /**
     * @param  array<string,mixed>|null  $value
     */
    private static function fromGraphDateTime(?array $value): string
    {
        if ($value === null || ! is_string($value['dateTime'] ?? null) || $value['dateTime'] === '') {
            return '';
        }
        $dateTime = $value['dateTime'];
        $tz = $value['timeZone'] ?? null;
        if (preg_match('/Z$/D', $dateTime) === 1 || preg_match('/[+-]\d{2}:?\d{2}$/D', $dateTime) === 1) {
            return $dateTime;
        }
        if ($tz === 'UTC') {
            return $dateTime.'Z';
        }

        return $dateTime;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return EventAttendee|null
     */
    private static function fromGraphAttendee(array $raw): ?array
    {
        $emailAddress = is_array($raw['emailAddress'] ?? null) ? $raw['emailAddress'] : [];
        $email = $emailAddress['address'] ?? null;
        if (! is_string($email) || $email === '') {
            return null;
        }

        $attendee = ['email' => $email];
        if (array_key_exists('name', $emailAddress) && is_string($emailAddress['name'])) {
            $attendee['displayName'] = $emailAddress['name'];
        }
        if (($raw['type'] ?? null) === 'optional') {
            $attendee['optional'] = true;
        }
        $status = is_array($raw['status'] ?? null) ? $raw['status'] : [];
        if (array_key_exists('response', $status) && is_string($status['response'])) {
            $attendee['responseStatus'] = $status['response'];
        }

        return $attendee;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return CalendarEvent
     */
    private static function fromGraphEvent(array $raw): array
    {
        $allDay = ! empty($raw['isAllDay']);
        $rawStart = is_array($raw['start'] ?? null) ? $raw['start'] : null;
        $rawEnd = is_array($raw['end'] ?? null) ? $raw['end'] : null;

        $start = $allDay
            ? substr(is_string($rawStart['dateTime'] ?? null) ? $rawStart['dateTime'] : '', 0, 10)
            : self::fromGraphDateTime($rawStart);
        $end = $allDay
            ? substr(is_string($rawEnd['dateTime'] ?? null) ? $rawEnd['dateTime'] : '', 0, 10)
            : self::fromGraphDateTime($rawEnd);

        $timeZone = is_string($rawStart['timeZone'] ?? null)
            ? $rawStart['timeZone']
            : (is_string($rawEnd['timeZone'] ?? null) ? $rawEnd['timeZone'] : null);

        $attendees = [];
        if (is_array($raw['attendees'] ?? null)) {
            foreach ($raw['attendees'] as $rawAttendee) {
                if (! is_array($rawAttendee)) {
                    continue;
                }
                $mapped = self::fromGraphAttendee($rawAttendee);
                if ($mapped !== null) {
                    $attendees[] = $mapped;
                }
            }
        }

        $rawBody = is_array($raw['body'] ?? null) ? $raw['body'] : [];
        $description = is_string($rawBody['content'] ?? null)
            ? $rawBody['content']
            : (is_string($raw['bodyPreview'] ?? null) ? $raw['bodyPreview'] : null);

        $showAs = $raw['showAs'] ?? null;
        $status = null;
        if ($showAs === 'free' || $showAs === 'workingElsewhere' || $showAs === 'tentative') {
            $status = 'tentative';
        } elseif ($showAs === 'busy' || $showAs === 'oof') {
            $status = 'confirmed';
        }

        $rawLocation = is_array($raw['location'] ?? null) ? $raw['location'] : [];
        $location = is_string($rawLocation['displayName'] ?? null) ? $rawLocation['displayName'] : null;

        $rawOnlineMeeting = is_array($raw['onlineMeeting'] ?? null) ? $raw['onlineMeeting'] : [];
        $hangoutLink = is_string($rawOnlineMeeting['joinUrl'] ?? null)
            ? $rawOnlineMeeting['joinUrl']
            : (is_string($raw['onlineMeetingUrl'] ?? null) ? $raw['onlineMeetingUrl'] : null);

        $event = [];
        if (array_key_exists('id', $raw) && is_string($raw['id'])) {
            $event['id'] = $raw['id'];
        }
        $event['summary'] = is_string($raw['subject'] ?? null) ? $raw['subject'] : '';
        if ($description !== null) {
            $event['description'] = $description;
        }
        if ($location !== null) {
            $event['location'] = $location;
        }
        $event['start'] = $start;
        $event['end'] = $end;
        if ($timeZone !== null) {
            $event['timeZone'] = $timeZone;
        }
        $event['allDay'] = $allDay;
        if ($attendees !== []) {
            $event['attendees'] = $attendees;
        }
        if ($status !== null) {
            $event['status'] = $status;
        }
        if ($hangoutLink !== null) {
            $event['hangoutLink'] = $hangoutLink;
        }
        $event['metadata'] = $raw;

        return $event;
    }

    /**
     * @param  array<string,mixed>  $event
     * @return array<string,mixed>
     */
    private static function toGraphEvent(array $event): array
    {
        $payload = [];
        if (array_key_exists('summary', $event) && $event['summary'] !== null) {
            $payload['subject'] = $event['summary'];
        }
        if (array_key_exists('description', $event) && $event['description'] !== null) {
            $payload['body'] = ['contentType' => 'text', 'content' => $event['description']];
        }
        if (array_key_exists('location', $event) && $event['location'] !== null) {
            $payload['location'] = ['displayName' => $event['location']];
        }

        $allDay = ! empty($event['allDay']);
        $timeZone = array_key_exists('timeZone', $event) && is_string($event['timeZone'])
            ? $event['timeZone']
            : 'UTC';

        if (array_key_exists('start', $event) && $event['start'] !== null) {
            $payload['start'] = $allDay
                ? ['dateTime' => $event['start'], 'timeZone' => 'UTC']
                : ['dateTime' => $event['start'], 'timeZone' => $timeZone];
        }
        if (array_key_exists('end', $event) && $event['end'] !== null) {
            $payload['end'] = $allDay
                ? ['dateTime' => $event['end'], 'timeZone' => 'UTC']
                : ['dateTime' => $event['end'], 'timeZone' => $timeZone];
        }
        if (array_key_exists('allDay', $event) && $event['allDay'] !== null) {
            $payload['isAllDay'] = (bool) $event['allDay'];
        }

        if (array_key_exists('attendees', $event) && is_array($event['attendees'])) {
            $mapped = [];
            foreach ($event['attendees'] as $attendee) {
                if (! is_array($attendee)) {
                    continue;
                }
                $emailAddress = ['address' => (string) ($attendee['email'] ?? '')];
                if (isset($attendee['displayName']) && is_string($attendee['displayName']) && $attendee['displayName'] !== '') {
                    $emailAddress['name'] = $attendee['displayName'];
                }
                $mapped[] = [
                    'type' => ! empty($attendee['optional']) ? 'optional' : 'required',
                    'emailAddress' => $emailAddress,
                ];
            }
            $payload['attendees'] = $mapped;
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
