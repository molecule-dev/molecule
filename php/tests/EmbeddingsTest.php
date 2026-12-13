<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Molecule\Core\EmbeddingError;
use Molecule\Providers\HostedEmbeddings;
use Molecule\Providers\OpenAIEmbeddings;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class EmbeddingsTest extends TestCase
{
    public function test_openai(): void
    {
        $this->compare('openai', 25);
    }

    public function test_molecule(): void
    {
        $this->compare('molecule', 24);
    }

    private function compare(string $name, int $count): void
    {
        $node = new Process(['node', __DIR__.'/published/embeddings.mjs'], null, ['OPENAI_API_KEY' => false, 'MOLECULE_API_KEY' => false, 'MOLECULE_SERVICES_URL' => false, 'OPENAI_BASE_URL' => false]);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$name];
        self::assertCount($count, $cases);
        foreach ($cases as $case) {
            $mock = new MockHandler;
            $history = $delays = [];
            foreach ($case['requests'] as $req) {
                if (isset($req['response'])) {
                    $mock->append(new Response($req['response']['status'], ['retry-after' => '1.1'], $req['response']['raw']));
                } else {
                    $mock->append(new ConnectException('offline', new Request('POST', $req['url'])));
                }
            }
            $stack = HandlerStack::create($mock);
            $stack->push(Middleware::history($history));
            $client = new Client(['handler' => $stack]);
            try {
                $p = $name === 'molecule' ? new HostedEmbeddings($case['config'], $client) : new OpenAIEmbeddings($case['config'], $client, static function (int $delay) use (&$delays): void {
                    $delays[] = $delay;
                });
                self::assertSame($case['name'], $p->name);
                $method = $case['method'];
                $result = $p->$method($case['params']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (EmbeddingError $e) {
                self::assertArrayHasKey('error', $case);
                self::assertSame($case['error'], [$e->getMessage(), $e->status, $e->errorKey, $e->retryAfterSeconds]);
            }
            self::assertSame($case['delays'], $delays);
            self::assertIsArray($history);
            self::assertCount(count($case['requests']), $history);
            foreach ($case['requests'] as $i => $req) {
                $sent = $history[$i]['request'];
                self::assertSame($req['url'], (string) $sent->getUri());
                self::assertSame($req['method'], $sent->getMethod());
                self::assertSame('manual', $req['redirect']);
                self::assertFalse($history[$i]['options']['allow_redirects']);
                self::assertSame($req['body'], json_decode((string) $sent->getBody(), true, flags: JSON_THROW_ON_ERROR));
                $headers = array_change_key_case($req['headers']);
                foreach (['authorization', 'content-type'] as $header) {
                    self::assertSame($headers[$header] ?? '', $sent->getHeaderLine($header));
                }
            }
        }
    }
}
