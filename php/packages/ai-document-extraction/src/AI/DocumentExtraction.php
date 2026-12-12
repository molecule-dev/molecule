<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Core\StructuredChat;

final readonly class DocumentExtraction extends StructuredChat
{
    private const string TEMPLATE = <<<'PROMPT'
You are extracting structured data from a document.

{{CONTEXT}}Extract the following fields. Return null for fields you cannot find.

Fields to extract:
{{FIELDS}}

Respond with ONLY a JSON object in this shape:
{
  "data": { "<field_name>": <value or null>, ... },
  "confidence": { "<field_name>": 0.0-1.0, ... },
  "reasoning": "..."
}

Document text:
{{TEXT}}
PROMPT;

    /** @param array<string,mixed> $options
     * @return array<mixed> */
    public function extractFields(array $options): array
    {
        $fields = [];
        foreach ($options['fields'] as $f) {
            $fields[] = '- "'.$f['name'].'" ('.$f['type'].')'.(! empty($f['required']) ? ' (REQUIRED)' : '').': '.$f['description'];
        }
        $context = ! empty($options['context']) ? 'Document context: '.$options['context']."\n\n" : '';
        $prompt = strtr(self::TEMPLATE, ['{{CONTEXT}}' => $context, '{{FIELDS}}' => implode("\n", $fields), '{{TEXT}}' => $options['text']]);

        return self::parse($this->complete($prompt, $options['model'] ?? null, $options['temperature'] ?? 0)) ?? ['data' => new \stdClass, 'reasoning' => 'AI returned malformed JSON'];
    }

    /** @param array<mixed> $result
     * @param list<array<string,mixed>> $fields
     * @return list<string> */
    public static function missingRequiredFields(array $result, array $fields): array
    {
        $data = (array) $result['data'];
        $missing = [];
        foreach ($fields as $f) {
            if (! empty($f['required']) && ! isset($data[$f['name']])) {
                $missing[] = $f['name'];
            }
        }

        return $missing;
    }
}
