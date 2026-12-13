<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use RuntimeException;

final class SystemOneWire
{
    /** @var list<int> */
    private const array RETRYABLE = [429, 502, 503, 504, 529];

    /**
     * @param  array<string,array<string,mixed>>  $questions
     * @return array<string,array<string,mixed>>
     */
    public static function toWireQuestions(array $questions): array
    {
        $out = [];
        foreach ($questions as $id => $q) {
            $type = (string) ($q['type'] ?? '');
            if ($type === 'choice' || $type === 'score') {
                $out[$id] = [
                    'type' => $type,
                    'instructions' => $q['instructions'],
                    'criteria' => $q['criteria'],
                ];
            } elseif ($type === 'yesNo') {
                $criteria = [];
                if (! empty($q['criteria']['yes'])) {
                    $criteria['true'] = $q['criteria']['yes'];
                }
                if (! empty($q['criteria']['no'])) {
                    $criteria['false'] = $q['criteria']['no'];
                }
                $row = ['type' => 'noul', 'instructions' => $q['instructions']];
                if ($criteria !== []) {
                    $row['criteria'] = $criteria;
                }
                $out[$id] = $row;
            } else {
                throw new RuntimeException("ai-decisions: question \"{$id}\" has unknown type \"{$type}\"");
            }
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $question
     * @param  array<string,mixed>|null  $wire
     * @return array<string,mixed>
     */
    public static function fromWireAnswer(string $id, array $question, ?array $wire, ?float $minConfidence = null): array
    {
        if ($wire === null) {
            throw new RuntimeException("ai-decisions: the provider returned no answer for question \"{$id}\"");
        }
        $type = (string) ($question['type'] ?? '');
        $wireProbs = is_array($wire['probabilities'] ?? null) ? $wire['probabilities'] : [];
        if ($type === 'choice') {
            $labels = array_keys(is_array($question['criteria'] ?? null) ? $question['criteria'] : []);
            $probabilities = [];
            foreach ($labels as $label) {
                $probabilities[$label] = self::clamp01(self::num($wireProbs[$label] ?? 0));
            }
            $top = $labels[0] ?? '';
            foreach ($labels as $label) {
                if ($probabilities[$label] > ($probabilities[$top] ?? -1)) {
                    $top = $label;
                }
            }
            $choice = is_string($wire['choice'] ?? null) && in_array($wire['choice'], $labels, true) ? $wire['choice'] : $top;
            $answer = [
                'type' => 'choice',
                'choice' => $choice,
                'probabilities' => $probabilities,
                'confidence' => $probabilities[$choice] ?? 0.0,
            ];
        } elseif ($type === 'score') {
            $criteria = is_array($question['criteria'] ?? null) ? array_values($question['criteria']) : [];
            $probabilities = [];
            foreach ($criteria as $i => $_) {
                $probabilities[] = self::clamp01(self::num($wireProbs[(string) $i] ?? ($wireProbs[$i] ?? 0)));
            }
            $level = 0;
            foreach ($probabilities as $i => $p) {
                if ($p > ($probabilities[$level] ?? -1)) {
                    $level = $i;
                }
            }
            $expected = 0.0;
            foreach ($probabilities as $i => $p) {
                $expected += $p * $i;
            }
            $wireScore = $wire['score'] ?? null;
            $score = (is_int($wireScore) || is_float($wireScore)) && is_finite((float) $wireScore) ? (float) $wireScore : $expected;
            $answer = [
                'type' => 'score',
                'score' => $score,
                'level' => $level,
                'probabilities' => $probabilities,
                'confidence' => $probabilities[$level] ?? 0.0,
            ];
        } else {
            $noul = $wire['noul'] ?? null;
            if ((! is_int($noul) && ! is_float($noul)) || ! is_finite((float) $noul)) {
                throw new RuntimeException("ai-decisions: the provider's answer to \"{$id}\" has no noul probability");
            }
            $probability = self::clamp01((float) $noul);
            $answer = [
                'type' => 'yesNo',
                'probability' => $probability,
                'answer' => $probability >= 0.5,
                'confidence' => max($probability, 1.0 - $probability),
            ];
        }
        if ($minConfidence !== null) {
            $answer['lowConfidence'] = $answer['confidence'] < $minConfidence;
        }

        return $answer;
    }

    /**
     * @param  array<string,array<string,mixed>>  $questions
     * @param  array<string,mixed>  $body
     * @return array<string,mixed>
     */
    public static function fromWireResponse(array $questions, array $body, ?float $minConfidence = null): array
    {
        $wireAnswers = is_array($body['answers'] ?? null) ? $body['answers'] : [];
        $answers = [];
        foreach ($questions as $id => $q) {
            $raw = $wireAnswers[$id] ?? null;
            $answers[$id] = self::fromWireAnswer($id, $q, is_array($raw) ? $raw : null, $minConfidence);
        }
        $out = ['answers' => $answers];
        if (is_string($body['model'] ?? null)) {
            $out['model'] = $body['model'];
        }
        if (is_array($body['usage'] ?? null)) {
            $out['usage'] = [
                'inputTokens' => (int) self::num($body['usage']['input_tokens'] ?? 0),
                'outputTokens' => (int) self::num($body['usage']['output_tokens'] ?? 0),
            ];
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $body
     * @param  (callable():array<string,string>)|null  $headersFn
     * @param  (callable(int):void)|null  $sleepMs
     * @return array<string,mixed>
     */
    public static function post(
        ?ClientInterface $client,
        string $url,
        ?string $apiKey,
        ?callable $headersFn,
        array $body,
        string $label,
        int $maxRetries = 3,
        ?callable $sleepMs = null,
        ?int $timeoutMs = null,
    ): array {
        $http = $client ?? new Client;
        $headers = ['content-type' => 'application/json'];
        if ($apiKey !== null && $apiKey !== '') {
            $headers['authorization'] = 'Bearer '.$apiKey;
        }
        if ($headersFn !== null) {
            $headers = array_replace($headers, $headersFn());
        }
        $encoded = json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        $requestOptions = [
            'headers' => $headers,
            'body' => $encoded,
            'http_errors' => false,
        ];
        if ($timeoutMs !== null && $timeoutMs > 0) {
            $requestOptions['timeout'] = $timeoutMs / 1000.0;
        }
        for ($attempt = 0; ; $attempt++) {
            $response = $http->request('POST', $url, $requestOptions);
            $status = $response->getStatusCode();
            $text = (string) $response->getBody();
            if ($status >= 200 && $status < 300) {
                $decoded = json_decode($text, true, flags: JSON_THROW_ON_ERROR);

                return is_array($decoded) ? $decoded : [];
            }
            if (in_array($status, self::RETRYABLE, true) && $attempt < $maxRetries) {
                $retryAfter = $response->getHeaderLine('retry-after');
                $waitMs = (is_numeric($retryAfter) && (float) $retryAfter > 0)
                    ? (int) min((float) $retryAfter * 1000, 10000)
                    : (int) (250 * (2 ** $attempt));
                if ($sleepMs !== null) {
                    $sleepMs($waitMs);
                } else {
                    usleep($waitMs * 1000);
                }

                continue;
            }
            $detail = ($text !== '' && strlen($text) < 300) ? $text : "HTTP {$status}";
            $parsed = json_decode($text, true);
            if (is_array($parsed)) {
                if (is_string($parsed['detail'] ?? null)) {
                    $detail = $parsed['detail'];
                } elseif (is_string($parsed['error']['message'] ?? null)) {
                    $detail = $parsed['error']['message'];
                }
            }
            throw new RuntimeException("{$label} decision request failed ({$status}): {$detail}", $status);
        }
    }

    public static function base64Bytes(string $data): int
    {
        $clean = (string) preg_replace('/\s+/', '', $data);
        $padding = str_ends_with($clean, '==') ? 2 : (str_ends_with($clean, '=') ? 1 : 0);

        return intdiv(strlen($clean) * 3, 4) - $padding;
    }

    private static function num(mixed $v): float
    {
        return (is_int($v) || is_float($v)) && is_finite((float) $v) ? (float) $v : 0.0;
    }

    private static function clamp01(float $v): float
    {
        return max(0.0, min(1.0, $v));
    }
}
