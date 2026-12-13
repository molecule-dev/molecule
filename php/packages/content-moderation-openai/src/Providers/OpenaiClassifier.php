<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HostedServiceError;

final readonly class OpenaiClassifier
{
    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ClientInterface $client = new Client)
    {
        $this->name = 'openai';
    }

    /** @param array<mixed>|null $options
     * @return array<string,mixed> */
    public function check(string $content, ?array $options = null): array
    {
        return $this->moderate([['type' => 'text', 'text' => $content]], $options ?? []);
    }

    /** @param array<mixed>|null $options
     * @return array<string,mixed> */
    public function checkImage(string $image, ?array $options = null): array
    {
        $url = 'data:'.($options['mimeType'] ?? 'image/jpeg').';base64,'.base64_encode($image);

        return $this->moderate([['type' => 'image_url', 'image_url' => compact('url')]], $options ?? []);
    }

    /** @param array<mixed> $input
     * @param array<mixed> $options
     * @return array<string,mixed> */
    private function moderate(array $input, array $options): array
    {
        $key = $this->config['apiKey'] ?? getenv('OPENAI_API_KEY');
        if (! $key) {
            throw new HostedServiceError('OPENAI_API_KEY is not set.', 401);
        }
        $base = rtrim($this->config['baseUrl'] ?? (getenv('OPENAI_BASE_URL') ?: 'https://api.openai.com'), '/');
        $model = $this->config['model'] ?? 'omni-moderation-latest';
        $path = str_ends_with($base, '/v1') ? '/moderations' : '/v1/moderations';
        try {
            $response = $this->client->request('POST', $base.$path, ['json' => compact('model', 'input'), 'headers' => ['Authorization' => 'Bearer '.$key], 'timeout' => ($this->config['timeoutMs'] ?? 30000) / 1000, 'allow_redirects' => false, 'http_errors' => false]);
        } catch (\Throwable) {
            throw new HostedServiceError('OpenAI moderation request failed.', 0);
        }
        $status = $response->getStatusCode();
        if ($status < 200 || $status >= 300) {
            throw new HostedServiceError('OpenAI moderation request failed.', $status);
        }
        $data = json_decode((string) $response->getBody());
        if ($data === null || $data === false || $data === 0 || $data === '') {
            throw new HostedServiceError('OpenAI moderation request failed.', 0);
        }
        $entry = is_array($data->results ?? null) ? ($data->results[0] ?? null) : null;
        if (! is_object($entry)) {
            throw new HostedServiceError('OpenAI moderation returned no result.', $status);
        }
        if (! is_object($entry->category_scores ?? null) || ! is_object($entry->categories ?? null)) {
            throw new HostedServiceError('OpenAI moderation returned no scores.', $status);
        }
        $categories = [];
        $any = false;
        foreach (get_object_vars($entry->category_scores) as $category => $score) {
            if (! empty($options['categories']) && ! in_array($category, $options['categories'], true)) {
                continue;
            }
            if ((! is_float($score) && ! is_int($score)) || ! is_finite($score) || $score < 0 || $score > 1) {
                throw new HostedServiceError('The moderation response has an invalid category score.', 200);
            }
            $flagged = isset($options['threshold']) ? $score >= $options['threshold'] : ($entry->categories->$category ?? false) === true;
            $any = $any || $flagged;
            $categories[] = compact('category', 'score', 'flagged');
        }
        usort($categories, static fn ($a, $b) => $b['score'] <=> $a['score']);

        return ['flagged' => $any, 'categories' => $categories];
    }
}
