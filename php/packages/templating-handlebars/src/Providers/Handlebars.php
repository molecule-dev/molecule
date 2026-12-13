<?php

declare(strict_types=1);

namespace Molecule\Providers;

use LightnCandy\LightnCandy;
use RuntimeException;

/** Compile trusted application templates only. Supply untrusted values through the data argument. */
final class Handlebars
{
    private static int $counter = 0;

    /** @var array<string,callable> */
    private array $helpers;

    /** @var array<string,string> */
    private array $partials;

    private bool $escape;

    /** @param array{helpers?:array<string,callable>,partials?:array<string,string>,escape?:bool} $config */
    public function __construct(array $config = [])
    {
        $this->helpers = $config['helpers'] ?? [];
        $this->partials = $config['partials'] ?? [];
        $this->escape = $config['escape'] ?? true;
    }

    public function registerHelper(string $name, callable $helper): void
    {
        $this->helpers[$name] = $helper;
    }

    public function registerPartial(string $name, string $template): void
    {
        $this->partials[$name] = $template;
    }

    /** @param array<string,mixed> $options */
    private function build(string $template, array $options): \Closure
    {
        $helpers = array_replace($this->helpers, $options['helpers'] ?? []);
        $partials = array_replace($this->partials, $options['partials'] ?? []);
        $flags = LightnCandy::FLAG_HANDLEBARSJS | LightnCandy::FLAG_EXTHELPER | LightnCandy::FLAG_ERROR_EXCEPTION;
        if (! ($options['escape'] ?? $this->escape)) {
            $flags |= LightnCandy::FLAG_NOESCAPE;
        }
        $code = LightnCandy::compile($template, ['flags' => $flags, 'helpers' => array_keys($helpers), 'partials' => $partials]);
        if (! is_string($code)) {
            throw new RuntimeException('Handlebars compilation failed.');
        }
        $fn = LightnCandy::prepare($code);
        if (! is_callable($fn)) {
            throw new RuntimeException('Unable to prepare template.');
        }

        $render = \Closure::fromCallable($fn);

        return static fn (array $data): string => $render($data, ['helpers' => $helpers]);
    }

    /** @param array<string,mixed> $data
     * @param array<string,mixed>|null $options */
    public function render(string $template, array $data, ?array $options = null): string
    {
        return ($this->build($template, $options ?? []))($data);
    }

    /** @return array{id:string,source:string,compiled:\Closure} */
    public function compile(string $template): array
    {
        $compiled = $this->build($template, []);

        return ['id' => 'hbs-'.(++self::$counter), 'source' => $template, 'compiled' => $compiled];
    }

    /** @param array{id:string,source:string,compiled:\Closure} $compiled
     * @param array<string,mixed> $data */
    public function renderCompiled(array $compiled, array $data): string
    {
        return $compiled['compiled']($data);
    }
}
