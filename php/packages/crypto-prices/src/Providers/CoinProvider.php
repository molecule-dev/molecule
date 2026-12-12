<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use Illuminate\Http\Client\Factory;

abstract readonly class CoinProvider
{
    public function __construct(private Factory $http, protected string $name, private string $baseUrl, private string $header, #[\SensitiveParameter] private ?string $apiKey, private int $timeout) {}

    /** @param array<string,int|string|float> $params
     * @return array<mixed> */
    protected function fetch(string $path, array $params = []): array
    {
        $request = $this->http->withoutRedirecting()->acceptJson()->timeout($this->timeout / 1000);
        if ($this->apiKey) {
            $request->withHeaders([$this->header => $this->apiKey]);
        }
        $url = $this->baseUrl.'/'.$path;
        if ($params) {
            $url .= '?'.str_replace(['~', '%2A'], ['%7E', '*'], http_build_query($params));
        }
        $response = $request->get($url);
        if (! $response->successful()) {
            $retry = null;
            if ($response->status() === 429 && ($raw = trim($response->header('Retry-After'))) !== '') {
                if (is_numeric($raw) && (float) $raw >= 0) {
                    $retry = (int) $raw;
                } elseif (($time = strtotime($raw)) !== false) {
                    $retry = max(0, $time - time());
                }
            }
            throw new CoinHttpError($this->name, $response->status(), $retry);
        }

        return json_decode($response->body(), true, flags: JSON_THROW_ON_ERROR);
    }

    protected static function number(mixed $n): int|float|null
    {
        return is_int($n) || is_float($n) ? $n : null;
    }

    protected static function iso(int|float|string|null $date = null): ?string
    {
        try {
            $dt = is_string($date) ? new DateTimeImmutable($date) : DateTimeImmutable::createFromTimestamp($date ?? microtime(true));

            return $dt->setTimezone(new DateTimeZone('UTC'))->format('Y-m-d\TH:i:s.v\Z');
        } catch (\DateMalformedStringException) {
            return null;
        }
    }

    protected function price(mixed $value, string $id, string $currency, bool $stats = false): float|int
    {
        $field = $stats ? ' in market_data' : '';

        return self::number($value) ?? throw new \RuntimeException("$this->name returned no '$currency' price$field for coin '$id'");
    }
}
