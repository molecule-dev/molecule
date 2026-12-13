<?php

declare(strict_types=1);

namespace Molecule\Providers;

use Molecule\Core\HostedProvider;

final readonly class HostedDecisions extends HostedProvider
{
    protected const int TIMEOUT = 30000;

    private const LIMIT = 'The state, questions or images exceed the service limits (100k chars of text / 10 questions / 3 images of 2 MB).';

    /** @param array<string,mixed> $input
     * @return array<mixed> */
    public function decide(array $input): array
    {
        $count = count($input['questions'] ?? []);
        if (! $count) {
            $this->invalid('"questions" must be a non-empty object keyed by question id.');
        }
        if ($count > 10) {
            $this->oversized("$count questions is over the limit of 10. ".self::LIMIT);
        }
        if (is_string($input['state'] ?? null) && ($n = $this->length($input['state'])) > 100000) {
            $this->oversized("The state is $n characters; the limit is 100000.");
        }
        $body = [];
        foreach (['state', 'questions', 'images', 'minConfidence'] as $key) {
            if (array_key_exists($key, $input)) {
                $body[$key] = $input[$key];
            }
        }
        $body['questions'] = (object) ($input['questions'] ?? []);

        return $this->call('ai-decisions/decide', $body, 'ai-decisions', 'AI decisions', self::LIMIT);
    }
}
