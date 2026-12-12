<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class UnsupportedSqlFeatureError extends RuntimeException
{
    public readonly string $feature;

    public readonly string $detail;

    public readonly ?string $source;

    /** @param array{feature:string,detail:string,message:string,source?:?string} $issue */
    public function __construct(array $issue)
    {
        parent::__construct($issue['message']);
        $this->feature = $issue['feature'];
        $this->detail = $issue['detail'];
        $this->source = $issue['source'] ?? null;
    }
}
