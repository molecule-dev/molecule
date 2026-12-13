<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Normalizer;

final class Overlap
{
    private const int SIZE = 3;

    /** @return list<string> */
    private function words(string $text): array
    {
        $text = Normalizer::normalize($text, Normalizer::FORM_KC);
        if ($text === false) {
            throw new \InvalidArgumentException('Invalid UTF-8');
        }
        $plain = preg_replace(['~!?\[([^\]]*)\]\([^)]*\)~u', '~https?://\S+~u'], ['$1', ' '], $text);
        preg_match_all('/[\p{L}\p{N}]+/u', mb_strtolower($plain ?? ''), $matches);

        return $matches[0];
    }

    /** @param list<string> $words
     * @return \Generator<int,string> */
    private function shingles(array $words): \Generator
    {
        for ($i = 0; $i + self::SIZE <= count($words); $i++) {
            yield $i => implode(' ', array_slice($words, $i, self::SIZE));
        }
    }

    /** @param array{sessions:list<array<string,mixed>>,paragraphs:list<string>,options?:array{minAiShare?:float}} $input
     * @return array<string,mixed> */
    public function attribute(array $input): array
    {
        $ai = $user = $texts = $sources = [];
        foreach ($input['sessions'] as $si => $session) {
            $prompt = null;
            foreach ($session['turns'] as $ti => $turn) {
                $isUser = $turn['role'] === 'user';
                if ($isUser) {
                    $prompt = $turn['text'];
                }
                $key = "$si:$ti";
                $sources[$key] = array_filter(['prompt' => $prompt, 'model' => $turn['model'] ?? $session['model'] ?? null, 'source' => ['session' => $si, 'turn' => $ti]], static fn ($v) => $v !== null);
                $parts = [$turn['text']];
                if ($turn['role'] === 'assistant') {
                    $parts = array_merge($parts, array_column($turn['files'] ?? [], 'text'));
                }
                foreach ($parts as $part) {
                    $ws = $this->words($part);
                    if (! $ws) {
                        continue;
                    }
                    $texts[] = [' '.implode(' ', $ws).' ', $isUser ? null : $key];
                    foreach ($this->shingles($ws) as $sh) {
                        if ($isUser) {
                            $user[$sh] = true;
                        } else {
                            $ai[$sh][$key] = true;
                        }
                    }
                }
            }
        }
        $paragraphs = $prompts = [];
        $total = $attributed = 0;
        foreach ($input['paragraphs'] as $index => $text) {
            $ws = $this->words($text);
            $words = count($ws);
            $total += $words;
            $votes = $written = $original = [];
            if ($words > 0 && $words < self::SIZE) {
                $needle = ' '.implode(' ', $ws).' ';
                foreach ($texts as [$body,$key]) {
                    if (! str_contains($body, $needle)) {
                        continue;
                    }
                    if ($key === null) {
                        $votes = [];
                        break;
                    }
                    $votes[$key] = ($votes[$key] ?? 0) + 1;
                }
                $aiWords = $votes ? $words : 0;
            } else {
                foreach ($this->shingles($ws) as $i => $sh) {
                    foreach ($ai[$sh] ?? [] as $key => $unused) {
                        $votes[$key] = ($votes[$key] ?? 0) + 1;
                    }
                    for ($j = $i; $j < $i + self::SIZE; $j++) {
                        if (isset($ai[$sh])) {
                            $written[$j] = true;
                        }
                        if (isset($user[$sh])) {
                            $original[$j] = true;
                        }
                    }
                }
                $aiWords = count(array_diff_key($written, $original));
            }
            $row = ['index' => $index, 'origin' => 'human', 'words' => $words, 'aiWords' => $aiWords];
            if ($votes && $aiWords / $words >= ($input['options']['minAiShare'] ?? 0.5)) {
                $best = array_key_first($votes);
                $score = [];
                foreach ($votes as $key => $count) {
                    $candidate = [$count, ...array_values($sources[$key]['source'])];
                    if ($candidate > $score) {
                        $score = $candidate;
                        $best = $key;
                    }
                }
                $row['origin'] = 'ai';
                $row += $sources[$best];
                $attributed += $words;
                if (isset($row['prompt']) && $row['prompt'] !== '' && ! in_array($row['prompt'], $prompts, true)) {
                    $prompts[] = $row['prompt'];
                }
            }
            $paragraphs[] = $row;
        }

        return ['paragraphs' => $paragraphs, 'words' => $total, 'aiWords' => $attributed, 'aiShare' => $total ? $attributed / $total : 0, 'prompts' => $prompts];
    }
}
