<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class FitbitWearable
{
    public const PROVIDER_NAME = 'fitbit';

    private const DEFAULT_API_BASE_URL = 'https://api.fitbit.com/1';

    private const DEFAULT_AUTHORIZE_URL = 'https://www.fitbit.com/oauth2/authorize';

    private const DEFAULT_TOKEN_URL = 'https://api.fitbit.com/oauth2/token';

    private const DEFAULT_REVOKE_URL = 'https://api.fitbit.com/oauth2/revoke';

    /** @var list<string> */
    private const DEFAULT_SCOPES = ['activity', 'heartrate', 'sleep', 'weight', 'profile'];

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

    private ?object $codeVerifierStore;

    /** @var Closure(int):string */
    private Closure $randomBytes;

    /** @var Closure():int */
    private Closure $now;

    /**
     * @param  array{
     *     redirectUri?:string,
     *     credentialsStore?:object,
     *     codeVerifierStore?:object|null,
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
            throw new RuntimeException('Fitbit bond is missing required option: redirectUri');
        }
        if (! is_object($options['credentialsStore'] ?? null)) {
            throw new RuntimeException('Fitbit bond is missing required option: credentialsStore');
        }
        $this->providerName = self::PROVIDER_NAME;
        $this->redirectUri = $options['redirectUri'];
        $this->credentialsStore = $options['credentialsStore'];
        $this->codeVerifierStore = is_object($options['codeVerifierStore'] ?? null) ? $options['codeVerifierStore'] : null;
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

    public static function sha256Base64Url(string $input): string
    {
        return self::base64UrlEncode(hash('sha256', $input, true));
    }

    /** @return array{url:string,state:string} */
    public function startAuthorize(): array
    {
        if ($this->codeVerifierStore === null) {
            throw new RuntimeException(
                'Fitbit bond requires `codeVerifierStore` to call startAuthorize. Provide one or drive the OAuth flow yourself.'
            );
        }
        $verifier = self::base64UrlEncode(($this->randomBytes)(32));
        $state = self::base64UrlEncode(($this->randomBytes)(16));
        $challenge = self::sha256Base64Url($verifier);
        $this->storePutVerifier($state, $verifier);

        return ['url' => $this->buildAuthorizeUrl($state, $challenge), 'state' => $state];
    }

    /** @return array<string,mixed> */
    public function connect(string $userId, string $code): array
    {
        if ($this->codeVerifierStore === null) {
            throw new RuntimeException(
                'Fitbit bond requires `codeVerifierStore` to call connect(userId, code), or use connectWithVerifier(userId, code, verifier).'
            );
        }
        $verifier = $this->storeTakeVerifier($code);
        if (! is_string($verifier) || $verifier === '') {
            throw new RuntimeException('Fitbit connect failed: no PKCE verifier found for supplied code.');
        }

        return $this->connectInternal($userId, $code, $verifier);
    }

    /** @return array<string,mixed> */
    public function connectWithVerifier(string $userId, string $code, string $verifier): array
    {
        return $this->connectInternal($userId, $code, $verifier);
    }

    /** @return array<string,mixed> */
    public function refreshConnection(string $userId): array
    {
        $connection = $this->loadConnection($userId);
        try {
            return $this->refreshAccessToken($connection);
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), 'Fitbit ')) {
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
                ['headers' => $headers] = $this->tokenAuth();
                $body = self::formEncode(['token' => is_string($connection['accessToken'] ?? null) ? $connection['accessToken'] : '']);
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
            $this->apiBaseUrl.'/user/-/activities/date/'.rawurlencode($date).'.json',
            $token,
        ));

        return self::fromFitbitActivity($date, $data);
    }

    /** @return list<array<string,mixed>> */
    public function getDailySleep(string $userId, string $date): array
    {
        $data = $this->withAuth('getDailySleep', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/user/-/sleep/date/'.rawurlencode($date).'.json',
            $token,
        ));

        return self::fromFitbitSleep($date, $data);
    }

    /** @return array<string,mixed> */
    public function getDailyHeartRate(string $userId, string $date): array
    {
        $data = $this->withAuth('getDailyHeartRate', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/user/-/activities/heart/date/'.rawurlencode($date).'/1d.json',
            $token,
        ));

        return self::fromFitbitHeartRate($date, $data);
    }

    /**
     * @param  array{start:string,end:string}  $range
     * @return list<array<string,mixed>>
     */
    public function getWeight(string $userId, array $range): array
    {
        $data = $this->withAuth('getWeight', $userId, fn (string $token): array => $this->getJson(
            $this->apiBaseUrl.'/user/-/body/log/weight/date/'.rawurlencode($range['start']).'/'.rawurlencode($range['end']).'.json',
            $token,
        ));

        return self::fromFitbitWeight($data);
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return array<string,mixed>
     */
    public static function fromFitbitActivity(string $date, array $raw): array
    {
        $summary = is_array($raw['summary'] ?? null) ? $raw['summary'] : [];
        $distances = is_array($summary['distances'] ?? null) ? $summary['distances'] : [];
        $distanceMeters = 0;
        if ($distances !== []) {
            $foundTotal = null;
            $sum = 0.0;
            foreach ($distances as $d) {
                if (! is_array($d) || ! is_numeric($d['distance'] ?? null)) {
                    continue;
                }
                $val = (float) $d['distance'];
                $sum += $val;
                if (($d['activity'] ?? null) === 'total' && $foundTotal === null) {
                    $foundTotal = $val;
                }
            }
            $meters = ($foundTotal ?? $sum) * 1000.0;
            $distanceMeters = floor($meters) === $meters ? (int) $meters : $meters;
        }
        $activeMinutes = (is_numeric($summary['fairlyActiveMinutes'] ?? null) ? (int) $summary['fairlyActiveMinutes'] : 0)
            + (is_numeric($summary['veryActiveMinutes'] ?? null) ? (int) $summary['veryActiveMinutes'] : 0)
            + (is_numeric($summary['lightlyActiveMinutes'] ?? null) ? (int) $summary['lightlyActiveMinutes'] : 0);

        $out = [
            'date' => $date,
            'steps' => is_numeric($summary['steps'] ?? null) ? (int) $summary['steps'] : 0,
            'distanceMeters' => $distanceMeters,
            'caloriesOut' => is_numeric($summary['caloriesOut'] ?? null) ? (int) $summary['caloriesOut'] : 0,
            'activeMinutes' => $activeMinutes,
        ];
        if (array_key_exists('floors', $summary) && $summary['floors'] !== null) {
            $out['floors'] = $summary['floors'];
        }
        if (array_key_exists('elevation', $summary) && $summary['elevation'] !== null) {
            $out['elevationMeters'] = $summary['elevation'];
        }
        if (array_key_exists('restingHeartRate', $summary) && $summary['restingHeartRate'] !== null) {
            $out['restingHeartRate'] = $summary['restingHeartRate'];
        }

        return $out;
    }

    public static function mapSleepStage(string $level): string
    {
        return match ($level) {
            'wake', 'awake' => 'awake',
            'light' => 'light',
            'deep' => 'deep',
            'rem' => 'rem',
            'restless' => 'restless',
            'asleep' => 'asleep',
            default => 'unknown',
        };
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return list<array<string,mixed>>
     */
    public static function fromFitbitSleep(string $date, array $raw): array
    {
        $sessions = is_array($raw['sleep'] ?? null) ? $raw['sleep'] : [];
        $out = [];
        foreach ($sessions as $entry) {
            if (! is_array($entry)) {
                continue;
            }
            $levels = is_array($entry['levels'] ?? null) ? $entry['levels'] : null;
            $segments = null;
            if ($levels !== null && is_array($levels['data'] ?? null)) {
                $segments = [];
                foreach ($levels['data'] as $d) {
                    if (! is_array($d) || ! is_string($d['dateTime'] ?? null)) {
                        continue;
                    }
                    $sec = is_int($d['seconds'] ?? null) || is_float($d['seconds'] ?? null) ? (float) $d['seconds'] : NAN;
                    try {
                        $dt = new \DateTimeImmutable($d['dateTime'], new \DateTimeZone('UTC'));
                        $startMs = (float) $dt->getTimestamp() * 1000.0 + (float) ((int) $dt->format('v'));
                    } catch (Throwable) {
                        continue;
                    }
                    $endMs = $startMs + $sec * 1000.0;
                    if (! is_finite($sec) || ! is_finite($startMs) || abs($startMs) > 8.64e15 || ! is_finite($endMs) || abs($endMs) > 8.64e15) {
                        continue;
                    }
                    $segments[] = [
                        'stage' => self::mapSleepStage(is_string($d['level'] ?? null) ? $d['level'] : ''),
                        'start' => self::msToIso($startMs),
                        'end' => self::msToIso($endMs),
                        'durationSeconds' => is_int($d['seconds']) ? $d['seconds'] : $sec,
                    ];
                }
            }

            $stageSummary = null;
            if ($levels !== null && is_array($levels['summary'] ?? null)) {
                $sum = $levels['summary'];
                $ss = [];
                $wake = is_array($sum['wake'] ?? null) ? $sum['wake'] : (is_array($sum['awake'] ?? null) ? $sum['awake'] : null);
                if ($wake !== null && isset($wake['minutes'])) {
                    $ss['awakeMinutes'] = $wake['minutes'];
                }
                foreach (['light' => 'lightMinutes', 'deep' => 'deepMinutes', 'rem' => 'remMinutes', 'restless' => 'restlessMinutes'] as $k => $dest) {
                    if (is_array($sum[$k] ?? null) && isset($sum[$k]['minutes'])) {
                        $ss[$dest] = $sum[$k]['minutes'];
                    }
                }
                if ($ss !== []) {
                    $stageSummary = $ss;
                }
            }

            $duration = is_numeric($entry['duration'] ?? null) ? (float) $entry['duration'] : 0.0;
            $efficiency = is_numeric($entry['efficiency'] ?? null) ? (float) $entry['efficiency'] : 100.0;
            $row = [
                'id' => isset($entry['logId']) && is_scalar($entry['logId']) ? (string) $entry['logId'] : '',
                'date' => is_string($entry['dateOfSleep'] ?? null) && $entry['dateOfSleep'] !== '' ? $entry['dateOfSleep'] : $date,
                'start' => is_string($entry['startTime'] ?? null) ? $entry['startTime'] : '',
                'end' => is_string($entry['endTime'] ?? null) ? $entry['endTime'] : '',
                'timeInBedMinutes' => is_numeric($entry['timeInBed'] ?? null) ? (int) $entry['timeInBed'] : (int) round($duration / 60000.0),
                'timeAsleepMinutes' => is_numeric($entry['minutesAsleep'] ?? null) ? (int) $entry['minutesAsleep'] : (int) round((($duration / 60000.0) * $efficiency) / 100.0),
                'isMainSleep' => (bool) ($entry['isMainSleep'] ?? false),
            ];
            if (array_key_exists('efficiency', $entry) && $entry['efficiency'] !== null) {
                $row['efficiency'] = $entry['efficiency'];
            }
            if ($stageSummary !== null) {
                $row['stageSummary'] = $stageSummary;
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
    public static function fromFitbitHeartRate(string $date, array $raw): array
    {
        $days = is_array($raw['activities-heart'] ?? null) ? $raw['activities-heart'] : [];
        $day = is_array($days[0] ?? null) ? $days[0] : [];
        $value = is_array($day['value'] ?? null) ? $day['value'] : [];
        $out = [
            'date' => is_string($day['dateTime'] ?? null) && $day['dateTime'] !== '' ? $day['dateTime'] : $date,
        ];
        if (array_key_exists('restingHeartRate', $value) && $value['restingHeartRate'] !== null) {
            $out['restingHeartRate'] = $value['restingHeartRate'];
        }
        if (is_array($value['heartRateZones'] ?? null)) {
            $zones = [];
            foreach ($value['heartRateZones'] as $z) {
                if (! is_array($z) || ! array_key_exists('min', $z) || ! array_key_exists('max', $z) || $z['min'] === null || $z['max'] === null) {
                    continue;
                }
                $zone = [
                    'name' => is_string($z['name'] ?? null) ? $z['name'] : 'unknown',
                    'minBpm' => $z['min'],
                    'maxBpm' => $z['max'],
                    'minutes' => $z['minutes'] ?? 0,
                ];
                if (array_key_exists('caloriesOut', $z) && $z['caloriesOut'] !== null) {
                    $zone['caloriesOut'] = $z['caloriesOut'];
                }
                $zones[] = $zone;
            }
            $out['zones'] = $zones;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $raw
     * @return list<array<string,mixed>>
     */
    public static function fromFitbitWeight(array $raw): array
    {
        $entries = is_array($raw['weight'] ?? null) ? $raw['weight'] : [];
        $out = [];
        foreach ($entries as $entry) {
            if (! is_array($entry)) {
                continue;
            }
            $date = is_string($entry['date'] ?? null) ? $entry['date'] : '';
            $time = is_string($entry['time'] ?? null) ? $entry['time'] : '00:00:00';
            $row = [
                'recordedAt' => "{$date}T{$time}Z",
                'date' => $date,
                'weightKg' => $entry['weight'] ?? 0,
            ];
            if (isset($entry['logId']) && is_scalar($entry['logId'])) {
                $row['id'] = (string) $entry['logId'];
            }
            if (array_key_exists('fat', $entry) && $entry['fat'] !== null) {
                $row['bodyFatPercent'] = $entry['fat'];
            }
            if (array_key_exists('bmi', $entry) && $entry['bmi'] !== null) {
                $row['bmi'] = $entry['bmi'];
            }
            $out[] = $row;
        }
        usort($out, static fn (array $a, array $b): int => strcmp((string) $a['recordedAt'], (string) $b['recordedAt']));

        return $out;
    }

    private function getClientId(): string
    {
        $id = $this->clientId ?? ($_ENV['OAUTH_FITBIT_CLIENT_ID'] ?? getenv('OAUTH_FITBIT_CLIENT_ID'));
        if (! is_string($id) || $id === '') {
            throw new RuntimeException('Fitbit bond is missing OAUTH_FITBIT_CLIENT_ID (or clientId option).');
        }

        return $id;
    }

    private function getClientSecret(): ?string
    {
        $secret = $this->clientSecret ?? ($_ENV['OAUTH_FITBIT_CLIENT_SECRET'] ?? getenv('OAUTH_FITBIT_CLIENT_SECRET'));

        return is_string($secret) && $secret !== '' ? $secret : null;
    }

    /** @return array{headers:array<string,string>,clientIdBody:?string} */
    private function tokenAuth(): array
    {
        $clientId = $this->getClientId();
        $clientSecret = $this->getClientSecret();
        $headers = [
            'content-type' => 'application/x-www-form-urlencoded',
            'accept' => 'application/json',
        ];
        if ($clientSecret !== null) {
            $headers['authorization'] = 'Basic '.base64_encode($clientId.':'.$clientSecret);

            return ['headers' => $headers, 'clientIdBody' => null];
        }

        return ['headers' => $headers, 'clientIdBody' => $clientId];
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

    private function buildAuthorizeUrl(string $state, string $codeChallenge): string
    {
        $qs = self::formEncode([
            'client_id' => $this->getClientId(),
            'response_type' => 'code',
            'code_challenge' => $codeChallenge,
            'code_challenge_method' => 'S256',
            'scope' => implode(' ', $this->scopes),
            'redirect_uri' => $this->redirectUri,
            'state' => $state,
        ]);

        return str_contains($this->authorizeUrl, '?') ? $this->authorizeUrl.'&'.$qs : $this->authorizeUrl.'?'.$qs;
    }

    /**
     * @param  array<string,string>  $params
     * @return array<string,mixed>
     */
    private function callTokenEndpoint(array $params, string $scope): array
    {
        ['headers' => $headers, 'clientIdBody' => $clientIdBody] = $this->tokenAuth();
        $payload = $clientIdBody !== null ? array_merge(['client_id' => $clientIdBody], $params) : $params;
        try {
            $data = $this->postRaw($this->tokenUrl, self::formEncode($payload), $headers);
            if (! is_string($data['access_token'] ?? null) || $data['access_token'] === '' || ! is_string($data['refresh_token'] ?? null) || $data['refresh_token'] === '') {
                throw new RuntimeException("Fitbit {$scope} failed: malformed token response");
            }

            return $data;
        } catch (Throwable $error) {
            if (str_starts_with($error->getMessage(), "Fitbit {$scope} failed:")) {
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
    private function connectInternal(string $userId, string $code, string $verifier): array
    {
        $tokenResp = $this->callTokenEndpoint([
            'grant_type' => 'authorization_code',
            'code' => $code,
            'redirect_uri' => $this->redirectUri,
            'code_verifier' => $verifier,
        ], 'connect');
        $now = ($this->now)();
        $connection = [
            'userId' => $userId,
            'providerAccountId' => is_string($tokenResp['user_id'] ?? null) ? $tokenResp['user_id'] : '',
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
    private function loadConnection(string $userId): array
    {
        $conn = $this->storeRead($userId);
        if ($conn === null) {
            throw new RuntimeException("Fitbit connection not found for user '{$userId}'");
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
                if (str_starts_with($retryError->getMessage(), 'Fitbit bond is missing ')) {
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
                'accept-language' => 'metric',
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
        $parts = ["Fitbit {$scope} failed"];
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

    private function storePutVerifier(string $state, string $verifier): void
    {
        if ($this->codeVerifierStore === null) {
            return;
        }
        /** @var callable(string,string):mixed $fn */
        $fn = [$this->codeVerifierStore, 'put'];
        $fn($state, $verifier);
    }

    private function storeTakeVerifier(string $code): ?string
    {
        if ($this->codeVerifierStore === null) {
            return null;
        }
        /** @var callable(string):mixed $fn */
        $fn = [$this->codeVerifierStore, 'take'];
        $val = $fn($code);

        return is_string($val) ? $val : null;
    }
}
