<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\DocumentText;
use Molecule\Core\MediaChatError;
use Molecule\Core\Ocr;
use Molecule\Core\Templating;
use Molecule\Core\WebContent;
use Molecule\Providers\MjmlTemplate;
use Molecule\Providers\PdfjsDocumentText;
use Molecule\Providers\ReadabilityWebContent;
use Molecule\Providers\TeleOcr;
use Molecule\Providers\TeleOcrTruncatedError;
use Molecule\Providers\TesseractOcr;
use PHPUnit\Framework\TestCase;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\Process\Process;

final class DocOcrTemplatingWebContentTest extends TestCase
{
    /** @return array<string,mixed> */
    private function node(string $mode): array
    {
        $process = new Process(['node', __DIR__.'/published/doc-ocr-templating-web-content.mjs', $mode]);
        $process->setTimeout(60);
        $process->mustRun();

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($process->getOutput(), true, 512, JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /** @return array<string,mixed>|null */
    private function captureError(callable $fn): ?array
    {
        try {
            $fn();

            return null;
        } catch (\Throwable $e) {
            $out = ['message' => $e->getMessage()];
            if ($e instanceof TeleOcrTruncatedError) {
                $out['name'] = 'TeleOcrTruncatedError';
                $out['partialText'] = $e->partialText;
                $out['maxOutputTokens'] = $e->maxOutputTokens;
            }
            if ($e instanceof MediaChatError && $e->errorKey !== null) {
                $out['errorKey'] = $e->errorKey;
            }

            return $out;
        }
    }

    public function test_document_text_pdfjs(): void
    {
        $js = $this->node('document-text-pdfjs');
        $pdfBytes = base64_decode((string) $js['pdfBase64'], true);
        self::assertIsString($pdfBytes);
        self::assertNotSame('', $pdfBytes);

        $provider = new PdfjsDocumentText;
        $bonds = new Bonds;
        $bonds->bond('document-text', $provider);
        $service = new DocumentText($bonds);

        self::assertSame($js['limits'], PdfjsDocumentText::DOCUMENT_TEXT_LIMITS);
        self::assertSame($js['name'], $provider->name);

        /** @var array{text:string,pages:list<array{pageNumber:int,text:string}>,pageCount:int,truncated:bool,pagesOmitted:int,info?:array<string,string>} $full */
        $full = $service->extractDocumentText(['data' => $pdfBytes]);
        self::assertSame($js['full']['pageCount'], $full['pageCount']);
        self::assertSame($js['full']['truncated'], $full['truncated']);
        self::assertSame($js['full']['pagesOmitted'], $full['pagesOmitted']);
        self::assertCount(count($js['full']['pages']), $full['pages']);
        self::assertSame(1, $full['pages'][0]['pageNumber']);
        self::assertSame(2, $full['pages'][1]['pageNumber']);
        self::assertStringContainsString('Page One Summary', $full['pages'][0]['text']);
        self::assertStringContainsString('Revenue grew twenty percent.', $full['pages'][0]['text']);
        self::assertStringContainsString('Page Two Details', $full['pages'][1]['text']);
        self::assertStringContainsString('Operating margin improved.', $full['pages'][1]['text']);
        self::assertStringContainsString('Page One Summary', $full['text']);
        self::assertStringContainsString('Page Two Details', $full['text']);
        self::assertSame($js['full']['info']['title'] ?? null, $full['info']['title'] ?? null);
        self::assertSame($js['full']['info']['author'] ?? null, $full['info']['author'] ?? null);
        self::assertSame($js['full']['info']['subject'] ?? null, $full['info']['subject'] ?? null);

        $limited = $provider->extract(['data' => $pdfBytes], ['maxPages' => 1]);
        self::assertSame($js['limited']['pageCount'], $limited['pageCount']);
        self::assertSame($js['limited']['pagesOmitted'], $limited['pagesOmitted']);
        self::assertCount(1, $limited['pages']);
        self::assertStringContainsString('Page One Summary', $limited['text']);
        self::assertStringNotContainsString('Page Two Details', $limited['text']);

        $noPages = $provider->extract(['data' => $pdfBytes], ['includePages' => false]);
        self::assertSame($js['noPages']['pages'], $noPages['pages']);
        self::assertSame($js['noPages']['pagesOmitted'], $noPages['pagesOmitted']);
        self::assertSame($js['noPages']['pageCount'], $noPages['pageCount']);

        $truncatedProvider = new PdfjsDocumentText(['maxTextChars' => 12]);
        $truncated = $truncatedProvider->extract(['data' => $pdfBytes]);
        self::assertSame($js['truncated']['truncated'], $truncated['truncated']);
        self::assertSame(strlen((string) $js['truncated']['text']), mb_strlen($truncated['text'], 'UTF-8'));

        $phpErrors = [
            'emptyData' => $this->captureError(static fn () => $provider->extract(['data' => ''])),
            'emptyPassword' => $this->captureError(static fn () => $provider->extract(['data' => $pdfBytes, 'password' => ''])),
            'longPassword' => $this->captureError(static fn () => $provider->extract(['data' => $pdfBytes, 'password' => str_repeat('x', 257)])),
            'maxPagesZero' => $this->captureError(static fn () => $provider->extract(['data' => $pdfBytes], ['maxPages' => 0])),
            'maxPagesTooHigh' => $this->captureError(static fn () => $provider->extract(['data' => $pdfBytes], ['maxPages' => 501])),
            'badIncludePages' => $this->captureError(static fn () => $provider->extract(['data' => $pdfBytes], ['includePages' => 'yes'])),
        ];

        foreach ($js['errors'] as $key => $expected) {
            self::assertSame($expected['message'], $phpErrors[$key]['message'] ?? null, "Validation mismatch for {$key}");
        }
    }

    public function test_ocr_teleocr(): void
    {
        $js = $this->node('ocr-teleocr');

        self::assertSame($js['defaults']['model'], TeleOcr::DEFAULT_TELEOCR_MODEL);
        self::assertSame($js['defaults']['maxOutputTokens'], TeleOcr::DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS);
        self::assertSame($js['defaults']['systemPrompt'], TeleOcr::TELEOCR_SYSTEM_PROMPT);
        self::assertSame($js['defaults']['layoutImageSize'], TeleOcr::TELEOCR_LAYOUT_IMAGE_SIZE);
        self::assertSame($js['defaults']['prompts'], TeleOcr::TELEOCR_PROMPTS);
        self::assertSame($js['defaults']['otslTokens'], TeleOcr::OTSL_TOKENS);

        $captured = [];
        $okAi = new class($captured)
        {
            /** @param list<array<string,mixed>> $captured */
            public function __construct(private array &$captured) {}

            /**
             * @param  array<string,mixed>  $params
             * @return \Generator<int,array<string,mixed>>
             */
            public function chat(array $params): \Generator
            {
                $this->captured[] = $params;
                yield ['type' => 'text', 'content' => "  Invoice #1042\n"];
                yield ['type' => 'text', 'content' => 'Total: $99.00  '];
                yield ['type' => 'usage', 'usage' => ['inputTokens' => 20, 'outputTokens' => 12]];
                yield ['type' => 'done', 'usage' => ['inputTokens' => 20, 'outputTokens' => 12]];
            }
        };

        $bonds = new Bonds;
        $aiService = new AI($bonds);
        $aiService->setProvider('mock', $okAi);
        $provider = new TeleOcr($aiService, [
            'model' => 'custom/teleocr',
            'maxOutputTokens' => 128,
        ]);
        $bonds->bond('ocr', $provider);
        $ocrService = new Ocr($bonds);
        self::assertSame($provider, $ocrService->getProvider());
        self::assertSame($js['name'], $provider->name);

        $sampleBytes = 'fake-png-bytes';
        $okResult = $provider->recognize(['mimeType' => 'image/png', 'data' => $sampleBytes], ['language' => 'eng']);
        self::assertSame($js['okResult'], $okResult);
        self::assertCount(1, $captured);
        self::assertSame($js['capturedRequest'], $captured[0]);

        $truncAi = new class
        {
            /**
             * @param  array<string,mixed>  $params
             * @return \Generator<int,array<string,mixed>>
             */
            public function chat(array $params): \Generator
            {
                yield ['type' => 'text', 'content' => 'Partial page text'];
                yield ['type' => 'done', 'usage' => ['inputTokens' => 10, 'outputTokens' => 64]];
            }
        };
        $truncProvider = new TeleOcr(null, ['ai' => $truncAi, 'maxOutputTokens' => 64]);
        $truncError = $this->captureError(static fn () => $truncProvider->recognize(['mimeType' => 'image/jpeg', 'data' => $sampleBytes]));
        self::assertSame($js['truncError']['name'], $truncError['name'] ?? null);
        self::assertSame($js['truncError']['message'], $truncError['message'] ?? null);
        self::assertSame($js['truncError']['partialText'], $truncError['partialText'] ?? null);
        self::assertSame($js['truncError']['maxOutputTokens'], $truncError['maxOutputTokens'] ?? null);

        $errAi = new class
        {
            /**
             * @param  array<string,mixed>  $params
             * @return \Generator<int,array<string,mixed>>
             */
            public function chat(array $params): \Generator
            {
                yield ['type' => 'error', 'message' => 'server overloaded', 'errorKey' => 'ai.error.overloaded'];
            }
        };
        $errProvider = new TeleOcr(null, ['ai' => $errAi]);
        $modelError = $this->captureError(static fn () => $errProvider->recognize(['mimeType' => 'image/png', 'data' => $sampleBytes]));
        self::assertSame($js['modelError']['message'], $modelError['message'] ?? null);
        self::assertSame($js['modelError']['errorKey'], $modelError['errorKey'] ?? null);

        self::assertSame($js['otsl']['simple'], TeleOcr::convertOtslToHtml("<fcel>Name<fcel>Score<nl><fcel>A & B<fcel>9'5<nl>"));
        self::assertSame($js['otsl']['merged'], TeleOcr::convertOtslToHtml('<fcel>Header<lcel><fcel>Total<nl><fcel>Row1<fcel>10<fcel>10<nl><ucel><fcel>20<ecel><nl>'));
        self::assertSame($js['otsl']['xcel'], TeleOcr::convertOtslToHtml('<fcel>Top<lcel><nl><ucel><xcel><nl>'));
        self::assertSame($js['otsl']['passthrough'], TeleOcr::convertOtslToHtml('<table><tr><td>ok</td></tr></table>'));
        self::assertSame($js['otsl']['empty'], TeleOcr::convertOtslToHtml('plain text without tokens'));

        self::assertSame($js['formulas']['brackets'], TeleOcr::formatFormula('  \\[ E = mc^2 \\]  '));
        self::assertSame($js['formulas']['bare'], TeleOcr::formatFormula('\\frac{a}{b}'));
        self::assertSame($js['formulas']['alreadyDouble'], TeleOcr::formatFormula('$$x + y$$'));
        self::assertSame($js['formulas']['alreadySingle'], TeleOcr::formatFormula('$a^2$'));
    }

    public function test_ocr_tesseract(): void
    {
        $js = $this->node('ocr-tesseract');

        /** @var list<array{language:string,options:array<string,mixed>}> $created */
        $created = [];
        /** @var list<string> $terminated */
        $terminated = [];

        $provider = new TesseractOcr([
            'langPath' => '/tessdata',
            'gzip' => false,
            'workerFactory' => static function (string $language, array $options) use (&$created, &$terminated): array {
                $created[] = ['language' => $language, 'options' => $options];

                return [
                    'recognize' => static function (string $bytes) use ($language): array {
                        $text = 'OCR['.$language.']:'.$bytes;
                        if ($language === 'no_conf') {
                            return ['text' => $text];
                        }

                        return ['text' => $text, 'confidence' => 92.5];
                    },
                    'terminate' => static function () use (&$terminated, $language): void {
                        $terminated[] = $language;
                    },
                ];
            },
        ]);

        self::assertSame($js['name'], $provider->name);

        $r1 = $provider->recognize(['mimeType' => 'image/png', 'data' => 'hello']);
        $r2 = $provider->recognize(['mimeType' => 'image/png', 'data' => 'hello']);
        $r3 = $provider->recognize(['mimeType' => 'image/png', 'data' => 'hello'], ['language' => 'eng+deu']);
        $r4 = $provider->recognize(['mimeType' => 'image/png', 'data' => 'hello'], ['language' => 'no_conf']);
        $provider->dispose();

        self::assertSame($js['r1'], $r1);
        self::assertSame($js['r2'], $r2);
        self::assertSame($js['r3'], $r3);
        self::assertSame($js['r4'], $r4);
        self::assertCount(count($js['createdWorkers']), $created);
        self::assertSame(['eng', 'eng+deu', 'no_conf'], array_column($created, 'language'));
        self::assertSame(['langPath' => '/tessdata', 'gzip' => false], $created[0]['options']);
        self::assertSame($js['terminated'], $terminated);

        foreach ($js['validationErrors'] as $badLang => $expected) {
            $err = $this->captureError(static fn () => $provider->recognize(['mimeType' => 'image/png', 'data' => 'hello'], ['language' => (string) $badLang]));
            self::assertSame($expected['message'], $err['message'] ?? null, "Validation mismatch for language '{$badLang}'");
        }

        // Also test runner callback injection directly.
        $runnerProvider = new TesseractOcr(['language' => 'chi_sim'], static fn (string $bytes, string $lang): array => [
            'text' => $lang.':'.$bytes,
            'confidence' => 80,
        ]);
        self::assertSame([
            'text' => 'chi_sim:abc',
            'pages' => [['pageNumber' => 1, 'text' => 'chi_sim:abc', 'confidence' => 0.8]],
        ], $runnerProvider->recognize(['mimeType' => 'image/png', 'data' => 'abc']));
    }

    public function test_templating_mjml(): void
    {
        $js = $this->node('templating-mjml');

        $provider = new MjmlTemplate([
            'helpers' => [
                'upper' => static fn (mixed $v): string => strtoupper(is_scalar($v) ? (string) $v : ''),
            ],
            'partials' => [
                'sig' => '<mj-text>Regards, {{company}}</mj-text>',
            ],
        ]);
        $provider->registerHelper('greet', static fn (mixed $name): string => 'Hello '.(is_scalar($name) ? (string) $name : ''));
        $provider->registerPartial('badge', '<mj-text>Plan: {{plan}}</mj-text>');

        $bonds = new Bonds;
        $bonds->bond('templating', $provider);
        $service = new Templating($bonds);

        $tpl = implode("\n", [
            '<mjml>',
            '  <mj-head>',
            '    <mj-title>{{title}}</mj-title>',
            '    <mj-preview>{{preview}}</mj-preview>',
            '    <mj-style>.accent { color: #ff0000; }</mj-style>',
            '  </mj-head>',
            '  <mj-body background-color="#f4f4f4">',
            '    <mj-section>',
            '      <mj-column>',
            '        <mj-text>{{greet user}} - {{upper role}}</mj-text>',
            '        <mj-text>{{note}}</mj-text>',
            '        <mj-button href="{{ctaUrl}}">{{ctaLabel}}</mj-button>',
            '        {{> badge}}',
            '        {{> sig}}',
            '      </mj-column>',
            '    </mj-section>',
            '  </mj-body>',
            '</mjml>',
        ]);

        $data = [
            'title' => 'Welcome Email',
            'preview' => 'Quick preview line',
            'user' => 'Ada',
            'role' => 'admin',
            'note' => '<b>Safe</b> & sound',
            'ctaUrl' => 'https://example.com/start',
            'ctaLabel' => 'Get Started',
            'plan' => 'Pro',
            'company' => 'Molecule',
        ];

        $rendered = (string) $service->render($tpl, $data);
        $unescaped = $provider->render($tpl, $data, [
            'escape' => false,
            'helpers' => [
                'upper' => static fn (mixed $v): string => 'LOCAL:'.strtoupper(is_scalar($v) ? (string) $v : ''),
            ],
        ]);
        $compiled = $provider->compile($tpl);
        $fromCompiled = $provider->renderCompiled($compiled, array_merge($data, ['user' => 'Grace']));

        $strictProvider = new MjmlTemplate(['validationLevel' => 'strict']);
        $invalidMjml = '<mjml><mj-body><mj-section><mj-column><mj-unknown>Bad</mj-unknown></mj-column></mj-section></mj-body></mjml>';
        $strictErr = $this->captureError(static fn () => $strictProvider->render($invalidMjml, []));
        $strictCompiled = $strictProvider->compile($invalidMjml);
        $strictCompiledHtml = $strictProvider->renderCompiled($strictCompiled, []);

        $softProvider = new MjmlTemplate(['validationLevel' => 'soft', 'minify' => true]);
        $softRendered = $softProvider->render($invalidMjml, []);

        $phpSummary = [
            'compiledIdPrefix' => str_starts_with($compiled['id'], 'mjml-'),
            'renderedHasDoctype' => str_contains(strtolower($rendered), '<!doctype html>'),
            'renderedHasTitle' => str_contains($rendered, '<title>Welcome Email</title>'),
            'renderedHasPreview' => str_contains($rendered, 'Quick preview line'),
            'renderedHasGreeting' => str_contains($rendered, 'Hello Ada - ADMIN'),
            'renderedEscapedNote' => str_contains($rendered, '&lt;b&gt;Safe&lt;/b&gt; &amp; sound'),
            'renderedHasButtonHref' => str_contains($rendered, 'https://example.com/start'),
            'renderedHasButtonLabel' => str_contains($rendered, 'Get Started'),
            'renderedHasPartials' => str_contains($rendered, 'Plan: Pro') && str_contains($rendered, 'Regards, Molecule'),
            'unescapedHasRawBold' => str_contains($unescaped, '<b>Safe</b> & sound'),
            'unescapedHasLocalHelper' => str_contains($unescaped, 'LOCAL:ADMIN'),
            'fromCompiledHasGrace' => str_contains($fromCompiled, 'Hello Grace - ADMIN'),
            'strictThrew' => $strictErr !== null,
            'strictErrorMentionsTag' => str_contains((string) ($strictErr['message'] ?? ''), 'mj-unknown'),
            'strictCompiledSucceeded' => str_contains(strtolower($strictCompiledHtml), '<!doctype html>'),
            'softRenderedSucceeded' => str_contains(strtolower($softRendered), '<!doctype html>'),
        ];

        self::assertSame($js, $phpSummary);
        self::assertStringNotContainsString("\n", $softRendered);
    }

    public function test_web_content_readability(): void
    {
        $js = $this->node('web-content-readability');

        self::assertSame($js['limits'], ReadabilityWebContent::WEB_CONTENT_LIMITS);
        self::assertSame($js['fetchLimits'], ReadabilityWebContent::FETCH_LIMITS);

        $articleHtml = (string) $js['articleHtml'];
        $provider = new ReadabilityWebContent;
        $bonds = new Bonds;
        $bonds->bond('web-content', $provider);
        $service = new WebContent($bonds);

        /** @var array<string,mixed> $extractedMd */
        $extractedMd = $service->extractContent(
            ['html' => $articleHtml, 'baseUrl' => 'https://news.example.com/posts/1'],
            ['format' => 'markdown', 'includeLinks' => true],
        );
        self::assertSame($js['extractedMd']['url'], $extractedMd['url']);
        self::assertSame($js['extractedMd']['title'], $extractedMd['title']);
        self::assertSame($js['extractedMd']['description'], $extractedMd['description']);
        self::assertSame($js['extractedMd']['format'], $extractedMd['format']);
        self::assertSame($js['extractedMd']['truncated'], $extractedMd['truncated']);
        self::assertSame($js['extractedMd']['bytes'], $extractedMd['bytes']);
        self::assertSame($js['extractedMd']['links'], $extractedMd['links']);
        self::assertStringContainsString('**fast extraction**', (string) $extractedMd['content']);
        self::assertStringContainsString('First feature', (string) $extractedMd['content']);
        self::assertStringContainsString('const x = 1', (string) $extractedMd['content']);
        self::assertStringNotContainsString('Copyright 2026', (string) $extractedMd['content']);

        $extractedText = $provider->extract(['html' => $articleHtml], ['format' => 'text', 'includeLinks' => false]);
        self::assertSame($js['extractedText']['title'], $extractedText['title']);
        self::assertSame($js['extractedText']['description'], $extractedText['description']);
        self::assertSame($js['extractedText']['format'], $extractedText['format']);
        self::assertSame($js['extractedText']['truncated'], $extractedText['truncated']);
        self::assertSame($js['extractedText']['bytes'], $extractedText['bytes']);
        self::assertArrayNotHasKey('links', $extractedText);
        self::assertStringContainsString('fast extraction', (string) $extractedText['content']);

        $noBase = ReadabilityWebContent::extractReadable($articleHtml, ['includeLinks' => true, 'maxContentChars' => 30]);
        self::assertSame($js['extractedNoBaseLinks']['links'], $noBase['links'] ?? null);
        self::assertSame($js['extractedNoBaseLinks']['truncated'], $noBase['truncated']);
        self::assertSame(strlen((string) $js['extractedNoBaseLinks']['content']), mb_strlen($noBase['content'], 'UTF-8'));

        // Mock HTTP fetch with redirect + size cap using Middleware::tap
        /** @var list<string> $seenUrls */
        $seenUrls = [];
        $mock = new MockHandler([
            new Response(302, ['Location' => '/article']),
            new Response(200, ['Content-Type' => 'text/html; charset=utf-8'], $articleHtml),
            new Response(200, ['Content-Type' => 'text/html'], str_repeat('x', 2048)),
        ]);
        $stack = HandlerStack::create($mock);
        $stack->push(Middleware::tap(static function (RequestInterface $req) use (&$seenUrls): void {
            $seenUrls[] = (string) $req->getUri();
        }));
        $httpClient = new Client(['handler' => $stack]);

        $localProvider = new ReadabilityWebContent(['allowPrivateNetworks' => true], $httpClient);
        $fetched = $localProvider->fetch(
            ['url' => 'http://127.0.0.1:8080/redirect'],
            ['format' => 'text', 'includeLinks' => true],
        );
        self::assertSame(['http://127.0.0.1:8080/redirect', 'http://127.0.0.1:8080/article'], $seenUrls);
        self::assertSame($js['fetched']['statusCode'], $fetched['statusCode']);
        self::assertSame($js['fetched']['contentType'], $fetched['contentType']);
        self::assertSame($js['fetched']['finalPath'], parse_url((string) $fetched['finalUrl'], PHP_URL_PATH));
        self::assertSame($js['fetched']['title'], $fetched['title']);
        self::assertSame($js['fetched']['description'], $fetched['description']);
        self::assertSame($js['fetched']['format'], $fetched['format']);
        self::assertSame($js['fetched']['truncated'], $fetched['truncated']);
        self::assertSame($js['fetched']['bytes'], $fetched['bytes']);
        $phpLinkPaths = array_map(
            static fn (array $l): array => ['path' => parse_url($l['url'], PHP_URL_PATH), 'text' => $l['text']],
            $fetched['links'],
        );
        self::assertSame($js['fetched']['linkPaths'], $phpLinkPaths);

        $tinyProvider = new ReadabilityWebContent(['allowPrivateNetworks' => true, 'maxFetchBytes' => 1024], $httpClient);
        $oversizeErr = $this->captureError(static fn () => $tinyProvider->fetch(['url' => 'http://127.0.0.1:8080/huge']));
        self::assertSame($js['oversizeError']['message'], $oversizeErr['message'] ?? null);

        // SSRF refusal checks
        $ssrfErrors = [
            'loopbackV4' => $this->captureError(static fn () => $provider->fetch(['url' => 'http://127.0.0.1/secret'])),
            'metadata' => $this->captureError(static fn () => $provider->fetch(['url' => 'http://169.254.169.254/latest/meta-data/'])),
            'rfc1918' => $this->captureError(static fn () => $provider->fetch(['url' => 'http://10.0.0.1/admin'])),
            'loopbackV6' => $this->captureError(static fn () => $provider->fetch(['url' => 'http://[::1]/secret'])),
        ];
        foreach ($js['ssrfErrors'] as $key => $expected) {
            self::assertSame($expected['message'], $ssrfErrors[$key]['message'] ?? null, "SSRF mismatch for {$key}");
        }

        // Redirect hop SSRF check
        $redirectMock = new MockHandler([
            new Response(302, ['Location' => 'http://127.0.0.1/internal']),
        ]);
        $redirectClient = new Client(['handler' => HandlerStack::create($redirectMock)]);
        $guardedProvider = new ReadabilityWebContent(
            [],
            $redirectClient,
            static fn (string $host): array => [['address' => '93.184.216.34', 'family' => 4]],
        );
        $hopErr = $this->captureError(static fn () => $guardedProvider->fetch(['url' => 'https://example.com/start']));
        self::assertSame(ReadabilityWebContent::PRIVATE_TARGET, $hopErr['message'] ?? null);

        // planRead validation checks
        $planErrors = [
            'neither' => $this->captureError(static fn () => $provider->extract([])),
            'both' => $this->captureError(static fn () => $provider->extract(['url' => 'https://example.com', 'html' => '<p>hi</p>'])),
            'emptyUrl' => $this->captureError(static fn () => $provider->fetch(['url' => '   '])),
            'badScheme' => $this->captureError(static fn () => $provider->fetch(['url' => 'ftp://example.com/file'])),
            'emptyHtml' => $this->captureError(static fn () => $provider->extract(['html' => ''])),
            'badBaseUrl' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>', 'baseUrl' => 'javascript:alert(1)'])),
            'browserMode' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['mode' => 'browser'])),
            'badFormat' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['format' => 'xml'])),
            'badIncludeLinks' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['includeLinks' => 'yes'])),
            'settleNeg' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['settleMs' => -1])),
            'settleHigh' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['settleMs' => 5001])),
            'settlePos' => $this->captureError(static fn () => $provider->extract(['html' => '<p>hi</p>'], ['settleMs' => 100])),
        ];
        foreach ($js['planErrors'] as $key => $expected) {
            self::assertSame($expected['message'], $planErrors[$key]['message'] ?? null, "planRead mismatch for {$key}");
        }
    }
}
