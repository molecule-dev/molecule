<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\AI;
use Molecule\Core\I18n;
use RuntimeException;

final readonly class LlmSummary
{
    public string $name;

    /** @param array{aiProvider?:string|object,model?:string} $config */
    public function __construct(private AI $ai, private I18n $translator, private array $config = [])
    {
        $this->name = 'llm';
    }

    public static function countWords(string $s): int
    {
        return count(preg_split('/\s+/u', trim($s), flags: PREG_SPLIT_NO_EMPTY) ?: []);
    }

    public static function cleanSummary(string $raw): string
    {
        $s = preg_replace(['~<think(?:ing)?>[\s\S]*?</think(?:ing)?>~i', '/\s+/u'], ['', ' '], $raw) ?? '';
        $s = preg_replace(['/^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*/iu', '/^(?:\*\*|__|["“\'‘])+/u', '/(?:\*\*|__|["”\'’])+$/u'], '', trim($s)) ?? '';

        return trim(preg_replace(['/`([^`]*)`/', '/\*\*([^*]+)\*\*/', '/__([^_]+)__/', '/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/u', '/\[([^\]]+)\]\([^)]*\)/', '/`/'], ['$1', '$1', '$1', '$1$2', '$1', ''], $s) ?? '');
    }

    public static function firstSentences(string $s, int $n): string
    {
        $parts = preg_split('/[.!?]["\')\]”’]*\K\s+(?=["\'(“‘]?[A-Z0-9])/u', $s) ?: [];
        $out = [];
        foreach ($parts as $p) {
            if (count($out) === $n || ! preg_match('/[.!?]["\')\]”’]*$/uD', $p)) {
                break;
            }
            $out[] = $p;
        }

        return implode(' ', $out);
    }

    public static function meetsCap(string $s, ?int $maxWords = null): bool
    {
        if (! preg_match('/[.!?]["\')\]”’]*$/uD', $s) || ($maxWords && self::countWords($s) > $maxWords)) {
            return false;
        }
        $words = preg_split('/\s+/u', preg_replace('/[.!?"\')\]”’]+$/uD', '', $s) ?? '') ?: [];
        $last = strtolower((string) end($words));

        return $last !== '' && ! in_array($last, explode(' ', 'a an the and or but nor of to in on at by for with from into onto as than that which who whose whom is are was were be been its their his her our your my each every this these those so if then'), true);
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public function summarize(array $input): array
    {
        $choice = $this->config['aiProvider'] ?? null;
        $provider = $input['provider'] ?? (is_string($choice) ? $choice : null);
        $ai = is_object($choice) ? $choice : ($provider ? $this->ai->getProviderByName($provider) : $this->ai->requireProvider());
        if (! $ai) {
            throw new RuntimeException($this->translator->t('ai-summarization.error.aiProviderMissing', compact('provider'), ['defaultValue' => 'AI provider "{{provider}}" is not bonded. Bond it before summarizing.']));
        }
        if (! is_callable([$ai, 'chat'])) {
            throw new RuntimeException('AI provider does not implement chat.');
        }
        $format = $input['format'] ?? 'paragraph';
        $cap = $input['maxWords'] ?? null;
        $n = $input['sentences'] ?? ($format === 'tldr' ? 1 : null);
        $capped = $cap || $n;
        $n ??= 1;
        $shape = $n === 1 ? 'one sentence' : "at most $n sentences";
        if ($capped) {
            $target = $cap ? ' of about '.max(5, round($cap * 0.7))." words (never more than $cap)" : '';
            $lines = ["Summarize the user's text in $shape$target, stating what the text does or says."];
        } else {
            $style = match ($format) {
                'bullets' => 'a concise bulleted list','tldr' => 'a single-sentence TL;DR',default => 'a concise paragraph'
            };
            $lines = ["You are an expert summarizer. Produce $style summary of the user's text."];
            if (($input['maxLength'] ?? 0) > 0) {
                $lines[] = 'Keep it to roughly '.$input['maxLength'].' words max.';
            }
        }
        if (! empty($input['focus'])) {
            $lines[] = 'Focus on: '.$input['focus'];
        }
        $lines[] = $capped ? 'Reply with the summary only: no preamble, no label, no quotes, no markdown.' : 'Return only the summary, with no preamble, labels, or commentary.';
        $messages = [['role' => 'user', 'content' => $input['text']]];
        $system = implode("\n", $lines);
        $attempts = max(1, $input['attempts'] ?? 3);
        $usage = [];
        $candidates = [];
        for ($i = 1; $i <= $attempts; $i++) {
            $params = compact('messages', 'system');
            $model = $input['model'] ?? $this->config['model'] ?? null;
            if ($model !== null) {
                $params['model'] = $model;
            }
            if ($capped) {
                $params['maxTokens'] = max(2048, ($cap ?? 60) * 16);
            }
            $params['stream'] = false;
            if (isset($input['signal'])) {
                $params['signal'] = $input['signal'];
            }
            $text = '';
            $tokens = null;
            foreach ($ai->chat($params) as $event) {
                if ($event['type'] === 'text') {
                    $text .= $event['content'];
                } elseif ($event['type'] === 'done') {
                    $tokens = $event['usage'] ?? null;
                } elseif ($event['type'] === 'error') {
                    throw new RuntimeException($this->translator->t('ai-summarization.error.aiFailed', ['message' => $event['message']], ['defaultValue' => 'AI summarization failed: {{message}}']));
                }
            }
            if ($tokens) {
                if (! $usage) {
                    $usage = ['usage' => $tokens];
                } else {
                    foreach (['inputTokens', 'outputTokens'] as $key) {
                        $usage['usage'][$key] += $tokens[$key];
                    }
                }
            }
            if (! $capped) {
                return ['summary' => trim($text)] + $usage;
            }
            $clean = self::cleanSummary($text);
            $kept = self::firstSentences($clean, $n);
            if ($kept !== '') {
                $candidates[] = $kept;
            }
            if (self::meetsCap($kept, $cap)) {
                return ['summary' => $kept, 'withinCap' => true, 'attempts' => $i] + $usage;
            }
            $messages[] = ['role' => 'assistant', 'content' => $clean ?: '(no answer)'];
            $limit = $cap ? " of at most $cap words" : '';
            $messages[] = ['role' => 'user', 'content' => $kept ? 'That is '.self::countWords($kept)." words. Rewrite it as $shape$limit, ending with a full stop. Reply with the summary only." : "Reply with the summary only, as $shape$limit."];
        }
        foreach ($candidates as $candidate) {
            $one = self::firstSentences($candidate, 1);
            if (self::meetsCap($one, $cap)) {
                return ['summary' => $one, 'withinCap' => true, 'attempts' => $attempts] + $usage;
            }
        }
        if (! $candidates) {
            throw new RuntimeException($this->translator->t('ai-summarization.error.noText', compact('attempts'), ['defaultValue' => 'The AI provider returned no usable summary after {{attempts}} attempts.']));
        }
        usort($candidates, static fn ($a, $b) => self::countWords($a) <=> self::countWords($b));

        return ['summary' => $candidates[0], 'withinCap' => false, 'attempts' => $attempts] + $usage;
    }
}
