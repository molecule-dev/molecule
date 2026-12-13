<?php

declare(strict_types=1);

namespace Molecule\Providers;

use InvalidArgumentException;
use Smalot\PdfParser\Parser;

final readonly class PdfjsDocumentText
{
    public string $name;

    /** @var array{maxTextChars:int,maxPages:int,maxPasswordChars:int} */
    public const array DOCUMENT_TEXT_LIMITS = [
        'maxTextChars' => 500_000,
        'maxPages' => 500,
        'maxPasswordChars' => 256,
    ];

    private int $maxTextChars;

    private int $defaultMaxPages;

    /** @param array{maxTextChars?:int,maxPages?:int} $config */
    public function __construct(array $config = [])
    {
        $this->name = 'pdfjs';
        $this->maxTextChars = $config['maxTextChars'] ?? self::DOCUMENT_TEXT_LIMITS['maxTextChars'];
        $this->defaultMaxPages = $config['maxPages'] ?? self::DOCUMENT_TEXT_LIMITS['maxPages'];
    }

    /**
     * @param  array<string,mixed>  $input
     * @param  array<string,mixed>|null  $options
     * @return array{text:string,pages:list<array{pageNumber:int,text:string}>,pageCount:int,truncated:bool,pagesOmitted:int,info?:array{title?:string,author?:string,subject?:string,creator?:string,producer?:string}}
     */
    public function extract(array $input, ?array $options = null): array
    {
        $data = $input['data'] ?? null;
        if (! is_string($data) || $data === '') {
            throw new InvalidArgumentException('"data" must be non-empty PDF bytes (Uint8Array or Buffer).');
        }

        if (array_key_exists('password', $input) && $input['password'] !== null) {
            $password = $input['password'];
            if (! is_string($password) || $password === '') {
                throw new InvalidArgumentException('"password" must be non-empty text when given.');
            }
            $passwordLength = mb_strlen($password, 'UTF-8');
            if ($passwordLength > self::DOCUMENT_TEXT_LIMITS['maxPasswordChars']) {
                throw new InvalidArgumentException(
                    '"password" is '.$passwordLength.' characters; the limit is '.self::DOCUMENT_TEXT_LIMITS['maxPasswordChars'].'.'
                );
            }
        }

        $maxPages = ($options !== null && array_key_exists('maxPages', $options))
            ? $options['maxPages']
            : $this->defaultMaxPages;
        if (! is_int($maxPages) || $maxPages < 1 || $maxPages > self::DOCUMENT_TEXT_LIMITS['maxPages']) {
            throw new InvalidArgumentException(
                '"maxPages" must be an integer from 1 to '.self::DOCUMENT_TEXT_LIMITS['maxPages'].'.'
            );
        }

        $includePages = ($options !== null && array_key_exists('includePages', $options))
            ? $options['includePages']
            : true;
        if (! is_bool($includePages)) {
            throw new InvalidArgumentException('"includePages" must be a boolean.');
        }

        $parser = new Parser;
        $pdf = $parser->parseContent($data);
        $pdfPages = $pdf->getPages();
        $totalPages = count($pdfPages);
        $limit = min($totalPages, $maxPages);

        $kept = [];
        $pageStrings = [];
        for ($i = 0; $i < $limit; $i++) {
            $pageText = str_replace("\r\n", "\n", $pdfPages[$i]->getText());
            $pageStrings[] = $pageText;
            $kept[] = [
                'pageNumber' => $i + 1,
                'text' => $pageText,
            ];
        }

        $joined = implode("\n\n", $pageStrings);
        $truncated = mb_strlen($joined, 'UTF-8') > $this->maxTextChars;
        $text = $truncated ? mb_substr($joined, 0, $this->maxTextChars, 'UTF-8') : $joined;

        $info = [];
        try {
            $details = $pdf->getDetails();
            foreach ([
                'title' => 'Title',
                'author' => 'Author',
                'subject' => 'Subject',
                'creator' => 'Creator',
                'producer' => 'Producer',
            ] as $key => $pdfKey) {
                $value = self::metaString($details[$pdfKey] ?? null);
                if ($value !== null) {
                    $info[$key] = $value;
                }
            }
        } catch (\Throwable) {
            // Metadata is optional; text extraction still succeeds.
        }

        $result = [
            'text' => $text,
            'pages' => $includePages ? $kept : [],
            'pageCount' => $totalPages,
            'truncated' => $truncated,
            'pagesOmitted' => $totalPages - ($includePages ? count($kept) : 0),
        ];

        if ($info !== []) {
            $result['info'] = $info;
        }

        return $result;
    }

    private static function metaString(mixed $value): ?string
    {
        if (is_array($value)) {
            $value = $value[0] ?? null;
        }
        if (! is_string($value)) {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }

        return mb_substr($trimmed, 0, 2000, 'UTF-8');
    }
}
