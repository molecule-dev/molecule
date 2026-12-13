<?php

declare(strict_types=1);

namespace Molecule\AITools;

final class ToolCatalog
{
    /** @var array<string,true> */
    private array $loaded = [];

    /** @var array<string,true> */
    private array $initialSet;

    /**
     * @param  \Closure():list<array<string,mixed>>  $availableFn
     * @param  list<string>  $initialNames
     * @param  list<string>  $loadedNames
     * @param  (\Closure(list<string>):void)|null  $onLoad
     */
    public function __construct(
        private readonly \Closure $availableFn,
        array $initialNames,
        array $loadedNames = [],
        private readonly ?\Closure $onLoad = null,
    ) {
        $this->initialSet = array_fill_keys($initialNames, true);
        foreach ($loadedNames as $name) {
            $this->loaded[$name] = true;
        }
    }

    /** @return list<array<string,mixed>> */
    private function available(): array
    {
        return array_values(array_filter(($this->availableFn)(), static fn (array $tool): bool => ($tool['name'] ?? '') !== 'load_tools'));
    }

    /** @return array<string,mixed> */
    public function loader(): array
    {
        $deferred = array_filter($this->available(), fn (array $tool): bool => ! isset($this->initialSet[$tool['name']]));
        $summaries = [];
        foreach ($deferred as $tool) {
            $desc = (string) ($tool['description'] ?? '');
            $parts = preg_split('/\n|(?<=[.!?])\s/', $desc, 2);
            $first = mb_substr($parts[0] ?? $desc, 0, 160);
            $summaries[] = $tool['name'].': '.$first;
        }

        return [
            'name' => 'load_tools',
            'description' => 'Load additional tools by exact name before calling them. Loading only exposes their '
                .'schemas; it does not run them. They remain available for later requests. Other tools: '
                .implode('; ', $summaries),
            'parameters' => [
                'type' => 'object',
                'properties' => [
                    'names' => [
                        'type' => 'array',
                        'items' => ['type' => 'string'],
                        'minItems' => 1,
                        'description' => 'Exact tool names to load together, for example ["git_push", "git_pull"].',
                    ],
                ],
                'required' => ['names'],
            ],
            'execute' => function (mixed $input): array {
                $names = is_array($input) ? ($input['names'] ?? null) : null;
                if (! is_array($names) || $names === [] || ! array_is_list($names) || array_filter($names, static fn (mixed $n): bool => ! is_string($n)) !== []) {
                    return ['error' => 'names must be a nonempty array of exact tool names. Nothing was loaded.'];
                }
                $permitted = [];
                foreach ($this->available() as $tool) {
                    $permitted[(string) $tool['name']] = true;
                }
                $refused = array_values(array_filter($names, static fn (string $n): bool => ! isset($permitted[$n])));
                if ($refused !== []) {
                    return ['error' => 'Tools unavailable in the current mode: '.implode(', ', $refused).'. Nothing was loaded.'];
                }
                foreach ($names as $name) {
                    $this->loaded[$name] = true;
                }
                if ($this->onLoad !== null) {
                    ($this->onLoad)(array_keys($this->loaded));
                }

                return [
                    'loaded' => array_values(array_unique($names)),
                    'message' => 'Schemas loaded. Call these tools with their declared arguments.',
                ];
            },
        ];
    }

    /** @return list<array<string,mixed>> */
    public function select(): array
    {
        $tools = $this->available();
        $byName = [];
        foreach ($tools as $tool) {
            $byName[(string) $tool['name']] = $tool;
        }
        $selected = [];
        foreach ($tools as $tool) {
            if (isset($this->initialSet[(string) $tool['name']])) {
                $selected[] = $tool;
            }
        }
        $selected[] = $this->loader();
        foreach (array_keys($this->loaded) as $name) {
            if (isset($byName[$name]) && ! isset($this->initialSet[$name])) {
                $selected[] = $byName[$name];
            }
        }

        return $selected;
    }
}
