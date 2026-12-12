<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\EmbeddingError;
use Molecule\Core\EmbeddingResponse;
use SensitiveParameter;
use Throwable;

final readonly class GeminiEmbeddings
{
    use EmbeddingResponse;

    public string $name;

    /** @var list<string> */
    public array $modalities;

    private const array TASKS = ['search' => 'search result', 'question-answering' => 'question answering', 'fact-checking' => 'fact checking', 'code-retrieval' => 'code retrieval', 'classification' => 'classification', 'clustering' => 'clustering', 'similarity' => 'sentence similarity'];

    private const array ERRORS = ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'RESOURCE_EXHAUSTED', 'PERMISSION_DENIED', 'UNAUTHENTICATED', 'NOT_FOUND', 'INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'CANCELLED', 'DATA_LOSS', 'UNIMPLEMENTED', 'OUT_OF_RANGE', 'ALREADY_EXISTS', 'ABORTED', 'UNKNOWN'];

    /** @param array<string,mixed> $config */
    public function __construct(#[SensitiveParameter] private array $config = [], private ClientInterface $client = new Client)
    {
        $this->name = 'gemini';
        $this->modalities = ['text', 'image', 'audio', 'video'];
    }

    public static function isEmbeddingTask(string $task): bool
    {
        return isset(self::TASKS[$task]);
    }

    public static function applyTaskPrefix(string $text, string $task, string $inputType): string
    {
        if (preg_match('/^(task|title): /', $text)) {
            return $text;
        }
        if ($inputType === 'query' || in_array($task, ['classification', 'clustering', 'similarity'], true)) {
            return 'task: '.self::TASKS[$task].' | query: '.$text;
        }

        return 'title: none | text: '.$text;
    }

    /** @param array<string,mixed> $params */
    private function prefix(string $text, array $params): string
    {
        return ($this->config['applyPrefixes'] ?? true) ? self::applyTaskPrefix($text, $params['task'] ?? $this->config['task'] ?? 'search', $params['inputType'] ?? 'document') : $text;
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    public function embed(array $params): array
    {
        $contents = [];
        foreach ((array) $params['input'] as $text) {
            $contents[] = [['text' => $this->prefix($text, $params)]];
        }

        return $this->run($contents, $params);
    }

    /** @return list<float|int> */
    public function embedQuery(string $text): array
    {
        return $this->embed(['input' => $text, 'inputType' => 'query'])['embeddings'][0];
    }

    /** @param list<string> $texts
     * @return list<list<float|int>> */
    public function embedDocuments(array $texts): array
    {
        return $this->embed(['input' => $texts])['embeddings'];
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    public function embedContent(array $params): array
    {
        $contents = [];
        foreach ($params['inputs'] as $input) {
            $parts = [];
            $text = trim(preg_replace('/\s*<\|(image|audio|video)\|>/u', '', $input['text'] ?? '') ?? '');
            if ($text !== '') {
                $parts[] = ['text' => $this->prefix($text, $params)];
            }
            foreach (['image' => 'image/png', 'audio' => 'audio/wav', 'video' => 'video/mp4'] as $kind => $example) {
                if (! isset($input[$kind])) {
                    continue;
                }
                $source = $input[$kind];
                if (! is_array($source) || ! isset($source['mimeType'],$source['data'])) {
                    throw new EmbeddingError("Gemini embeddings need the $kind's MIME type — pass { data, mimeType } (e.g. { data: bytes, mimeType: '$example' }).");
                }
                $data = $source['data'];
                if (is_string($data)) {
                    $parts[] = ['file_data' => ['mime_type' => $source['mimeType'], 'file_uri' => $data]];
                } else {
                    if (! is_array($data) || ! array_is_list($data) || ! array_all($data, static fn ($v) => is_int($v) && $v >= 0 && $v <= 255)) {
                        throw new EmbeddingError('Expected a byte array.');
                    }
                    $parts[] = ['inline_data' => ['mime_type' => $source['mimeType'], 'data' => base64_encode(pack('C*', ...$data))]];
                }
            }
            if (! $parts) {
                throw new EmbeddingError('Gemini embeddings: an embedContent input needs text, image, audio or video');
            }
            $contents[] = $parts;
        }

        return $this->run($contents, $params);
    }

    /** @param list<list<array<string,mixed>>> $contents
     * @param array<string,mixed> $params
     * @return array<string,mixed> */
    private function run(array $contents, array $params): array
    {
        $model = $params['model'] ?? $this->config['defaultModel'] ?? 'gemini-embedding-2';
        $embeddings = [];
        $tokens = 0;
        if (! $contents) {
            return ['embeddings' => [], 'model' => $model, 'usage' => ['promptTokens' => 0, 'totalTokens' => 0]];
        }
        $dimensions = $params['dimensions'] ?? $this->config['dimensions'] ?? null;
        if ($dimensions !== null && (! is_int($dimensions) || $dimensions < 128 || $dimensions > 3072)) {
            throw new EmbeddingError("Gemini embeddings: dimensions must be an integer from 128 to 3072 (got $dimensions)");
        }
        $base = rtrim(($this->config['baseUrl'] ?? null) ?: getenv('GOOGLE_AI_BASE_URL') ?: 'https://generativelanguage.googleapis.com/v1beta', '/');
        $parts = parse_url($base);
        if (! $parts || empty($parts['host']) || ! in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true) || array_intersect_key($parts, array_flip(['user', 'pass', 'query', 'fragment'])) || preg_match('/[\x00-\x20\\\\]/', $base)) {
            throw new EmbeddingError('An HTTP(S) base URL without credentials or a query is required');
        }
        $key = $this->config['apiKey'] ?? (getenv('GOOGLE_AI_API_KEY') ?: getenv('GEMINI_API_KEY') ?: '');
        if ($key === '' && strtolower($parts['host']) === 'generativelanguage.googleapis.com') {
            throw new EmbeddingError('GOOGLE_AI_API_KEY is not set — Gemini embeddings is disabled. Google AI (Gemini) API key — Create a Gemini API key in Google AI Studio. Get it at https://aistudio.google.com/apikey and add it to api/.env.', 503, 'config.notConfigured');
        }
        $size = $this->config['maxBatchSize'] ?? 100;
        $size = (is_int($size) || is_float($size)) && is_finite($size) && $size >= 1 ? (int) min($size, count($contents)) : 100;
        foreach (array_chunk($contents, max(1, $size)) as $batch) {
            $requests = [];
            foreach ($batch as $parts) {
                $row = ['model' => 'models/'.$model, 'content' => compact('parts')];
                if ($dimensions !== null) {
                    $row['output_dimensionality'] = $dimensions;
                }
                $requests[] = $row;
            }
            $data = $this->post($base.'/models/'.rawurlencode($model).':batchEmbedContents', $key, $requests);
            if (! is_array($data->embeddings ?? null) || count($data->embeddings) !== count($batch)) {
                throw new EmbeddingError('Gemini Embeddings API error (HTTP 200): Embedding response count did not match the request.', 200);
            }
            foreach ($data->embeddings as $entry) {
                if (! self::valid($entry->values ?? null)) {
                    throw new EmbeddingError('Gemini Embeddings API error (HTTP 200): Embedding response contained an invalid dense vector.', 200);
                }
                $embeddings[] = $entry->values;
            }
            $tokens += self::tokens($data->usageMetadata->promptTokenCount ?? null);
        }

        return compact('embeddings', 'model') + ['usage' => ['promptTokens' => $tokens, 'totalTokens' => $tokens]];
    }

    /** @param list<array<string,mixed>> $requests */
    private function post(string $url, #[SensitiveParameter] string $key, array $requests): object
    {
        $headers = ['Content-Type' => 'application/json'];
        if ($key !== '') {
            $headers['x-goog-api-key'] = $key;
        }
        for ($attempt = 0; ; $attempt++) {
            try {
                $response = $this->client->request('POST', $url, ['headers' => $headers, 'json' => compact('requests'), 'allow_redirects' => false, 'stream' => true, 'http_errors' => false, 'timeout' => 60]);
            } catch (Throwable) {
                throw self::failure(502);
            }
            $status = $response->getStatusCode();
            if (! in_array($status, [429, 500, 503], true) || $attempt === 3) {
                break;
            }
            $response->getBody()->close();
            $after = trim($response->getHeaderLine('Retry-After'));
            $wait = is_numeric($after) ? (int) floor((float) $after) : self::retryAfter($after);
            sleep($wait === null || $wait < 0 ? 2 ** $attempt : min(60, $wait));
        }
        $ok = $status >= 200 && $status < 300;
        try {
            $data = $this->read($response, $ok ? 8388608 : 8192);
        } catch (EmbeddingError) {
            $data = null;
        }
        if (! $ok) {
            throw self::failure($status, $data->error->status ?? null);
        }
        if (! is_object($data)) {
            throw self::failure(502);
        }

        return $data;
    }

    private static function failure(int $status, mixed $label = null): EmbeddingError
    {
        $code = is_string($label) && in_array($label, self::ERRORS, true) ? $label : null;

        return new EmbeddingError("Gemini Embeddings API error (HTTP $status".($code ? ' '.$code : '').'): Gemini request failed.', $status, $code);
    }
}
