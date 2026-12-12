<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\TranslationClient;
use SensitiveParameter;

final class GoogleTranslation extends TranslationClient
{
    public string $name {get => 'google'; }

    protected int $limit {get => 128; }

    protected int $retries {get => 5; }

    private int $sent = 0;

    /** @param array<string,string> $config */
    public function __construct(#[SensitiveParameter] array $config = [], ClientInterface $http = new Client)
    {
        parent::__construct($config['apiKey'] ?? (getenv('GOOGLE_TRANSLATE_API_KEY') ?: ''), $config['baseUrl'] ?? (getenv('GOOGLE_TRANSLATE_BASE_URL') ?: 'https://translation.googleapis.com'), $http);
    }

    protected function headers(): array
    {
        return ['X-goog-api-key' => $this->key];
    }

    /** @return list<array<string,string>> */
    public function getSupportedLanguages(?string $type = null): array
    {
        $result = [];
        foreach ($this->request('languages', '/language/translate/v2/languages?target=en')['data']['languages'] as $lang) {
            $result[] = ['language' => $lang['language'], 'name' => $lang['name'] ?? $lang['language']];
        }

        return $result;
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->sent, 'characterLimit' => INF];
    }

    protected function batch(array $texts, array $options): array
    {
        $markup = isset($options['tagHandling']);
        $q = $saved = [];
        foreach ($texts as $text) {
            [$q[],$saved[]] = $this->mask($text, $options['protect'] ?? [], $markup);
        }
        $body = ['q' => $q, 'target' => $options['targetLang'], 'format' => 'html'];
        if (! empty($options['sourceLang'])) {
            $body['source'] = $options['sourceLang'];
        }
        $data = $this->request('translate', '/language/translate/v2', $body);
        foreach ($texts as $text) {
            $this->sent += self::length($text);
        }
        $out = [];
        foreach ($data['data']['translations'] as $i => $row) {
            $out[] = ['text' => $this->restore($row['translatedText'], $saved[$i], $markup), 'detectedSourceLang' => $row['detectedSourceLanguage'] ?? $options['sourceLang'] ?? ''];
        }

        return $out;
    }
}
