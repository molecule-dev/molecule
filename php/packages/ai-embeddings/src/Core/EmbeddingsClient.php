<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Http\Message\ResponseInterface;

abstract readonly class EmbeddingsClient
{
    use EmbeddingResponse;

    public function __construct(protected string $key, protected string $url, protected ClientInterface $client = new Client, protected string $model = 'text-embedding-3-small', protected ?int $dimensions = null, protected int $timeoutMs = 60000) {}

    /** @param list<string> $inputs
     * @return list<list<string>> */
    abstract protected function batches(array $inputs): array;

    /** @param list<string> $batch
     * @return array{embeddings:list<list<float|int>>,model:string,usage:array{promptTokens:int,totalTokens:int}} */
    abstract protected function request(array $batch, string $model, ?int $dimensions): array;

    /** @param array{input:list<string>|string,model?:string,dimensions?:int} $params
     * @return array{embeddings:list<list<float|int>>,model:string,usage:array{promptTokens:int,totalTokens:int}} */
    public function embed(array $params): array
    {
        $input = (array) $params['input'];
        $model = $params['model'] ?? $this->model;
        $result = ['embeddings' => [], 'model' => $model, 'usage' => ['promptTokens' => 0, 'totalTokens' => 0]];
        foreach ($this->batches($input) as $batch) {
            $part = $this->request($batch, $model, $params['dimensions'] ?? $this->dimensions);
            array_push($result['embeddings'], ...$part['embeddings']);
            $result['model'] = $part['model'];
            foreach (['promptTokens', 'totalTokens'] as $key) {
                $result['usage'][$key] += $part['usage'][$key];
            }
        }

        return $result;
    }

    /** @return list<float|int> */
    public function embedQuery(string $text): array
    {
        return $this->embed(['input' => $text])['embeddings'][0];
    }

    /** @param list<string> $texts
     * @return list<list<float|int>> */
    public function embedDocuments(array $texts): array
    {
        return $this->embed(['input' => $texts])['embeddings'];
    }

    /** @param array<string,mixed> $body */
    protected function post(array $body, EmbeddingError $failure): ResponseInterface
    {
        $headers = ['Content-Type' => 'application/json'];
        if ($this->key !== '') {
            $headers['Authorization'] = 'Bearer '.$this->key;
        }
        try {
            return $this->client->request('POST', $this->url, ['headers' => $headers, 'json' => $body, 'stream' => true, 'timeout' => $this->timeoutMs / 1000, 'allow_redirects' => false, 'http_errors' => false]);
        } catch (GuzzleException) {
            throw $failure;
        }
    }
}
