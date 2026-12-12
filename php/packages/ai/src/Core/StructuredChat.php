<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract readonly class StructuredChat
{
    public function __construct(private AI $ai) {}

    protected function complete(string $prompt, ?string $model, float $temperature): string
    {
        $params = ['messages' => [['role' => 'user', 'content' => $prompt]], 'temperature' => $temperature];
        if ($model !== null) {
            $params['model'] = $model;
        }
        $raw = '';
        $provider = $this->ai->requireProvider();
        if (! is_callable([$provider, 'chat'])) {
            throw new \LogicException('AI provider does not implement chat.');
        }
        foreach ($provider->chat($params) as $event) {
            if ($event['type'] === 'text') {
                $raw .= $event['content'];
            }
        }

        return $raw;
    }

    /** @return array<mixed>|null */
    protected static function parse(string $raw): ?array
    {
        $body = trim(preg_match('/```(?:json)?\s*([\s\S]*?)```/i', $raw, $m) ? $m[1] : $raw);
        $start = strcspn($body, '[{');
        $end = strrpos($body, ($body[$start] ?? null) === '[' ? ']' : '}');
        $value = json_decode($end !== false && $end > $start ? substr($body, $start, $end - $start + 1) : $body, true);

        return is_array($value) ? $value : null;
    }
}
