<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\Http;
use Molecule\Core\HttpClient;
use Molecule\Core\HttpError;
use Molecule\Providers\AxiosClient;
use Molecule\Providers\FetchClient;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class HttpClientTest extends TestCase
{
    public function test_default(): void
    {
        $this->compare('default');
    }

    public function test_fetch(): void
    {
        $this->compare('fetch');
    }

    public function test_axios(): void
    {
        $this->compare('axios');
    }

    private function compare(string $kind): void
    {
        $node = new Process(['node', __DIR__.'/published/http.mjs']);
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR)[$kind];
        $mock = new MockHandler;
        $guzzle = new Client(['handler' => $mock]);
        $service = new Http(new Bonds, new HttpClient($guzzle));
        self::assertFalse($service->hasClient());
        $remove = null;
        if ($kind === 'fetch') {
            $service->setClient(new FetchClient($guzzle));
        }
        if ($kind === 'axios') {
            $axios = new AxiosClient($guzzle);
            $service->setClient($axios);
            $remove = $axios->addRequestInterceptor(static function (array $request): array {
                $request['headers']['X-Before'] = '1';

                return $request;
            });
            $axios->addResponseInterceptor(static fn (array $response) => $response + ['processed' => true]);
            $axios->addErrorInterceptor(static fn (HttpError $error) => $error->withMessage('handled: '.$error->getMessage()));
        }
        self::assertSame($kind !== 'default', $service->hasClient());
        foreach ($ref as $case) {
            if ($case['method'] === 'patch' && $remove) {
                $remove();
            }
            $mock->append(new Response($case['status'], $case['headers'], $case['payload']));
            try {
                $method = $case['method'] === 'delete' ? 'del' : $case['method'];
                $response = $service->$method($case['url'], ...$case['args']);
                self::assertArrayHasKey('response', $case);
                self::assertSame($case['response'], $response);
            } catch (HttpError $error) {
                self::assertSame($case['error']['message'], $error->getMessage());
                self::assertSame($case['error']['code'] ?? null, $error->errorCode);
                self::assertSame($case['error']['request'], $error->request);
                self::assertSame($case['error']['response'], $error->response);
            }
            $request = $mock->getLastRequest();
            self::assertNotNull($request);
            $wire = $case['wire'];
            self::assertSame($wire['method'], $request->getMethod());
            $url = ($wire['baseURL'] ?? '').$wire['url'];
            self::assertSame($url, (string) $request->getUri());
            foreach ($wire['headers'] ?? [] as $name => $value) {
                self::assertSame($value, $request->getHeaderLine($name));
            }
            $body = $wire['body'] ?? '';
            self::assertSame(is_array($body) ? json_encode($body, JSON_THROW_ON_ERROR) : $body, (string) $request->getBody());
            if (isset($wire['maxRedirects']) || isset($wire['redirect'])) {
                self::assertFalse($mock->getLastOptions()['allow_redirects']);
            }
        }
    }
}
