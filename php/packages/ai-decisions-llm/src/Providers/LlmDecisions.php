<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\AI\ChatProvider;
use Molecule\Bonds;
use Molecule\Core\AI;
use RuntimeException;

final readonly class LlmDecisions
{
    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private Bonds $bonds, private array $config = [])
    {
        $this->name = 'llm';
    }

    public static function extractJsonObject(string $raw): ?string
    {
        $s = trim($raw);
        if (preg_match('/```(?:json)?\s*([\s\S]*?)```/i', $s, $m) === 1) {
            $s = trim($m[1]);
        }
        $start = strpos($s, '{');
        if ($start === false) {
            return null;
        }
        $depth = 0;
        $inString = false;
        $escaped = false;
        $len = strlen($s);
        for ($i = $start; $i < $len; $i++) {
            $ch = $s[$i];
            if ($escaped) {
                $escaped = false;

                continue;
            }
            if ($inString) {
                if ($ch === '\\') {
                    $escaped = true;
                } elseif ($ch === '"') {
                    $inString = false;
                }

                continue;
            }
            if ($ch === '"') {
                $inString = true;
            } elseif ($ch === '{') {
                $depth++;
            } elseif ($ch === '}') {
                $depth--;
                if ($depth === 0) {
                    return substr($s, $start, $i - $start + 1);
                }
            }
        }

        return null;
    }

    /**
     * @param  array<string,mixed>  $input
     * @return array<string,mixed>
     */
    public function decide(array $input): array
    {
        if (! array_key_exists('state', $input) || $input['state'] === null) {
            throw new RuntimeException('ai-decisions: decide() requires a `state`');
        }
        $questions = is_array($input['questions'] ?? null) ? $input['questions'] : [];
        if ($questions === []) {
            throw new RuntimeException('ai-decisions: decide() requires at least one question');
        }

        $aiCore = new AI($this->bonds);
        $configured = $this->config['aiProvider'] ?? null;
        if (is_object($configured)) {
            $ai = $configured;
        } elseif (is_string($configured) && $configured !== '') {
            $ai = $aiCore->getProviderByName($configured);
            if ($ai === null) {
                throw new RuntimeException("ai-decisions-llm: AI provider \"{$configured}\" is not bonded");
            }
        } else {
            $ai = $aiCore->requireProvider();
        }
        if (! $ai instanceof ChatProvider) {
            throw new RuntimeException('ai-decisions-llm: bonded AI provider does not implement ChatProvider');
        }

        $system = implode("\n", [
            'You answer typed questions about a piece of state with calibrated probabilities.',
            'Use ONLY the given option keys and level indexes. Probabilities within one question sum to 1.',
            'Respond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.',
        ]);
        $state = is_string($input['state'])
            ? $input['state']
            : json_encode($input['state'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        $images = is_array($input['images'] ?? null) ? array_values($input['images']) : [];
        $userParts = ['State:', $state];
        if ($images !== []) {
            $userParts[] = '';
            $userParts[] = 'The '.count($images).' attached image(s) are part of the state.';
        }
        $userParts[] = '';
        $userParts[] = 'Questions:';
        foreach ($questions as $id => $q) {
            $userParts[] = self::describeQuestion((string) $id, $q);
        }
        $userText = implode("\n", $userParts);
        if ($images !== []) {
            $content = [];
            foreach ($images as $image) {
                $content[] = ['type' => 'image', 'mediaType' => $image['mimeType'], 'data' => $image['data']];
            }
            $content[] = ['type' => 'text', 'text' => $userText];
        } else {
            $content = $userText;
        }

        $params = [
            'messages' => [['role' => 'user', 'content' => $content]],
            'system' => $system,
            'stream' => false,
        ];
        $model = $input['model'] ?? ($this->config['model'] ?? null);
        if ($model !== null) {
            $params['model'] = $model;
        }
        if (array_key_exists('temperature', $this->config) && $this->config['temperature'] !== null) {
            $params['temperature'] = $this->config['temperature'];
        }

        $text = '';
        $usage = null;
        foreach ($ai->chat($params) as $event) {
            if (($event['type'] ?? null) === 'text') {
                $text .= (string) ($event['content'] ?? '');
            } elseif (($event['type'] ?? null) === 'done') {
                $usage = is_array($event['usage'] ?? null) ? $event['usage'] : null;
            } elseif (($event['type'] ?? null) === 'error') {
                throw new RuntimeException((string) ($event['message'] ?? 'AI error'));
            }
        }

        $json = self::extractJsonObject($text);
        $parsed = $json !== null ? json_decode($json, true) : null;
        if (! is_array($parsed)) {
            throw new RuntimeException('ai-decisions-llm: could not parse a JSON answer object from the model output: '.substr($text, 0, 200));
        }

        $minConfidence = isset($input['minConfidence']) && is_numeric($input['minConfidence']) ? (float) $input['minConfidence'] : null;
        $answers = [];
        foreach ($questions as $id => $q) {
            $answers[(string) $id] = self::toAnswer((string) $id, $q, $parsed[$id] ?? null, $minConfidence);
        }
        $result = ['answers' => $answers];
        if ($usage !== null) {
            $result['usage'] = [
                'inputTokens' => (int) ($usage['inputTokens'] ?? 0),
                'outputTokens' => (int) ($usage['outputTokens'] ?? 0),
            ];
        }

        return $result;
    }

    /** @param array<string,mixed> $q */
    private static function describeQuestion(string $id, array $q): string
    {
        $idJson = json_encode($id, JSON_THROW_ON_ERROR);
        if (($q['type'] ?? null) === 'choice') {
            $opts = [];
            foreach ($q['criteria'] as $k => $v) {
                $opts[] = '    - '.json_encode((string) $k, JSON_THROW_ON_ERROR).': '.$v;
            }

            return "- {$idJson} (pick exactly one option): {$q['instructions']}\n  Options:\n".implode("\n", $opts)."\n  Answer: {\"probabilities\": {<every option key>: <0..1>}}";
        }
        if (($q['type'] ?? null) === 'score') {
            $levels = [];
            foreach (array_values($q['criteria']) as $i => $v) {
                $levels[] = "    {$i}: {$v}";
            }

            return "- {$idJson} (rate on an ordered scale, lowest first): {$q['instructions']}\n  Levels:\n".implode("\n", $levels)."\n  Answer: {\"probabilities\": [<one 0..1 per level, in order>]}";
        }
        $yes = ! empty($q['criteria']['yes']) ? ' Yes means: '.$q['criteria']['yes'].'.' : '';
        $no = ! empty($q['criteria']['no']) ? ' No means: '.$q['criteria']['no'].'.' : '';

        return "- {$idJson} (how likely is this statement true): {$q['instructions']}{$yes}{$no}\n  Answer: {\"probability\": <0..1>}";
    }

    /**
     * @param  array<string,mixed>  $q
     * @return array<string,mixed>
     */
    private static function toAnswer(string $id, array $q, mixed $raw, ?float $minConfidence): array
    {
        if (! is_array($raw)) {
            throw new RuntimeException("ai-decisions-llm: the model returned no answer for question \"{$id}\"");
        }
        $type = (string) ($q['type'] ?? '');
        if ($type === 'choice') {
            $labels = array_map(static fn (int|string $k): string => (string) $k, array_keys($q['criteria']));
            $rec = is_array($raw['probabilities'] ?? null) ? $raw['probabilities'] : [];
            $ps = self::normalize(array_map(static fn (string $l): float => self::num($rec[$l] ?? 0), $labels));
            $probabilities = [];
            $best = 0;
            foreach ($labels as $i => $l) {
                $probabilities[$l] = $ps[$i];
                if ($ps[$i] > $ps[$best]) {
                    $best = $i;
                }
            }
            $answer = ['type' => 'choice', 'choice' => $labels[$best], 'probabilities' => $probabilities, 'confidence' => $ps[$best]];
        } elseif ($type === 'score') {
            $arr = is_array($raw['probabilities'] ?? null) ? array_values($raw['probabilities']) : [];
            $ps = self::normalize(array_map(static fn (int $i): float => self::num($arr[$i] ?? 0), array_keys(array_values($q['criteria']))));
            $level = 0;
            $score = 0.0;
            foreach ($ps as $i => $p) {
                if ($p > $ps[$level]) {
                    $level = $i;
                }
                $score += $p * $i;
            }
            $answer = ['type' => 'score', 'score' => $score, 'level' => $level, 'probabilities' => $ps, 'confidence' => $ps[$level]];
        } else {
            if (! array_key_exists('probability', $raw)) {
                throw new RuntimeException("ai-decisions-llm: the model's answer to \"{$id}\" has no probability");
            }
            $p = self::num($raw['probability']);
            $answer = ['type' => 'yesNo', 'probability' => $p, 'answer' => $p >= 0.5, 'confidence' => max($p, 1.0 - $p)];
        }
        if ($minConfidence !== null) {
            $answer['lowConfidence'] = $answer['confidence'] < $minConfidence;
        }

        return $answer;
    }

    private static function num(mixed $v): float
    {
        if (! is_numeric($v)) {
            return 0.0;
        }
        $n = (float) $v;

        return is_finite($n) ? max(0.0, min(1.0, $n)) : 0.0;
    }

    /**
     * @param  list<float>  $ps
     * @return list<float>
     */
    private static function normalize(array $ps): array
    {
        $sum = array_sum($ps);
        $count = count($ps);
        if ($count === 0) {
            return [];
        }

        return $sum > 0.0
            ? array_map(static fn (float $p): float => $p / $sum, $ps)
            : array_fill(0, $count, 1.0 / $count);
    }
}
