<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Core\StructuredChat;

final readonly class EmailComposer extends StructuredChat
{
    private const string PROMPT_TEMPLATE = <<<'PROMPT'
You are drafting an email on behalf of {{SENDER}}.

Brief: {{BRIEF}}
Audience: {{AUDIENCE}}
Tone: {{TONE_LABEL}} — {{TONE}}
Length: {{LENGTH_LABEL}} — {{LENGTH}}
{{REPLY_BLOCK}}
Respond with ONLY a JSON object:
{
  "subject": "...",
  "body": "...",
  "reasoning": "..."
}

Body should be the email text (no headers). Use \n for line breaks. End with the sender's name if a sender was specified.
PROMPT;

    private const array LENGTH = [
        'short' => '3–5 sentences, no fluff',
        'medium' => '1–2 short paragraphs',
        'long' => '2–4 paragraphs, with context and a clear ask',
    ];

    private const array TONE = [
        'professional' => 'measured, neutral, polite',
        'friendly' => 'warm, conversational, first names',
        'concise' => 'bullet-pointed when helpful, direct, no preamble',
        'persuasive' => 'lead with value, anticipate objections',
        'apologetic' => 'acknowledges the issue early, owns it, offers remediation',
        'enthusiastic' => 'energetic but not over-the-top',
    ];

    /** @param array<string,mixed> $options
     * @return array<mixed> */
    public function composeEmail(array $options): array
    {
        $tone = $options['tone'] ?? 'professional';
        $length = $options['length'] ?? 'medium';
        $reply = $options['inReplyTo'] ?? null;
        $block = $reply === null ? '' : "\nThis is a REPLY to the following message:\nFrom: ".($reply['from'] ?? '(unknown)')."\nSubject: ".($reply['subject'] ?? '(no subject)')."\n".$reply['body']."\n";
        $prompt = strtr(self::PROMPT_TEMPLATE, ['{{SENDER}}' => $options['senderName'] ?? 'the user', '{{BRIEF}}' => $options['brief'], '{{AUDIENCE}}' => $options['audience'] ?? 'a general professional audience', '{{TONE_LABEL}}' => $tone, '{{TONE}}' => self::TONE[$tone], '{{LENGTH_LABEL}}' => $length, '{{LENGTH}}' => self::LENGTH[$length], '{{REPLY_BLOCK}}' => $block]);
        $raw = $this->complete($prompt, $options['model'] ?? null, 0.4);

        return self::parse($raw) ?? ['subject' => '(draft failed)', 'body' => $raw, 'reasoning' => 'malformed JSON'];
    }
}
