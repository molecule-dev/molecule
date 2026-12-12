<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class OuraWearable
{
    public const PROVIDER_NAME = 'oura';

    private const DEFAULT_API_BASE_URL = 'https://api.ouraring.com/v2';

    private const DEFAULT_AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize';

    private const DEFAULT_TOKEN_URL = 'https://api.ouraring.com/oauth/token';

    private const DEFAULT_REVOKE_URL = 'https://api.ouraring.com/oauth/revoke';

    private const SLEEP_PHASE_SEGMENT_SECONDS = 300;

    /** @var list<string> */
    private const DEFAULT_SCOPES = ['daily', 'heartrate', 'personal', 'session'];

    public readonly string $providerName;

    private string $redirectUri;

    private string $apiBaseUrl;

    private string $authorizeUrl;

    private string $tokenUrl;

    private string $revokeUrl;

    /** @var list<string> */
    private array $scopes;

    private ?string $clientId;

    private ?string $clientSecret;

    private object $credentialsStore;

    /** @var Closure(int):string */
    private Closure $randomBytes;

    /** @var Closure():int */
    private Closure $now;

    /**
     * @param  array{
     *     redirectUri?:string,
     *     credentialsStore?:object,
     *     clientId?:string|null,
     *     clientSecret?:string|null,
     *     apiBaseUrl?:string|null,
     *     authorizeUrl?:string|null,
     *     tokenUrl?:string|null,
     *     revokeUrl?:string|null,
     *     scopes?:list<string>|null,
     *     randomBytes?:(Closure(int):string)|null,
     *     now?:(Closure():int)|null
     * }  $options
     */
    public function __construct(
        array $options,
        private readonly ClientInterface $http = new Client,
    ) {
        if (! is_string($options['redirectUri'] ?? null) || $options['redirectUri'] === '') {
            throw new RuntimeException('Oura bond is missing required option: redirectUri');
        }
        if (! is_object($options['credentialsStore'] ?? null)) {
            throw new RuntimeException('Oura bond is missing required option: credentialsStore');
        }
        $this->providerName = self::PROVIDER_NAME;
        $this->redirectUri = $options['redirectUri'];
        $this->credentialsStore = $options['credentialsStore'];
        $this->apiBaseUrl = is_string($options['apiBaseUrl'] ?? null) && $options['apiBaseUrl'] !== '' ? $options['apiBaseUrl'] : self::DEFAULT_API_BASE_URL;
        $this->authorizeUrl = is_string($options['authorizeUrl'] ?? null) && $options['authorizeUrl'] !== '' ? $options['authorizeUrl'] : self::DEFAULT_AUTHORIZE_URL;
        $this->tokenUrl = is_string($options['tokenUrl'] ?? null) && $options['tokenUrl'] !== '' ? $options['tokenUrl'] : self::DEFAULT_TOKEN_URL;
        $this->revokeUrl = is_string($options['revokeUrl'] ?? null) && $options['revokeUrl'] !== '' ? $options['revokeUrl'] : self::DEFAULT_REVOKE_URL;
        $this->scopes = is_array($options['scopes'] ?? null) ? $options['scopes'] : self::DEFAULT_SCOPES;
        $this->clientId = $options['clientId'] ?? null;
        $this->clientSecret = $options['clientSecret'] ?? null;
        $this->randomBytes = $options['randomBytes'] ?? static fn (int $size): string => random_bytes(max(1, $size));
        $this->now = $options['now'] ?? static fn (): int => (int) floor(microtime(true) * 1000);
    }

    public static function base64UrlEncode(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /** @return array{url:string,state:string} */
    public function startAuthorize(): array
    {
        $state = self::base64UrlEncode(($this->randomBytes)(16));
        $qs = self::formEncode([
            'client_id' => $this->getClientId(),
            'response_type' => 'code',
            'redirect_uri' => $this->redirectUri,
            'scope' => implode(' ', $this->scopes),
            'state' => $state,
        ]);
        $url = str_contains($this->authorizeUrl, '?') ? $this->authorizeUrl.'&'.$qs : $this->authorizeUrl.'?'.$qs;

        return ['url' => $url, 'state' => $state];
    }

    /** @return array<string,mixed> */
    public function connect(string $userId, string $code): array
    {
        $tokenResp = $this->callTokenEndpoint([
            'grant_type' => 'authorization_code',
            'code' => $code,
            'redirect_uri' => $this->redirectUri,
        ], 'connect');
        $now = ($this->now)();
        $connection = [
            'userId' => $userId,
            'providerAccountId' => '',
            'accessToken' => $tokenResp['access_token'],
            'refreshToken' => $tokenResp['refresh_token'],
            'connectedAt' => $now,
        ];
        if (is_int($tokenResp['expires_in'] ?? null) || is_float($tokenResp['expires_in'] ?? null)) {
            $connection['expiresAt'] = $now + (int) $tokenResp['expires_in'] * 1000;
        }
        if (is_string($tokenResp['scope'] ?? null) && $tokenResp['scope'] !== '') {
            $connection['scopes'] = array_values(array_filter(explode(' ', $tokenResp['scope']), static fn (string $s): bool => $s !== ''));
        }
        $this->storeWrite($connection);

        return $connection;
    }

    /** @return array<string,mixed> */
    public function refreshConnection(string $userId): array
    {
        $connection = $this->loadConnection($userId);
        try {
            return $this->refreshAccessToken($connection);
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), 'Oura ')) {
                throw $error;
            }
            throw self::sanitizeError('refresh', $error);
        }
    }

    public function disconnect(string $userId): void
    {
        $connection = null;
        try {
            $connection = $this->storeRead($userId);
        } catch (Throwable) {
            // Proceed to remove regardless.
        }
        if ($connection !== null) {
            try {
                $headers = $this->tokenAuthHeaders();
                $body = self::formEncode(['access_token' => is_string($connection['accessToken'] ?? null) ? $connection['accessToken'] : '']);
                $this->postRaw($this->revokeUrl, $body, $headers);
            } catch (Throwable) {
                // Best-effort revoke.
            }
        }
        $this->storeRemove($userId);
    }

    /** @return array<string,mixed> */
    public function getDailyActivity(string $userId, string $date): array
    {
        $data = $this->withAuth('getDailyActivity', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/usercollection/daily_activity?start_date='.rawurlencode($date).'&end_date='.rawurlencode($date),
            $token,
        ));
        $rows = is_array($data['data'] ?? null) ? $data['data'] : [];
        $entry = null;
        foreach ($rows as $row) {
            if (is_array($row) && ($row['day'] ?? null) === $date) {
                $entry = $row;
                break;
            }
        }
        if ($entry === null && is_array($rows[0] ?? null)) {
            $entry = $rows[0];
        }

        return self::fromOuraActivity($date, $entry);
    }

    /** @return list<array<string,mixed>> */
    public function getDailySleep(string $userId, string $date): array
    {
        $data = $this->withAuth('getDailySleep', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/usercollection/sleep?start_date='.rawurlencode($date).'&end_date='.rawurlencode($date),
            $token,
        ));

        return self::fromOuraSleep($date, $data);
    }

    /** @return array<string,mixed> */
    public function getDailyHeartRate(string $userId, string $date): array
    {
        $startDatetime = "{$date}T00:00:00+00:00";
        $endDatetime = "{$date}T23:59:59+00:00";
        $data = $this->withAuth('getDailyHeartRate', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/usercollection/heartrate?start_datetime='.rawurlencode($startDatetime).'&end_datetime='.rawurlencode($endDatetime),
            $token,
        ));

        return self::fromOuraHeartRate($date, $data);
    }

    /**
     * @param  array{start:string,end:string}  $range
     * @return list<array<string,mixed>>
     */
    public function getWeight(string $userId, array $range): array
    {
        return [];
    }

    /**
     * @param  array<string,mixed>|null  $entry
     * @return array<string,mixed>
     */
    public static function fromOuraActivity(string $date, ?array $entry): array
    {
        if ($entry === null) {
            return [
                'date' => $date,
                'steps' => 0,
                'distanceMeters' => 0,
                'caloriesOut' => 0,
                'activeMinutes' => 0,
            ];
        }
        $high = is_numeric($entry['high_activity_time'] ?? null) ? (float) $entry['high_activity_time'] : 0.0;
        $med = is_numeric($entry['medium_activity_time'] ?? null) ? (float) $entry['medium_activity_time'] : 0.0;
        $low = is_numeric($entry['low_activity_time'] ?? null) ? (float) $entry['low_activity_time'] : 0.0;

        return [
            'date' => is_string($entry['day'] ?? null) && $entry['day'] !== '' ? $entry['day'] : $date,
            'steps' => is_numeric($entry['steps'] ?? null) ? (int) $entry['steps'] : 0,
            'distanceMeters' => is_numeric($entry['equivalent_walking_distance'] ?? null) ? (int) $entry['equivalent_walking_distance'] : 0,
            'caloriesOut' => is_numeric($entry['total_calories'] ?? null) ? (int) $entry['total_calories'] : 0,
            'activeMinutes' => (int) round(($high + $med + $low) / 60.0),
        ];
    }

    public static function mapSleepPhaseDigit(string $digit): string
    {
        return match ($digit) {
            '1' => 'deep',
            '2' => 'light',
            '3' => 'rem',
            '4' => 'awake',
            default => 'unknown',
        };
    }

    /** @return list<array{stage:string,start:string,end:string,durationSeconds:int}>|null */
    public static function decodeOuraHypnogram(?string $hypnogram, string $bedtimeStart): ?array
    {
        if ($hypnogram === null || $hypnogram === '') {
            return null;
        }
        try {
            $dt = new \DateTimeImmutable($bedtimeStart);
            $anchorMs = (float) $dt->getTimestamp() * 1000.0 + (float) ((int) $dt->format('v'));
        } catch (Throwable) {
            return null;
        }
        $segments = [];
        $runStage = null;
        $runStartIndex = 0;
        $len = strlen($hypnogram);
        for ($i = 0; $i <= $len; $i++) {
            $stage = $i < $len ? self::mapSleepPhaseDigit($hypnogram[$i]) : null;
            if ($stage !== $runStage) {
                if ($runStage !== null) {
                    $startMs = $anchorMs + $runStartIndex * self::SLEEP_PHASE_SEGMENT_SECONDS * 1000.0;
                    $endMs = $anchorMs + $i * self::SLEEP_PHASE_SEGMENT_SECONDS * 1000.0;
                    $segments[] = [
                        'stage' => $runStage,
                        'start' => self::msToIso($startMs),
                        'end' => self::msToIso($endMs),
                        'durationSeconds' => ($i - $runStartIndex) * self::SLEEP_PHASE_SEGMENT_SECONDS,
                    ];
                }
                $runStage = $stage;
                $runStartIndex = $i;
            }
        }

        return $segments;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return list<array<string,mixed>>
     */
    public static function fromOuraSleep(string $date, array $raw): array
    {
        $entries = is_array($raw['data'] ?? null) ? $raw['data'] : [];
        $out = [];
        foreach ($entries as $entry) {
            if (! is_array($entry)) {
                continue;
            }
            $totalSleepSec = is_numeric($entry['total_sleep_duration'] ?? null) ? (float) $entry['total_sleep_duration'] : 0.0;
            $timeInBedSec = is_numeric($entry['time_in_bed'] ?? null) ? (float) $entry['time_in_bed'] : $totalSleepSec;
            $bedtimeStart = is_string($entry['bedtime_start'] ?? null) ? $entry['bedtime_start'] : '';
            $segments = self::decodeOuraHypnogram(
                is_string($entry['sleep_phase_5_min'] ?? null) ? $entry['sleep_phase_5_min'] : null,
                $bedtimeStart,
            );
            $ss = [];
            foreach (['awake_time' => 'awakeMinutes', 'light_sleep_duration' => 'lightMinutes', 'deep_sleep_duration' => 'deepMinutes', 'rem_sleep_duration' => 'remMinutes'] as $k => $dest) {
                if (is_int($entry[$k] ?? null) || is_float($entry[$k] ?? null)) {
                    $ss[$dest] = (int) round(((float) $entry[$k]) / 60.0);
                }
            }
            $row = [
                'id' => isset($entry['id']) && is_scalar($entry['id']) ? (string) $entry['id'] : '',
                'date' => is_string($entry['day'] ?? null) && $entry['day'] !== '' ? $entry['day'] : $date,
                'start' => $bedtimeStart,
                'end' => is_string($entry['bedtime_end'] ?? null) ? $entry['bedtime_end'] : '',
                'timeInBedMinutes' => (int) round($timeInBedSec / 60.0),
                'timeAsleepMinutes' => (int) round($totalSleepSec / 60.0),
                'isMainSleep' => ($entry['type'] ?? null) === 'long_sleep',
            ];
            if (array_key_exists('efficiency', $entry) && $entry['efficiency'] !== null) {
                $row['efficiency'] = $entry['efficiency'];
            }
            if ($ss !== []) {
                $row['stageSummary'] = $ss;
            }
            if ($segments !== null) {
                $row['segments'] = $segments;
            }
            $out[] = $row;
        }
        usort($out, static function (array $a, array $b): int {
            $ta = strtotime((string) $a['start']) ?: 0;
            $tb = strtotime((string) $b['start']) ?: 0;

            return $ta <=> $tb;
        });

        return $out;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    public static function fromOuraHeartRate(string $date, array $raw): array
    {
        $samples = is_array($raw['data'] ?? null) ? $raw['data'] : [];
        $min = null;
        foreach ($samples as $s) {
            if (is_array($s) && (is_int($s['bpm'] ?? null) || is_float($s['bpm'] ?? null)) && $s['bpm'] > 0) {
                if ($min === null || $s['bpm'] < $min) {
                    $min = $s['bpm'];
                }
            }
        }
        $out = ['date' => $date];
        if ($min !== null) {
            $out['restingHeartRate'] = $min;
        }

        return $out;
    }

    private function getClientId(): string
    {
        $id = $this->clientId ?? ($_ENV['OAUTH_OURA_CLIENT_ID'] ?? getenv('OAUTH_OURA_CLIENT_ID'));
        if (! is_string($id) || $id === '') {
            throw new RuntimeException('Oura bond is missing OAUTH_OURA_CLIENT_ID (or clientId option).');
        }

        return $id;
    }

    private function getClientSecret(): string
    {
        $secret = $this->clientSecret ?? ($_ENV['OAUTH_OURA_CLIENT_SECRET'] ?? getenv('OAUTH_OURA_CLIENT_SECRET'));
        if (! is_string($secret) || $secret === '') {
            throw new RuntimeException('Oura bond is missing OAUTH_OURA_CLIENT_SECRET (or clientSecret option).');
        }

        return $secret;
    }

    /** @return array<string,string> */
    private function tokenAuthHeaders(): array
    {
        $basic = base64_encode($this->getClientId().':'.$this->getClientSecret());

        return [
            'content-type' => 'application/x-www-form-urlencoded',
            'accept' => 'application/json',
            'authorization' => 'Basic '.$basic,
        ];
    }

    /** @param array<string,string> $params */
    private static function formEncode(array $params): string
    {
        $parts = [];
        foreach ($params as $k => $v) {
            $parts[] = rawurlencode($k).'='.rawurlencode($v);
        }

        return implode('&', $parts);
    }

    /**
     * @param  array<string,string>  $params
     * @return array<string,mixed>
     */
    private function callTokenEndpoint(array $params, string $scope): array
    {
        $headers = $this->tokenAuthHeaders();
        try {
            $data = $this->postRaw($this->tokenUrl, self::formEncode($params), $headers);
            if (! is_string($data['access_token'] ?? null) || $data['access_token'] === '' || ! is_string($data['refresh_token'] ?? null) || $data['refresh_token'] === '') {
                throw new RuntimeException("Oura {$scope} failed: malformed token response");
            }

            return $data;
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), "Oura {$scope} failed:")) {
                throw $error;
            }
            throw self::sanitizeError($scope, $error);
        }
    }

    /**
     * @param  array<string,mixed>  $connection
     * @return array<string,mixed>
     */
    private function refreshAccessToken(array $connection): array
    {
        $tokenResp = $this->callTokenEndpoint([
            'grant_type' => 'refresh_token',
            'refresh_token' => is_string($connection['refreshToken'] ?? null) ? $connection['refreshToken'] : '',
        ], 'token refresh');
        $refreshed = array_merge($connection, [
            'accessToken' => $tokenResp['access_token'],
            'refreshToken' => $tokenResp['refresh_token'],
        ]);
        if (is_int($tokenResp['expires_in'] ?? null) || is_float($tokenResp['expires_in'] ?? null)) {
            $refreshed['expiresAt'] = ($this->now)() + (int) $tokenResp['expires_in'] * 1000;
        } else {
            unset($refreshed['expiresAt']);
        }
        if (is_string($tokenResp['scope'] ?? null) && $tokenResp['scope'] !== '') {
            $refreshed['scopes'] = array_values(array_filter(explode(' ', $tokenResp['scope']), static fn (string $s): bool => $s !== ''));
        }
        $this->storeWrite($refreshed);

        return $refreshed;
    }

    /** @return array<string,mixed> */
    private function loadConnection(string $userId): array
    {
        $conn = $this->storeRead($userId);
        if ($conn === null) {
            throw new RuntimeException("Oura connection not found for user '{$userId}'");
        }

        return $conn;
    }

    /**
     * @param  Closure(string):array<string,mixed>  $call
     * @return array<string,mixed>
     */
    private function withAuth(string $scope, string $userId, Closure $call): array
    {
        $connection = $this->loadConnection($userId);
        $refreshed = false;
        if ((is_int($connection['expiresAt'] ?? null) || is_float($connection['expiresAt'] ?? null)) && $connection['expiresAt'] <= ($this->now)()) {
            $connection = $this->refreshAccessToken($connection);
            $refreshed = true;
        }
        try {
            return $call(is_string($connection['accessToken'] ?? null) ? $connection['accessToken'] : '');
        } catch (Throwable $error) {
            if ($error->getCode() !== 401 || $refreshed) {
                throw self::sanitizeError($scope, $error);
            }
            try {
                $connection = $this->refreshAccessToken($connection);

                return $call(is_string($connection['accessToken'] ?? null) ? $connection['accessToken'] : '');
            } catch (Throwable $retryError) {
                if (str_starts_with($retryError->getMessage(), 'Oura bond is missing ')) {
                    throw $retryError;
                }
                throw self::sanitizeError($scope, $retryError);
            }
        }
    }

    /**
     * @param  array<string,string>  $headers
     * @return array<string,mixed>
     */
    private function postRaw(string $url, string $body, array $headers): array
    {
        $res = $this->http->request('POST', $url, [
            'http_errors' => false,
            'headers' => $headers,
            'body' => $body,
        ]);
        $status = $res->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("HTTP {$status}", $status);
        }
        $raw = (string) $res->getBody();
        if ($raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    /** @return array<string,mixed> */
    private function getJson(string $url, string $accessToken): array
    {
        $res = $this->http->request('GET', $url, [
            'http_errors' => false,
            'headers' => [
                'accept' => 'application/json',
                'authorization' => 'Bearer '.$accessToken,
            ],
        ]);
        $status = $res->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("HTTP {$status}", $status);
        }
        $decoded = json_decode((string) $res->getBody(), true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private static function sanitizeError(string $scope, Throwable $error): RuntimeException
    {
        $parts = ["Oura {$scope} failed"];
        if ($error->getCode() > 0) {
            $parts[] = 'status='.$error->getCode();
        }

        return new RuntimeException(implode(' ', $parts));
    }

    private static function msToIso(float $ms): string
    {
        $sec = (int) floor($ms / 1000.0);
        $rem = (int) round($ms - $sec * 1000.0);

        return gmdate('Y-m-d\TH:i:s', $sec).'.'.str_pad((string) max(0, min(999, $rem)), 3, '0', STR_PAD_LEFT).'Z';
    }

    /** @return array<string,mixed>|null */
    private function storeRead(string $userId): ?array
    {
        /** @var callable(string,string):mixed $fn */
        $fn = [$this->credentialsStore, 'read'];
        $res = $fn($userId, self::PROVIDER_NAME);

        return is_array($res) ? $res : null;
    }

    /** @param array<string,mixed> $connection */
    private function storeWrite(array $connection): void
    {
        /** @var callable(string,array<string,mixed>):mixed $fn */
        $fn = [$this->credentialsStore, 'write'];
        $fn(self::PROVIDER_NAME, $connection);
    }

    private function storeRemove(string $userId): void
    {
        /** @var callable(string,string):mixed $fn */
        $fn = [$this->credentialsStore, 'remove'];
        $fn($userId, self::PROVIDER_NAME);
    }
}
