<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Aws\S3\S3Client;
use GuzzleHttp\Client;
use Molecule\Providers\Connections;
use Molecule\Providers\MemcachedCache;
use Molecule\Providers\RedisCache;
use PDO;
use PhpAmqpLib\Connection\AMQPStreamConnection;
use PhpAmqpLib\Message\AMQPMessage;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Mailer\Transport;
use Symfony\Component\Mime\Email;

final class BackingServicesTest extends TestCase
{
    private string $id;

    protected function setUp(): void
    {
        $this->id = 'php'.bin2hex(random_bytes(10));
    }

    private function database(string $name, string $driver): PDO
    {
        $url = parse_url((string) getenv("MOLECULE_TEST_{$name}_URL"));
        self::assertIsArray($url);
        if (! isset($url['host'],$url['port'])) {
            self::fail('Missing service hostname or port');
        }
        if (! isset($url['user'])) {
            self::fail('Missing database user');
        }
        $db = trim($url['path'] ?? '', '/') ?: 'mysql';

        return new PDO("$driver:host={$url['host']};port={$url['port']};dbname=$db", rawurldecode($url['user']), rawurldecode($url['pass'] ?? ''));
    }

    public function test_postgresql_vector_distance(): void
    {
        $db = $this->database('POSTGRESQL', 'pgsql');
        $db->exec('CREATE EXTENSION IF NOT EXISTS vector');
        $db->exec('CREATE TEMP TABLE documents (embedding vector(2))');
        $db->exec("INSERT INTO documents VALUES ('[1,2]')");
        $statement = $db->query("SELECT embedding <-> '[4,6]' FROM documents");
        self::assertInstanceOf(\PDOStatement::class, $statement);
        self::assertSame(5.0, (float) $statement->fetchColumn());
    }

    public function test_mysql_json(): void
    {
        $db = $this->database('MYSQL', 'mysql');
        $db->exec('CREATE TEMPORARY TABLE documents (data JSON)');
        $db->prepare("INSERT INTO documents VALUES (JSON_OBJECT('id',?))")->execute([$this->id]);
        $statement = $db->query("SELECT data->>'$.id' FROM documents");
        self::assertInstanceOf(\PDOStatement::class, $statement);
        self::assertSame($this->id, $statement->fetchColumn());
    }

    public function test_cache_round_trip(): void
    {
        foreach ([new RedisCache(Connections::redis(...)), new MemcachedCache(Connections::memcached(...))] as $cache) {
            $cache->set($this->id, ['x' => 1], ['ttl' => 60]);
            self::assertSame(['x' => 1], $cache->get($this->id));
            self::assertTrue($cache->delete($this->id));
            self::assertNull($cache->get($this->id));
            $cache->close();
        }
    }

    public function test_rabbitmq_acknowledgement(): void
    {
        $url = parse_url((string) getenv('RABBITMQ_URL'));
        self::assertIsArray($url);
        if (! isset($url['host'],$url['port'])) {
            self::fail('Missing service hostname or port');
        }
        $connection = new AMQPStreamConnection($url['host'], $url['port'], $url['user'] ?? 'guest', $url['pass'] ?? 'guest');
        try {
            $channel = $connection->channel();
            $channel->queue_declare($this->id, false, false, true, true);
            $channel->basic_publish(new AMQPMessage($this->id), '', $this->id);
            $message = $channel->basic_get($this->id);
            self::assertInstanceOf(AMQPMessage::class, $message);
            self::assertSame($this->id, $message->getBody());
            $message->ack();
            self::assertNull($channel->basic_get($this->id));
        } finally {
            $connection->close();
        }
    }

    private function http(string $base, string $key = '', string $value = ''): Client
    {
        return new Client(['base_uri' => $base, 'timeout' => 10, 'headers' => $key !== '' ? [$key => $value] : []]);
    }

    public function test_chroma_nearest_neighbor(): void
    {
        $client = $this->http((string) getenv('MOLECULE_TEST_CHROMA_URL'));
        $collections = '/api/v2/tenants/default_tenant/databases/default_database/collections';
        $created = $client->post($collections, ['json' => ['name' => $this->id]]);
        $path = $collections.'/'.json_decode((string) $created->getBody())->id;
        try {
            $client->post($path.'/add', ['json' => ['ids' => ['first', 'second'], 'embeddings' => [[0.0, 1.0], [1.0, 0.0]]]]);
            $result = $client->post($path.'/query', ['json' => ['query_embeddings' => [[0.0, 1.0]], 'n_results' => 1]]);
            self::assertSame([['first']], json_decode((string) $result->getBody())->ids);
        } finally {
            $client->delete($collections.'/'.$this->id);
        }
    }

    public function test_typesense_document_search(): void
    {
        $client = $this->http('http://127.0.0.1:8108', 'X-TYPESENSE-API-KEY', (string) getenv('TYPESENSE_API_KEY'));
        $client->post('/collections', ['json' => ['name' => $this->id, 'fields' => [['name' => 'title', 'type' => 'string']]]]);
        $path = '/collections/'.$this->id;
        try {
            $client->post($path.'/documents', ['json' => ['id' => $this->id, 'title' => 'molecule']]);
            $result = $client->get($path.'/documents/search?q=molecule&query_by=title');
            self::assertSame($this->id, json_decode((string) $result->getBody())->hits[0]->document->id);
        } finally {
            $client->delete($path);
        }
    }

    public function test_meilisearch_indexing(): void
    {
        $client = $this->http('http://127.0.0.1:7700', 'Authorization', 'Bearer '.getenv('MEILISEARCH_API_KEY'));
        $path = '/indexes/'.$this->id;
        $task = $client->post($path.'/documents', ['json' => [['id' => $this->id, 'title' => 'molecule']]]);
        $uid = json_decode((string) $task->getBody())->taskUid;
        try {
            $deadline = hrtime(true) + 60_000_000_000;
            do {
                $status = json_decode((string) $client->get('/tasks/'.$uid)->getBody())->status;
                if ($status === 'succeeded' || $status === 'failed') {
                    break;
                }
                usleep(100000);
            } while (hrtime(true) < $deadline);
            self::assertSame('succeeded', $status);
            self::assertSame($this->id, json_decode((string) $client->get($path.'/search?q=molecule')->getBody())->hits[0]->id);
        } finally {
            $client->delete($path);
        }
    }

    public function test_minio_object_round_trip(): void
    {
        $client = new S3Client(['version' => 'latest', 'region' => 'us-east-1', 'endpoint' => 'http://127.0.0.1:9000', 'use_path_style_endpoint' => true, 'credentials' => ['key' => getenv('DEPLOY_TARGET_S3_ACCESS_KEY_ID'), 'secret' => getenv('DEPLOY_TARGET_S3_SECRET_ACCESS_KEY')]]);
        $bucket = ['Bucket' => $this->id];
        $object = $bucket + ['Key' => 'fixture.txt'];
        $client->createBucket($bucket);
        try {
            $client->putObject($object + ['Body' => $this->id]);
            self::assertSame($this->id, (string) $client->getObject($object)['Body']);
        } finally {
            $client->deleteObject($object);
            $client->deleteBucket($bucket);
        }
    }

    public function test_mailpit_receives_smtp_message(): void
    {
        $transport = Transport::fromDsn('smtp://127.0.0.1:1025');
        $transport->send((new Email)->from('sender@example.test')->to('receiver@example.test')->subject($this->id)->text($this->id));
        $client = $this->http('http://127.0.0.1:8025');
        $search = $client->get('/api/v1/search', ['query' => ['query' => 'subject:'.$this->id]]);
        $messages = json_decode((string) $search->getBody())->messages;
        self::assertCount(1, $messages);
        self::assertSame($this->id, $messages[0]->Subject);
        $client->delete('/api/v1/messages', ['json' => ['IDs' => [$messages[0]->ID]]]);
    }
}
