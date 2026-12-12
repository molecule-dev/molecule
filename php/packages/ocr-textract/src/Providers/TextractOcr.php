<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Aws\Textract\TextractClient;

final class TextractOcr
{
    public readonly string $name;

    /** @param array<string,mixed> $config */
    public function __construct(private array $config = [], private ?TextractClient $client = null)
    {
        $this->name = 'textract';
    }

    /** @param array{data:string,mimeType:string} $input
     * @param array<string,mixed>|null $options
     * @return array<string,mixed> */
    public function recognize(array $input, ?array $options = null): array
    {
        if (! in_array($input['mimeType'], ['image/png', 'image/jpeg', 'image/jpg'], true)) {
            throw new \InvalidArgumentException('AWS Textract accepts PNG or JPEG images only, got '.json_encode($input['mimeType'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE).'. Convert the image first (TIFF/BMP/PDF need the asynchronous Textract APIs, which this bond does not cover).');
        }
        $length = strlen($input['data']);
        if ($length > 5242880) {
            throw new \InvalidArgumentException('AWS Textract accepts documents up to 5 MB, got '.number_format($length / 1048576, 1, '.', '').' MB. Downscale or re-encode the image before recognizing.');
        }
        $this->client ??= new TextractClient($this->config + array_filter(['region' => getenv('AWS_TEXTRACT_REGION') ?: getenv('AWS_REGION') ?: 'us-east-1', 'endpoint' => getenv('AWS_TEXTRACT_ENDPOINT'), 'version' => 'latest']));
        $result = $this->client->detectDocumentText(['Document' => ['Bytes' => $input['data']]]);
        $lines = $scores = [];
        foreach ($result['Blocks'] ?? [] as $block) {
            if (($block['BlockType'] ?? null) !== 'LINE') {
                continue;
            }
            $lines[] = $block['Text'] ?? '';
            if (is_float($block['Confidence'] ?? null) || is_int($block['Confidence'] ?? null)) {
                $scores[] = $block['Confidence'];
            }
        }
        $text = implode("\n", $lines);
        $page = ['pageNumber' => 1, 'text' => $text];
        if ($scores) {
            $page['confidence'] = array_sum($scores) / count($scores) / 100;
        }

        return ['text' => $text, 'pages' => [$page]];
    }
}
