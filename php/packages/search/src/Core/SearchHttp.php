<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\ClientInterface;
use InvalidArgumentException;
use RuntimeException;
use SensitiveParameter;
use Throwable;

abstract readonly class SearchHttp
{
    public function __construct(private ClientInterface $http, private string $endpoint, #[SensitiveParameter] private string $apiKey) {}

    abstract protected function meili(): bool;

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    protected function request(string $method, string $path, array $options = [], bool $missing = false, bool $existing = false): array
    {
        $meili = $this->meili();
        $headers = $meili ? ['Authorization' => 'Bearer '.$this->apiKey] : ['X-TYPESENSE-API-KEY' => $this->apiKey];
        try {
            $response = $this->http->request($method, rtrim($this->endpoint, '/').$path, [
                'headers' => $headers, 'allow_redirects' => false, 'http_errors' => false, 'timeout' => 15, ...$options,
            ]);
        } catch (Throwable) {
            throw new RuntimeException('Search connection failed.');
        }
        $code = $response->getStatusCode();
        $body = (string) $response->getBody();
        if ($code === 409 && $existing) {
            return [];
        }
        if ($code === 404 && $missing && (! $meili || (json_decode($body, true)['code'] ?? '') === 'document_not_found')) {
            return [];
        }
        if ($code < 200 || $code >= 300) {
            throw new RuntimeException("Search request failed (HTTP $code).");
        }
        if (str_ends_with($path, '/import')) {
            return ['rows' => array_map(static fn (string $row) => json_decode($row, true, flags: JSON_THROW_ON_ERROR), explode("\n", trim($body)))];
        }

        return $body === '' ? [] : json_decode($body, true, flags: JSON_THROW_ON_ERROR);
    }

    protected function path(string $name): string
    {
        if ($name === '' || $name === '.' || $name === '..') {
            throw new InvalidArgumentException('Invalid index name');
        }

        return ($this->meili() ? '/indexes/' : '/collections/').rawurlencode($name);
    }

    protected function document(string $name, string $id): string
    {
        if ($id === '' || $id === '.' || $id === '..') {
            throw new InvalidArgumentException('Invalid document identifier');
        }

        return $this->path($name).'/documents/'.rawurlencode($id);
    }

    /** @return array<string,mixed>|null */
    public function getDocument(string $indexName, string $id): ?array
    {
        $doc = $this->request('GET', $this->document($indexName, $id), missing: true);
        if (! $doc) {
            return null;
        }
        unset($doc['id']);

        return $doc;
    }

    /** @param array<string,mixed> $source */
    protected function text(array $source): string
    {
        foreach ($source as $key => $value) {
            if ($key !== 'id' && (! $this->meili() || ! str_starts_with((string) $key, '_')) && is_string($value)) {
                return $value;
            }
        }

        return '';
    }

    protected function highlight(string $value, string $marker): string
    {
        return str_replace([$marker.'[', $marker.']'], ['<em>', '</em>'], htmlspecialchars($value, ENT_NOQUOTES, 'UTF-8'));
    }

    protected function filter(string $field, mixed $value): string
    {
        $meili = $this->meili();
        if (! preg_match('/^[\p{L}\p{N}_.-]+$/uD', $field)) {
            throw new InvalidArgumentException($meili ? 'Invalid Meilisearch filter field' : 'Invalid Typesense filter field');
        }
        $text = is_bool($value) ? ($value ? 'true' : 'false') : ($value === null ? 'null' : (string) $value);
        if ($meili) {
            return $field.' = "'.addcslashes($text, '\\\\"').'"';
        }
        if (is_string($value) && str_contains($value, chr(96))) {
            throw new InvalidArgumentException('Typesense string filters cannot contain backticks');
        }

        return $field.':='.(is_string($value) ? chr(96).$text.chr(96) : $text);
    }

    /** @param array<string,mixed> $query
     * @return array<string,mixed> */
    public function search(string $indexName, array $query): array
    {
        $page = $query['page'] ?? 1;
        $perPage = $query['perPage'] ?? 20;
        if (! is_int($page) || ! is_int($perPage) || $page < 1 || $perPage < 0) {
            throw new \RangeException('Invalid search page or perPage');
        }
        $start = hrtime(true);
        $marker = ($query['highlight'] ?? false) ? bin2hex(random_bytes(16)) : null;
        $params = [];
        $meili = $this->meili();
        if (isset($query['filters'])) {
            $filters = [];
            foreach ($query['filters'] as $field => $value) {
                $filters[] = $this->filter((string) $field, $value);
            }
            $params[$meili ? 'filter' : 'filter_by'] = $meili ? $filters : implode(' && ', $filters);
        }
        if (! empty($query['sort'])) {
            $sort = array_map(static fn ($v) => $v['field'].':'.$v['direction'], $query['sort']);
            $params[$meili ? 'sort' : 'sort_by'] = $meili ? $sort : implode(',', $sort);
        }
        if (! empty($query['facets'])) {
            $params[$meili ? 'facets' : 'facet_by'] = $meili ? $query['facets'] : implode(',', $query['facets']);
        }
        $result = $this->execute($indexName, $query['text'], $params, $marker, $page, $perPage);

        return $result + ['page' => $page, 'perPage' => $perPage, 'processingTimeMs' => (int) ((hrtime(true) - $start) / 1000000)];
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    abstract protected function execute(string $name, string $text, array $params, ?string $marker, int $page, int $perPage): array;
}
