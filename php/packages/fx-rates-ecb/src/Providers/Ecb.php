<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Illuminate\Http\Client\Factory;
use Molecule\Bonds;
use RuntimeException;

/** @phpstan-import-type Snapshot from RateProvider */
final class Ecb extends RateProvider
{
    public function __construct(private readonly Factory $http, ?Bonds $bonds = null, private readonly string $baseUrl = 'https://www.ecb.europa.eu/stats/eurofxref', private readonly string $dailyPath = 'eurofxref-daily.xml', private readonly string $historicalPath = 'eurofxref-hist-90d.xml', private readonly int $timeout = 10000, int $cacheTtlMs = 3600000)
    {
        parent::__construct('ECB', 'EUR', $cacheTtlMs, $bonds);
    }

    /** @return list<Snapshot> */
    public static function parseEcbXml(string $xml): array
    {
        $doc = new \DOMDocument;
        $valid = $xml !== '' && ! str_contains($xml, '<!DOCTYPE') && $doc->loadXML($xml, LIBXML_NONET | (defined('LIBXML_NO_XXE') ? LIBXML_NO_XXE : 0) | LIBXML_NOERROR | LIBXML_NOWARNING);
        $nodes = $valid ? (new \DOMXPath($doc))->query('/*[local-name()="Envelope"]/*[local-name()="Cube"]/*[local-name()="Cube"]') : false;
        if (! $nodes || ! $nodes->length) {
            throw new RuntimeException('ECB XML did not contain any dated <Cube> nodes');
        }
        $rows = [];
        foreach ($nodes as $node) {
            if (! $node instanceof \DOMElement) {
                continue;
            }
            $date = $node->getAttribute('time');
            if (! preg_match('/^\d{4}-\d{2}-\d{2}$/D', $date) || strtotime($date) === false) {
                throw new RuntimeException("ECB feed contained an invalid date: $date");
            }
            $rates = ['EUR' => 1];
            foreach ($node->childNodes as $leaf) {
                if (! $leaf instanceof \DOMElement || $leaf->localName !== 'Cube') {
                    continue;
                }
                $code = $leaf->getAttribute('currency');
                $rate = $leaf->getAttribute('rate');
                if ($code !== '' && is_numeric($rate)) {
                    $rates[$code] = (float) $rate;
                }
            }
            $rows[] = ['asOf' => $date.'T00:00:00.000Z', 'rates' => $rates];
        }
        usort($rows, static fn ($a, $b) => strcmp($b['asOf'], $a['asOf']));

        return $rows;
    }

    /** @return list<Snapshot> */
    private function fetch(string $path): array
    {
        $response = $this->http->withoutRedirecting()->timeout($this->timeout / 1000)->accept('application/xml, text/xml')->get($this->baseUrl.'/'.$path);
        if (! $response->successful()) {
            throw new RuntimeException('ECB feed request failed with status '.$response->status());
        }

        return self::parseEcbXml($response->body());
    }

    protected function load(?string $date): array
    {
        $latest = $this->cached('latest');
        if (! $latest) {
            $latest = $this->fetch($this->dailyPath)[0] ?? throw new RuntimeException('ECB daily feed contained no snapshots');
            $this->remember('latest', $latest);
            $this->remember(substr($latest['asOf'], 0, 10), $latest);
        }
        if ($date === null || str_starts_with($latest['asOf'], $date)) {
            return $latest;
        }
        if ($cached = $this->cached($date)) {
            return $cached;
        }
        $feed = $this->fetch($this->historicalPath);
        $target = null;
        foreach ($feed as $row) {
            if (strcmp(substr($row['asOf'], 0, 10), $date) <= 0) {
                $target = $row;
                break;
            }
        }
        if (! $target) {
            throw new RuntimeException("ECB historical feed has no snapshot at or before $date (90-day window only)");
        }
        foreach ($feed as $row) {
            $this->remember(substr($row['asOf'], 0, 10), $row);
        }

        return $target;
    }

    public function listSupportedCurrencies(): array
    {
        $codes = array_keys($this->load(null)['rates']);
        sort($codes, SORT_STRING);

        return $codes;
    }
}
