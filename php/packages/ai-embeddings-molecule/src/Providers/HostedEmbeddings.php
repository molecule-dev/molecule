<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\EmbeddingError;
use Molecule\Core\EmbeddingsClient;

final readonly class HostedEmbeddings extends EmbeddingsClient
{
    public string $name;

    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:embeddings" scope, and not revoked.',
        402 => "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another embeddings provider.",
        429 => 'Too many requests for this project right now. Slow down and retry.',
        503 => 'molecule.dev has paused this service briefly. Retry after the Retry-After delay.',
    ];

    private const KEYS = ['hostedServices.error.invalidInput', 'hostedServices.error.inputTooLarge', 'hostedServices.error.tokenInvalid', 'hostedServices.error.invalidResponse', 'broker.error.capacityPaused', 'broker.error.budgetExceeded', 'broker.error.rateLimited', 'broker.error.disabled', 'broker.error.scopeInsufficient'];

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ClientInterface $client = new Client)
    {
        $this->name = 'molecule';
        $base = rtrim($config['servicesUrl'] ?? (getenv('MOLECULE_SERVICES_URL') ?: 'https://api.molecule.dev/api/v1/services'), '/');
        $parts = parse_url($base);
        if (! $parts || empty($parts['host']) || empty($parts['scheme']) || preg_match('/[\x00-\x20\\\\]/', $base)) {
            throw new EmbeddingError('MOLECULE_SERVICES_URL must be an absolute HTTPS URL.');
        }
        if (array_intersect_key($parts, array_flip(['user', 'pass', 'query', 'fragment']))) {
            throw new EmbeddingError('An HTTP(S) base URL without credentials or a query is required');
        }
        $scheme = strtolower($parts['scheme']);
        $host = strtolower($parts['host']);
        $private = in_array($host, ['localhost', '[::1]'], true) || str_ends_with($host, '.docker.internal') || (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) && preg_match('/^(?:127\.|10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/', $host));
        if ($scheme !== 'https' && ($scheme !== 'http' || ! $private)) {
            throw new EmbeddingError('MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.');
        }
        parent::__construct($config['apiKey'] ?? (getenv('MOLECULE_API_KEY') ?: ''), $base.'/embeddings/embed', $client, $config['defaultModel'] ?? 'text-embedding-3-small', $config['dimensions'] ?? null, $config['timeoutMs'] ?? 60000);
    }

    protected function batches(array $inputs): array
    {
        if ($this->key === '') {
            throw new EmbeddingError('Set MOLECULE_API_KEY to use hosted embeddings.', 401, 'hostedServices.error.tokenInvalid');
        }
        $result = $batch = [];
        $size = 0;
        foreach ($inputs as $input) {
            $length = intdiv(strlen(mb_convert_encoding($input, 'UTF-16LE', 'UTF-8')), 2);
            if ($length > 32000) {
                throw new EmbeddingError("One input is $length characters; the hosted service accepts at most 32000 per input. Split long documents into chunks before embedding.", 413, 'hostedServices.error.inputTooLarge');
            }
            if (count($batch) >= 256 || $size + $length > 400000) {
                $result[] = $batch;
                $batch = [];
                $size = 0;
            }
            $size += $length;
            $batch[] = $input;
        }
        if ($batch) {
            $result[] = $batch;
        }

        return $result;
    }

    protected function request(array $batch, string $model, ?int $dimensions): array
    {
        $body = ['input' => $batch, 'model' => $model];
        if ($dimensions) {
            $body['dimensions'] = $dimensions;
        }
        $failure = new EmbeddingError('The hosted embeddings service returned HTTP 502.', 502);
        $response = $this->post($body, $failure);
        $status = $response->getStatusCode();
        $ok = $status >= 200 && $status < 300;
        try {
            $data = $this->read($response, $ok ? 64000000 : 8192);
        } catch (EmbeddingError) {
            if ($ok) {
                throw $failure;
            }$data = null;
        }
        if (! $ok) {
            $key = array_find([$data->errorKey ?? null, $data->code ?? null], static fn ($key) => in_array($key, self::KEYS, true));
            throw new EmbeddingError(self::HINTS[$status] ?? "The hosted embeddings service returned HTTP $status.", $status, $key, self::retryAfter($response->getHeaderLine('retry-after')));
        }
        if (! is_object($data)) {
            throw new EmbeddingError('The hosted embeddings response must be an object.', 502, 'hostedServices.error.upstreamFailed');
        }
        $vectors = $data->embeddings ?? null;
        if (! is_array($vectors) || ! array_is_list($vectors) || count($vectors) !== count($batch) || ! array_all($vectors, self::valid(...))) {
            throw new EmbeddingError('The hosted embeddings response contained invalid vectors.', 502, 'hostedServices.error.invalidResponse');
        }

        return ['embeddings' => $vectors, 'model' => is_string($data->model ?? null) ? $data->model : $model, 'usage' => ['promptTokens' => self::tokens($data->usage->promptTokens ?? null), 'totalTokens' => self::tokens($data->usage->totalTokens ?? null)]];
    }
}
