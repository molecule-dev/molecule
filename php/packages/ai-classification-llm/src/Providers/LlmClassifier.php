<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\AI;
use Molecule\Core\I18n;
use RuntimeException;

final readonly class LlmClassifier
{
    public string $name;

    public function __construct(private AI $ai, private I18n $translator)
    {
        $this->name = 'llm';
    }

    private function scores(string $raw): object
    {
        $s = trim(preg_match('/```(?:json)?\s*([\s\S]*?)```/i', $raw, $m) ? $m[1] : $raw);
        $start = strpos($s, '{');
        if ($start !== false) {
            $depth = 0;
            $quoted = $escaped = false;
            for ($i = $start,$length = strlen($s); $i < $length; $i++) {
                $ch = $s[$i];
                if ($escaped) {
                    $escaped = false;

                    continue;
                }
                if ($quoted && $ch === '\\') {
                    $escaped = true;

                    continue;
                }
                if ($ch === '"') {
                    $quoted = ! $quoted;
                }
                if ($quoted) {
                    continue;
                }
                if ($ch === '{') {
                    $depth++;
                }
                if ($ch === '}' && --$depth === 0) {
                    $result = json_decode(substr($s, $start, $i - $start + 1));
                    if (is_object($result->scores ?? null)) {
                        return $result->scores;
                    }
                    break;
                }
            }
        }
        throw new RuntimeException($this->translator->t('ai-classification.error.parseFailed', ['snippet' => '[redacted]'], ['defaultValue' => 'AI classification could not parse a JSON scores object from the model output: {{snippet}}']));
    }

    /** @param array<string,mixed> $input
     * @return array<string,mixed> */
    public function classify(array $input): array
    {
        $labels = $input['labels'] ?? null;
        if (! is_array($labels) || ! array_is_list($labels) || ! $labels) {
            throw new RuntimeException($this->translator->t('ai-classification.error.noLabels', null, ['defaultValue' => 'classify() requires a non-empty `labels` array of candidate labels.']));
        }
        $name = $input['provider'] ?? null;
        $ai = $name ? $this->ai->getProviderByName($name) : $this->ai->requireProvider();
        if (! $ai) {
            throw new RuntimeException($this->translator->t('ai-classification.error.aiProviderNotFound', compact('name'), ['defaultValue' => 'AI provider "{{name}}" is not bonded. Bond it before classifying.']));
        }
        if (! is_callable([$ai, 'chat'])) {
            throw new RuntimeException('AI provider does not implement chat.');
        }
        $lines = ['You are a strict text classifier.', 'Classify the text against ONLY the provided candidate labels — never invent new labels.', ! empty($input['multiLabel']) ? 'Multiple labels may apply; score each label independently.' : 'Exactly one label best applies; give the single best label the highest score.'];
        if (! empty($input['instructions'])) {
            $lines[] = 'Additional guidance: '.$input['instructions'];
        }
        $lines[] = 'Respond with ONLY a JSON object of the form {"scores": {"<label>": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.';
        $content = 'Candidate labels: '.json_encode($labels, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)."\n\nText to classify:\n".$input['text'];
        $params = ['messages' => [['role' => 'user', 'content' => $content]], 'system' => implode("\n", $lines)];
        if (isset($input['model'])) {
            $params['model'] = $input['model'];
        }
        $params['temperature'] = 0;
        if (isset($input['signal'])) {
            $params['signal'] = $input['signal'];
        }
        $params['stream'] = false;
        $raw = '';
        $usage = null;
        foreach ($ai->chat($params) as $event) {
            if ($event['type'] === 'text') {
                $raw .= $event['content'];
            } elseif ($event['type'] === 'done') {
                $usage = $event['usage'] ?? null;
            } elseif ($event['type'] === 'error') {
                throw new RuntimeException('The AI provider returned an error');
            }
        }
        $record = $this->scores($raw);
        $out = [];
        foreach ($labels as $label) {
            $v = $record->$label ?? null;
            $score = is_numeric($v) || is_bool($v) ? (float) $v : 0;
            $out[] = ['label' => $label, 'score' => is_finite($score) ? max(0, min(1, $score)) : 0];
        }
        usort($out, static fn ($a, $b) => $b['score'] <=> $a['score']);

        return ['labels' => $out, 'top' => $out[0]['label']] + ($usage === null ? [] : compact('usage'));
    }
}
