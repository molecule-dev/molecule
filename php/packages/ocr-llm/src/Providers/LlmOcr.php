<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\MediaChat;

final readonly class LlmOcr extends MediaChat
{
    private const SYSTEM = <<<'PROMPT'
You are an OCR engine. Transcribe EXACTLY the text visible in the image.
- Output only recognized text: no commentary, no markdown fences, no preamble.
- Preserve reading order (top to bottom, left to right) and original line breaks.
- Transcribe text in its original language and script; do not translate.
- Illegible text becomes a single "?" per unreadable word — never guess a plausible reading.
- If the image contains no text, return an empty response.
PROMPT;

    /** @param array{mimeType:string,data:string} $input
     * @param array<string,mixed>|null $options
     * @return array{text:string,pages:list<array{pageNumber:int,text:string}>} */
    public function recognize(array $input, ?array $options = null): array
    {
        $language = $options['language'] ?? $this->config['language'] ?? null;
        $prompt = 'Transcribe all text in this image.'.($language ? ' The text is expected to be in "'.$language.'" — transcribe it in that language.' : '');
        $text = $this->ask('image', self::SYSTEM, $prompt, $input['mimeType'], $input['data'], $this->config['model'] ?? null, $this->config['temperature'] ?? null);

        return ['text' => $text, 'pages' => [['pageNumber' => 1, 'text' => $text]]];
    }
}
