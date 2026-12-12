<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Core\ChatTranscript;
use Molecule\Providers;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class TranscriptTest extends TestCase
{
    public function test_aider(): void
    {
        $this->compare(new Providers\AiderTranscript);
    }

    public function test_codex(): void
    {
        $this->compare(new Providers\CodexTranscript);
    }

    public function test_copilot_chat(): void
    {
        $this->compare(new Providers\CopilotTranscript);
    }

    public function test_opencode(): void
    {
        $this->compare(new Providers\OpenCodeTranscript);
    }

    public function test_claude_code(): void
    {
        $this->compare(new Providers\ClaudeCodeTranscript);
    }

    public function test_cline(): void
    {
        $this->compare(new Providers\ClineTranscript);
    }

    public function test_pi(): void
    {
        $this->compare(new Providers\PiTranscript);
    }

    public function test_gemini_cli(): void
    {
        $this->compare(new Providers\GeminiTranscript);
    }

    public function test_autodetect(): void
    {
        $this->compare(new Providers\AutoTranscript);
    }

    public function test_cursor(): void
    {
        $this->compare(new Providers\CursorTranscript);
    }

    public function test_markdown(): void
    {
        $this->compare(new Providers\MarkdownTranscript);
    }

    public function test_ide(): void
    {
        $this->compare(new Providers\IdeTranscript);
    }

    private function compare(ChatTranscript $provider): void
    {
        $node = new Process(['node', __DIR__.'/published/transcript.mjs', $provider->format]);
        $c = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($c['format'], $provider->format);
        self::assertSame($c['label'], $provider->label);
        $reads = 0;
        $errors = 0;
        foreach ($c['cases'] as $case) {
            self::assertSame($case['detect'], $provider->detect($case['input']));
            try {
                $result = $provider->read($case['input']);
                self::assertArrayHasKey('result', $case);
                self::assertEquals($case['result'], $result);
                $reads++;
            } catch (\RuntimeException $error) {
                self::assertArrayHasKey('error', $case);
                self::assertSame($case['error'], $error->getMessage());
                $errors++;
            }
        }
        self::assertGreaterThan(0, $reads);
        self::assertGreaterThan(0, $errors);
    }
}
