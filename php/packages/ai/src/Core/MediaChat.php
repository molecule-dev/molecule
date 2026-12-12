<?php

declare(strict_types=1);

namespace Molecule\Core;

abstract readonly class MediaChat
{
    public string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private AI $ai, protected array $config = [])
    {
        $this->name = 'llm';
    }

    protected function ask(string $kind, string $system, string $prompt, string $media, string $bytes, ?string $model, ?float $temperature): string
    {
        $provider = $this->config['ai'] ?? $this->ai->requireProvider();
        if (! is_object($provider) || ! is_callable([$provider, 'chat'])) {
            throw new \LogicException('AI provider does not implement chat.');
        }
        $tokens = (int) ceil(strlen($bytes) / ($kind === 'audio' ? 64 : 2));
        if (! empty($this->config['instructions'])) {
            $system .= "\n- ".$this->config['instructions'];
        }
        $params = ['system' => $system, 'messages' => [['role' => 'user', 'content' => [['type' => $kind, 'mediaType' => $media, 'data' => base64_encode($bytes)], ['type' => 'text', 'text' => $prompt]]]]];
        if ($model) {
            $params['model'] = $model;
        }
        if ($temperature !== null) {
            $params['temperature'] = $temperature;
        }
        $params['maxTokens'] = $this->config['maxOutputTokens'] ?? max(1024, min(32000, $tokens));
        $text = '';
        foreach ($provider->chat($params) as $event) {
            if ($event['type'] === 'text') {
                $text .= $event['content'];
            } elseif ($event['type'] === 'error') {
                throw new MediaChatError($kind === 'audio' ? 'Transcription model error: '.$event['message'] : 'The OCR model returned an error', $event['errorKey'] ?? null);
            }
        }
        $text = trim($text);

        return preg_match('/^```[a-zA-Z]*\n([\s\S]*?)\n```$/D', $text, $m) ? $m[1] : $text;
    }
}
