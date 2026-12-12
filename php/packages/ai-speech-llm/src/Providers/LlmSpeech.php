<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\MediaChat;

final readonly class LlmSpeech extends MediaChat
{
    private const SYSTEM = <<<'PROMPT'
You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.
- Output only the transcript: no commentary, no markdown fences, no preamble.
- Transcribe in the language spoken; do not translate, summarize or correct the speaker.
- Inaudible words become a single "?" each — never guess a plausible word.
- If the audio contains no speech, return an empty response.
PROMPT;

    public static function audioMediaType(?string $filename = null): string
    {
        $parts = explode('.', strtolower($filename ?? ''));

        return match (end($parts)) {
            'mp3','mpga','mpeg' => 'audio/mpeg','m4a','mp4' => 'audio/mp4','aac' => 'audio/aac','ogg','oga','opus' => 'audio/ogg','webm' => 'audio/webm','flac' => 'audio/flac',default => 'audio/wav'
        };
    }

    /** @return array<string,mixed>|null */
    public static function parseSpeakerLines(string $transcript): ?array
    {
        $segments = [];
        $found = false;
        foreach (explode("\n", $transcript) as $line) {
            $line = trim($line);
            if ($line === '') {
                continue;
            }
            if (preg_match('/^\**\s*speaker[_\s-]?(\d+)\s*\**\s*:\s*(.*)$/i', $line, $m)) {
                $found = true;
                $segments[] = ['id' => count($segments), 'start' => 0, 'end' => 0, 'text' => trim($m[2]), 'speaker' => 'speaker_'.(int) $m[1]];
            } elseif ($segments) {
                $segments[count($segments) - 1]['text'] .= ' '.$line;
            } else {
                $segments[] = ['id' => 0, 'start' => 0, 'end' => 0, 'text' => $line];
            }
        }

        return $found ? ['segments' => $segments, 'text' => implode("\n", array_column($segments, 'text'))] : null;
    }

    /** @param array<string,mixed> $params
     * @return array<string,mixed> */
    public function transcribe(array $params): array
    {
        $format = $params['responseFormat'] ?? 'json';
        if (in_array($format, ['srt', 'vtt'], true)) {
            throw new \InvalidArgumentException("The llm speech provider cannot produce '$format' — a chat model returns no timings");
        }
        $lang = $params['language'] ?? $this->config['language'] ?? null;
        $system = self::SYSTEM;
        if (! empty($params['diarize'])) {
            $system .= "\n".'- Label who is speaking: start every line with "speaker_<n>: " where speakers are numbered 0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes.';
            if (! empty($params['maxSpeakers'])) {
                $system .= "\n- There are at most ".$params['maxSpeakers'].' speakers.';
            }
        }
        $prompt = 'Transcribe this audio.'.($lang ? ' The speech is expected to be in "'.$lang.'".' : '').(! empty($params['prompt']) ? ' Context and spellings to expect: '.$params['prompt'] : '');
        $text = $this->ask('audio', $system, $prompt, self::audioMediaType($params['filename'] ?? null), $params['audio'], $params['model'] ?? $this->config['model'] ?? null, $params['temperature'] ?? null);
        $result = compact('text');
        if (! empty($params['diarize']) && ($parsed = self::parseSpeakerLines($text))) {
            $result = ['text' => $parsed['text'], 'segments' => $parsed['segments']];
        }
        if ($lang) {
            $result['language'] = $lang;
        }

        return $result;
    }
}
