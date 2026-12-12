<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\Translate\TranslateClient;

final class AmazonTranslate
{
    public readonly string $name;

    private int $characters = 0;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ?TranslateClient $client = null)
    {
        $this->name = 'amazon';
    }

    private function client(): TranslateClient
    {
        return $this->client ??= new TranslateClient($this->config + array_filter(['region' => getenv('AWS_TRANSLATE_REGION') ?: getenv('AWS_REGION') ?: 'us-east-1', 'endpoint' => getenv('AWS_TRANSLATE_ENDPOINT'), 'version' => 'latest']));
    }

    /** @return list<array{language:string,name:string}> */
    public function getSupportedLanguages(?string $type = null): array
    {
        $response = $this->client()->listLanguages(['DisplayLanguageCode' => 'en']);
        $out = [];
        foreach ($response['Languages'] ?? [] as $lang) {
            $out[] = ['language' => $lang['LanguageCode'] ?? '', 'name' => $lang['LanguageName'] ?? $lang['LanguageCode'] ?? ''];
        }

        return $out;
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->characters, 'characterLimit' => INF];
    }

    private static function units(string $text): int
    {
        return intdiv(strlen(mb_convert_encoding($text, 'UTF-16LE', 'UTF-8')), 2);
    }

    /** @param array<string,mixed> $params
     * @return array{translations:list<array<string,string>>} */
    public function translate(array $params): array
    {
        $tokens = array_unique(array_filter($params['protect'] ?? [], static fn ($v) => $v !== ''));
        usort($tokens, static fn ($a, $b) => self::units($b) <=> self::units($a));
        $pattern = '~'.implode('|', array_map(static fn ($v) => preg_quote($v, '~'), $tokens)).'~';
        $number = '/\{\{\s*([0-9]+)\s*\}\}/u';
        $translations = [];
        foreach ((array) $params['text'] as $text) {
            if ($text === '') {
                throw new \InvalidArgumentException('Amazon Translate needs a non-empty text per call.');
            }
            if (strlen($text) > 10000) {
                throw new \InvalidArgumentException('Amazon Translate accepts up to 10,000 bytes of text per call, got '.strlen($text).' bytes. Split the text and call again (TranslateText takes ONE text per call).');
            }
            preg_match_all($number, $text, $matches);
            $offset = $matches[1] ? max(array_map('intval', $matches[1])) + 1 : 0;
            $originals = [];
            $masked = $tokens ? preg_replace_callback($pattern, static function ($m) use (&$originals, $offset) {
                $originals[] = $m[0];

                return '{{'.($offset + count($originals) - 1).'}}';
            }, $text) : $text;
            $request = ['Text' => $masked, 'SourceLanguageCode' => $params['sourceLang'] ?? 'auto', 'TargetLanguageCode' => $params['targetLang']];
            $tone = match ($params['formality'] ?? null) {
                'more','prefer_more' => 'FORMAL','less','prefer_less' => 'INFORMAL',default => null
            };
            if ($tone) {
                $request['Settings'] = ['Formality' => $tone];
            }
            if (! empty($params['glossaryId'])) {
                $request['TerminologyNames'] = [$params['glossaryId']];
            }
            $result = $this->client()->translateText($request);
            $this->characters += self::units($text);
            $translations[] = ['text' => preg_replace_callback($number, static fn ($m) => $originals[(int) $m[1] - $offset] ?? $m[0], $result['TranslatedText'] ?? '') ?? '', 'detectedSourceLang' => $result['SourceLanguageCode'] ?? $params['sourceLang'] ?? ''];
        }

        return compact('translations');
    }
}
