<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\ClientInterface;
use Throwable;

final readonly class BraveWebSearch
{
    public string $name;

    public function __construct(private ClientInterface $http, #[\SensitiveParameter] private string $apiKey, private string $baseUrl = 'https://api.search.brave.com', private int $timeoutMs = 15000, private int $count = 5, private ?string $country = null, private ?string $searchLang = null)
    {
        $this->name = 'brave';
    }

    /** @param array{count?:int,country?:string,searchLang?:string}|null $options
     * @return array{query:string,results:list<array{title:string,url:string,description?:string}>} */
    public function search(string $query, ?array $options = null): array
    {
        if (trim($query) === '') {
            throw new BraveWebSearchError('"query" must be non-empty text.', 0);
        }
        $length = intdiv(strlen(mb_convert_encoding($query, 'UTF-16LE', 'UTF-8')), 2);
        if ($length > 400) {
            throw new BraveWebSearchError("The query is $length characters; the limit is 400.", 0);
        }
        if ($this->apiKey === '') {
            throw new BraveWebSearchError('BRAVE_SEARCH_API_KEY is not set. Create a subscription at https://brave.com/search/api/ and put the key in the API .env.', 0);
        }
        $params = ['q' => $query, 'count' => max(1, min(20, $options['count'] ?? $this->count))];
        if ($country = $options['country'] ?? $this->country) {
            $params['country'] = $country;
        }
        if ($language = $options['searchLang'] ?? $this->searchLang) {
            $params['search_lang'] = $language;
        }
        try {
            $response = $this->http->request('GET', rtrim($this->baseUrl, '/').'/res/v1/web/search', [
                'query' => $params, 'headers' => ['Accept' => 'application/json', 'X-Subscription-Token' => $this->apiKey],
                'http_errors' => false, 'allow_redirects' => false, 'timeout' => $this->timeoutMs / 1000]);
        } catch (Throwable) {
            throw new BraveWebSearchError('Brave web search request failed.', 0);
        }
        $status = $response->getStatusCode();
        $body = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            throw new BraveWebSearchError("Brave web search failed ($status): ".mb_substr(str_replace($this->apiKey, '[redacted]', $body), 0, 200), $status);
        }
        if (! json_validate($body)) {
            throw new BraveWebSearchError("Brave returned $status with a non-JSON body.", $status);
        }
        $data = json_decode($body, true, flags: JSON_THROW_ON_ERROR);
        $results = [];
        foreach ($data['web']['results'] ?? [] as $item) {
            $result = ['title' => $item['title'] ?? '', 'url' => $item['url'] ?? ''];
            if (isset($item['description']) && $item['description'] !== '') {
                $result['description'] = $item['description'];
            }
            $results[] = $result;
        }

        return ['query' => $data['query']['original'] ?? $query, 'results' => $results];
    }
}
