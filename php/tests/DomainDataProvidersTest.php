<?php

declare(strict_types=1);

namespace Molecule\Tests;

use DateTimeImmutable;
use Molecule\Core\DataStore;
use Molecule\Providers\ContentValidationError;
use Molecule\Providers\CsvCodec;
use Molecule\Providers\CsvImportExport;
use Molecule\Providers\DatabaseReporting;
use Molecule\Providers\DatabaseWorkflow;
use Molecule\Providers\GdprCompliance;
use Molecule\Providers\MarkdownContent;
use Molecule\Providers\ReportingScheduler;
use Molecule\Providers\SchemaMultiTenancy;
use Molecule\Providers\WorkflowGuardRejectedError;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class DomainDataProvidersTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        $node = new Process(['node', __DIR__.'/published/domain-data-providers.mjs', $kind]);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    private function memoryStore(): DataStore
    {
        return new class implements DataStore
        {
            /** @var array<string,list<array<string,mixed>>> */
            private array $tables = [];

            private int $seq = 1;

            public function findById(string $table, string|int $id): ?array
            {
                foreach ($this->tables[$table] ?? [] as $r) {
                    if (($r['id'] ?? null) === $id) {
                        return $r;
                    }
                }

                return null;
            }

            public function findOne(string $table, array $where): ?array
            {
                $rows = $this->findMany($table, ['where' => $where]);

                return $rows[0] ?? null;
            }

            public function findMany(string $table, array $options = []): array
            {
                $rows = $this->tables[$table] ?? [];
                if (is_array($options['where'] ?? null)) {
                    $rows = array_values(array_filter($rows, static function (array $r) use ($options): bool {
                        foreach ($options['where'] as $w) {
                            if (! is_array($w)) {
                                continue;
                            }
                            $field = (string) ($w['field'] ?? '');
                            $op = (string) ($w['operator'] ?? '=');
                            $val = $w['value'] ?? null;
                            if ($op === '=' && ($r[$field] ?? null) !== $val) {
                                return false;
                            }
                            if ($op === '>' && ! (($r[$field] ?? null) > $val)) {
                                return false;
                            }
                        }

                        return true;
                    }));
                }
                if (is_array($options['orderBy'] ?? null) && $options['orderBy'] !== []) {
                    $first = $options['orderBy'][0];
                    $field = (string) ($first['field'] ?? '');
                    $dir = (string) ($first['direction'] ?? 'asc');
                    usort($rows, static function (array $a, array $b) use ($field, $dir): int {
                        $cmp = strcmp((string) ($a[$field] ?? ''), (string) ($b[$field] ?? ''));

                        return $dir === 'desc' ? -$cmp : $cmp;
                    });
                }
                if (is_int($options['limit'] ?? null)) {
                    $rows = array_slice($rows, 0, $options['limit']);
                }
                if (is_array($options['select'] ?? null) && $options['select'] !== []) {
                    $cols = $options['select'];
                    $rows = array_map(static function (array $r) use ($cols): array {
                        $out = [];
                        foreach ($cols as $c) {
                            $out[(string) $c] = $r[(string) $c] ?? null;
                        }

                        return $out;
                    }, $rows);
                }

                return $rows;
            }

            public function count(string $table, array $where = []): int
            {
                return count($this->findMany($table, ['where' => $where]));
            }

            public function create(string $table, array $data): array
            {
                $now = '2026-12-10T00:00:00.000Z';
                $row = array_merge(['id' => $table.'_'.$this->seq++, 'createdAt' => $now, 'updatedAt' => $now], $data);
                $this->tables[$table][] = $row;

                return ['data' => $row, 'affected' => 1];
            }

            public function updateById(string $table, string|int $id, array $data): array
            {
                foreach ($this->tables[$table] ?? [] as $i => $r) {
                    if (($r['id'] ?? null) === $id) {
                        $this->tables[$table][$i] = array_merge($r, $data);

                        return ['data' => $this->tables[$table][$i], 'affected' => 1];
                    }
                }

                return ['data' => null, 'affected' => 0];
            }

            public function updateMany(string $table, array $where, array $data): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function deleteById(string $table, string|int $id): array
            {
                return ['data' => null, 'affected' => 0];
            }

            public function deleteMany(string $table, array $where): array
            {
                return ['data' => null, 'affected' => 0];
            }
        };
    }

    public function test_compliance_gdpr(): void
    {
        $ref = $this->reference('compliance-gdpr');
        $deleted = [];
        $gdpr = new GdprCompliance([
            'categories' => ['profile', 'preferences', 'billing', 'activity'],
            'legalObligationCategories' => ['billing'],
            'dataCollectors' => [
                ['category' => 'profile', 'collect' => static fn (string $u): array => ['id' => $u, 'name' => 'Alice'], 'delete' => static function (string $u) use (&$deleted): void {
                    $deleted[] = "profile:{$u}";
                }],
                ['category' => 'preferences', 'collect' => static fn (): array => ['theme' => 'dark'], 'delete' => static function (string $u) use (&$deleted): void {
                    $deleted[] = "preferences:{$u}";
                }],
                ['category' => 'billing', 'collect' => static fn (): array => ['plan' => 'pro']],
            ],
        ]);
        $gdpr->setConsent('u1', ['purpose' => 'marketing', 'granted' => true, 'legalBasis' => 'consent']);
        $gdpr->setConsent('u1', ['purpose' => 'invoicing', 'granted' => true, 'legalBasis' => 'legal_obligation']);
        $exported = $gdpr->exportUserData('u1');
        $delPartial = $gdpr->deleteUserData('u1');
        $consentAfter = $gdpr->getConsent('u1');
        $logActivities = array_map(
            static fn (array $e): array => ['activity' => $e['activity'], 'category' => $e['category'], 'legalBasis' => $e['legalBasis'], 'processor' => $e['processor']],
            $gdpr->getDataProcessingLog('u1'),
        );

        self::assertSame($ref['exportCategories'], $exported['categories']);
        self::assertSame($ref['exportProfile'], $exported['data']['profile']);
        self::assertSame($ref['exportBilling'], $exported['data']['billing']);
        self::assertSame($ref['exportConsentsCount'], count($exported['data']['consents']));
        self::assertSame($ref['delStatus'], $delPartial['status']);
        self::assertSame($ref['deletedCategories'], $delPartial['deletedCategories']);
        self::assertSame($ref['retainedCategories'], $delPartial['retainedCategories']);
        self::assertSame($ref['deletedHooks'], $deleted);
        self::assertSame(
            $ref['remainingConsents'],
            array_map(static fn (array $c): array => ['purpose' => $c['purpose'], 'granted' => $c['granted'], 'legalBasis' => $c['legalBasis']], $consentAfter['consents']),
        );
        self::assertSame($ref['logActivities'], $logActivities);
    }

    public function test_content_markdown(): void
    {
        $ref = $this->reference('content-markdown');
        $dir = sys_get_temp_dir().'/md-php-'.bin2hex(random_bytes(6));
        mkdir($dir.'/nested', 0755, true);
        try {
            file_put_contents($dir.'/first.md', "---\ntitle: First Post\nslug: custom-first\ndate: 2026-12-01\ntags: [news, release]\n---\n\nHello **world**.\n");
            file_put_contents($dir.'/nested/second.markdown', "---\ntitle: Second Post\ndate: 2026-12-05\ndraft: true\n---\nDraft body\n");
            file_put_contents($dir.'/nested/third.md', "---\ntitle: Third Post\ndate: 2026-12-03\n---\nThird body\n");

            $p = new MarkdownContent;
            $strip = static fn (array $r): array => [
                'slug' => $r['slug'], 'title' => $r['title'] ?? null, 'date' => $r['date'] ?? null,
                'draft' => $r['draft'], 'body' => $r['body'], 'frontMatter' => $r['frontMatter'],
            ];
            $published = array_map($strip, $p->readDirectory($dir, ['requiredFields' => ['title']]));
            $withDrafts = array_map($strip, $p->readDirectory($dir, ['includeDrafts' => true]));

            $errCode = '';
            try {
                $p->parse(['path' => 'bad.md', 'source' => "---\ntitle: Unclosed"]);
            } catch (ContentValidationError $e) {
                $errCode = $e->errorCode;
            }
            $missingReq = '';
            try {
                $p->parse(['path' => 'noreq.md', 'source' => "---\nslug: ok\n---\nbody"], ['requiredFields' => ['title']]);
            } catch (ContentValidationError $e) {
                $missingReq = $e->reason;
            }

            self::assertSame($ref['published'], $published);
            self::assertSame($ref['withDrafts'], $withDrafts);
            self::assertSame($ref['errCode'], $errCode);
            self::assertSame($ref['missingReq'], $missingReq);
        } finally {
            @unlink($dir.'/first.md');
            @unlink($dir.'/nested/second.markdown');
            @unlink($dir.'/nested/third.md');
            @rmdir($dir.'/nested');
            @rmdir($dir);
        }
    }

    public function test_import_export_csv(): void
    {
        $ref = $this->reference('import-export-csv');
        $store = $this->memoryStore();
        $provider = new CsvImportExport($store, ['maxImportBytes' => 1024, 'maxImportRows' => 10]);

        $parsed = CsvCodec::parseCSV("\xEF\xBB\xBFname,note,amount\nAlice,\"Hello, \"\"World\"\"\",-42.5\nBob,=HYPERLINK(\"http://evil\"),100\n");
        $imp = $provider->importCSV('items', "name,note,amount\nAlice,\"Hello, \"\"World\"\"\",-42.5\nBob,=HYPERLINK(\"http://evil\"),100\n", [
            'mapping' => ['name' => 'title'],
            'validateRow' => static fn (array $row): bool => ($row['title'] ?? '') !== '',
        ]);
        $exportedCsv = $provider->exportCSV('items', ['columns' => ['title', 'note', 'amount'], 'orderBy' => [['field' => 'title', 'direction' => 'asc']]]);
        $exportedExcel = $provider->exportExcel('items', ['columns' => ['title', 'note', 'amount'], 'orderBy' => [['field' => 'title', 'direction' => 'asc']]]);
        $job = $provider->getJobStatus((string) $imp['jobId']);

        $tooBigErr = '';
        try {
            $provider->importCSV('items', str_repeat('a', 2000));
        } catch (RuntimeException $e) {
            $tooBigErr = $e->getMessage();
        }

        self::assertSame($ref['parsed'], $parsed);
        self::assertSame($ref['importCounts'], [
            'totalRows' => $imp['totalRows'],
            'importedRows' => $imp['importedRows'],
            'skippedRows' => $imp['skippedRows'],
            'errors' => $imp['errors'],
        ]);
        self::assertSame($ref['exportedCsv'], $exportedCsv);
        self::assertSame($ref['exportedExcel'], $exportedExcel);
        self::assertSame($ref['jobStatus'], $job['status']);
        self::assertSame($ref['tooBigErr'], $tooBigErr);
    }

    public function test_multi_tenancy_schema(): void
    {
        $ref = $this->reference('multi-tenancy-schema');
        $p = new SchemaMultiTenancy([
            'resolveAuthorizedTenantIds' => static fn (mixed $req): mixed => is_array($req) ? ($req['authorizedTenants'] ?? []) : [],
        ]);
        $t1 = $p->createTenant(['name' => 'Acme', 'metadata' => ['tier' => 'pro']]);
        $t1Id = (string) $t1['id'];
        $scoped = SchemaMultiTenancy::runWithTenant($t1Id, static function () use ($p): array {
            $before = $p->getTenant();
            $p->setTenant('other');

            return ['before' => $before, 'after' => $p->getTenant()];
        });
        $outside = $p->getTenant();
        $outsideSetErr = '';
        try {
            $p->setTenant('x');
        } catch (RuntimeException $e) {
            $outsideSetErr = $e->getMessage();
        }

        $mw = $p->getTenantMiddleware();
        $runMw = static function (array $req) use ($mw, $p): array {
            $res = new class
            {
                public int $statusCode = 200;

                /** @var array<string,mixed>|null */
                public ?array $body = null;

                public function status(int $c): self
                {
                    $this->statusCode = $c;

                    return $this;
                }

                /** @param array<string,mixed> $b */
                public function json(array $b): self
                {
                    $this->body = $b;

                    return $this;
                }
            };
            $activeInNext = null;
            $mw($req, $res, static function () use (&$activeInNext, $p): void {
                $activeInNext = $p->getTenant();
            });

            return ['status' => $res->statusCode, 'body' => $res->body, 'activeInNext' => $activeInNext];
        };

        $rMissing = $runMw(['headers' => []]);
        $rForbidden = $runMw(['headers' => ['x-tenant-id' => $t1Id], 'authorizedTenants' => ['other']]);
        $rOk = $runMw(['headers' => ['x-tenant-id' => $t1Id], 'authorizedTenants' => [$t1Id]]);
        $rNotFound = $runMw(['headers' => ['x-tenant-id' => 'ghost'], 'authorizedTenants' => ['ghost']]);
        $p->deleteTenant($t1Id);

        self::assertSame($t1Id, $scoped['before']);
        self::assertSame('other', $scoped['after']);
        self::assertNull($outside);
        self::assertSame($ref['outsideSetErr'], $outsideSetErr);
        self::assertSame($ref['rMissing'], $rMissing);
        self::assertSame($ref['rForbidden']['status'], $rForbidden['status']);
        self::assertSame($ref['rForbidden']['body'], str_replace($t1Id, '<ID>', (string) ($rForbidden['body']['error'] ?? '')));
        self::assertSame($ref['rOk'], ['status' => $rOk['status'], 'matched' => $rOk['activeInNext'] === $t1Id]);
        self::assertSame($ref['rNotFound'], $rNotFound);
        self::assertSame($ref['remaining'], count($p->listTenants()));
    }

    public function test_reporting_database(): void
    {
        $ref = $this->reference('reporting-database');
        $aggQ = [
            'table' => 'orders',
            'dimensions' => ['region'],
            'measures' => [
                ['field' => 'amount', 'function' => 'sum', 'alias' => 'total_rev'],
                ['field' => '*', 'function' => 'count', 'alias' => 'order_count'],
            ],
            'filters' => [
                ['field' => 'status', 'operator' => 'in', 'value' => ['paid', 'shipped']],
                ['field' => 'amount', 'operator' => 'between', 'value' => [10, 500]],
            ],
            'having' => [['field' => 'total_rev', 'operator' => 'gte', 'value' => 100]],
            'orderBy' => [['field' => 'total_rev', 'direction' => 'desc']],
            'limit' => 50,
        ];
        $executed = [];
        $provider = new DatabaseReporting(static function (string $sql, array $params) use ($aggQ, &$executed): array {
            $executed[] = ['sql' => trim($sql), 'params' => $params];
            if (str_contains($sql, 'COUNT(*) AS "total"')) {
                return ['rows' => [['total' => '2']]];
            }
            if (str_contains($sql, 'date_trunc')) {
                return ['rows' => [['date' => '2026-01-01T00:00:00.000Z', 'rev' => '150']]];
            }
            if (str_contains($sql, 'FROM "_reporting_schedules"')) {
                return ['rows' => [[
                    'id' => 'sch_1', 'name' => 'Daily', 'query' => json_encode($aggQ, JSON_THROW_ON_ERROR),
                    'format' => 'csv', 'schedule' => '0 9 * * 1-5',
                    'recipients' => json_encode(['ops@example.com'], JSON_THROW_ON_ERROR),
                    'created_at' => '2026-01-01T00:00:00.000Z', 'last_run_at' => null,
                ]]];
            }

            return ['rows' => [
                ['region' => 'us', 'total_rev' => 250, 'order_count' => 3],
                ['region' => '=SUM(A1)', 'total_rev' => 120, 'order_count' => 1],
            ]];
        });

        $aggRes = $provider->aggregate($aggQ);
        $tsRes = $provider->timeSeries([
            'table' => 'orders', 'dateField' => 'created_at', 'interval' => 'day',
            'measures' => [['field' => 'amount', 'function' => 'sum', 'alias' => 'rev']],
            'startDate' => '2026-01-01', 'endDate' => '2026-01-31',
        ]);
        $csvOut = $provider->export($aggQ, 'csv');
        $xlsxOut = $provider->export($aggQ, 'xlsx');
        $delivered = [];
        $runDue = $provider->runDueReports(
            static function (array $payload) use (&$delivered): void {
                $delivered[] = [
                    'id' => $payload['schedule']['id'],
                    'format' => $payload['format'],
                    'recipients' => $payload['recipients'],
                    'csv' => $payload['data'],
                ];
            },
            ['now' => new DateTimeImmutable('2026-12-11T09:00:00.000Z')],
        );
        $cronChecks = [
            ReportingScheduler::cronMatches('0 9 * * 1-5', new DateTimeImmutable('2026-12-11T09:00:00Z')),
            ReportingScheduler::cronMatches('0 9 * * 1-5', new DateTimeImmutable('2026-12-12T09:00:00Z')),
            ReportingScheduler::cronMatches('*/15 * * * 7', new DateTimeImmutable('2026-12-13T10:30:00Z')),
            ReportingScheduler::isScheduleDue(['schedule' => '0 9 * * *', 'lastRunAt' => '2026-12-11T09:00:10Z'], new DateTimeImmutable('2026-12-11T09:00:45Z')),
        ];

        self::assertSame($ref['executed'], array_slice($executed, 0, 3));
        self::assertSame($ref['aggRes'], $aggRes);
        self::assertSame($ref['tsRes'], $tsRes);
        self::assertSame($ref['csvOut'], $csvOut);
        self::assertSame($ref['xlsxOut'], $xlsxOut);
        self::assertSame($ref['runDue'], $runDue);
        self::assertSame($ref['delivered'], $delivered);
        self::assertSame($ref['cronChecks'], $cronChecks);
    }

    public function test_workflow_database(): void
    {
        $ref = $this->reference('workflow-database');
        $store = $this->memoryStore();
        $workflow = new DatabaseWorkflow($store);
        $order = [];
        $workflow->registerGuard('hasReviewer', static fn (array &$ctx): bool => ! empty($ctx['data']['reviewer']));
        $workflow->registerHook('onDraftExit', static function (array &$ctx) use (&$order): void {
            $order[] = 'exit:'.$ctx['fromState'];
        });
        $workflow->registerAction('stampSubmitted', static function (array &$ctx) use (&$order): void {
            $order[] = 'action:'.$ctx['action'];
            $ctx['data']['stamped'] = true;
        });
        $workflow->registerHook('onReviewEnter', static function (array &$ctx) use (&$order): void {
            $order[] = 'enter:'.$ctx['toState'];
        });

        $wf = $workflow->createWorkflow([
            'name' => 'Document Approval',
            'initialState' => 'draft',
            'states' => [
                'draft' => [
                    'onExit' => 'onDraftExit',
                    'transitions' => ['submit' => ['target' => 'review', 'guard' => 'hasReviewer', 'action' => 'stampSubmitted']],
                ],
                'review' => [
                    'onEnter' => 'onReviewEnter',
                    'transitions' => ['approve' => ['target' => 'approved']],
                ],
                'approved' => ['transitions' => []],
            ],
        ]);
        $inst = $workflow->startInstance((string) $wf['id'], ['docId' => 'd1']);

        $guardErr = '';
        try {
            $workflow->transition((string) $inst['id'], 'submit');
        } catch (WorkflowGuardRejectedError $e) {
            $guardErr = 'WorkflowGuardRejectedError:'.$e->guard;
        }
        $afterSubmit = $workflow->transition((string) $inst['id'], 'submit', ['reviewer' => 'bob']);
        $state = $workflow->getState((string) $inst['id']);
        $actions = $workflow->getAvailableActions((string) $inst['id']);
        $history = array_map(
            static fn (array $e): array => ['action' => $e['action'], 'fromState' => $e['fromState'], 'toState' => $e['toState'], 'data' => $e['data'] ?? null],
            $workflow->getHistory((string) $inst['id']),
        );

        self::assertSame($ref['wfName'], $wf['name']);
        self::assertSame($ref['initialState'], $inst['state']);
        self::assertSame($ref['guardErr'], $guardErr);
        self::assertSame($ref['afterSubmitState'], $afterSubmit['state']);
        self::assertSame($ref['afterSubmitData'], $afterSubmit['data']);
        self::assertSame($ref['state'], $state);
        self::assertSame($ref['actions'], $actions);
        self::assertSame($ref['order'], $order);
        self::assertSame($ref['history'], $history);
    }
}
