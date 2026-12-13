<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Closure;
use DOMDocument;
use DOMElement;
use LightnCandy\LightnCandy;
use RuntimeException;

/** Compile trusted application MJML templates only. Supply untrusted values through the data argument. */
final class MjmlTemplate
{
    private static int $counter = 0;

    /** @var array<string,bool> */
    private const array KNOWN_TAGS = [
        'mjml' => true,
        'mj-head' => true,
        'mj-body' => true,
        'mj-title' => true,
        'mj-preview' => true,
        'mj-style' => true,
        'mj-attributes' => true,
        'mj-all' => true,
        'mj-class' => true,
        'mj-font' => true,
        'mj-breakpoint' => true,
        'mj-html-attributes' => true,
        'mj-selector' => true,
        'mj-html-attribute' => true,
        'mj-section' => true,
        'mj-wrapper' => true,
        'mj-column' => true,
        'mj-group' => true,
        'mj-text' => true,
        'mj-button' => true,
        'mj-image' => true,
        'mj-divider' => true,
        'mj-spacer' => true,
        'mj-raw' => true,
        'mj-hero' => true,
        'mj-table' => true,
        'mj-social' => true,
        'mj-social-element' => true,
        'mj-navbar' => true,
        'mj-navbar-link' => true,
        'mj-accordion' => true,
        'mj-accordion-element' => true,
        'mj-accordion-title' => true,
        'mj-accordion-text' => true,
        'mj-carousel' => true,
        'mj-carousel-image' => true,
        'mj-include' => true,
    ];

    /** @var array<string,bool> */
    private const array COLUMN_ONLY_TAGS = [
        'mj-text' => true,
        'mj-button' => true,
        'mj-image' => true,
        'mj-divider' => true,
        'mj-spacer' => true,
        'mj-table' => true,
        'mj-social' => true,
        'mj-navbar' => true,
        'mj-accordion' => true,
        'mj-carousel' => true,
    ];

    /** @var array<string,callable> */
    private array $helpers;

    /** @var array<string,string> */
    private array $partials;

    private string $validationLevel;

    private bool $minify;

    private bool $beautify;

    private ?string $filePath;

    /**
     * @param  array{helpers?:array<string,callable>,partials?:array<string,string>,validationLevel?:string,minify?:bool,beautify?:bool,filePath?:string}  $config
     */
    public function __construct(array $config = [])
    {
        $this->helpers = $config['helpers'] ?? [];
        $this->partials = $config['partials'] ?? [];
        $this->validationLevel = $config['validationLevel'] ?? 'soft';
        $this->minify = (bool) ($config['minify'] ?? false);
        $this->beautify = (bool) ($config['beautify'] ?? false);
        $this->filePath = isset($config['filePath']) && $config['filePath'] !== '' ? $config['filePath'] : null;
    }

    public function registerHelper(string $name, callable $fn): void
    {
        $this->helpers[$name] = $fn;
    }

    public function registerPartial(string $name, string $template): void
    {
        $this->partials[$name] = $template;
    }

    /**
     * @param  array<string,mixed>  $data
     * @param  array<string,mixed>|null  $options
     */
    public function render(string $template, array $data, ?array $options = null): string
    {
        $interpolated = ($this->buildHandlebars($template, $options ?? []))($data);

        return $this->compileMjml($interpolated, $this->validationLevel);
    }

    /** @return array{id:string,source:string,compiled:Closure} */
    public function compile(string $template): array
    {
        $compiled = $this->buildHandlebars($template, []);

        return [
            'id' => 'mjml-'.(++self::$counter),
            'source' => $template,
            'compiled' => $compiled,
        ];
    }

    /**
     * @param  array{id:string,source:string,compiled:Closure}  $compiled
     * @param  array<string,mixed>  $data
     */
    public function renderCompiled(array $compiled, array $data): string
    {
        $interpolated = (string) ($compiled['compiled'])($data);
        $level = $this->validationLevel === 'strict' ? 'soft' : $this->validationLevel;

        return $this->compileMjml($interpolated, $level);
    }

    /** @param array<string,mixed> $options */
    private function buildHandlebars(string $template, array $options): Closure
    {
        $localHelpers = is_array($options['helpers'] ?? null) ? $options['helpers'] : [];
        $localPartials = is_array($options['partials'] ?? null) ? $options['partials'] : [];
        $helpers = array_replace($this->helpers, $localHelpers);
        $partials = array_replace($this->partials, $localPartials);

        $flags = LightnCandy::FLAG_HANDLEBARSJS | LightnCandy::FLAG_EXTHELPER | LightnCandy::FLAG_ERROR_EXCEPTION;
        if (($options['escape'] ?? true) === false) {
            $flags |= LightnCandy::FLAG_NOESCAPE;
        }

        $code = LightnCandy::compile($template, [
            'flags' => $flags,
            'helpers' => array_keys($helpers),
            'partials' => $partials,
        ]);
        if (! is_string($code)) {
            throw new RuntimeException('Handlebars compilation failed.');
        }

        $fn = LightnCandy::prepare($code);
        if (! is_callable($fn)) {
            throw new RuntimeException('Unable to prepare template.');
        }

        $render = Closure::fromCallable($fn);

        return static fn (array $data): string => (string) $render($data, ['helpers' => $helpers]);
    }

    /** @var array<string,string> */
    private array $rawSlots = [];

    private function compileMjml(string $source, string $validationLevel): string
    {
        $this->rawSlots = [];
        $slotIndex = 0;
        $xmlSource = preg_replace_callback(
            '/<(mj-(?:text|button|raw|table|style|title|preview|social-element))(\s[^>]*(?<!\/)|)>([\s\S]*?)<\/\1>/i',
            function (array $m) use (&$slotIndex): string {
                $token = '__MJML_RAW_'.$slotIndex.'__';
                $slotIndex++;
                $this->rawSlots[$token] = $m[3];

                return '<'.$m[1].$m[2].'>'.$token.'</'.$m[1].'>';
            },
            $source,
        ) ?? $source;

        $xmlSource = preg_replace(
            '/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/',
            '&amp;',
            $xmlSource,
        ) ?? $xmlSource;

        $errors = [];
        $dom = new DOMDocument('1.0', 'UTF-8');
        $prevUseErrors = libxml_use_internal_errors(true);
        libxml_clear_errors();
        $loaded = trim($xmlSource) !== '' && $dom->loadXML($xmlSource, LIBXML_NONET | LIBXML_COMPACT);
        if (! $loaded) {
            foreach (libxml_get_errors() as $err) {
                $errors[] = 'Line '.$err->line.': '.trim($err->message);
            }
            libxml_clear_errors();
            // Fallback parse as HTML fragment in soft/skip mode so valid elements still render.
            $dom = new DOMDocument('1.0', 'UTF-8');
            $dom->loadHTML('<?xml encoding="utf-8" ?>'.$source, LIBXML_NONET | LIBXML_NOERROR | LIBXML_NOWARNING);
        }
        libxml_clear_errors();
        libxml_use_internal_errors($prevUseErrors);

        $mjmlRoot = $this->findElement($dom, 'mjml');
        if ($mjmlRoot === null) {
            $errors[] = 'Missing root <mjml> element';
        } elseif ($validationLevel !== 'skip') {
            $this->validateElement($mjmlRoot, null, $errors);
        }

        if ($errors !== [] && $validationLevel === 'strict') {
            throw new RuntimeException('MJML validation errors: '.implode('; ', $errors));
        }

        $title = '';
        $preview = '';
        $styles = [];
        $fonts = [];
        $breakpoint = '480px';
        /** @var array<string,array<string,string>> $defaults */
        $defaults = [];
        /** @var array<string,array<string,string>> $classes */
        $classes = [];

        $head = $mjmlRoot !== null ? $this->findDirectChild($mjmlRoot, 'mj-head') : null;
        if ($head !== null) {
            foreach ($this->childElements($head) as $child) {
                $tag = strtolower($child->tagName);
                if ($tag === 'mj-title') {
                    $title = trim($this->restoreRaw($child->textContent));
                } elseif ($tag === 'mj-preview') {
                    $preview = trim($this->restoreRaw($child->textContent));
                } elseif ($tag === 'mj-style') {
                    $css = trim($this->restoreRaw($child->textContent));
                    if ($css !== '') {
                        $styles[] = $css;
                    }
                } elseif ($tag === 'mj-font') {
                    $href = trim($child->getAttribute('href'));
                    if ($href !== '') {
                        $fonts[] = $href;
                    }
                } elseif ($tag === 'mj-breakpoint') {
                    $bp = trim($child->getAttribute('width'));
                    if ($bp !== '') {
                        $breakpoint = $bp;
                    }
                } elseif ($tag === 'mj-attributes') {
                    $this->parseAttributes($child, $defaults, $classes);
                }
            }
        }

        $body = $mjmlRoot !== null ? $this->findDirectChild($mjmlRoot, 'mj-body') : null;
        $bodyAttrs = $body !== null ? $this->resolvedAttributes($body, $defaults, $classes) : [];
        $bodyBg = $bodyAttrs['background-color'] ?? '';
        $bodyWidth = $bodyAttrs['width'] ?? '600px';

        $bodyParts = [];
        if ($preview !== '') {
            $bodyParts[] = '<div style="display:none;font-size:1px;color:#ffffff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">'
                .$preview.'</div>';
        }

        $innerParts = [];
        if ($body !== null) {
            foreach ($this->childElements($body) as $child) {
                $innerParts[] = $this->renderNode($child, $defaults, $classes, $bodyWidth);
            }
        }

        $wrapperStyle = $bodyBg !== '' ? 'background-color:'.$this->escapeAttr($bodyBg).';' : '';
        $bodyParts[] = '<div'.($wrapperStyle !== '' ? ' style="'.$wrapperStyle.'"' : '').'>'
            .implode("\n", array_filter($innerParts, static fn (string $s): bool => $s !== ''))
            .'</div>';

        $headParts = [
            '<title>'.$title.'</title>',
            '<meta http-equiv="X-UA-Compatible" content="IE=edge">',
            '<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">',
            '<meta name="viewport" content="width=device-width, initial-scale=1">',
            '<style type="text/css">body{margin:0;padding:0;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}table,td{border-collapse:collapse;}img{border:0;height:auto;line-height:100%;outline:none;text-decoration:none;}</style>',
            '<style type="text/css">@media only screen and (min-width:'.$this->escapeAttr($breakpoint).'){.mj-column-per-100{width:100% !important;max-width:100%;}}</style>',
        ];
        foreach ($fonts as $fontHref) {
            $headParts[] = '<link href="'.$this->escapeAttr($fontHref).'" rel="stylesheet" type="text/css">';
        }
        foreach ($styles as $css) {
            $headParts[] = '<style type="text/css">'.$css.'</style>';
        }

        $bodyTagStyle = 'word-spacing:normal;'.($bodyBg !== '' ? 'background-color:'.$this->escapeAttr($bodyBg).';' : '');
        $html = "<!doctype html>\n"
            ."<html lang=\"und\" dir=\"auto\" xmlns=\"http://www.w3.org/1999/xhtml\">\n"
            ."<head>\n".implode("\n", $headParts)."\n</head>\n"
            ."<body style=\"{$bodyTagStyle}\">\n".implode("\n", $bodyParts)."\n</body>\n"
            .'</html>';

        if ($this->minify) {
            $minified = preg_replace('/>\s+</', '><', $html);
            $html = trim($minified ?? $html);
        } elseif ($this->beautify) {
            $html = trim($html)."\n";
        }

        return $html;
    }

    /** @param list<string> $errors */
    private function validateElement(DOMElement $el, ?string $parentTag, array &$errors): void
    {
        $tag = strtolower($el->tagName);

        if (str_starts_with($tag, 'mj-') || $tag === 'mjml') {
            if (! isset(self::KNOWN_TAGS[$tag])) {
                $errors[] = "Element {$tag} doesn't exist or is not registered";
            }

            if (isset(self::COLUMN_ONLY_TAGS[$tag]) && $parentTag !== 'mj-column' && $parentTag !== 'mj-hero') {
                $errors[] = "{$tag} cannot be used inside ".($parentTag ?? 'root');
            }

            if (($tag === 'mj-column' || $tag === 'mj-group') && $parentTag !== 'mj-section' && $parentTag !== 'mj-group') {
                $errors[] = "{$tag} cannot be used inside ".($parentTag ?? 'root');
            }

            if ($tag === 'mj-include' && $this->filePath === null) {
                // ignoreIncludes is true when filePath is unset; skip error.
            }
        }

        if ($tag === 'mj-text' || $tag === 'mj-raw' || $tag === 'mj-table' || $tag === 'mj-style') {
            return;
        }

        foreach ($this->childElements($el) as $child) {
            $this->validateElement($child, $tag, $errors);
        }
    }

    /**
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function parseAttributes(DOMElement $node, array &$defaults, array &$classes): void
    {
        foreach ($this->childElements($node) as $child) {
            $tag = strtolower($child->tagName);
            $attrs = $this->elementAttributes($child);
            if ($tag === 'mj-class') {
                $className = $attrs['name'] ?? '';
                unset($attrs['name']);
                if ($className !== '') {
                    $classes[$className] = array_merge($classes[$className] ?? [], $attrs);
                }
            } else {
                $defaults[$tag] = array_merge($defaults[$tag] ?? [], $attrs);
            }
        }
    }

    /**
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderNode(DOMElement $el, array $defaults, array $classes, string $containerWidth): string
    {
        $tag = strtolower($el->tagName);
        $attrs = $this->resolvedAttributes($el, $defaults, $classes);

        return match ($tag) {
            'mj-wrapper' => $this->renderWrapper($el, $attrs, $defaults, $classes, $containerWidth),
            'mj-section' => $this->renderSection($el, $attrs, $defaults, $classes, $containerWidth),
            'mj-group' => $this->renderGroup($el, $attrs, $defaults, $classes, $containerWidth),
            'mj-column' => $this->renderColumn($el, $attrs, $defaults, $classes, '100%'),
            'mj-text' => $this->renderText($el, $attrs),
            'mj-button' => $this->renderButton($el, $attrs),
            'mj-image' => $this->renderImage($attrs),
            'mj-divider' => $this->renderDivider($attrs),
            'mj-spacer' => $this->renderSpacer($attrs),
            'mj-raw' => $this->innerHtml($el),
            'mj-table' => $this->renderTable($el, $attrs),
            'mj-hero' => $this->renderHero($el, $attrs, $defaults, $classes, $containerWidth),
            'mj-social' => $this->renderSocial($el, $attrs, $defaults, $classes),
            default => $this->renderFallbackChildren($el, $defaults, $classes, $containerWidth),
        };
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderWrapper(DOMElement $el, array $attrs, array $defaults, array $classes, string $containerWidth): string
    {
        $bg = $attrs['background-color'] ?? '';
        $padding = $attrs['padding'] ?? '20px 0';
        $style = 'margin:0px auto;max-width:'.$this->escapeAttr($containerWidth).';'
            .($bg !== '' ? 'background:'.$this->escapeAttr($bg).';' : '');

        $children = [];
        foreach ($this->childElements($el) as $child) {
            $children[] = $this->renderNode($child, $defaults, $classes, $containerWidth);
        }

        return '<div style="'.$style.'"><table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;"><tbody><tr><td style="direction:ltr;font-size:0px;padding:'.$this->escapeAttr($padding).';text-align:center;">'
            .implode("\n", $children)
            .'</td></tr></tbody></table></div>';
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderSection(DOMElement $el, array $attrs, array $defaults, array $classes, string $containerWidth): string
    {
        $bg = $attrs['background-color'] ?? '';
        $padding = $attrs['padding'] ?? '20px 0';
        $align = $attrs['text-align'] ?? 'center';
        $cssClass = $attrs['css-class'] ?? '';

        $children = $this->childElements($el);
        $colCount = max(1, count($children));
        $defaultWidth = number_format(100 / $colCount, $colCount === 1 ? 0 : 2, '.', '').'%';

        $rendered = [];
        foreach ($children as $child) {
            $childTag = strtolower($child->tagName);
            if ($childTag === 'mj-column') {
                $childAttrs = $this->resolvedAttributes($child, $defaults, $classes);
                $rendered[] = $this->renderColumn($child, $childAttrs, $defaults, $classes, $childAttrs['width'] ?? $defaultWidth);
            } else {
                $rendered[] = $this->renderNode($child, $defaults, $classes, $containerWidth);
            }
        }

        $divStyle = 'margin:0px auto;max-width:'.$this->escapeAttr($containerWidth).';'
            .($bg !== '' ? 'background:'.$this->escapeAttr($bg).';background-color:'.$this->escapeAttr($bg).';' : '');
        $classAttr = $cssClass !== '' ? ' class="'.$this->escapeAttr($cssClass).'"' : '';

        return '<div'.$classAttr.' style="'.$divStyle.'">'
            .'<table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;"><tbody><tr>'
            .'<td style="direction:ltr;font-size:0px;padding:'.$this->escapeAttr($padding).';text-align:'.$this->escapeAttr($align).';">'
            .implode("\n", $rendered)
            .'</td></tr></tbody></table></div>';
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderGroup(DOMElement $el, array $attrs, array $defaults, array $classes, string $containerWidth): string
    {
        $children = $this->childElements($el);
        $colCount = max(1, count($children));
        $defaultWidth = number_format(100 / $colCount, $colCount === 1 ? 0 : 2, '.', '').'%';
        $width = $attrs['width'] ?? '100%';

        $rendered = [];
        foreach ($children as $child) {
            $childTag = strtolower($child->tagName);
            if ($childTag === 'mj-column') {
                $childAttrs = $this->resolvedAttributes($child, $defaults, $classes);
                $rendered[] = $this->renderColumn($child, $childAttrs, $defaults, $classes, $childAttrs['width'] ?? $defaultWidth);
            } else {
                $rendered[] = $this->renderNode($child, $defaults, $classes, $containerWidth);
            }
        }

        return '<div style="font-size:0;line-height:0;text-align:left;display:inline-block;width:'.$this->escapeAttr($width).';direction:ltr;">'
            .implode("\n", $rendered)
            .'</div>';
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderColumn(DOMElement $el, array $attrs, array $defaults, array $classes, string $width): string
    {
        $bg = $attrs['background-color'] ?? '';
        $padding = $attrs['padding'] ?? '';
        $valign = $attrs['vertical-align'] ?? 'top';
        $cssClass = trim('mj-column-per-'.preg_replace('/[^0-9]/', '', $width).' '.($attrs['css-class'] ?? ''));

        $rows = [];
        foreach ($this->childElements($el) as $child) {
            $rows[] = '<tr>'.$this->renderNode($child, $defaults, $classes, $width).'</tr>';
        }

        $tdStyle = 'vertical-align:'.$this->escapeAttr($valign).';'
            .($bg !== '' ? 'background-color:'.$this->escapeAttr($bg).';' : '')
            .($padding !== '' ? 'padding:'.$this->escapeAttr($padding).';' : '');

        return '<div class="'.$this->escapeAttr($cssClass).'" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:'.$this->escapeAttr($valign).';width:'.$this->escapeAttr($width).';">'
            .'<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="'.$tdStyle.'" width="100%"><tbody>'
            .implode("\n", $rows)
            .'</tbody></table></div>';
    }

    /** @param array<string,string> $attrs */
    private function renderText(DOMElement $el, array $attrs): string
    {
        $align = $attrs['align'] ?? 'left';
        $padding = $attrs['padding'] ?? '10px 25px';
        $fontFamily = $attrs['font-family'] ?? 'Ubuntu, Helvetica, Arial, sans-serif';
        $fontSize = $attrs['font-size'] ?? '13px';
        $fontWeight = $attrs['font-weight'] ?? '';
        $lineHeight = $attrs['line-height'] ?? '1';
        $color = $attrs['color'] ?? '#000000';
        $cssClass = $attrs['css-class'] ?? '';

        $divStyle = 'font-family:'.$this->escapeAttr($fontFamily).';'
            .'font-size:'.$this->escapeAttr($fontSize).';'
            .($fontWeight !== '' ? 'font-weight:'.$this->escapeAttr($fontWeight).';' : '')
            .'line-height:'.$this->escapeAttr($lineHeight).';'
            .'text-align:'.$this->escapeAttr($align).';'
            .'color:'.$this->escapeAttr($color).';';

        $classAttr = $cssClass !== '' ? ' class="'.$this->escapeAttr($cssClass).'"' : '';

        return '<td align="'.$this->escapeAttr($align).'"'.$classAttr.' style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'
            .'<div style="'.$divStyle.'">'.$this->innerHtml($el).'</div></td>';
    }

    /** @param array<string,string> $attrs */
    private function renderButton(DOMElement $el, array $attrs): string
    {
        $align = $attrs['align'] ?? 'center';
        $padding = $attrs['padding'] ?? '10px 25px';
        $innerPadding = $attrs['inner-padding'] ?? '10px 25px';
        $bg = $attrs['background-color'] ?? '#414141';
        $color = $attrs['color'] ?? '#ffffff';
        $borderRadius = $attrs['border-radius'] ?? '3px';
        $fontFamily = $attrs['font-family'] ?? 'Ubuntu, Helvetica, Arial, sans-serif';
        $fontSize = $attrs['font-size'] ?? '13px';
        $fontWeight = $attrs['font-weight'] ?? 'normal';
        $href = $attrs['href'] ?? '';
        $target = $attrs['target'] ?? '_blank';

        $linkStyle = 'display:inline-block;background:'.$this->escapeAttr($bg).';color:'.$this->escapeAttr($color).';'
            .'font-family:'.$this->escapeAttr($fontFamily).';font-size:'.$this->escapeAttr($fontSize).';'
            .'font-weight:'.$this->escapeAttr($fontWeight).';line-height:120%;margin:0;text-decoration:none;'
            .'padding:'.$this->escapeAttr($innerPadding).';border-radius:'.$this->escapeAttr($borderRadius).';';

        $inner = $href !== ''
            ? '<a href="'.$this->escapeAttr($href).'" style="'.$linkStyle.'" target="'.$this->escapeAttr($target).'">'.$this->innerHtml($el).'</a>'
            : '<p style="'.$linkStyle.'">'.$this->innerHtml($el).'</p>';

        return '<td align="'.$this->escapeAttr($align).'" style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'
            .'<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:separate;line-height:100%;"><tbody><tr>'
            .'<td align="center" bgcolor="'.$this->escapeAttr($bg).'" role="presentation" style="border:none;border-radius:'.$this->escapeAttr($borderRadius).';background:'.$this->escapeAttr($bg).';" valign="middle">'
            .$inner.'</td></tr></tbody></table></td>';
    }

    /** @param array<string,string> $attrs */
    private function renderImage(array $attrs): string
    {
        $align = $attrs['align'] ?? 'center';
        $padding = $attrs['padding'] ?? '10px 25px';
        $src = $attrs['src'] ?? '';
        $alt = $attrs['alt'] ?? '';
        $width = $attrs['width'] ?? '';
        $href = $attrs['href'] ?? '';

        $imgStyle = 'border:0;display:block;outline:none;text-decoration:none;height:auto;width:100%;font-size:13px;';
        $widthAttr = $width !== '' ? ' width="'.$this->escapeAttr(rtrim($width, 'px')).'"' : '';
        $img = '<img alt="'.$this->escapeAttr($alt).'" src="'.$this->escapeAttr($src).'" style="'.$imgStyle.'"'.$widthAttr.'>';
        if ($href !== '') {
            $img = '<a href="'.$this->escapeAttr($href).'" target="_blank">'.$img.'</a>';
        }

        return '<td align="'.$this->escapeAttr($align).'" style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'.$img.'</td>';
    }

    /** @param array<string,string> $attrs */
    private function renderDivider(array $attrs): string
    {
        $padding = $attrs['padding'] ?? '10px 25px';
        $borderColor = $attrs['border-color'] ?? '#000000';
        $borderStyle = $attrs['border-style'] ?? 'solid';
        $borderWidth = $attrs['border-width'] ?? '4px';
        $width = $attrs['width'] ?? '100%';

        return '<td align="center" style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'
            .'<p style="border-top:'.$this->escapeAttr($borderStyle).' '.$this->escapeAttr($borderWidth).' '.$this->escapeAttr($borderColor).';font-size:1px;margin:0px auto;width:'.$this->escapeAttr($width).';"></p></td>';
    }

    /** @param array<string,string> $attrs */
    private function renderSpacer(array $attrs): string
    {
        $height = $attrs['height'] ?? '20px';

        return '<td style="font-size:0px;word-break:break-word;">'
            .'<div style="height:'.$this->escapeAttr($height).';line-height:'.$this->escapeAttr($height).';">&#8202;</div></td>';
    }

    /** @param array<string,string> $attrs */
    private function renderTable(DOMElement $el, array $attrs): string
    {
        $padding = $attrs['padding'] ?? '10px 25px';
        $color = $attrs['color'] ?? '#000000';
        $fontSize = $attrs['font-size'] ?? '13px';
        $width = $attrs['width'] ?? '100%';

        return '<td align="left" style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'
            .'<table cellpadding="0" cellspacing="0" width="'.$this->escapeAttr($width).'" border="0" style="color:'.$this->escapeAttr($color).';font-size:'.$this->escapeAttr($fontSize).';table-layout:auto;width:'.$this->escapeAttr($width).';border:none;">'
            .$this->innerHtml($el).'</table></td>';
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderHero(DOMElement $el, array $attrs, array $defaults, array $classes, string $containerWidth): string
    {
        $bg = $attrs['background-color'] ?? '#ffffff';
        $bgUrl = $attrs['background-url'] ?? '';
        $padding = $attrs['padding'] ?? '0px';

        $rows = [];
        foreach ($this->childElements($el) as $child) {
            $rows[] = '<tr>'.$this->renderNode($child, $defaults, $classes, $containerWidth).'</tr>';
        }

        $bgStyle = 'background:'.$this->escapeAttr($bg)
            .($bgUrl !== '' ? ' url(\''.$this->escapeAttr($bgUrl).'\') no-repeat center center / cover' : '').';';

        return '<div style="margin:0 auto;max-width:'.$this->escapeAttr($containerWidth).';'.$bgStyle.'">'
            .'<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;"><tbody><tr>'
            .'<td style="padding:'.$this->escapeAttr($padding).';vertical-align:top;">'
            .'<table border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;"><tbody>'
            .implode("\n", $rows)
            .'</tbody></table></td></tr></tbody></table></div>';
    }

    /**
     * @param  array<string,string>  $attrs
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderSocial(DOMElement $el, array $attrs, array $defaults, array $classes): string
    {
        $align = $attrs['align'] ?? 'center';
        $padding = $attrs['padding'] ?? '10px 25px';
        $links = [];
        foreach ($this->childElements($el) as $child) {
            if (strtolower($child->tagName) !== 'mj-social-element') {
                continue;
            }
            $childAttrs = $this->resolvedAttributes($child, $defaults, $classes);
            $href = $childAttrs['href'] ?? '#';
            $label = trim($this->innerHtml($child));
            if ($label === '') {
                $label = $this->escapeHtml($childAttrs['name'] ?? 'social');
            }
            $links[] = '<a href="'.$this->escapeAttr($href).'" target="_blank" style="padding:0 6px;text-decoration:none;">'.$label.'</a>';
        }

        return '<td align="'.$this->escapeAttr($align).'" style="font-size:0px;padding:'.$this->escapeAttr($padding).';word-break:break-word;">'
            .implode(' ', $links).'</td>';
    }

    /**
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     */
    private function renderFallbackChildren(DOMElement $el, array $defaults, array $classes, string $containerWidth): string
    {
        $parts = [];
        foreach ($this->childElements($el) as $child) {
            $parts[] = $this->renderNode($child, $defaults, $classes, $containerWidth);
        }

        return implode("\n", $parts);
    }

    /**
     * @param  array<string,array<string,string>>  $defaults
     * @param  array<string,array<string,string>>  $classes
     * @return array<string,string>
     */
    private function resolvedAttributes(DOMElement $el, array $defaults, array $classes): array
    {
        $tag = strtolower($el->tagName);
        $resolved = $defaults['mj-all'] ?? [];
        if (isset($defaults[$tag])) {
            $resolved = array_merge($resolved, $defaults[$tag]);
        }
        $mjClass = trim($el->getAttribute('mj-class'));
        if ($mjClass !== '') {
            foreach (preg_split('/\s+/', $mjClass) ?: [] as $name) {
                if (isset($classes[$name])) {
                    $resolved = array_merge($resolved, $classes[$name]);
                }
            }
        }

        return array_merge($resolved, $this->elementAttributes($el));
    }

    /** @return array<string,string> */
    private function elementAttributes(DOMElement $el): array
    {
        $attrs = [];
        foreach ($el->attributes as $attr) {
            $attrs[$attr->nodeName] = $attr->nodeValue ?? '';
        }

        return $attrs;
    }

    private function findElement(DOMDocument $dom, string $tagName): ?DOMElement
    {
        $list = $dom->getElementsByTagName($tagName);
        $item = $list->item(0);

        return $item instanceof DOMElement ? $item : null;
    }

    private function findDirectChild(DOMElement $parent, string $tagName): ?DOMElement
    {
        foreach ($this->childElements($parent) as $child) {
            if (strtolower($child->tagName) === $tagName) {
                return $child;
            }
        }

        return null;
    }

    /** @return list<DOMElement> */
    private function childElements(DOMElement $parent): array
    {
        $out = [];
        for ($node = $parent->firstChild; $node !== null; $node = $node->nextSibling) {
            if ($node instanceof DOMElement) {
                $out[] = $node;
            }
        }

        return $out;
    }

    private function innerHtml(DOMElement $el): string
    {
        $rawText = trim($el->textContent);
        if (isset($this->rawSlots[$rawText])) {
            return trim($this->rawSlots[$rawText]);
        }

        $doc = $el->ownerDocument;
        if (! $doc instanceof DOMDocument) {
            return $this->restoreRaw($el->textContent);
        }
        $html = '';
        for ($node = $el->firstChild; $node !== null; $node = $node->nextSibling) {
            $part = $doc->saveHTML($node);
            if (is_string($part)) {
                $html .= $part;
            }
        }

        return trim($this->restoreRaw($html));
    }

    private function restoreRaw(string $text): string
    {
        if ($this->rawSlots === []) {
            return $text;
        }

        return strtr($text, $this->rawSlots);
    }

    private function escapeHtml(string $text): string
    {
        return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }

    private function escapeAttr(string $text): string
    {
        return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }
}
