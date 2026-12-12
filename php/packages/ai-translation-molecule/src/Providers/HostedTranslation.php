<?php

declare(strict_types=1);

namespace Molecule\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\ClientInterface;
use Molecule\Core\HostedService;
use Molecule\Core\HostedServiceError;

final class HostedTranslation
{
    public string $name {get => 'molecule'; }

    private int $characters = 0;

    private readonly HostedService $service;

    /** @param array<string,mixed> $config */
    public function __construct(array $config = [], ClientInterface $client = new Client)
    {
        $this->service = new HostedService($config + ['timeoutMs' => 120000], $client);
    }

    /** @return list<array{language:string,name:string}> */
    public function getSupportedLanguages(?string $type = null): array
    {
        return json_decode((string) file_get_contents(__DIR__.'/languages.json'), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array{characterCount:int,characterLimit:float} */
    public function getUsage(): array
    {
        return ['characterCount' => $this->characters, 'characterLimit' => INF];
    }

    /** @param array<string,mixed> $params
     * @return array<mixed> */
    public function translate(array $params): array
    {
        $body = ['text' => $params['text'], 'targetLang' => $params['targetLang']];
        foreach (['sourceLang', 'protect', 'context'] as $field) {
            if (! empty($params[$field])) {
                $body[$field] = $params[$field];
            }
        }
        $response = $this->service->request('translation/translate', $body, 'MOLECULE_API_KEY is not set — create a project key with `mlcl apikey create` and put it in .env.', 'aiTranslationMolecule.error.missingKey');
        $status = $response->getStatusCode();
        $text = (string) $response->getBody();
        if ($status < 200 || $status >= 300) {
            $data = json_decode($text, true);
            throw new HostedServiceError("molecule.dev translation error ($status): ".($data['error'] ?? ($text === '' ? 'no details' : mb_substr($text, 0, 200))), $status, $data['errorKey'] ?? null);
        }
        foreach ((array) $params['text'] as $value) {
            $this->characters += intdiv(strlen(mb_convert_encoding((string) $value, 'UTF-16LE', 'UTF-8')), 2);
        }

        return json_decode($text, true, flags: JSON_THROW_ON_ERROR);
    }
}
