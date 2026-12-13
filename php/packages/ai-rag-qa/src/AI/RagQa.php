<?php

declare(strict_types=1);

namespace Molecule\AI;

use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\AIEmbeddings;
use Molecule\Core\AIVectorStore;
use RuntimeException;

final readonly class RagQa
{
    public const string DEFAULT_GROUND_PROMPT = "You are a helpful assistant answering questions using ONLY the provided context.\n\nIf the answer is not in the context, say \"I don't know based on the provided sources.\"\n\nCite source excerpts by their [number] in the answer when relevant.\n\nContext:\n{{CONTEXT}}\n\nQuestion: {{QUESTION}}\n\nAnswer:";

    public function __construct(private Bonds $bonds) {}

    /**
     * @param  array{maxChars?:int,overlap?:int,preferParagraphs?:bool}  $opts
     * @return list<string>
     */
    public static function chunkText(string $text, array $opts = []): array
    {
        $maxChars = (int) ($opts['maxChars'] ?? 1000);
        $overlap = (int) ($opts['overlap'] ?? 200);
        $preferParagraphs = ($opts['preferParagraphs'] ?? true) !== false;
        $length = strlen($text);
        if ($length <= $maxChars) {
            return [$text];
        }
        $out = [];
        $cursor = 0;
        while ($cursor < $length) {
            $end = min($cursor + $maxChars, $length);
            if ($end < $length) {
                $paraEnd = $preferParagraphs ? self::lastIndexOf($text, "\n\n", $end) : -1;
                $sentenceEnd = max(
                    self::lastIndexOf($text, '. ', $end),
                    self::lastIndexOf($text, '! ', $end),
                    self::lastIndexOf($text, '? ', $end),
                );
                $half = $cursor + ($maxChars / 2);
                if ($paraEnd > $half) {
                    $end = $paraEnd;
                } elseif ($sentenceEnd > $half) {
                    $end = $sentenceEnd + 1;
                }
            }
            $piece = trim(substr($text, $cursor, $end - $cursor));
            if ($piece !== '') {
                $out[] = $piece;
            }
            if ($end >= $length) {
                break;
            }
            $cursor = max($end - $overlap, $cursor + 1);
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $opts
     * @return list<string>
     */
    public function indexDocument(array $opts): array
    {
        $embeddings = (new AIEmbeddings($this->bonds))->requireProvider();
        $vectors = (new AIVectorStore($this->bonds))->requireProvider();
        $docId = (string) $opts['documentId'];
        $rawChunks = self::chunkText((string) $opts['text'], is_array($opts['chunking'] ?? null) ? $opts['chunking'] : []);
        if ($rawChunks === []) {
            return [];
        }
        $baseMeta = is_array($opts['metadata'] ?? null) ? $opts['metadata'] : [];
        $chunks = [];
        $texts = [];
        foreach ($rawChunks as $i => $chunkText) {
            $chunks[] = [
                'id' => "{$docId}::{$i}",
                'text' => $chunkText,
                'metadata' => array_replace($baseMeta, ['document_id' => $docId, 'chunk_index' => $i]),
            ];
            $texts[] = $chunkText;
        }
        $vectorList = self::call($embeddings, 'embedDocuments', $texts);
        $records = [];
        foreach ($chunks as $i => $chunk) {
            $records[] = [
                'id' => $chunk['id'],
                'embedding' => $vectorList[$i],
                'content' => $chunk['text'],
                'metadata' => $chunk['metadata'],
            ];
        }
        self::call($vectors, 'upsert', ['collection' => (string) $opts['collection'], 'records' => $records]);

        return array_map(static fn (array $c): string => $c['id'], $chunks);
    }

    /** @param array<string,mixed> $opts */
    public function deleteDocument(array $opts): void
    {
        $vectors = (new AIVectorStore($this->bonds))->requireProvider();
        $docId = (string) $opts['documentId'];
        $max = (int) ($opts['maxChunks'] ?? 1000);
        $ids = [];
        for ($i = 0; $i < $max; $i++) {
            $ids[] = "{$docId}::{$i}";
        }
        self::call($vectors, 'delete', ['collection' => (string) $opts['collection'], 'ids' => $ids]);
    }

    /**
     * @param  array<string,mixed>  $opts
     * @return list<array<string,mixed>>
     */
    public function retrieve(array $opts): array
    {
        $embeddings = (new AIEmbeddings($this->bonds))->requireProvider();
        $vectors = (new AIVectorStore($this->bonds))->requireProvider();
        $queryVector = self::call($embeddings, 'embedQuery', (string) $opts['query']);
        $queryOpts = [
            'collection' => (string) $opts['collection'],
            'embedding' => $queryVector,
            'topK' => (int) ($opts['topK'] ?? 5),
        ];
        if (array_key_exists('filter', $opts)) {
            $queryOpts['filter'] = $opts['filter'];
        }
        $hits = self::call($vectors, 'query', $queryOpts);
        $out = [];
        foreach ($hits as $hit) {
            $row = [
                'id' => $hit['record']['id'],
                'text' => $hit['record']['content'] ?? '',
                'score' => $hit['score'],
            ];
            if (array_key_exists('metadata', $hit['record'])) {
                $row['metadata'] = $hit['record']['metadata'];
            }
            $out[] = $row;
        }

        return $out;
    }

    /**
     * @param  array<string,mixed>  $opts
     * @return array<string,mixed>
     */
    public function answerQuestion(array $opts): array
    {
        $retrieveOpts = [
            'collection' => (string) $opts['collection'],
            'query' => (string) $opts['question'],
            'topK' => (int) ($opts['topK'] ?? 5),
        ];
        if (array_key_exists('filter', $opts)) {
            $retrieveOpts['filter'] = $opts['filter'];
        }
        $sources = $this->retrieve($retrieveOpts);
        if ($sources === []) {
            return [
                'answer' => "I don't know based on the provided sources.",
                'sources' => [],
            ];
        }
        $parts = [];
        foreach ($sources as $i => $source) {
            $parts[] = '['.($i + 1).'] '.$source['text'];
        }
        $context = implode("\n\n", $parts);
        $template = (string) ($opts['promptTemplate'] ?? self::DEFAULT_GROUND_PROMPT);
        $prompt = str_replace(['{{CONTEXT}}', '{{QUESTION}}'], [$context, (string) $opts['question']], $template);
        $ai = (new AI($this->bonds))->requireProvider();
        $chatParams = [
            'messages' => [['role' => 'user', 'content' => $prompt]],
            'temperature' => $opts['temperature'] ?? 0.2,
        ];
        if (isset($opts['model'])) {
            $chatParams['model'] = $opts['model'];
        }
        $answer = '';
        $stream = self::call($ai, 'chat', $chatParams);
        if (is_iterable($stream)) {
            foreach ($stream as $event) {
                if (is_array($event) && ($event['type'] ?? null) === 'text') {
                    $answer .= (string) ($event['content'] ?? '');
                }
            }
        }

        return [
            'answer' => $answer,
            'sources' => $sources,
            'contextTokens' => (int) round(strlen($context) / 4),
        ];
    }

    private static function lastIndexOf(string $haystack, string $needle, int $maxPos): int
    {
        $slice = substr($haystack, 0, min(strlen($haystack), $maxPos + strlen($needle)));
        $pos = strrpos($slice, $needle);

        return $pos === false ? -1 : $pos;
    }

    private static function call(object $provider, string $method, mixed ...$args): mixed
    {
        $fn = [$provider, $method];
        if (! is_callable($fn)) {
            throw new RuntimeException("Provider does not implement {$method}");
        }

        return $fn(...$args);
    }
}
