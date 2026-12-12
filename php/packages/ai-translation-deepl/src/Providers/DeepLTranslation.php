<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\TranslationClient;
use SensitiveParameter;

final class DeepLTranslation extends TranslationClient
{
    public string $name {get => 'deepl'; }

    protected int $limit {get => 50; }

    protected int $retries {get => 3; }

    private string $formality;

    private string $model;

    /** @param array<string,string> $config */
    public function __construct(#[SensitiveParameter] array $config = [], ClientInterface $http = new Client)
    {
        $key = $config['apiKey'] ?? (getenv('DEEPL_API_KEY') ?: '');
        $this->formality = $config['defaultFormality'] ?? 'default';
        $this->model = $config['defaultModelType'] ?? 'latency_optimized';
        parent::__construct($key, ($config['baseUrl'] ?? null) ?: getenv('DEEPL_BASE_URL') ?: (str_ends_with($key, ':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com'), $http);
    }

    protected function headers(): array
    {
        return ['Authorization' => 'DeepL-Auth-Key '.$this->key];
    }

    /** @return list<array<string,string|bool>> */
    public function getSupportedLanguages(?string $type = null): array
    {
        $result = [];
        foreach ($this->request('languages', '/v2/languages'.($type ? '?type='.urlencode($type) : '')) as $lang) {
            $row = ['language' => $lang['language'], 'name' => $lang['name']];
            if (isset($lang['supports_formality'])) {
                $row['supportsFormality'] = $lang['supports_formality'];
            }
            $result[] = $row;
        }

        return $result;
    }

    /** @return array{characterCount:int,characterLimit:int} */
    public function getUsage(): array
    {
        $result = $this->request('usage', '/v2/usage');

        return ['characterCount' => $result['character_count'], 'characterLimit' => $result['character_limit']];
    }

    protected function batch(array $texts, array $options): array
    {
        $markup = isset($options['tagHandling']);
        $saved = [];
        if (! empty($options['protect'])) {
            foreach ($texts as $i => $text) {
                [$texts[$i],$saved[$i]] = $this->mask($text, $options['protect'], $markup);
            }
        }
        $body = ['text' => $texts, 'target_lang' => $options['targetLang']];
        if (! empty($options['sourceLang'])) {
            $body['source_lang'] = $options['sourceLang'];
        }
        $formality = $options['formality'] ?? $this->formality;
        if ($formality !== 'default') {
            $body['formality'] = $formality;
        }
        $model = $options['modelType'] ?? $this->model;
        if ($model !== 'latency_optimized') {
            $body['model_type'] = $model;
        }
        if (isset($options['preserveFormatting'])) {
            $body['preserve_formatting'] = $options['preserveFormatting'];
        }
        if (! empty($options['glossaryId'])) {
            $body['glossary_id'] = $options['glossaryId'];
        }
        if (! empty($options['tagHandling'])) {
            $body['tag_handling'] = $options['tagHandling'];
        }
        if ($saved) {
            $body['tag_handling'] = $options['tagHandling'] ?? 'xml';
            $body['ignore_tags'] = ['x'];
        }
        if (! empty($options['context'])) {
            $body['context'] = $options['context'];
        }
        $data = $this->request('translate', '/v2/translate', $body);
        $out = [];
        foreach ($data['translations'] as $i => $row) {
            $out[] = ['text' => $saved ? $this->restore($row['text'], $saved[$i], $markup) : $row['text'], 'detectedSourceLang' => $row['detected_source_language']];
        }

        return $out;
    }
}
