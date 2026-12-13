<?php

declare(strict_types=1);

namespace Molecule\Providers;

final class GdprCompliance
{
    /** @var list<string> */
    private const ALL_CATEGORIES = [
        'profile',
        'activity',
        'preferences',
        'communications',
        'billing',
        'analytics',
        'content',
        'authentication',
    ];

    /** @var list<string> */
    private const DEFAULT_LEGAL_OBLIGATION_CATEGORIES = ['billing'];

    /** @var list<string> */
    private array $categories;

    /** @var list<string> */
    private array $legalObligationCategories;

    private string $defaultLegalBasis;

    /** @var list<array{category:string,collect:callable(string):mixed,delete?:(callable(string):mixed)|null}> */
    private array $dataCollectors;

    /** @var array<string,list<array<string,mixed>>> */
    private array $consentStore = [];

    /** @var array<string,list<array<string,mixed>>> */
    private array $processingLogStore = [];

    /** @var array<string,array<string,mixed>> */
    private array $deletionStore = [];

    /**
     * @param  array{
     *     categories?:list<string>,
     *     legalObligationCategories?:list<string>,
     *     defaultLegalBasis?:string,
     *     dataCollectors?:list<array{category:string,collect:callable(string):mixed,delete?:(callable(string):mixed)|null}>
     * }  $config
     */
    public function __construct(array $config = [])
    {
        $this->categories = $config['categories'] ?? self::ALL_CATEGORIES;
        $this->legalObligationCategories = $config['legalObligationCategories'] ?? self::DEFAULT_LEGAL_OBLIGATION_CATEGORIES;
        $this->defaultLegalBasis = $config['defaultLegalBasis'] ?? 'consent';
        $this->dataCollectors = $config['dataCollectors'] ?? [];
    }

    /** @return array<string,mixed> */
    public function exportUserData(string $userId, string $format = 'json'): array
    {
        $targetCategories = array_values(array_filter(
            $this->categories,
            static fn (string $c): bool => in_array($c, self::ALL_CATEGORIES, true),
        ));
        $data = [];
        foreach ($this->dataCollectors as $collector) {
            if (in_array($collector['category'], $targetCategories, true)) {
                $data[$collector['category']] = ($collector['collect'])($userId);
            }
        }
        if (isset($this->consentStore[$userId])) {
            $data['consents'] = $this->consentStore[$userId];
        }
        $this->recordProcessing($userId, 'data_export', 'profile');

        return [
            'userId' => $userId,
            'exportedAt' => gmdate('Y-m-d\TH:i:s.000\Z'),
            'format' => $format,
            'data' => $data,
            'categories' => $targetCategories,
        ];
    }

    /**
     * @param  array{categories?:list<string>,retainLegalObligations?:bool}  $options
     * @return array<string,mixed>
     */
    public function deleteUserData(string $userId, array $options = []): array
    {
        $requestedCategories = $options['categories'] ?? $this->categories;
        $retainLegal = $options['retainLegalObligations'] ?? true;

        $deletedCategories = [];
        $retainedCategories = [];
        $skippedCategories = [];

        foreach ($requestedCategories as $category) {
            if ($retainLegal && in_array($category, $this->legalObligationCategories, true)) {
                $retainedCategories[] = $category;

                continue;
            }
            $erased = false;
            foreach ($this->dataCollectors as $collector) {
                if ($collector['category'] === $category && isset($collector['delete'])) {
                    ($collector['delete'])($userId);
                    $erased = true;
                }
            }
            if ($erased) {
                $deletedCategories[] = $category;
            } else {
                $skippedCategories[] = $category;
            }
        }

        if ($deletedCategories === []) {
            if ($skippedCategories !== []) {
                $status = 'failed';
            } elseif ($retainedCategories !== []) {
                $status = 'partial';
            } else {
                $status = 'completed';
            }
        } elseif ($skippedCategories !== []) {
            $status = 'partial';
        } else {
            $status = 'completed';
        }

        if ($deletedCategories !== []) {
            $this->recordProcessing($userId, 'data_deletion', $deletedCategories[0]);
        }

        $nowIso = gmdate('Y-m-d\TH:i:s.000\Z');
        $result = [
            'userId' => $userId,
            'status' => $status,
            'deletedCategories' => $deletedCategories,
            'retainedCategories' => $retainedCategories,
            'requestedAt' => $nowIso,
        ];
        if ($status !== 'failed') {
            $result['completedAt'] = $nowIso;
        }
        $this->deletionStore[$userId] = $result;

        $erasureRequested = array_merge($deletedCategories, $skippedCategories);
        if (in_array('profile', $erasureRequested, true) || in_array('preferences', $erasureRequested, true)) {
            if (isset($this->consentStore[$userId])) {
                $retained = array_values(array_filter(
                    $this->consentStore[$userId],
                    static fn (array $c): bool => $retainedCategories !== [] && ($c['legalBasis'] ?? null) === 'legal_obligation',
                ));
                if ($retained !== []) {
                    $this->consentStore[$userId] = $retained;
                } else {
                    unset($this->consentStore[$userId]);
                }
            }
        }

        return $result;
    }

    /** @return array<string,mixed> */
    public function getConsent(string $userId): array
    {
        $consents = $this->consentStore[$userId] ?? [];
        $updatedAt = gmdate('Y-m-d\TH:i:s.000\Z');
        if ($consents !== []) {
            $latest = (string) ($consents[0]['updatedAt'] ?? $updatedAt);
            foreach ($consents as $c) {
                $ts = (string) ($c['updatedAt'] ?? '');
                if ($ts > $latest) {
                    $latest = $ts;
                }
            }
            $updatedAt = $latest;
        }

        return [
            'userId' => $userId,
            'consents' => $consents,
            'updatedAt' => $updatedAt,
        ];
    }

    /** @param array{purpose:string,granted:bool,legalBasis?:string} $consent */
    public function setConsent(string $userId, array $consent): void
    {
        $consents = $this->consentStore[$userId] ?? [];
        $entry = [
            'purpose' => $consent['purpose'],
            'granted' => $consent['granted'],
            'updatedAt' => gmdate('Y-m-d\TH:i:s.000\Z'),
        ];
        if (isset($consent['legalBasis'])) {
            $entry['legalBasis'] = $consent['legalBasis'];
        }
        $found = false;
        foreach ($consents as $i => $c) {
            if (($c['purpose'] ?? null) === $consent['purpose']) {
                $consents[$i] = $entry;
                $found = true;
                break;
            }
        }
        if (! $found) {
            $consents[] = $entry;
        }
        $this->consentStore[$userId] = $consents;
        $this->recordProcessing($userId, $consent['granted'] ? 'consent_granted' : 'consent_revoked', 'preferences');
    }

    /** @return list<array<string,mixed>> */
    public function getDataProcessingLog(string $userId): array
    {
        return $this->processingLogStore[$userId] ?? [];
    }

    /** @return array<string,mixed>|null */
    public function getDeletionStatus(string $userId): ?array
    {
        return $this->deletionStore[$userId] ?? null;
    }

    private function recordProcessing(string $userId, string $activity, string $category): void
    {
        $this->processingLogStore[$userId] ??= [];
        $this->processingLogStore[$userId][] = [
            'id' => base_convert((string) (int) floor(microtime(true) * 1000), 10, 36).'-'.bin2hex(random_bytes(4)),
            'userId' => $userId,
            'activity' => $activity,
            'category' => $category,
            'legalBasis' => $this->defaultLegalBasis,
            'processor' => 'gdpr-compliance-provider',
            'timestamp' => gmdate('Y-m-d\TH:i:s.000\Z'),
        ];
    }
}
