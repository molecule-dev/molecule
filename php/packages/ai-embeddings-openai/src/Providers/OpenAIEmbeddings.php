<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\EmbeddingError;
use Molecule\Core\EmbeddingsClient;

final readonly class OpenAIEmbeddings extends EmbeddingsClient
{
    public string $name;

    private bool $official;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ClientInterface $client = new Client, private ?\Closure $sleep = null)
    {
        $this->name = 'openai';
        $base = rtrim(($config['baseUrl'] ?? null) ?: getenv('OPENAI_BASE_URL') ?: 'https://api.openai.com', '/');
        $parts = parse_url($base);
        if (! $parts || empty($parts['host']) || ! in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true) || array_intersect_key($parts, array_flip(['user', 'pass', 'query', 'fragment'])) || preg_match('/[\x00-\x20\\\\]/', $base)) {
            throw new EmbeddingError('An HTTP(S) base URL without credentials or a query is required');
        }
        $this->official = strtolower($parts['host']) === 'api.openai.com';
        $size = $config['maxBatchSize'] ?? 2048;
        if (! is_int($size) || $size < 1 || $size > 9007199254740991) {
            throw new EmbeddingError('OpenAI embedding batch size must be a positive integer');
        }
        $this->size = $size;
        parent::__construct($config['apiKey'] ?? (getenv('OPENAI_API_KEY') ?: ''), $base.(str_ends_with($base, '/v1') ? '' : '/v1').'/embeddings', $client, $config['defaultModel'] ?? 'text-embedding-3-small', $config['dimensions'] ?? null);
    }

    private int $size;

    protected function batches(array $inputs): array
    {
        if ($inputs && $this->key === '' && $this->official) {
            throw new EmbeddingError('Set OPENAI_API_KEY to use OpenAI embeddings.');
        }

        return array_chunk($inputs, $this->size);
    }

    protected function request(array $batch, string $model, ?int $dimensions): array
    {
        $body = ['model' => $model, 'input' => $batch, 'encoding_format' => 'float'];
        if ($dimensions !== null) {
            $body['dimensions'] = $dimensions;
        }
        for ($attempt = 0; ; $attempt++) {
            $response = $this->post($body, new EmbeddingError('Vendor connection failed.'));
            $status = $response->getStatusCode();
            if ($status >= 200 && $status < 300) {
                break;
            }
            $response->getBody()->close();
            if ($attempt >= 3 || ! in_array($status, [429, 503, 529], true)) {
                throw new EmbeddingError(($status === 429 ? 'Vendor rate limit' : 'Vendor request failed')." (HTTP $status).", $status);
            }
            $delay = 1000 * min(60, self::retryAfter($response->getHeaderLine('retry-after')) ?? (2 ** $attempt));
            if ($this->sleep) {
                ($this->sleep)($delay);
            } else {
                usleep($delay * 1000);
            }
        }
        $data = $this->read($response, 170000000);
        if (! is_object($data)) {
            throw new EmbeddingError('Embedding response was not a JSON object.');
        }
        $embeddings = array_fill(0, count($batch), null);
        foreach (is_array($data->data ?? null) ? $data->data : [] as $row) {
            $i = $row->index ?? null;
            if (! is_int($i) || ! array_key_exists($i, $embeddings) || isset($embeddings[$i])) {
                throw new EmbeddingError('OpenAI returned an invalid embedding index.');
            }
            $embeddings[$i] = $row->embedding ?? null;
        }
        if (! array_all($embeddings, self::valid(...))) {
            throw new EmbeddingError('Embedding response contained an invalid dense vector.');
        }

        return ['embeddings' => $embeddings, 'model' => is_string($data->model ?? null) ? $data->model : $model, 'usage' => ['promptTokens' => self::tokens($data->usage->prompt_tokens ?? null), 'totalTokens' => self::tokens($data->usage->total_tokens ?? null)]];
    }
}
