<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\AI;
use Molecule\Core\I18n;
use Molecule\Core\MediaChatError;
use Molecule\Core\SemanticSearch;

final readonly class LlmRag
{
    public string $name;

    public function __construct(private SemanticSearch $search, private AI $ai, private I18n $i18n)
    {
        $this->name = 'llm';
    }

    /** @param array{documents:list<array{id:string,text:string,metadata?:array<string,mixed>}>,collection:string,model?:string} $input
     * @return array{indexed:int,dimension:int} */
    public function ingest(array $input): array
    {
        return $this->search->indexDocuments($input);
    }

    /** @param array{collection:string,ids:list<string>} $input */
    public function remove(array $input): void
    {
        $this->search->removeDocuments($input);
    }

    /** @param array{collection:string,query:string,model?:string,provider?:string,topK?:int,minScore?:float,filter?:list<array{field:string,operator:string,value:mixed}>,system?:string,signal?:mixed} $input
     * @return array<string,mixed> */
    public function query(array $input): array
    {
        $search = ['collection' => $input['collection'], 'query' => $input['query'], 'topK' => $input['topK'] ?? 5];
        if (isset($input['filter'])) {
            $search['filter'] = $input['filter'];
        }
        if (isset($input['minScore'])) {
            $search['minScore'] = $input['minScore'];
        }
        $hits = $this->search->search($search);
        $name = $input['provider'] ?? null;
        $provider = $name ? $this->ai->getProviderByName($name) : $this->ai->requireProvider();
        if (! $provider) {
            throw new \LogicException($this->i18n->t('ai-rag.error.aiProviderNotBonded', compact('name'), ['defaultValue' => 'AI provider "{{name}}" is not bonded. Bond it before querying.']));
        }
        if (! is_callable([$provider, 'chat'])) {
            throw new \LogicException('AI provider does not implement chat.');
        }
        $system = ['Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so.'];
        $lines = [];
        foreach ($hits as $index => $hit) {
            $lines[] = '['.($index + 1).'] '.($hit['content'] ?? '');
        }
        if (! $hits) {
            $system[] = 'The context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing.';
        }
        if (! empty($input['system'])) {
            $system[] = $input['system'];
        }
        $context = $hits ? implode("\n\n", $lines) : '(no relevant documents were found)';
        $params = ['system' => implode("\n\n", $system), 'messages' => [['role' => 'user', 'content' => "Context:\n$context\n\nQuestion: ".$input['query']]]];
        foreach (['model', 'signal'] as $key) {
            if (isset($input[$key])) {
                $params[$key] = $input[$key];
            }
        }
        $params['stream'] = false;
        $answer = '';
        $usage = null;
        foreach ($provider->chat($params) as $event) {
            if ($event['type'] === 'text') {
                $answer .= $event['content'];
            }
            if (in_array($event['type'], ['usage', 'done'], true)) {
                $usage = $event['usage'] ?? null;
            }
            if ($event['type'] === 'error') {
                throw new MediaChatError('AI generation failed while producing a grounded answer', $event['errorKey'] ?? null);
            }
        }

        return ['answer' => $answer, 'sources' => $hits] + ($usage === null ? [] : compact('usage'));
    }
}
