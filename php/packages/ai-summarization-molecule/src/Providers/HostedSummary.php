<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;
use Molecule\Core\HostedServiceError;

final readonly class HostedSummary extends HostedProvider
{
    protected const int TIMEOUT = 60000;

    private const HINTS = [
        401 => 'Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.',
        402 => "The project's included summarization allowance is exhausted.",
        413 => 'Summarization input exceeds the 100,000 character limit.',
        429 => 'The project is making too many requests. Retry after the rate limit.',
        503 => 'The summarization service is temporarily unavailable.',
    ];

    private const KEYS = ['hostedServices.error.invalidInput', 'hostedServices.error.inputTooLarge', 'hostedServices.error.tokenInvalid', 'hostedServices.error.invalidResponse', 'hostedServices.error.allowance', 'broker.error.budgetExceeded', 'broker.error.rateLimited', 'broker.error.disabled', 'broker.error.scopeInsufficient'];

    private function retryAfter(string $value): ?int
    {
        $value = trim($value);
        if ($value === '') {
            return null;
        }
        if (is_numeric($value)) {
            return (float) $value >= 0 ? (int) ceil((float) $value) : null;
        }
        $date = strtotime($value);

        return $date === false ? null : max(0, $date - time());
    }

    /** @param array<string,mixed> $input
     * @return array<mixed> */
    public function summarize(array $input): array
    {
        $text = $input['text'] ?? null;
        if (! is_string($text) || $text === '') {
            $this->invalid('"text" must be non-empty text.');
        }
        $length = $this->length($text);
        if ($length > 100000) {
            $this->oversized("The text is $length characters; the limit is 100000. ".self::HINTS[413]);
        }
        foreach (['maxWords' => 500, 'maxLength' => 1000, 'sentences' => 10, 'attempts' => 5] as $field => $max) {
            if (! array_key_exists($field, $input)) {
                continue;
            }
            $value = $input[$field];
            if (! is_int($value)) {
                $this->invalid('"'.$field.'" must be an integer.');
            }
            if ($value < 1 || $value > $max) {
                $this->invalid('"'.$field.'" must be between 1 and '.$max.'.');
            }
        }
        if (array_key_exists('focus', $input) && (! is_string($input['focus']) || $this->length($input['focus']) > 2000)) {
            $this->invalid('"focus" must be text of up to 2000 characters.');
        }
        if (array_key_exists('format', $input) && ! in_array($input['format'], ['paragraph', 'bullets', 'tldr'], true)) {
            $this->invalid('"format" must be one of: paragraph, bullets, tldr.');
        }
        $body = compact('text');
        foreach (['maxLength', 'maxWords', 'sentences', 'attempts', 'format', 'focus'] as $field) {
            if (isset($input[$field])) {
                $body[$field] = $input[$field];
            }
        }
        $failure = new HostedServiceError('The hosted summarization service returned HTTP 502.', 502);
        try {
            $response = $this->service->request('summarization/summarize', $body, 'Set MOLECULE_API_KEY to use hosted summarization.');
        } catch (HostedServiceError $e) {
            throw $e->status === 401 ? $e : $failure;
        }
        $status = $response->getStatusCode();
        $ok = $status >= 200 && $status < 300;
        $stream = $response->getBody();
        $limit = $ok ? 8388608 : 8192;
        $payload = '';
        try {
            while (! $stream->eof()) {
                $part = $stream->read(8192);
                if ($part === '') {
                    break;
                }
                $payload .= $part;
                if (strlen($payload) > $limit) {
                    throw $failure;
                }
            }
            $data = json_decode($payload, true, flags: JSON_THROW_ON_ERROR);
        } catch (\RuntimeException|\JsonException) {
            if ($ok) {
                throw $failure;
            }
            $data = [];
        } finally {
            $stream->close();
        }
        if (! $ok) {
            $key = null;
            foreach ([$data['errorKey'] ?? null, $data['code'] ?? null] as $v) {
                if (in_array($v, self::KEYS, true)) {
                    $key = $v;
                    break;
                }
            }
            throw new HostedServiceError(self::HINTS[$status] ?? "The hosted summarization service returned HTTP $status.", $status, $key, $this->retryAfter($response->getHeaderLine('Retry-After')));
        }
        if (! is_array($data) || ! str_starts_with(ltrim($payload), '{')) {
            throw new HostedServiceError('The hosted summarization response must be an object.', 502, 'hostedServices.error.upstreamFailed');
        }
        if (! is_string($data['summary'] ?? null)) {
            throw new HostedServiceError('The service returned no summary text.', 502, 'hostedServices.error.invalidResponse');
        }

        return $data;
    }
}
