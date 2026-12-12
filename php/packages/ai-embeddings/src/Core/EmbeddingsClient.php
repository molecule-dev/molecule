<?php

declare(strict_types=1);

namespace Molecule\Core;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use Psr\Http\Message\ResponseInterface;

abstract readonly class EmbeddingsClient
{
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

    protected static function tokens(mixed $n): int
    {
        return is_int($n) && $n >= 0 ? $n : 0;
    }

    protected static function retryAfter(string $header): ?int
    {
        if (trim($header) === '') {
            return null;
        }
        if (is_numeric($header)) {
            return (float) $header >= 0 ? (int) ceil((float) $header) : null;
        }
        $date = strtotime($header);

        return $date === false ? null : max(0, $date - time());
    }

    protected static function valid(mixed $vector): bool
    {
        return is_array($vector) && $vector !== [] && array_is_list($vector) && array_all($vector, static fn ($v) => (is_float($v) || is_int($v)) && is_finite($v));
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

    protected function read(ResponseInterface $response, int $limit): mixed
    {
        $body = $response->getBody();
        $bytes = '';
        try {
            while (true) {
                $chunk = $body->read(65536);
                if ($chunk === '') {
                    if ($body->eof()) {
                        break;
                    }
                    throw new EmbeddingError('Vendor returned invalid JSON.');
                }
                $bytes .= $chunk;
                if (strlen($bytes) > $limit) {
                    throw new EmbeddingError('Vendor JSON response exceeded the size limit.');
                }
            }

            return json_decode($bytes, false, flags: JSON_THROW_ON_ERROR);
        } catch (EmbeddingError $e) {
            throw $e;
        } catch (\JsonException|\RuntimeException) {
            throw new EmbeddingError('Vendor returned invalid JSON.');
        } finally {
            $body->close();
        }
    }
}
