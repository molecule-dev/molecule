<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;
use Molecule\Bonds;

/**
 * @phpstan-import-type UptimeProbeResult from UptimeProvider
 *
 * @phpstan-type NormalizedUptimeProbeSpec array{url:string,method:'GET'|'HEAD',timeoutMs:int,degradedLatencyMs:int,expectStatus?:int,expectText?:string}
 * @phpstan-type ProbeObservation array{failure?:string,httpStatus?:int,expectTextMatched?:bool,latencyMs?:int}
 */
final readonly class Uptime
{
    public const string BOND_TYPE = 'uptime';

    public const array LIMITS = [
        'maxUrlChars' => 2048,
        'minTimeoutMs' => 1000,
        'maxTimeoutMs' => 30_000,
        'defaultTimeoutMs' => 10_000,
        'maxExpectTextChars' => 256,
        'defaultDegradedLatencyMs' => 2000,
        'maxDegradedLatencyMs' => 30_000,
        'maxRedirects' => 3,
        'maxBodyBytes' => 1_000_000,
    ];

    private I18n $i18n;

    public function __construct(private Bonds $bonds, ?I18n $i18n = null)
    {
        $bonds->expectBond(self::BOND_TYPE);
        $this->i18n = $i18n ?? new I18n($bonds);
    }

    public function setProvider(object $provider): void
    {
        $this->bonds->bond(self::BOND_TYPE, $provider);
    }

    public function getProvider(): object
    {
        $provider = $this->bonds->get(self::BOND_TYPE);
        if (! is_object($provider)) {
            throw new LogicException($this->i18n->t('uptime.error.noProvider', null, [
                'defaultValue' => 'Uptime provider not configured. Call setProvider() first.',
            ]));
        }

        return $provider;
    }

    public function hasProvider(): bool
    {
        return $this->bonds->isBonded(self::BOND_TYPE);
    }

    /**
     * @param  array<string,mixed>  $spec
     * @return UptimeProbeResult
     */
    public function probe(array $spec): array
    {
        $provider = $this->getProvider();
        if (! is_callable([$provider, 'probe'])) {
            throw new LogicException('The selected uptime provider does not implement probe.');
        }

        /** @var UptimeProbeResult */
        return $provider->probe($spec);
    }

    /**
     * @return array{ok:true,spec:NormalizedUptimeProbeSpec}|array{ok:false,message:string}
     */
    public static function validateProbeSpec(mixed $raw): array
    {
        if (! is_array($raw) || ($raw !== [] && array_is_list($raw))) {
            return ['ok' => false, 'message' => '"spec" must be an object with a "url".'];
        }

        $url = $raw['url'] ?? null;
        if (! is_string($url) || self::utf16Length($url) === 0 || self::utf16Length($url) > self::LIMITS['maxUrlChars']) {
            return ['ok' => false, 'message' => '"url" must be 1-'.self::LIMITS['maxUrlChars'].' characters.'];
        }

        if (! self::isValidHttpUrl($url)) {
            return ['ok' => false, 'message' => '"url" must be an absolute http(s) URL.'];
        }

        $method = 'GET';
        if (array_key_exists('method', $raw) && $raw['method'] !== null) {
            if ($raw['method'] !== 'GET' && $raw['method'] !== 'HEAD') {
                return ['ok' => false, 'message' => '"method" must be "GET" or "HEAD".'];
            }
            $method = $raw['method'];
        }

        $timeoutMs = self::LIMITS['defaultTimeoutMs'];
        if (array_key_exists('timeoutMs', $raw) && $raw['timeoutMs'] !== null) {
            $v = $raw['timeoutMs'];
            if (! self::isWholeNumber($v) || $v < self::LIMITS['minTimeoutMs'] || $v > self::LIMITS['maxTimeoutMs']) {
                return [
                    'ok' => false,
                    'message' => '"timeoutMs" must be an integer from '.self::LIMITS['minTimeoutMs'].' to '.self::LIMITS['maxTimeoutMs'].'.',
                ];
            }
            $timeoutMs = (int) $v;
        }

        $expectStatus = null;
        if (array_key_exists('expectStatus', $raw) && $raw['expectStatus'] !== null) {
            $v = $raw['expectStatus'];
            if (! self::isWholeNumber($v) || $v < 100 || $v > 599) {
                return ['ok' => false, 'message' => '"expectStatus" must be an integer from 100 to 599.'];
            }
            $expectStatus = (int) $v;
        }

        $expectText = null;
        if (array_key_exists('expectText', $raw) && $raw['expectText'] !== null) {
            $v = $raw['expectText'];
            if (! is_string($v) || self::utf16Length($v) === 0 || self::utf16Length($v) > self::LIMITS['maxExpectTextChars']) {
                return ['ok' => false, 'message' => '"expectText" must be 1-'.self::LIMITS['maxExpectTextChars'].' characters.'];
            }
            if ($method === 'HEAD') {
                return ['ok' => false, 'message' => '"expectText" needs the body '."\u{2014}".' HEAD carries none; use GET.'];
            }
            $expectText = $v;
        }

        $degradedLatencyMs = self::LIMITS['defaultDegradedLatencyMs'];
        if (array_key_exists('degradedLatencyMs', $raw) && $raw['degradedLatencyMs'] !== null) {
            $v = $raw['degradedLatencyMs'];
            if (! self::isWholeNumber($v) || $v < 0 || $v > self::LIMITS['maxDegradedLatencyMs']) {
                return [
                    'ok' => false,
                    'message' => '"degradedLatencyMs" must be an integer from 0 to '.self::LIMITS['maxDegradedLatencyMs'].'.',
                ];
            }
            $degradedLatencyMs = (int) $v;
        }

        $spec = [
            'url' => $url,
            'method' => $method,
            'timeoutMs' => $timeoutMs,
        ];
        if ($expectStatus !== null) {
            $spec['expectStatus'] = $expectStatus;
        }
        if ($expectText !== null) {
            $spec['expectText'] = $expectText;
        }
        $spec['degradedLatencyMs'] = $degradedLatencyMs;

        return ['ok' => true, 'spec' => $spec];
    }

    /**
     * @param  ProbeObservation  $observation
     * @param  NormalizedUptimeProbeSpec  $spec
     * @return array{status:'operational'|'degraded'|'down',message?:string}
     */
    public static function deriveProbeStatus(array $observation, array $spec): array
    {
        if (array_key_exists('failure', $observation)) {
            return ['status' => 'down', 'message' => $observation['failure']];
        }
        if (! array_key_exists('httpStatus', $observation)) {
            return ['status' => 'down', 'message' => 'No response arrived.'];
        }
        $httpStatus = $observation['httpStatus'];

        $message = null;
        if (array_key_exists('expectStatus', $spec)) {
            if ($httpStatus === $spec['expectStatus']) {
                $status = 'operational';
            } else {
                $status = 'down';
                $message = "\"expectStatus\" wanted {$spec['expectStatus']}, got {$httpStatus}.";
            }
        } elseif ($httpStatus >= 200 && $httpStatus <= 299) {
            $status = 'operational';
        } elseif ($httpStatus >= 300 && $httpStatus <= 399) {
            $status = 'degraded';
            $message = "Ended on a redirect status ({$httpStatus}).";
        } else {
            $status = 'down';
            $message = "HTTP {$httpStatus}.";
        }

        if (array_key_exists('expectText', $spec) && ($observation['expectTextMatched'] ?? null) === false) {
            $suffix = $message !== null ? " \u{2014} {$message}" : '';

            return [
                'status' => 'down',
                'message' => '"expectText" not found in the first '.self::LIMITS['maxBodyBytes']." bytes{$suffix}.",
            ];
        }

        if (
            $status === 'operational'
            && array_key_exists('latencyMs', $observation)
            && $observation['latencyMs'] > $spec['degradedLatencyMs']
        ) {
            return [
                'status' => 'degraded',
                'message' => "Responded in {$observation['latencyMs']}ms (degraded threshold {$spec['degradedLatencyMs']}ms).",
            ];
        }

        return $message === null ? ['status' => $status] : ['status' => $status, 'message' => $message];
    }

    private static function isWholeNumber(mixed $value): bool
    {
        return is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value);
    }

    private static function utf16Length(string $value): int
    {
        return intdiv(strlen(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8')), 2);
    }

    private static function isValidHttpUrl(string $url): bool
    {
        $trimmed = trim($url);
        if ($trimmed === '' || preg_match('/^https?:\/\/\S+$/i', $trimmed) !== 1) {
            return false;
        }
        $parts = parse_url($trimmed);
        if (! is_array($parts)) {
            return false;
        }
        $scheme = strtolower($parts['scheme'] ?? '');
        if ($scheme !== 'http' && $scheme !== 'https') {
            return false;
        }
        $host = $parts['host'] ?? '';
        if ($host === '') {
            return false;
        }

        return true;
    }
}
