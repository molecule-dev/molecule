<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\ChatTranscript;

final class AutoTranscript extends ChatTranscript
{
    public string $format {get => 'autodetect'; }

    public string $label {get => implode(', ', array_map(static fn (ChatTranscript $r) => $r->label, $this->readers)); }

    /** @param list<ChatTranscript> $readers */
    public function __construct(private readonly array $readers = [
        new ClaudeCodeTranscript, new CodexTranscript, new IdeTranscript, new GeminiTranscript,
        new ClineTranscript, new OpenCodeTranscript, new PiTranscript, new CopilotTranscript,
        new CursorTranscript, new AiderTranscript, new MarkdownTranscript,
    ]) {}

    public function detect(array $input): bool
    {
        return array_any($this->readers, static fn (ChatTranscript $r) => $r->detect($input));
    }

    public function read(array $input): array
    {
        foreach ($this->readers as $reader) {
            if ($reader->detect($input)) {
                return $reader->read($input);
            }
        }
        throw new \RuntimeException('No transcript reader recognizes '.($input['fileName'] ?? 'this file').'. Readers tried: '.$this->label.'.');
    }
}
