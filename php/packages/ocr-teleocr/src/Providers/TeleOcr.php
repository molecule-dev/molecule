<?php

declare(strict_types=1);

namespace Molecule\Providers;

use LogicException;
use Molecule\Core\AI;
use Molecule\Core\MediaChatError;

final readonly class TeleOcr
{
    public string $name;

    public const string DEFAULT_TELEOCR_MODEL = 'StarDoc-AI/TeleOCR';

    public const int DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS = 4096;

    public const string TELEOCR_SYSTEM_PROMPT = 'You are a helpful assistant.';

    public const int TELEOCR_LAYOUT_IMAGE_SIZE = 1036;

    /** @var array{text:string,table:string,formula:string,code:string,layout:string,distortedLayout:string,scientificFigure:string} */
    public const array TELEOCR_PROMPTS = [
        'text' => 'Please output the text content from the image.',
        'table' => 'This is the image of a table. Please output the table in OTSL format.',
        'formula' => 'Please write out the expression of the formula in the image using LaTeX format.',
        'code' => 'The image contains a code snippet, please output the parsing result.',
        'layout' => 'Analyze the image layout.',
        'distortedLayout' => "\nMulti-point Layout Segmentation Analysis.",
        'scientificFigure' => 'This is a scientific figure. Please extract the table implied by this figure.',
    ];

    /** @var list<string> */
    public const array OTSL_TOKENS = ['<nl>', '<fcel>', '<ecel>', '<lcel>', '<ucel>', '<xcel>'];

    private const string NL = '<nl>';

    private const string FCEL = '<fcel>';

    private const string ECEL = '<ecel>';

    private const string LCEL = '<lcel>';

    private const string UCEL = '<ucel>';

    private const string XCEL = '<xcel>';

    private const string TOKEN_PATTERN = '/(<nl>|<fcel>|<ecel>|<lcel>|<ucel>|<xcel>)/';

    /** @param array{ai?:object,model?:string,maxOutputTokens?:int} $config */
    public function __construct(
        private ?AI $ai = null,
        private array $config = [],
    ) {
        $this->name = 'teleocr';
    }

    /**
     * @param  array{mimeType:string,data:string}  $input
     * @param  array<string,mixed>|null  $options
     * @return array{text:string,pages:list<array{pageNumber:int,text:string}>}
     */
    public function recognize(array $input, ?array $options = null): array
    {
        $text = $this->ask($input);

        return [
            'text' => $text,
            'pages' => [
                ['pageNumber' => 1, 'text' => $text],
            ],
        ];
    }

    /** @param array{mimeType:string,data:string} $input */
    private function ask(array $input): string
    {
        $provider = $this->config['ai'] ?? $this->ai?->requireProvider();
        if (! is_object($provider) || ! is_callable([$provider, 'chat'])) {
            throw new LogicException('AI provider not configured. Bond an AI provider first.');
        }

        $envModel = getenv('TELEOCR_MODEL');
        $model = $this->config['model']
            ?? ((is_string($envModel) && $envModel !== '') ? $envModel : self::DEFAULT_TELEOCR_MODEL);
        $maxTokens = $this->config['maxOutputTokens'] ?? self::DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS;

        $answer = '';
        $outputTokens = 0;

        $stream = $provider->chat([
            'system' => self::TELEOCR_SYSTEM_PROMPT,
            'messages' => [
                [
                    'role' => 'user',
                    'content' => [
                        [
                            'type' => 'image',
                            'mediaType' => $input['mimeType'],
                            'data' => base64_encode($input['data']),
                        ],
                        [
                            'type' => 'text',
                            'text' => self::TELEOCR_PROMPTS['text'],
                        ],
                    ],
                ],
            ],
            'model' => $model,
            'temperature' => 0,
            'maxTokens' => $maxTokens,
        ]);

        if (! is_iterable($stream)) {
            throw new LogicException('AI provider chat() must return an iterable stream of events.');
        }

        foreach ($stream as $event) {
            if (! is_array($event) || ! isset($event['type'])) {
                continue;
            }
            $type = $event['type'];
            if ($type === 'text') {
                $answer .= (string) ($event['content'] ?? '');
            } elseif ($type === 'usage' || $type === 'done') {
                $used = $event['usage']['outputTokens'] ?? 0;
                if (is_int($used) || is_float($used)) {
                    $outputTokens = max($outputTokens, (int) $used);
                }
            } elseif ($type === 'error') {
                $message = is_string($event['message'] ?? null) ? $event['message'] : '';
                $errorKey = is_string($event['errorKey'] ?? null) ? $event['errorKey'] : null;

                throw new MediaChatError('TeleOCR model error: '.$message, $errorKey);
            }
        }

        $text = trim($answer);
        if ($outputTokens >= $maxTokens) {
            throw new TeleOcrTruncatedError($text, $maxTokens);
        }

        return $text;
    }

    public static function convertOtslToHtml(string $otsl): string
    {
        if (str_starts_with($otsl, '<table') && str_ends_with($otsl, '</table>')) {
            return $otsl;
        }

        preg_match_all(self::TOKEN_PATTERN, $otsl, $matches);
        /** @var list<string> $tokens */
        $tokens = $matches[0];

        $rawParts = preg_split(self::TOKEN_PATTERN, $otsl, -1, PREG_SPLIT_DELIM_CAPTURE);
        if (! is_array($rawParts)) {
            return '';
        }
        /** @var list<string> $parts */
        $parts = array_values(array_filter($rawParts, static fn (string $part): bool => trim($part) !== ''));

        [$cells, $rows] = self::parseCells($parts, $tokens);
        if ($cells === [] || $rows === []) {
            return '';
        }

        $rowCount = count($rows);
        $width = count($rows[0]);

        /** @var list<list<array{text:string,startRow:int,endRow:int,startCol:int,endCol:int,rowSpan:int,colSpan:int}|null>> $grid */
        $grid = array_fill(0, $rowCount, array_fill(0, $width, null));
        foreach ($cells as $cell) {
            $endRow = min($cell['endRow'], $rowCount);
            $endCol = min($cell['endCol'], $width);
            for ($r = $cell['startRow']; $r < $endRow; $r++) {
                for ($c = $cell['startCol']; $c < $endCol; $c++) {
                    $grid[$r][$c] = $cell;
                }
            }
        }

        $html = [];
        foreach ($grid as $r => $row) {
            $html[] = '<tr>';
            foreach ($row as $c => $cell) {
                if ($cell === null || $cell['startRow'] !== $r || $cell['startCol'] !== $c) {
                    continue;
                }
                $attrs = '';
                if ($cell['rowSpan'] > 1) {
                    $attrs .= ' rowspan="'.$cell['rowSpan'].'"';
                }
                if ($cell['colSpan'] > 1) {
                    $attrs .= ' colspan="'.$cell['colSpan'].'"';
                }
                $html[] = '<td'.$attrs.'>'.self::escapeHtml(trim($cell['text'])).'</td>';
            }
            $html[] = '</tr>';
        }

        return '<table>'.implode('', $html).'</table>';
    }

    public static function formatFormula(string $latex): string
    {
        $content = trim($latex);
        if (str_starts_with($content, '\\[')) {
            $content = substr($content, 2);
        }
        if (str_ends_with($content, '\\]')) {
            $content = substr($content, 0, -2);
        }
        $content = trim($content);
        if (! (str_starts_with($content, '$') && str_ends_with($content, '$'))) {
            $content = '$$'.$content.'$$';
        }

        return $content;
    }

    /**
     * @param  list<string>  $parts
     * @param  list<string>  $tokens
     * @return array{0:list<array{text:string,startRow:int,endRow:int,startCol:int,endCol:int,rowSpan:int,colSpan:int}>,1:list<list<string>>}
     */
    private static function parseCells(array $parts, array $tokens): array
    {
        /** @var list<list<string>> $rows */
        $rows = [];
        /** @var list<string> $current */
        $current = [];
        foreach ($tokens as $token) {
            if ($token === self::NL) {
                if ($current !== []) {
                    $rows[] = $current;
                }
                $current = [];
            } else {
                $current[] = $token;
            }
        }
        if ($current !== []) {
            $rows[] = $current;
        }
        if ($rows === []) {
            return [[], []];
        }

        $maxCols = 0;
        foreach ($rows as $row) {
            $maxCols = max($maxCols, count($row));
        }
        foreach ($rows as $idx => $row) {
            while (count($rows[$idx]) < $maxCols) {
                $rows[$idx][] = self::ECEL;
            }
        }

        $tokenSet = array_flip(self::OTSL_TOKENS);
        $colSpanTokens = [self::LCEL => true, self::XCEL => true];
        $rowSpanTokens = [self::UCEL => true, self::XCEL => true];

        $cells = [];
        $rowIdx = 0;
        $colIdx = 0;
        $partCount = count($parts);

        foreach ($parts as $idx => $part) {
            if ($part === self::FCEL || $part === self::ECEL) {
                $text = '';
                $rightOffset = 1;
                if ($part !== self::ECEL && $idx + 1 < $partCount && ! isset($tokenSet[$parts[$idx + 1]])) {
                    $text = trim($parts[$idx + 1]);
                    $rightOffset = 2;
                }
                $nextRight = ($idx + $rightOffset < $partCount) ? $parts[$idx + $rightOffset] : '';
                $below = $rows[$rowIdx + 1] ?? null;
                $nextBottom = ($below !== null && $colIdx < count($below)) ? $below[$colIdx] : '';

                $colSpan = 1 + (isset($colSpanTokens[$nextRight]) ? self::countRight($rows, $rowIdx, $colIdx + 1, $colSpanTokens) : 0);
                $rowSpan = 1 + (isset($rowSpanTokens[$nextBottom]) ? self::countDown($rows, $rowIdx + 1, $colIdx, $rowSpanTokens) : 0);

                $cells[] = [
                    'text' => $text,
                    'rowSpan' => $rowSpan,
                    'colSpan' => $colSpan,
                    'startRow' => $rowIdx,
                    'endRow' => $rowIdx + $rowSpan,
                    'startCol' => $colIdx,
                    'endCol' => $colIdx + $colSpan,
                ];
            }

            if ($part === self::FCEL || $part === self::ECEL || $part === self::LCEL || $part === self::UCEL || $part === self::XCEL) {
                $colIdx++;
            } elseif ($part === self::NL) {
                $rowIdx++;
                $colIdx = 0;
            }
        }

        return [$cells, $rows];
    }

    /**
     * @param  list<list<string>>  $rows
     * @param  array<string,bool>  $tokens
     */
    private static function countRight(array $rows, int $rowIdx, int $colIdx, array $tokens): int
    {
        $row = $rows[$rowIdx] ?? null;
        if ($row === null) {
            return 0;
        }
        $span = 0;
        $len = count($row);
        while ($colIdx < $len && isset($tokens[$row[$colIdx]])) {
            $span++;
            $colIdx++;
        }

        return $span;
    }

    /**
     * @param  list<list<string>>  $rows
     * @param  array<string,bool>  $tokens
     */
    private static function countDown(array $rows, int $rowIdx, int $colIdx, array $tokens): int
    {
        $span = 0;
        $len = count($rows);
        while ($rowIdx < $len && $colIdx < count($rows[$rowIdx]) && isset($tokens[$rows[$rowIdx][$colIdx]])) {
            $span++;
            $rowIdx++;
        }

        return $span;
    }

    private static function escapeHtml(string $text): string
    {
        return str_replace(
            ['&', '<', '>', '"', "'"],
            ['&amp;', '&lt;', '&gt;', '&quot;', '&#x27;'],
            $text,
        );
    }
}
