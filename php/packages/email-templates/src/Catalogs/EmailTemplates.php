<?php

declare(strict_types=1);

namespace Molecule\Catalogs;

use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Emails;
use RuntimeException;

/** @phpstan-type Template array<string,mixed> */
final class EmailTemplates
{
    /** @var array<string,Template> */
    private array $overrides = [];

    /** @var array<string,Template> */
    private readonly array $defaults;

    /** @var array<string,string> */
    public readonly array $keys;

    public function __construct(private readonly Bonds $bonds)
    {
        $json = file_get_contents(__DIR__.'/../../data/email-templates.json');
        if ($json === false) {
            throw new RuntimeException('Cannot read transactional email templates');
        }
        $data = json_decode($json, true, flags: JSON_THROW_ON_ERROR);
        $this->defaults = $data['templates'];
        $this->keys = $data['keys'];
    }

    /** @param Template $template */
    public function registerTemplate(array $template): void
    {
        $this->overrides[$template['key']] = $template;
    }

    /** @param list<Template> $templates */
    public function registerTemplates(array $templates): void
    {
        foreach ($templates as $template) {
            $this->registerTemplate($template);
        }
    }

    /** @return Template|null */
    public function getTemplate(string $key): ?array
    {
        return $this->overrides[$key] ?? $this->defaults[$key] ?? null;
    }

    public function clearRegistry(): void
    {
        $this->overrides = [];
    }

    /** @return list<Template> */
    public function listTemplates(): array
    {
        return array_values($this->overrides + $this->defaults);
    }

    /**
     * @param  Template  $template
     * @param  array<string,mixed>  $variables
     * @return array<string,string>
     */
    public function renderTemplate(array $template, array $variables = [], ?string $locale = null): array
    {
        $markers = [];
        foreach (array_keys($variables) as $index => $key) {
            $markers[$key] = 'xMoleculeValue'.$index.'Endx';
        }
        $message = [];
        foreach (['subject', 'text', 'html'] as $field) {
            if ($field === 'html' && empty($template['htmlKey'])) {
                continue;
            }
            $default = $template['default'.ucfirst($field)] ?? $template['defaultText'];
            $placed = $this->translate($template[$field.'Key'], $markers, $default, $locale);
            $message[$field] = TemplateValue::fill($placed, array_values($variables), $field === 'html');
        }

        return $message;
    }

    /**
     * @param  array<string,mixed>  $options
     * @return array<string,mixed>
     */
    public function sendTemplate(string $key, array $options): array
    {
        $template = $this->getTemplate($key);
        if ($template === null) {
            throw new InvalidArgumentException($this->translate('emailTemplates.error.unknownTemplate', ['key' => $key], 'sendTemplate: no template registered with key "{{key}}".'));
        }
        $message = ['from' => $options['from'], 'to' => $options['to']]
            + $this->renderTemplate($template, $options['variables'] ?? [], $options['locale'] ?? null);
        foreach (['cc', 'bcc', 'replyTo'] as $field) {
            if (isset($options[$field])) {
                $message[$field] = $options[$field];
            }
        }
        foreach (['subjectKey', 'textKey', 'htmlKey'] as $field) {
            if (isset($template[$field])) {
                $message[$field] = $template[$field];
            }
        }

        return (new Emails($this->bonds))->sendMail($message);
    }

    /** @param array<string,string> $values */
    private function translate(string $key, array $values, string $default, ?string $locale = null): string
    {
        $provider = $this->bonds->get('i18n');
        if ($provider !== null) {
            return $provider->t($key, $values, ['defaultValue' => $default, 'locale' => $locale]);
        }

        return preg_replace_callback('/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/u', static fn (array $m): string => $values[$m[1]] ?? '{{'.$m[1].'}}', $default)
            ?? throw new RuntimeException(preg_last_error_msg());
    }
}
