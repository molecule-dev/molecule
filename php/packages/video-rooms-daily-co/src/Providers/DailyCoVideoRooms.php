<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeInterface;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class DailyCoVideoRooms
{
    private const DEFAULT_BASE_URL = 'https://api.daily.co/v1';

    private string $apiKey;

    private string $baseUrl;

    /** @param array{apiKey?:string|null,baseUrl?:string|null} $config */
    public function __construct(
        array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $apiKey = $config['apiKey'] ?? ($_ENV['DAILY_CO_API_KEY'] ?? getenv('DAILY_CO_API_KEY'));
        if (! is_string($apiKey) || $apiKey === '') {
            throw new RuntimeException('Daily.co apiKey is required. Set config.apiKey or the DAILY_CO_API_KEY environment variable.');
        }
        $this->apiKey = $apiKey;
        $base = $config['baseUrl'] ?? null;
        $this->baseUrl = rtrim(is_string($base) && $base !== '' ? $base : self::DEFAULT_BASE_URL, '/');
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public function createRoom(array $options): array
    {
        $properties = [];
        $exp = self::toUnixSeconds($options['expiresAt'] ?? null);
        if ($exp !== null) {
            $properties['exp'] = $exp;
        }
        if (array_key_exists('maxParticipants', $options) && $options['maxParticipants'] !== null) {
            $properties['max_participants'] = $options['maxParticipants'];
        }
        if (array_key_exists('recording', $options) && $options['recording'] !== null) {
            $properties['enable_recording'] = $options['recording'] ? 'cloud' : null;
        }

        $body = [];
        if (array_key_exists('name', $options) && $options['name'] !== null) {
            $body['name'] = $options['name'];
        }
        if (array_key_exists('privacy', $options) && $options['privacy'] !== null) {
            $body['privacy'] = $options['privacy'];
        }
        if ($properties !== []) {
            $body['properties'] = $properties;
        }

        $data = $this->request('/rooms', 'POST', $body);
        $room = self::mapRoom($data);
        if (($options['recording'] ?? null) === false && ! array_key_exists('recording', $room)) {
            $room['recording'] = false;
        }

        return $room;
    }

    public function deleteRoom(string $name): void
    {
        try {
            $this->request('/rooms/'.rawurlencode($name), 'DELETE');
        } catch (RuntimeException $e) {
            if (preg_match('/\(404\)/', $e->getMessage()) === 1) {
                return;
            }
            throw $e;
        }
    }

    /** @return array<string,mixed>|null */
    public function getRoom(string $name): ?array
    {
        try {
            $data = $this->request('/rooms/'.rawurlencode($name));

            return self::mapRoom($data);
        } catch (RuntimeException $e) {
            if (preg_match('/\(404\)/', $e->getMessage()) === 1) {
                return null;
            }
            throw $e;
        }
    }

    /** @param array<string,mixed> $options */
    public function createMeetingToken(string $roomName, array $options = []): string
    {
        $properties = ['room_name' => $roomName];
        if (array_key_exists('isOwner', $options) && $options['isOwner'] !== null) {
            $properties['is_owner'] = (bool) $options['isOwner'];
        }
        if (array_key_exists('userName', $options) && $options['userName'] !== null) {
            $properties['user_name'] = $options['userName'];
        }
        $exp = self::toUnixSeconds($options['expiresAt'] ?? null);
        if ($exp !== null) {
            $properties['exp'] = $exp;
        }
        $data = $this->request('/meeting-tokens', 'POST', ['properties' => $properties]);

        return is_string($data['token'] ?? null) ? $data['token'] : '';
    }

    /** @return list<array<string,mixed>> */
    public function listRecordings(string $roomName): array
    {
        $data = $this->request('/recordings?room_name='.rawurlencode($roomName));
        $rows = is_array($data['data'] ?? null) ? $data['data'] : [];
        $out = [];
        foreach ($rows as $row) {
            if (is_array($row)) {
                $out[] = self::mapRecording($row);
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>|null  $body
     * @return array<string,mixed>
     */
    private function request(string $path, string $method = 'GET', ?array $body = null): array
    {
        $options = [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'Bearer '.$this->apiKey,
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
                if (is_string($parsed['error'] ?? null)) {
                    $message = $parsed['error'];
                } elseif (is_string($parsed['info'] ?? null)) {
                    $message = $parsed['info'];
                }
            }
            $message ??= ($response->getReasonPhrase() !== '' ? $response->getReasonPhrase() : 'unknown error');
            throw new RuntimeException("Daily.co request failed ({$status}): {$message}");
        }

        return is_array($parsed) ? $parsed : [];
    }

    private static function toUnixSeconds(mixed $value): ?int
    {
        if ($value === null) {
            return null;
        }
        if ($value instanceof DateTimeInterface) {
            return $value->getTimestamp();
        }
        if (is_string($value)) {
            return (new \DateTimeImmutable($value))->getTimestamp();
        }
        if (is_int($value) || is_float($value)) {
            return (int) floor((float) $value);
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private static function mapRoom(array $data): array
    {
        $room = [
            'name' => is_string($data['name'] ?? null) ? $data['name'] : '',
            'url' => is_string($data['url'] ?? null) ? $data['url'] : '',
        ];
        if (is_string($data['privacy'] ?? null) && $data['privacy'] !== '') {
            $room['privacy'] = $data['privacy'];
        }
        $cfg = is_array($data['config'] ?? null) ? $data['config'] : [];
        if (is_int($cfg['exp'] ?? null) || is_float($cfg['exp'] ?? null)) {
            $room['expiresAt'] = gmdate('Y-m-d\TH:i:s.000\Z', (int) $cfg['exp']);
        }
        if (is_int($cfg['max_participants'] ?? null)) {
            $room['maxParticipants'] = $cfg['max_participants'];
        }
        if (array_key_exists('enable_recording', $cfg)) {
            $room['recording'] = $cfg['enable_recording'] !== null && $cfg['enable_recording'] !== 'off';
        }

        return $room;
    }

    private static function mapRecordingStatus(string $status): string
    {
        return match ($status) {
            'finished', 'ready' => 'ready',
            'in-progress', 'processing' => 'processing',
            'failed', 'canceled' => 'failed',
            'deleted' => 'deleted',
            default => 'processing',
        };
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private static function mapRecording(array $data): array
    {
        $recording = [
            'id' => is_string($data['id'] ?? null) ? $data['id'] : '',
            'roomName' => is_string($data['room_name'] ?? null) ? $data['room_name'] : '',
        ];
        if (is_int($data['start_ts'] ?? null) || is_float($data['start_ts'] ?? null)) {
            $recording['startedAt'] = gmdate('Y-m-d\TH:i:s.000\Z', (int) $data['start_ts']);
        }
        if (is_int($data['duration'] ?? null) || is_float($data['duration'] ?? null)) {
            $recording['duration'] = $data['duration'];
        }
        if (is_string($data['status'] ?? null)) {
            $recording['status'] = self::mapRecordingStatus($data['status']);
        }
        if (is_string($data['download_link'] ?? null)) {
            $recording['downloadUrl'] = $data['download_link'];
        }

        return $recording;
    }
}
