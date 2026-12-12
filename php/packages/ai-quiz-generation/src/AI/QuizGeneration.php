<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Core\StructuredChat;

final readonly class QuizGeneration extends StructuredChat
{
    private const string GENERATE_PROMPT = <<<'PROMPT'
Generate a quiz from the following source material.

Requirements:
- {{COUNT}} questions
- Question types: {{TYPES}}
- Difficulty: {{DIFFICULTY}}
- Each question must be answerable from the source

Return ONLY a JSON object:
{
  "source_summary": "1-2 sentence summary of the material",
  "questions": [
    {
      "id": "q1",
      "type": "multiple_choice",
      "prompt": "...",
      "options": ["A", "B", "C", "D"],
      "answer": "B",
      "explanation": "...",
      "difficulty": "medium"
    }
  ]
}

Source:
{{SOURCE}}
PROMPT;

    private const string GRADE_PROMPT = <<<'PROMPT'
Grade these student responses against the answer key.

For each response:
- "correct" — boolean
- "score" — 0..1 (partial credit for short_answer if substantively correct but not exact)
- "feedback" — 1-2 sentences explaining the grade

Return ONLY a JSON array:
[{"question_id": "q1", "submitted": "...", "correct": true, "score": 1.0, "feedback": "..."}]

Answer key:
{{ANSWER_KEY}}

Student responses:
{{RESPONSES}}
PROMPT;

    /** @param array<string,mixed> $options
     * @return array<mixed> */
    public function generateQuiz(array $options): array
    {
        $prompt = strtr(self::GENERATE_PROMPT, ['{{COUNT}}' => (string) ($options['questionCount'] ?? 5), '{{TYPES}}' => implode(', ', $options['types'] ?? ['multiple_choice', 'short_answer']), '{{DIFFICULTY}}' => $options['difficulty'] ?? 'medium', '{{SOURCE}}' => $options['source']]);

        return self::parse($this->complete($prompt, $options['model'] ?? null, 0.3)) ?? ['questions' => []];
    }

    /** @param array<mixed> $data */
    private static function pretty(array $data): string
    {
        return preg_replace_callback('/^ +/m', static fn ($m) => str_repeat(' ', intdiv(strlen($m[0]), 2)), json_encode($data, JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_LINE_TERMINATORS)) ?? throw new \RuntimeException('Quiz serialization failed');
    }

    /** @param array<string,mixed> $options
     * @return array<string,mixed> */
    public function gradeResponses(array $options): array
    {
        $key = [];
        foreach ($options['quiz']['questions'] as $question) {
            $entry = [];
            foreach (['id', 'type', 'prompt', 'answer', 'options'] as $field) {
                if (array_key_exists($field, $question)) {
                    $entry[$field] = $question[$field];
                }
            }
            $key[] = $entry;
        }
        $prompt = strtr(self::GRADE_PROMPT, ['{{ANSWER_KEY}}' => self::pretty($key), '{{RESPONSES}}' => self::pretty($options['responses'])]);
        $responses = self::parse($this->complete($prompt, $options['model'] ?? null, 0.3)) ?? [];
        $earned = array_sum(array_column($responses, 'score'));
        $total = count($key);

        return compact('responses', 'total') + ['earned' => floor($earned * 100 + 0.5) / 100, 'percentage' => $total ? (int) floor($earned / $total * 100 + 0.5) : 0];
    }
}
