<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use Molecule\Bonds;
use Molecule\Core\Paracrine;
use Molecule\Providers\FileParacrine;
use Molecule\Providers\ParacrineCli;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ParacrineFileContractTest extends TestCase
{
    public function test_paracrine_file_contract(): void
    {
        $process = new Process(['node', __DIR__.'/published/paracrine-file-contract.mjs', 'contract']);
        $ref = json_decode($process->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

        $root = $this->tempDir('paracrine-php-');
        try {
            $store = new FileParacrine(['rootDir' => $root]);

            // Wire through core Paracrine bond accessor to verify compatibility
            $bonds = new Bonds;
            $core = new Paracrine($bonds);
            $core->setProvider($store);
            self::assertTrue($core->hasProvider());
            self::assertSame($store, $core->requireProvider());

            // 1. Validation errors
            self::assertSame($ref['validation'], [
                'badSender' => $this->catchMessage(static fn () => $store->send(['from' => '../evil', 'to' => 'bob', 'body' => 'x'])),
                'badRecipient' => $this->catchMessage(static fn () => $store->send(['from' => 'alice', 'to' => 'a/b', 'body' => 'x'])),
                'badMailbox' => $this->catchMessage(static fn () => $store->pending('bad/id')),
                'badMsgId' => $this->catchMessage(static fn () => $store->ack('../id', 'bob')),
                'badSince' => $this->catchMessage(static fn () => $store->receive(['for' => 'bob', 'since' => 'not-a-date'])),
                'badPurgeBefore' => $this->catchMessage(static fn () => $store->purge(['before' => 'nope'])),
                'badClaimSince' => $this->catchMessage(static fn () => $store->claimPending('bob', ['since' => 'nope'])),
            ]);

            // 2. Register + send + receive + pending + ack + reads + claims
            $store->pending('bob');
            $mBroad = $store->send(['from' => 'alice', 'to' => '*', 'subject' => 'sys:boot', 'body' => 'all hands']);
            $mDirect1 = $store->send(['from' => 'alice', 'to' => 'bob', 'subject' => 'task:1', 'body' => 'first', 'threadId' => 't1']);
            $mDirect2 = $store->send(['from' => 'alice', 'to' => 'bob', 'subject' => 'other:2', 'body' => 'second']);

            $allForBob = $store->receive(['for' => 'bob']);
            $prefixForBob = $store->receive(['for' => 'bob', 'subjectPrefix' => 'task:']);

            $claimed = $store->claimPending('bob', ['limit' => 2]);
            $store->releaseClaims([
                ['messageId' => $claimed['claims'][1]['messageId'], 'recipientId' => 'bob', 'claimToken' => $claimed['claims'][1]['claimToken']],
            ]);
            $store->acknowledgeClaims(
                [['messageId' => $claimed['claims'][0]['messageId'], 'recipientId' => 'bob', 'claimToken' => 'wrong-token']],
                'bob',
            );
            $readsAfterWrong = $store->reads($claimed['claims'][0]['messageId']);
            $store->acknowledgeClaims(
                [['messageId' => $claimed['claims'][0]['messageId'], 'recipientId' => 'bob', 'claimToken' => $claimed['claims'][0]['claimToken']]],
                'bob',
            );
            $readsAfterDelivery = $store->reads($claimed['claims'][0]['messageId']);

            $store->ack($mDirect2['id'], 'bob');
            $unreadAfterAck = $store->receive(['for' => 'bob', 'unreadOnly' => true]);
            $readsDirect2 = $store->reads($mDirect2['id']);
            $pendingRemaining = $store->pending('bob');

            self::assertSame($ref['flow'], [
                'name' => $store->name,
                'allSubjects' => array_map(static fn (array $m): ?string => $m['subject'] ?? null, $allForBob),
                'prefixSubjects' => array_map(static fn (array $m): ?string => $m['subject'] ?? null, $prefixForBob),
                'claimedOrder' => array_map(static fn (array $c): ?string => $c['message']['subject'] ?? null, $claimed['claims']),
                'claimedHidden' => $claimed['hidden'],
                'readsAfterWrongCount' => count($readsAfterWrong),
                'readsAfterDeliveryBy' => array_map(static fn (array $r): string => $r['by'], $readsAfterDelivery),
                'unreadSubjects' => array_map(static fn (array $m): ?string => $m['subject'] ?? null, $unreadAfterAck),
                'readsDirect2By' => array_map(static fn (array $r): string => $r['by'], $readsDirect2),
                'pendingRemainingCount' => count($pendingRemaining),
                'pendingMatchesBroad' => ($pendingRemaining[0] ?? null) === $mBroad['id'].'.json',
                'idShapesValid' => array_all([$mBroad['id'], $mDirect1['id'], $mDirect2['id']], static fn (string $id): bool => count(explode('-', $id)) >= 7),
            ]);

            // 4. Purge
            $purgedFuture = $store->purge(['before' => '2099-01-01T00:00:00.000Z', 'includeReceipts' => false]);
            $readsPreserved = count($store->reads($mDirect2['id']));
            $mNew = $store->send(['from' => 'alice', 'to' => 'bob', 'body' => 'fresh']);
            $store->ack($mNew['id'], 'bob');
            $purgedWithReceipts = $store->purge(['before' => '2099-01-01T00:00:00.000Z', 'includeReceipts' => true]);
            $readsGone = count($store->reads($mNew['id']));

            self::assertSame($ref['purge'], compact('purgedFuture', 'readsPreserved', 'purgedWithReceipts', 'readsGone'));
            $store->close();

            // 5. Legacy JSON import + aged malformed quarantine
            $legacyRoot = $this->tempDir('paracrine-legacy-php-');
            try {
                mkdir($legacyRoot.'/messages/bob', 0700, true);
                mkdir($legacyRoot.'/reads/leg-1', 0700, true);
                file_put_contents($legacyRoot.'/messages/bob/leg-1.json', json_encode([
                    'id' => 'leg-1',
                    'from' => 'alice',
                    'to' => 'bob',
                    'subject' => 'old',
                    'body' => 'legacy body',
                    'sentAt' => '2025-01-01T00:00:00.000Z',
                ], JSON_THROW_ON_ERROR));
                file_put_contents($legacyRoot.'/reads/leg-1/bob.json', json_encode([
                    'at' => '2025-01-02T00:00:00.000Z',
                ], JSON_THROW_ON_ERROR));
                $badPath = $legacyRoot.'/messages/bob/corrupt.json';
                file_put_contents($badPath, '{not valid json');
                touch($badPath, time() - 120);

                $legacyStore = new FileParacrine(['rootDir' => $legacyRoot]);
                $legacyInbox = $legacyStore->receive(['for' => 'bob']);
                $legacyPending = $legacyStore->pending('bob');
                $legacyReads = $legacyStore->reads('leg-1');
                $legacyStatus = $legacyStore->status();
                $legacyStore->close();

                self::assertSame($ref['legacy'], [
                    'inbox' => $legacyInbox,
                    'pending' => $legacyPending,
                    'reads' => $legacyReads,
                    'unreadableRelative' => array_map(
                        static fn (string $p): string => substr($p, strlen($legacyRoot) + 1),
                        $legacyStatus['unreadableLegacyFiles'],
                    ),
                ]);
            } finally {
                $this->rmTree($legacyRoot);
            }

            // 6. CLI
            $cliRoot = $this->tempDir('paracrine-cli-php-');
            try {
                $sendOut = ParacrineCli::runCli(['send', '--from', 'a1', '--to', 'b1', '--subject', 'hi', 'hello', 'world'], ['rootDir' => $cliRoot]);
                $sent = json_decode($sendOut[0], true, flags: JSON_THROW_ON_ERROR);
                $recvText = ParacrineCli::runCli(['recv', '--for', 'b1', '--text'], ['rootDir' => $cliRoot]);
                $ackOut = ParacrineCli::runCli(['ack', '--for', 'b1', $sent['id']], ['rootDir' => $cliRoot]);
                $recvUnread = ParacrineCli::runCli(['recv', '--for', 'b1', '--unread', '--text'], ['rootDir' => $cliRoot]);
                $statusText = ParacrineCli::runCli(['status', '--text'], ['rootDir' => $cliRoot]);
                $usageErr = $this->catchMessage(static fn () => ParacrineCli::runCli(['bogus'], ['rootDir' => $cliRoot]));

                self::assertSame($ref['cli'], [
                    'sentFrom' => $sent['from'],
                    'sentTo' => $sent['to'],
                    'sentSubject' => $sent['subject'],
                    'sentBody' => $sent['body'],
                    'recvTextHasHeader' => str_contains($recvText[0], "a1 -> b1 \u{2014} hi\nhello world"),
                    'ackOut' => $ackOut,
                    'recvUnread' => $recvUnread,
                    'statusText' => $statusText,
                    'usageErr' => $usageErr,
                ]);
            } finally {
                $this->rmTree($cliRoot);
            }
        } finally {
            $this->rmTree($root);
        }
    }

    public function test_paracrine_file_cross_runtime_interop(): void
    {
        $shared = $this->tempDir('paracrine-interop-');
        try {
            // Node seeds two messages into the shared SQLite file
            $seed = new Process(['node', __DIR__.'/published/paracrine-file-contract.mjs', 'interop-seed', $shared]);
            $seeded = json_decode($seed->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

            // PHP opens the exact same SQLite store, claims & acknowledges, and replies
            $phpStore = new FileParacrine(['rootDir' => $shared]);
            $claimed = $phpStore->claimPending('php-agent', ['limit' => 5]);
            self::assertCount(2, $claimed['claims']);
            self::assertSame($seeded['m1']['id'], $claimed['claims'][0]['messageId']);
            self::assertSame($seeded['m2']['id'], $claimed['claims'][1]['messageId']);

            $phpStore->acknowledgeClaims([
                ['messageId' => $claimed['claims'][0]['messageId'], 'recipientId' => 'php-agent', 'claimToken' => $claimed['claims'][0]['claimToken']],
            ], 'php-agent');
            $phpStore->ack($seeded['m1']['id'], 'php-agent');
            $phpStore->ack($seeded['m2']['id'], 'php-agent');
            $reply = $phpStore->send([
                'from' => 'php-agent',
                'to' => 'node-agent',
                'subject' => 'reply',
                'body' => 'Hello back from PHP',
                'threadId' => 'thread-1',
            ]);
            $phpStore->close();

            // Node verifies PHP's reply and receipts from the same SQLite store
            $verify = new Process(['node', __DIR__.'/published/paracrine-file-contract.mjs', 'interop-verify', $shared, $seeded['m1']['id']]);
            $verified = json_decode($verify->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);

            self::assertSame([], $verified['pendingPhp']);
            self::assertSame(['php-agent.delivered', 'php-agent'], array_column($verified['reads'], 'by'));
            $replyIds = array_column($verified['inbox'], 'id');
            self::assertContains($reply['id'], $replyIds);
        } finally {
            $this->rmTree($shared);
        }
    }

    private function catchMessage(callable $fn): ?string
    {
        try {
            $fn();

            return null;
        } catch (InvalidArgumentException $e) {
            return $e->getMessage();
        }
    }

    private function tempDir(string $prefix): string
    {
        $dir = sys_get_temp_dir().'/'.$prefix.bin2hex(random_bytes(6));
        mkdir($dir, 0700, true);

        return $dir;
    }

    private function rmTree(string $path): void
    {
        if (! is_dir($path)) {
            return;
        }
        $items = scandir($path);
        if ($items === false) {
            return;
        }
        foreach ($items as $item) {
            if ($item === '.' || $item === '..') {
                continue;
            }
            $child = $path.'/'.$item;
            if (is_dir($child)) {
                $this->rmTree($child);
            } else {
                @unlink($child);
            }
        }
        @rmdir($path);
    }
}
