<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeInterface;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class ZoomVideoMeetings
{
    private const DEFAULT_BASE_URL = 'https://api.zoom.us/v2';

    private const DEFAULT_OAUTH_URL = 'https://zoom.us/oauth/token';

    private string $baseUrl;

    private string $oauthUrl;

    private ?string $accountId;

    private ?string $clientId;

    private ?string $clientSecret;

    /** @var Closure():string|null */
    private ?Closure $accessTokenResolver;

    /** @var Closure():int */
    private Closure $now;

    private ?string $cachedToken = null;

    private int $cachedTokenExpiresAtMs = 0;

    /**
     * @param  array{
     *     baseUrl?:string|null,
     *     oauthUrl?:string|null,
     *     accountId?:string|null,
     *     clientId?:string|null,
     *     clientSecret?:string|null,
     *     accessToken?:(Closure():string)|null,
     *     now?:(Closure():int)|null
     * }  $config
     */
    public function __construct(
        array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $base = $config['baseUrl'] ?? null;
        $this->baseUrl = rtrim(is_string($base) && $base !== '' ? $base : self::DEFAULT_BASE_URL, '/');
        $oauth = $config['oauthUrl'] ?? null;
        $this->oauthUrl = is_string($oauth) && $oauth !== '' ? $oauth : self::DEFAULT_OAUTH_URL;
        $this->accessTokenResolver = $config['accessToken'] ?? null;
        $this->now = $config['now'] ?? static fn (): int => (int) floor(microtime(true) * 1000);

        $accountId = $config['accountId'] ?? ($_ENV['ZOOM_ACCOUNT_ID'] ?? getenv('ZOOM_ACCOUNT_ID'));
        $clientId = $config['clientId'] ?? ($_ENV['ZOOM_CLIENT_ID'] ?? getenv('ZOOM_CLIENT_ID'));
        $clientSecret = $config['clientSecret'] ?? ($_ENV['ZOOM_CLIENT_SECRET'] ?? getenv('ZOOM_CLIENT_SECRET'));
        $this->accountId = is_string($accountId) && $accountId !== '' ? $accountId : null;
        $this->clientId = is_string($clientId) && $clientId !== '' ? $clientId : null;
        $this->clientSecret = is_string($clientSecret) && $clientSecret !== '' ? $clientSecret : null;

        if ($this->accessTokenResolver === null) {
            if ($this->accountId === null || $this->clientId === null || $this->clientSecret === null) {
                throw new RuntimeException(
                    'Zoom credentials are required. Provide config.accessToken, or set config.accountId/clientId/clientSecret (or ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).'
                );
            }
        }
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public function createMeeting(array $options, string $userId = 'me'): array
    {
        $body = self::buildMeetingBody($options, true);
        $data = $this->request('/users/'.rawurlencode($userId).'/meetings', 'POST', $body);

        return self::mapMeeting($data);
    }

    /** @return array<string,mixed>|null */
    public function getMeeting(string $meetingId): ?array
    {
        try {
            $data = $this->request('/meetings/'.rawurlencode($meetingId));

            return self::mapMeeting($data);
        } catch (RuntimeException $e) {
            if (preg_match('/\(404\)/', $e->getMessage()) === 1) {
                return null;
            }
            throw $e;
        }
    }

    /**
     * @param  array<string,mixed>  $patch
     * @return array<string,mixed>
     */
    public function updateMeeting(string $meetingId, array $patch): array
    {
        $body = self::buildMeetingBody($patch, false);
        $this->request('/meetings/'.rawurlencode($meetingId), 'PATCH', $body);
        $data = $this->request('/meetings/'.rawurlencode($meetingId));

        return self::mapMeeting($data);
    }

    public function deleteMeeting(string $meetingId): void
    {
        try {
            $this->request('/meetings/'.rawurlencode($meetingId), 'DELETE');
        } catch (RuntimeException $e) {
            if (preg_match('/\(404\)/', $e->getMessage()) === 1) {
                return;
            }
            throw $e;
        }
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array{meetings:list<array<string,mixed>>,nextPageToken?:string}
     */
    public function listMeetings(string $userId, array $options = []): array
    {
        $params = [
            'type' => self::toZoomListType(is_string($options['type'] ?? null) ? $options['type'] : null),
        ];
        if (array_key_exists('pageSize', $options) && is_numeric($options['pageSize'])) {
            $params['page_size'] = (string) (int) $options['pageSize'];
        }
        if (is_string($options['pageToken'] ?? null)) {
            $params['next_page_token'] = $options['pageToken'];
        }
        $qs = http_build_query($params);
        $data = $this->request('/users/'.rawurlencode($userId).'/meetings'.($qs !== '' ? '?'.$qs : ''));
        $rawMeetings = is_array($data['meetings'] ?? null) ? $data['meetings'] : [];
        $meetings = [];
        foreach ($rawMeetings as $row) {
            if (is_array($row)) {
                $meetings[] = self::mapMeeting($row);
            }
        }
        $page = ['meetings' => $meetings];
        if (is_string($data['next_page_token'] ?? null) && $data['next_page_token'] !== '') {
            $page['nextPageToken'] = $data['next_page_token'];
        }

        return $page;
    }

    private function resolveAccessToken(): string
    {
        if ($this->accessTokenResolver !== null) {
            return ($this->accessTokenResolver)();
        }
        $now = ($this->now)();
        if ($this->cachedToken !== null && $now < $this->cachedTokenExpiresAtMs) {
            return $this->cachedToken;
        }
        $url = $this->oauthUrl.'?grant_type=account_credentials&account_id='.rawurlencode((string) $this->accountId);
        $basic = base64_encode(((string) $this->clientId).':'.((string) $this->clientSecret));
        $response = $this->http->request('POST', $url, [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'Basic '.$basic,
                'Content-Type' => 'application/x-www-form-urlencoded',
            ],
        ]);
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        $body = null;
        if ($text !== '') {
            try {
                $decoded = json_decode($text, true, 512, JSON_THROW_ON_ERROR);
                $body = is_array($decoded) ? $decoded : null;
            } catch (Throwable) {
                $body = null;
            }
        }
        if ($status < 200 || $status >= 300) {
            $reason = $response->getReasonPhrase() ?: 'unknown error';
            throw new RuntimeException("Zoom OAuth token request failed ({$status}): {$reason}");
        }
        if (! is_array($body) || ! is_string($body['access_token'] ?? null)) {
            throw new RuntimeException('Zoom OAuth token response did not include an access_token.');
        }
        $this->cachedToken = $body['access_token'];
        $expiresInSec = is_int($body['expires_in'] ?? null) || is_float($body['expires_in'] ?? null) ? (int) $body['expires_in'] : 3300;
        $this->cachedTokenExpiresAtMs = $now + max(0, $expiresInSec - 60) * 1000;

        return $this->cachedToken;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function request(string $path, string $method = 'GET', ?array $body = null): array
    {
        $token = $this->resolveAccessToken();
        $options = [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'Bearer '.$token,
            ],
        ];
        if ($body !== null) {
            $options['headers']['Content-Type'] = 'application/json';
            $options['body'] = json_encode($body, JSON_THROW_ON_ERROR);
        }
        $response = $this->http->request($method, $this->baseUrl.$path, $options);
        $status = $response->getStatusCode();
        if ($status === 204) {
            return [];
        }
        $text = (string) $response->getBody();
        $parsed = null;
        if ($text !== '') {
            try {
                $parsed = json_decode($text, true, 512, JSON_THROW_ON_ERROR);
            } catch (Throwable) {
                $parsed = $text;
            }
        }
        if ($status < 200 || $status >= 300) {
            $message = null;
            if (is_array($parsed)) {
                if (is_string($parsed['message'] ?? null)) {
                    $message = $parsed['message'];
                } elseif (is_string($parsed['error'] ?? null)) {
                    $message = $parsed['error'];
                }
            }
            $message ??= ($response->getReasonPhrase() !== '' ? $response->getReasonPhrase() : 'unknown error');
            throw new RuntimeException("Zoom request failed ({$status}): {$message}");
        }

        return is_array($parsed) ? $parsed : [];
    }

    private static function fromZoomMeetingType(mixed $value): ?string
    {
        return match ($value) {
            1 => 'instant',
            2 => 'scheduled',
            3, 8 => 'recurring',
            default => null,
        };
    }

    private static function toZoomMeetingType(?string $type, bool $hasStartTime): int
    {
        return match ($type) {
            'instant' => 1,
            'recurring' => 8,
            'scheduled' => 2,
            default => $hasStartTime ? 2 : 1,
        };
    }

    private static function toZoomListType(?string $value): string
    {
        if ($value === null) {
            return 'scheduled';
        }
        if (in_array($value, ['scheduled', 'live', 'upcoming'], true)) {
            return $value;
        }
        if ($value === 'instant') {
            return 'live';
        }

        return 'scheduled';
    }

    /**
     * @param  array<string,mixed>|null  $settings
     * @return array<string,mixed>|null
     */
    private static function toZoomSettings(?array $settings): ?array
    {
        if ($settings === null) {
            return null;
        }
        $out = [];
        $map = [
            'hostVideo' => 'host_video',
            'participantVideo' => 'participant_video',
            'joinBeforeHost' => 'join_before_host',
            'muteUponEntry' => 'mute_upon_entry',
            'waitingRoom' => 'waiting_room',
            'autoRecording' => 'auto_recording',
        ];
        foreach ($map as $from => $to) {
            if (array_key_exists($from, $settings) && $settings[$from] !== null) {
                $out[$to] = $settings[$from];
            }
        }
        if (is_array($settings['extra'] ?? null)) {
            foreach ($settings['extra'] as $k => $v) {
                $out[(string) $k] = $v;
            }
        }

        return $out === [] ? null : $out;
    }

    /**
     * @param  array<string,mixed>|null  $settings
     * @return array<string,mixed>|null
     */
    private static function fromZoomSettings(?array $settings): ?array
    {
        if ($settings === null) {
            return null;
        }
        $known = [
            'host_video' => 'hostVideo',
            'participant_video' => 'participantVideo',
            'join_before_host' => 'joinBeforeHost',
            'mute_upon_entry' => 'muteUponEntry',
            'waiting_room' => 'waitingRoom',
            'auto_recording' => 'autoRecording',
        ];
        $out = [];
        $extra = [];
        foreach ($settings as $k => $v) {
            if (isset($known[$k])) {
                $out[$known[$k]] = $v;
            } else {
                $extra[$k] = $v;
            }
        }
        if ($extra !== []) {
            $out['extra'] = $extra;
        }

        return $out === [] ? null : $out;
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private static function mapMeeting(array $data): array
    {
        $meeting = [
            'id' => isset($data['id']) && is_scalar($data['id']) ? (string) $data['id'] : '',
            'topic' => is_string($data['topic'] ?? null) ? $data['topic'] : '',
            'joinUrl' => is_string($data['join_url'] ?? null) ? $data['join_url'] : '',
        ];
        if (is_string($data['start_url'] ?? null)) {
            $meeting['startUrl'] = $data['start_url'];
        }
        if (isset($data['id']) && is_scalar($data['id'])) {
            $meeting['meetingCode'] = (string) $data['id'];
        }
        if (is_string($data['password'] ?? null)) {
            $meeting['password'] = $data['password'];
        }
        if (is_string($data['start_time'] ?? null)) {
            $dt = new \DateTimeImmutable($data['start_time']);
            $meeting['startTime'] = $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }
        if (is_int($data['duration'] ?? null) || is_float($data['duration'] ?? null)) {
            $meeting['durationMinutes'] = $data['duration'];
        }
        if (is_string($data['agenda'] ?? null)) {
            $meeting['agenda'] = $data['agenda'];
        }
        if (is_string($data['timezone'] ?? null)) {
            $meeting['timezone'] = $data['timezone'];
        }
        $type = self::fromZoomMeetingType($data['type'] ?? null);
        if ($type !== null) {
            $meeting['type'] = $type;
        }
        $settings = self::fromZoomSettings(is_array($data['settings'] ?? null) ? $data['settings'] : null);
        if ($settings !== null) {
            $meeting['settings'] = $settings;
        }

        return $meeting;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    private static function buildMeetingBody(array $options, bool $isCreate): array
    {
        $body = [];
        if (array_key_exists('topic', $options) && $options['topic'] !== null) {
            $body['topic'] = $options['topic'];
        }
        if (array_key_exists('agenda', $options) && $options['agenda'] !== null) {
            $body['agenda'] = $options['agenda'];
        }
        if (array_key_exists('password', $options) && $options['password'] !== null) {
            $body['password'] = $options['password'];
        }
        if (array_key_exists('durationMinutes', $options) && $options['durationMinutes'] !== null) {
            $body['duration'] = $options['durationMinutes'];
        }
        if (array_key_exists('startTime', $options) && $options['startTime'] !== null) {
            $st = $options['startTime'];
            if ($st instanceof DateTimeInterface) {
                $body['start_time'] = (new \DateTimeImmutable('@'.$st->getTimestamp()))->format('Y-m-d\TH:i:s.000\Z');
            } elseif (is_string($st)) {
                $dt = new \DateTimeImmutable($st);
                $body['start_time'] = $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
            }
        }
        if (array_key_exists('timezone', $options) && $options['timezone'] !== null) {
            $body['timezone'] = $options['timezone'];
        }
        if ($isCreate) {
            $body['type'] = self::toZoomMeetingType(
                is_string($options['type'] ?? null) ? $options['type'] : null,
                array_key_exists('startTime', $options) && $options['startTime'] !== null,
            );
        }
        $settings = self::toZoomSettings(is_array($options['settings'] ?? null) ? $options['settings'] : null);
        if ($settings !== null) {
            $body['settings'] = $settings;
        }

        return $body;
    }
}
