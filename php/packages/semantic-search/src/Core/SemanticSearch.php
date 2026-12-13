<?php

declare(strict_types=1);

namespace Molecule\Core;

use LogicException;

final readonly class SemanticSearch
{
    public function __construct(private AIEmbeddings $embeddings, private AIVectorStore $store) {}

    private function store(): VectorStore
    {
        $provider = $this->store->requireProvider();
        if (! $provider instanceof VectorStore) {
            throw new LogicException('Invalid vector store.');
        }

        return $provider;
    }

    private function embed(string $method, mixed $input): mixed
    {
        $callback = [$this->embeddings->requireProvider(), $method];
        if (! is_callable($callback)) {
            throw new LogicException("Embeddings provider does not support $method.");
        }

        return $callback($input);
    }

    /** @param array{documents:list<array{id:string,text:string,metadata?:array<string,mixed>}>,collection:string,model?:string} $params
     * @return array{indexed:int,dimension:int} */
    public function indexDocuments(array $params): array
    {
        $documents = $params['documents'];
        if (! $documents) {
            return ['indexed' => 0, 'dimension' => 0];
        }
        $this->embeddings->requireProvider();
        $store = $this->store();
        $input = array_column($documents, 'text');
        $vectors = ! empty($params['model']) ? $this->embed('embed', ['input' => $input, 'model' => $params['model']])['embeddings'] : $this->embed('embedDocuments', $input);
        $dimension = count($vectors[0]);
        $collection = $params['collection'];
        if (! in_array($collection, $store->listCollections(), true)) {
            $store->createCollection(['name' => $collection, 'dimension' => $dimension, 'metric' => 'cosine']);
        }
        $records = [];
        foreach ($documents as $i => $doc) {
            $record = ['id' => $doc['id'], 'embedding' => $vectors[$i], 'content' => $doc['text']];
            if (isset($doc['metadata'])) {
                $record['metadata'] = $doc['metadata'];
            }
            $records[] = $record;
        }
        $store->upsert(compact('collection', 'records'));

        return ['indexed' => count($documents), 'dimension' => $dimension];
    }

    /** @param array{collection:string,query:string,model?:string,topK?:int,minScore?:float,filter?:list<array{field:string,operator:string,value:mixed}>} $params
     * @return list<array<string,mixed>> */
    public function search(array $params): array
    {
        $this->embeddings->requireProvider();
        $store = $this->store();
        $embedding = ! empty($params['model']) ? $this->embed('embed', ['input' => $params['query'], 'model' => $params['model']])['embeddings'][0] : $this->embed('embedQuery', $params['query']);
        unset($params['model'],$params['query']);
        $hits = [];
        foreach ($store->query($params + ['embedding' => $embedding]) as $row) {
            $record = $row['record'];
            $hits[] = ['id' => $record['id'], 'score' => $row['score']] + array_intersect_key($record, ['metadata' => 1, 'content' => 1]);
        }

        return $hits;
    }

    /** @param array{collection:string,ids:list<string>} $params */
    public function removeDocuments(array $params): void
    {
        $this->store()->delete($params);
    }
}
