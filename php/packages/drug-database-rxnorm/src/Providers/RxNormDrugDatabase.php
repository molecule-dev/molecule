<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;
use Throwable;

final class RxNormDrugDatabase
{
    private const DEFAULT_BASE_URL = 'https://rxnav.nlm.nih.gov/REST';

    private const SOURCE = 'rxnorm';

    /** @var array<string,true> */
    private const BRAND_TTYS = [
        'BN' => true,
        'SBD' => true,
        'SBDC' => true,
        'SBDF' => true,
        'SBDG' => true,
    ];

    /** @var array<string,true> */
    private const GENERIC_TTYS = [
        'IN' => true,
        'PIN' => true,
        'MIN' => true,
        'SCD' => true,
        'SCDC' => true,
        'SCDF' => true,
        'SCDG' => true,
    ];

    private string $baseUrl;

    /** @param array{baseUrl?:string|null,timeout?:int} $config */
    public function __construct(
        array $config = [],
        private readonly ClientInterface $http = new Client,
    ) {
        $base = $config['baseUrl'] ?? ($_ENV['RXNORM_BASE_URL'] ?? getenv('RXNORM_BASE_URL'));
        $this->baseUrl = rtrim(is_string($base) && $base !== '' ? $base : self::DEFAULT_BASE_URL, '/');
    }

    /** @return list<array<string,mixed>> */
    public function searchDrug(string $query): array
    {
        if (trim($query) === '') {
            return [];
        }
        $url = $this->baseUrl.'/drugs.json?'.http_build_query(['name' => $query]);
        $data = $this->fetchJson($url);
        $groups = is_array($data['drugGroup']['conceptGroup'] ?? null) ? array_values($data['drugGroup']['conceptGroup']) : [];
        $records = self::flattenConceptGroups($groups);

        return array_map(self::mapMatch(...), $records);
    }

    /** @return array<string,mixed>|null */
    public function getDrug(string $id): ?array
    {
        $propsUrl = $this->baseUrl.'/rxcui/'.rawurlencode($id).'/properties.json';
        $propsResp = $this->fetchJson($propsUrl);
        $properties = is_array($propsResp['properties'] ?? null) ? $propsResp['properties'] : null;
        if ($properties === null || ! is_string($properties['rxcui'] ?? null) || $properties['rxcui'] === '') {
            return null;
        }

        $related = null;
        try {
            $relatedUrl = $this->baseUrl.'/rxcui/'.rawurlencode($id).'/related.json?'.http_build_query(['tty' => 'IN SBD SCD DF BN']);
            $related = $this->fetchJson($relatedUrl);
        } catch (Throwable) {
            $related = null;
        }

        [$genericName, $brandName] = self::pickGenericAndBrand($properties, $related);

        return [
            'id' => $properties['rxcui'],
            'name' => is_string($properties['name'] ?? null) ? $properties['name'] : '',
            'genericName' => $genericName,
            'brandName' => $brandName,
            'dosageForms' => self::pickDosageForms($related),
            'ingredients' => self::pickIngredients($related),
            'source' => self::SOURCE,
        ];
    }

    /**
     * @param  list<string>  $drugIds
     * @return list<array<string,mixed>>
     */
    public function checkInteractions(array $drugIds): array
    {
        if (count($drugIds) < 2) {
            return [];
        }
        $url = $this->baseUrl.'/interaction/list.json?'.http_build_query(['rxcuis' => implode(' ', $drugIds)]);
        try {
            $data = $this->fetchJson($url);

            return self::mapInteractionResponse($data);
        } catch (RuntimeException $e) {
            if (in_array($e->getCode(), [404, 410, 503], true)) {
                return [];
            }
            throw $e;
        }
    }

    /** @return list<string> */
    public function getNDCs(string $drugId): array
    {
        $url = $this->baseUrl.'/rxcui/'.rawurlencode($drugId).'/ndcs.json';
        $data = $this->fetchJson($url);
        $ndcs = is_array($data['ndcGroup']['ndcList']['ndc'] ?? null) ? $data['ndcGroup']['ndcList']['ndc'] : [];
        $out = [];
        foreach ($ndcs as $value) {
            if (is_string($value) && $value !== '') {
                $out[] = $value;
            }
        }

        return $out;
    }

    /** @return array<string,mixed> */
    private function fetchJson(string $url): array
    {
        $response = $this->http->request('GET', $url, [
            'http_errors' => false,
            'headers' => ['Accept' => 'application/json'],
        ]);
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new RuntimeException("RxNorm API request failed with status {$status}", $status);
        }
        $decoded = json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : [];
    }

    private static function normalizeSeverity(?string $raw): string
    {
        if ($raw === null || $raw === '') {
            return 'unknown';
        }

        return match (strtolower(trim($raw))) {
            'high', 'severe', 'contraindicated' => 'high',
            'moderate', 'medium' => 'moderate',
            'low', 'minor' => 'low',
            default => 'unknown',
        };
    }

    /**
     * @param  list<mixed>  $groups
     * @return list<array<string,mixed>>
     */
    private static function flattenConceptGroups(array $groups): array
    {
        $out = [];
        foreach ($groups as $group) {
            if (! is_array($group) || ! is_array($group['conceptProperties'] ?? null)) {
                continue;
            }
            foreach ($group['conceptProperties'] as $prop) {
                if (is_array($prop)) {
                    $out[] = $prop;
                }
            }
        }

        return $out;
    }

    /**
     * @param  list<mixed>  $groups
     * @param  array<string,true>  $ttys
     * @return list<array<string,mixed>>
     */
    private static function filterGroupsByTty(array $groups, array $ttys): array
    {
        $out = [];
        foreach ($groups as $group) {
            if (is_array($group) && is_string($group['tty'] ?? null) && isset($ttys[$group['tty']])) {
                $out[] = $group;
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $record
     * @return array<string,mixed>
     */
    private static function mapMatch(array $record): array
    {
        $id = is_string($record['rxcui'] ?? null) ? $record['rxcui'] : '';
        $name = is_string($record['name'] ?? null) ? $record['name'] : '';
        $tty = is_string($record['tty'] ?? null) ? $record['tty'] : '';

        return [
            'id' => $id,
            'name' => $name,
            'genericName' => isset(self::GENERIC_TTYS[$tty]) ? $name : null,
            'brandName' => isset(self::BRAND_TTYS[$tty]) ? $name : null,
            'source' => self::SOURCE,
        ];
    }

    /**
     * @param  array<string,mixed>  $properties
     * @param  array<string,mixed>|null  $related
     * @return array{0:?string,1:?string}
     */
    private static function pickGenericAndBrand(array $properties, ?array $related): array
    {
        $genericName = null;
        $brandName = null;
        $tty = is_string($properties['tty'] ?? null) ? $properties['tty'] : '';
        $name = is_string($properties['name'] ?? null) ? $properties['name'] : '';
        if ($name !== '') {
            if (isset(self::GENERIC_TTYS[$tty])) {
                $genericName = $name;
            } elseif (isset(self::BRAND_TTYS[$tty])) {
                $brandName = $name;
            }
        }
        $relatedGroup = is_array($related) && is_array($related['relatedGroup'] ?? null) ? $related['relatedGroup'] : null;
        $groups = is_array($relatedGroup['conceptGroup'] ?? null) ? array_values($relatedGroup['conceptGroup']) : null;
        if ($groups === null) {
            return [$genericName, $brandName];
        }
        if ($genericName === null) {
            $first = self::flattenConceptGroups(self::filterGroupsByTty($groups, ['IN' => true, 'PIN' => true, 'MIN' => true, 'SCD' => true]))[0] ?? null;
            if (is_array($first) && is_string($first['name'] ?? null) && $first['name'] !== '') {
                $genericName = $first['name'];
            }
        }
        if ($brandName === null) {
            $first = self::flattenConceptGroups(self::filterGroupsByTty($groups, ['BN' => true, 'SBD' => true]))[0] ?? null;
            if (is_array($first) && is_string($first['name'] ?? null) && $first['name'] !== '') {
                $brandName = $first['name'];
            }
        }

        return [$genericName, $brandName];
    }

    /**
     * @param  array<string,mixed>|null  $related
     * @return list<string>
     */
    private static function pickDosageForms(?array $related): array
    {
        $relatedGroup = is_array($related) && is_array($related['relatedGroup'] ?? null) ? $related['relatedGroup'] : null;
        $groups = is_array($relatedGroup['conceptGroup'] ?? null) ? array_values($relatedGroup['conceptGroup']) : null;
        if ($groups === null) {
            return [];
        }
        $records = self::flattenConceptGroups(self::filterGroupsByTty($groups, ['DF' => true]));
        $names = [];
        foreach ($records as $record) {
            if (is_string($record['name'] ?? null) && $record['name'] !== '') {
                $names[] = $record['name'];
            }
        }

        return $names;
    }

    /**
     * @param  array<string,mixed>|null  $related
     * @return list<array{id:?string,name:string,strength:null}>
     */
    private static function pickIngredients(?array $related): array
    {
        $relatedGroup = is_array($related) && is_array($related['relatedGroup'] ?? null) ? $related['relatedGroup'] : null;
        $groups = is_array($relatedGroup['conceptGroup'] ?? null) ? array_values($relatedGroup['conceptGroup']) : null;
        if ($groups === null) {
            return [];
        }
        $records = self::flattenConceptGroups(self::filterGroupsByTty($groups, ['IN' => true, 'PIN' => true, 'MIN' => true]));
        $out = [];
        foreach ($records as $record) {
            if (is_string($record['name'] ?? null) && $record['name'] !== '') {
                $rxcui = is_string($record['rxcui'] ?? null) && $record['rxcui'] !== '' ? $record['rxcui'] : null;
                $out[] = ['id' => $rxcui, 'name' => $record['name'], 'strength' => null];
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $response
     * @return list<array<string,mixed>>
     */
    private static function mapInteractionResponse(array $response): array
    {
        $groups = is_array($response['fullInteractionTypeGroup'] ?? null) ? $response['fullInteractionTypeGroup'] : [];
        $out = [];
        foreach ($groups as $group) {
            if (! is_array($group)) {
                continue;
            }
            $sourceName = is_string($group['sourceName'] ?? null) && $group['sourceName'] !== '' ? $group['sourceName'] : null;
            $entries = is_array($group['fullInteractionType'] ?? null) ? $group['fullInteractionType'] : [];
            foreach ($entries as $entry) {
                if (! is_array($entry)) {
                    continue;
                }
                $involvedIds = [];
                foreach (is_array($entry['minConcept'] ?? null) ? $entry['minConcept'] : [] as $c) {
                    if (is_array($c) && is_string($c['rxcui'] ?? null) && $c['rxcui'] !== '') {
                        $involvedIds[] = $c['rxcui'];
                    }
                }
                foreach (is_array($entry['interactionPair'] ?? null) ? $entry['interactionPair'] : [] as $pair) {
                    if (! is_array($pair)) {
                        continue;
                    }
                    $pairIds = [];
                    foreach (is_array($pair['interactionConcept'] ?? null) ? $pair['interactionConcept'] : [] as $ic) {
                        if (is_array($ic) && is_array($ic['minConceptItem'] ?? null) && is_string($ic['minConceptItem']['rxcui'] ?? null) && $ic['minConceptItem']['rxcui'] !== '') {
                            $pairIds[] = $ic['minConceptItem']['rxcui'];
                        }
                    }
                    $out[] = [
                        'drugIds' => count($pairIds) >= 2 ? $pairIds : $involvedIds,
                        'severity' => self::normalizeSeverity(is_string($pair['severity'] ?? null) ? $pair['severity'] : null),
                        'description' => is_string($pair['description'] ?? null) ? $pair['description'] : '',
                        'sources' => $sourceName !== null ? [$sourceName] : [],
                    ];
                }
            }
        }

        return $out;
    }
}
