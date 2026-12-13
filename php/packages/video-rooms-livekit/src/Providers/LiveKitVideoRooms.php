<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DateTimeInterface;
use Firebase\JWT\JWT;
use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class LiveKitVideoRooms
{
    private const DEFAULT_TOKEN_TTL_SECONDS = 21600;

    private string $apiKey;

    private string $apiSecret;

    private string $httpUrl;

    private string $wsUrl;

    private int $defaultTokenTtl;

    private mixed $recordingEgress;

    /** @var Closure():int */
    private Closure $now;

    /**
     * @param  array{
     *     host?:string|null,
     *     apiKey?:string|null,
     *     apiSecret?:string|null,
     *     defaultTokenTtl?:int,
     *     recordingEgress?:mixed,
     *     now?:(Closure():int)|null
     * }  $config
     */
    public function __construct(
        array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $rawHost = $config['host'] ?? ($_ENV['LIVEKIT_URL'] ?? getenv('LIVEKIT_URL'));
        $apiKey = $config['apiKey'] ?? ($_ENV['LIVEKIT_API_KEY'] ?? getenv('LIVEKIT_API_KEY'));
        $apiSecret = $config['apiSecret'] ?? ($_ENV['LIVEKIT_API_SECRET'] ?? getenv('LIVEKIT_API_SECRET'));

        if (! is_string($rawHost) || $rawHost === '') {
            throw new RuntimeException('LiveKit host is required. Set config.host or the LIVEKIT_URL environment variable.');
        }
        if (! is_string($apiKey) || $apiKey === '') {
            throw new RuntimeException('LiveKit apiKey is required. Set config.apiKey or the LIVEKIT_API_KEY environment variable.');
        }
        if (! is_string($apiSecret) || $apiSecret === '') {
            throw new RuntimeException('LiveKit apiSecret is required. Set config.apiSecret or the LIVEKIT_API_SECRET environment variable.');
        }

        $this->apiKey = $apiKey;
        $this->apiSecret = $apiSecret;
        [$this->httpUrl, $this->wsUrl] = self::normaliseHost($rawHost);
        $this->defaultTokenTtl = $config['defaultTokenTtl'] ?? self::DEFAULT_TOKEN_TTL_SECONDS;
        $this->recordingEgress = $config['recordingEgress'] ?? null;
        $this->now = $config['now'] ?? static fn (): int => time();
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public function createRoom(array $options): array
    {
        if (($options['privacy'] ?? null) === 'public') {
            throw new RuntimeException(
                'LiveKit does not support public (URL-joinable) rooms: every join '
                .'requires a meeting token from createMeetingToken(). Use '
                ."privacy: 'private' (the default enforced by this bond) or omit it."
            );
        }

        $name = is_string($options['name'] ?? null) && $options['name'] !== ''
            ? $options['name']
            : 'room-'.(int) floor(microtime(true) * 1000).'-'.random_int(0, 999999);

        $payload = ['name' => $name];
        if (is_int($options['maxParticipants'] ?? null)) {
            $payload['max_participants'] = $options['maxParticipants'];
        }
        $ttl = $this->toTtlSeconds($options['expiresAt'] ?? null);
        if ($ttl !== null) {
            $payload['empty_timeout'] = $ttl;
        }

        $recordingEnabled = false;
        if (($options['recording'] ?? null) === true) {
            $egressSpec = $this->resolveRecordingEgress($name);
            if ($egressSpec === null) {
                throw new RuntimeException(
                    'LiveKit recording was requested (recording: true) but no egress '
                    .'output is configured. Set config.recordingEgress to a LiveKit '
                    .'RoomEgress with a storage destination (S3 / GCP / Azure / AliOSS '
                    .'file output, or a stream/segment output). LiveKit cannot record '
                    .'without a storage output.'
                );
            }
            $payload['egress'] = $egressSpec;
            $recordingEnabled = true;
        }

        try {
            $raw = $this->twirp('/twirp/livekit.RoomService/CreateRoom', $payload, ['roomCreate' => true]);
        } catch (Throwable $error) {
            throw $this->redactError('createRoom', $error);
        }

        $room = $this->mapRoom($raw);
        $room['privacy'] = 'private';
        if (array_key_exists('expiresAt', $options) && $options['expiresAt'] !== null) {
            $room['expiresAt'] = self::toIsoDate($options['expiresAt']);
        }
        if ($recordingEnabled) {
            $room['recording'] = true;
        }

        try {
            $room['token'] = $this->issueToken($name, [
                'isOwner' => true,
                'expiresAt' => $options['expiresAt'] ?? null,
            ]);
        } catch (Throwable $error) {
            throw $this->redactError('createMeetingToken', $error);
        }

        return $room;
    }

    public function deleteRoom(string $name): void
    {
        try {
            $this->twirp('/twirp/livekit.RoomService/DeleteRoom', ['room' => $name], ['roomCreate' => true]);
        } catch (Throwable $error) {
            if (self::isNotFoundError($error)) {
                return;
            }
            throw $this->redactError('deleteRoom', $error);
        }
    }

    /** @return array<string,mixed>|null */
    public function getRoom(string $name): ?array
    {
        try {
            $res = $this->twirp('/twirp/livekit.RoomService/ListRooms', ['names' => [$name]], ['roomList' => true]);
        } catch (Throwable $error) {
            throw $this->redactError('getRoom', $error);
        }
        $rooms = is_array($res['rooms'] ?? null) ? $res['rooms'] : [];
        foreach ($rooms as $row) {
            if (is_array($row) && ($row['name'] ?? null) === $name) {
                return $this->mapRoom($row);
            }
        }

        return null;
    }

    /** @param array<string,mixed> $options */
    public function createMeetingToken(string $roomName, array $options = []): string
    {
        try {
            return $this->issueToken($roomName, $options);
        } catch (Throwable $error) {
            throw $this->redactError('createMeetingToken', $error);
        }
    }

    /** @return list<array<string,mixed>> */
    public function listRecordings(string $roomName): array
    {
        try {
            $res = $this->twirp('/twirp/livekit.Egress/ListEgress', ['room_name' => $roomName], ['roomRecord' => true]);
        } catch (Throwable $error) {
            throw $this->redactError('listRecordings', $error);
        }
        $items = is_array($res['items'] ?? null) ? $res['items'] : [];
        $out = [];
        foreach ($items as $row) {
            if (is_array($row)) {
                $out[] = self::mapRecording($row);
            }
        }

        return $out;
    }

    /** @return array{0:string,1:string} */
    public static function normaliseHost(string $host): array
    {
        $trimmed = rtrim($host, '/');
        if (str_starts_with($trimmed, 'wss://')) {
            return ['https://'.substr($trimmed, 6), $trimmed];
        }
        if (str_starts_with($trimmed, 'ws://')) {
            return ['http://'.substr($trimmed, 5), $trimmed];
        }
        if (str_starts_with($trimmed, 'https://')) {
            return [$trimmed, 'wss://'.substr($trimmed, 8)];
        }
        if (str_starts_with($trimmed, 'http://')) {
            return [$trimmed, 'ws://'.substr($trimmed, 7)];
        }

        return ['https://'.$trimmed, 'wss://'.$trimmed];
    }

    private function resolveRecordingEgress(string $roomName): mixed
    {
        if ($this->recordingEgress === null) {
            return null;
        }
        if (is_callable($this->recordingEgress)) {
            return ($this->recordingEgress)($roomName);
        }

        return $this->recordingEgress;
    }

    private function redactError(string $operation, Throwable $error): RuntimeException
    {
        $scrubbed = str_replace($this->apiSecret, '[redacted]', $error->getMessage());

        return new RuntimeException("LiveKit {$operation} failed: {$scrubbed}");
    }

    private static function isNotFoundError(Throwable $error): bool
    {
        $msg = strtolower($error->getMessage());

        return str_contains($msg, 'not_found')
            || str_contains($msg, 'not found')
            || str_contains($msg, 'does not exist')
            || preg_match('/\b404\b/', $error->getMessage()) === 1;
    }

    /** @param array<string,mixed> $options */
    private function issueToken(string $roomName, array $options = []): string
    {
        $ttl = $this->toTtlSeconds($options['expiresAt'] ?? null) ?? $this->defaultTokenTtl;
        $now = ($this->now)();
        $userName = is_string($options['userName'] ?? null) && $options['userName'] !== '' ? $options['userName'] : null;
        $identity = $userName ?? self::uuid4();
        $isOwner = ($options['isOwner'] ?? false) === true;

        $claims = [
            'iss' => $this->apiKey,
            'sub' => $identity,
            'jti' => $identity,
            'iat' => $now,
            'nbf' => $now,
            'exp' => $now + $ttl,
            'video' => [
                'room' => $roomName,
                'roomJoin' => true,
                'roomAdmin' => $isOwner,
                'canPublish' => true,
                'canSubscribe' => true,
                'canPublishData' => true,
                'canUpdateOwnMetadata' => $isOwner,
            ],
        ];
        if ($userName !== null) {
            $claims['name'] = $userName;
        }

        return JWT::encode($claims, $this->apiSecret, 'HS256');
    }

    /**
     * @param  array<string,mixed>  $payload
     * @param  array<string,bool>  $videoGrant
     * @return array<string,mixed>
     */
    private function twirp(string $path, array $payload, array $videoGrant): array
    {
        $now = ($this->now)();
        $jwt = JWT::encode([
            'iss' => $this->apiKey,
            'iat' => $now,
            'nbf' => $now,
            'exp' => $now + 600,
            'video' => $videoGrant,
        ], $this->apiSecret, 'HS256');

        $response = $this->http->request('POST', $this->httpUrl.$path, [
            'http_errors' => false,
            'headers' => [
                'Authorization' => 'Bearer '.$jwt,
                'Content-Type' => 'application/json',
                'Accept' => 'application/json',
            ],
            'body' => json_encode($payload === [] ? new \stdClass : $payload, JSON_THROW_ON_ERROR),
        ]);
        $status = $response->getStatusCode();
        $raw = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("HTTP {$status}: {$raw}");
        }
        if ($raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private function toTtlSeconds(mixed $expiresAt): ?int
    {
        if ($expiresAt === null) {
            return null;
        }
        $ts = null;
        if ($expiresAt instanceof DateTimeInterface) {
            $ts = $expiresAt->getTimestamp();
        } elseif (is_string($expiresAt)) {
            $ts = (new \DateTimeImmutable($expiresAt))->getTimestamp();
        }
        if ($ts === null) {
            return null;
        }
        $delta = $ts - ($this->now)();

        return $delta <= 0 ? 1 : $delta;
    }

    private static function toIsoDate(mixed $value): string
    {
        if ($value instanceof DateTimeInterface) {
            return (new \DateTimeImmutable('@'.$value->getTimestamp()))->format('Y-m-d\TH:i:s.000\Z');
        }
        if (is_string($value)) {
            $dt = new \DateTimeImmutable($value);

            return $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        }

        return '';
    }

    /**
     * @param  array<string,mixed>  $data
     * @return array<string,mixed>
     */
    private function mapRoom(array $data): array
    {
        $room = [
            'name' => is_string($data['name'] ?? null) ? $data['name'] : '',
            'url' => $this->wsUrl,
        ];
        $maxP = $data['maxParticipants'] ?? ($data['max_participants'] ?? null);
        if (is_int($maxP) && $maxP > 0) {
            $room['maxParticipants'] = $maxP;
        }
        $activeRec = $data['activeRecording'] ?? ($data['active_recording'] ?? null);
        if (is_bool($activeRec)) {
            $room['recording'] = $activeRec;
        }

        return $room;
    }

    private static function mapRecordingStatus(mixed $status): string
    {
        if (is_string($status)) {
            return match ($status) {
                'EGRESS_COMPLETE' => 'ready',
                'EGRESS_FAILED', 'EGRESS_ABORTED', 'EGRESS_LIMIT_REACHED' => 'failed',
                default => 'processing',
            };
        }

        return match (is_int($status) ? $status : -1) {
            3 => 'ready',
            4, 5, 6 => 'failed',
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
            'id' => is_string($data['egressId'] ?? null) ? $data['egressId'] : (is_string($data['egress_id'] ?? null) ? $data['egress_id'] : ''),
            'roomName' => is_string($data['roomName'] ?? null) ? $data['roomName'] : (is_string($data['room_name'] ?? null) ? $data['room_name'] : ''),
            'status' => self::mapRecordingStatus($data['status'] ?? null),
        ];

        $started = $data['startedAt'] ?? ($data['started_at'] ?? null);
        if (is_numeric($started)) {
            $num = (float) $started;
            if ($num !== 0.0) {
                $ms = abs($num) > 1e14 ? $num / 1e6 : $num * 1000.0;
                $sec = (int) floor($ms / 1000.0);
                $remMs = (int) round($ms - $sec * 1000);
                $recording['startedAt'] = gmdate('Y-m-d\TH:i:s', $sec).'.'.str_pad((string) max(0, min(999, $remMs)), 3, '0', STR_PAD_LEFT).'Z';
            }
        }

        $files = $data['fileResults'] ?? ($data['file_results'] ?? null);
        $file = is_array($files) && is_array($files[0] ?? null) ? $files[0] : null;
        if ($file !== null) {
            if (is_string($file['location'] ?? null) && $file['location'] !== '') {
                $recording['downloadUrl'] = $file['location'];
            }
            if (is_numeric($file['duration'] ?? null) && (float) $file['duration'] !== 0.0) {
                $recording['duration'] = ((float) $file['duration']) / 1e9;
            }
        }

        return $recording;
    }

    private static function uuid4(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0F) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3F) | 0x80);

        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
