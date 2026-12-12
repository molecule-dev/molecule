<?php

declare(strict_types=1);

namespace Molecule\Providers;

use DateTimeImmutable;
use DateTimeZone;
use InvalidArgumentException;
use JsonException;
use Molecule\Core\Paracrine;
use PDO;
use PDOException;
use Ramsey\Uuid\Uuid;
use RuntimeException;
use Throwable;

/**
 * Transactional SQLite-backed file store for `@molecule/api-paracrine`.
 *
 * Shares the exact on-disk `paracrine.sqlite` schema and legacy JSON import rules
 * with `@molecule/api-paracrine-file` so PHP and Node processes can interoperate
 * over the same mailbox directory.
 *
 * @phpstan-type ParacrineMessage array{id:string,from:string,to:string,subject?:string,body:string,sentAt:string,threadId?:string}
 * @phpstan-type ParacrineRead array{messageId:string,by:string,at:string}
 * @phpstan-type ParacrineFileClaim array{message:ParacrineMessage,messageId:string,recipientId:string,claimToken:string}
 */
final class FileParacrine
{
    public const string MESSAGE_ID = '/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/D';

    private const int BUSY_TIMEOUT_MS = 5_000;

    private const int DEFAULT_LEASE_MS = 30_000;

    private const string DELIVERY_SUFFIX = '.delivered';

    private const string EPOCH = '1970-01-01T00:00:00.000Z';

    private const string LEGACY_UNREADABLE = 'legacy-unreadable';

    private const int RECENT_WRITE_MS = 60_000;

    private const int SEQUENCE_WIDTH = 13;

    private const int WAL_RETRY_BASE_MS = 10;

    private const int WAL_RETRY_CAP_MS = 200;

    public readonly string $name;

    private readonly string $root;

    private ?PDO $pdo = null;

    /** @param array{rootDir?:string} $config */
    public function __construct(array $config = [])
    {
        $this->name = 'file';
        $this->root = $config['rootDir']
            ?? (getenv('PARACRINE_DIR') ?: ((getenv('HOME') ?: '/tmp').'/.agents/paracrine'));

        $this->initialize();
        try {
            $this->importLegacy();
        } catch (Throwable $error) {
            $this->close();
            throw $error;
        }
    }

    /**
     * @param  array{from:string,to:string,body:string,subject?:string,threadId?:string}  $input
     * @return ParacrineMessage
     */
    public function send(array $input): array
    {
        self::assertAgentId($input['from'], 'sender');
        if ($input['to'] !== Paracrine::PARACRINE_BROADCAST) {
            self::assertAgentId($input['to'], 'recipient');
        }

        return $this->transaction(function () use ($input): array {
            $pdo = $this->db();
            $sentMs = self::nowMs();
            $nextStmt = $pdo->query('SELECT COALESCE(MAX(rowid), 0) + 1 AS next FROM messages');
            $row = $nextStmt !== false ? $nextStmt->fetch(PDO::FETCH_ASSOC) : false;
            $next = is_array($row) ? (int) $row['next'] : 1;

            $id = self::toBase36($sentMs)
                .'-'
                .str_pad(self::toBase36($next), self::SEQUENCE_WIDTH, '0', STR_PAD_LEFT)
                .'-'
                .Uuid::uuid4()->toString();
            $sentAt = self::formatIsoMs($sentMs);

            $message = [
                'id' => $id,
                'from' => $input['from'],
                'to' => $input['to'],
            ];
            if (array_key_exists('subject', $input)) {
                $message['subject'] = $input['subject'];
            }
            $message['body'] = $input['body'];
            $message['sentAt'] = $sentAt;
            if (array_key_exists('threadId', $input)) {
                $message['threadId'] = $input['threadId'];
            }

            $stmt = $pdo->prepare(
                'INSERT INTO messages(id, sender, recipient, subject, body, sent_at, sent_ms, thread_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
            );
            $stmt->execute([
                $id,
                $input['from'],
                $input['to'],
                $input['subject'] ?? null,
                $input['body'],
                $sentAt,
                $sentMs,
                $input['threadId'] ?? null,
            ]);

            if ($input['to'] === Paracrine::PARACRINE_BROADCAST) {
                $deliv = $pdo->prepare(
                    "INSERT INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
                     SELECT ?, id, 'pending', ?, 1 FROM recipients",
                );
                $deliv->execute([$id, $sentMs]);
            } else {
                $deliv = $pdo->prepare(
                    "INSERT INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
                     VALUES(?, ?, 'pending', ?, 0)",
                );
                $deliv->execute([$id, $input['to'], $sentMs]);
            }

            return $message;
        });
    }

    /** @return list<string> */
    public function pending(string $recipient): array
    {
        self::assertAgentId($recipient, 'mailbox');
        $this->register($recipient);

        $stmt = $this->db()->prepare(
            "SELECT message_id FROM deliveries WHERE recipient = ? AND state = 'pending' ORDER BY message_id",
        );
        $stmt->execute([$recipient]);
        $out = [];
        while (($id = $stmt->fetchColumn()) !== false) {
            $out[] = ((string) $id).'.json';
        }

        return $out;
    }

    /**
     * @param  array{for:string,since?:string,unreadOnly?:bool,subjectPrefix?:string}  $query
     * @return list<ParacrineMessage>
     */
    public function receive(array $query): array
    {
        $recipient = $query['for'];
        self::assertAgentId($recipient, 'mailbox');
        $sinceMs = null;
        if (array_key_exists('since', $query)) {
            $sinceMs = self::parseInstantMs($query['since']);
            if ($sinceMs === null) {
                throw new InvalidArgumentException("Invalid paracrine 'since' instant: ".json_encode($query['since'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            }
        }
        $this->register($recipient);

        $sql = "SELECT * FROM messages WHERE recipient IN (?, '*')";
        $params = [$recipient];
        if ($sinceMs !== null) {
            $sql .= ' AND sent_ms >= ?';
            $params[] = $sinceMs;
        }
        if (($query['unreadOnly'] ?? false) === true) {
            $sql .= " AND NOT EXISTS (
                SELECT 1 FROM receipts r
                WHERE r.message_id = messages.id AND r.kind = 'read' AND r.recipient = ?
            )";
            $params[] = $recipient;
        }
        $sql .= ' ORDER BY sent_ms, id';

        $stmt = $this->db()->prepare($sql);
        $stmt->execute($params);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

        $prefix = $query['subjectPrefix'] ?? null;
        $messages = [];
        foreach ($rows as $row) {
            $msg = self::toMessage($row);
            if ($prefix !== null && ! str_starts_with($msg['subject'] ?? '', $prefix)) {
                continue;
            }
            $messages[] = $msg;
        }

        return $messages;
    }

    public function ack(string $messageId, string $by): void
    {
        self::assertAgentId($by, 'reader');
        self::assertMessageId($messageId);

        $this->transaction(function () use ($messageId, $by): void {
            $pdo = $this->db();
            $pdo->prepare(
                "INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) VALUES(?, 'read', ?, ?, 0)",
            )->execute([$messageId, $by, self::formatIsoMs(self::nowMs())]);

            $pdo->prepare(
                "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
                 WHERE message_id = ? AND recipient = ?",
            )->execute([$messageId, $by]);
        });
    }

    /** @return list<ParacrineRead> */
    public function reads(string $messageId): array
    {
        self::assertMessageId($messageId);

        $stmt = $this->db()->prepare(
            'SELECT kind, recipient, at FROM receipts WHERE message_id = ? ORDER BY recipient, kind',
        );
        $stmt->execute([$messageId]);
        $out = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $out[] = [
                'messageId' => $messageId,
                'by' => $row['kind'] === 'delivery' ? ((string) $row['recipient']).self::DELIVERY_SUFFIX : (string) $row['recipient'],
                'at' => (string) $row['at'],
            ];
        }

        return $out;
    }

    /** @param array{before:string,includeReceipts?:bool} $options */
    public function purge(array $options): int
    {
        $beforeMs = self::parseInstantMs($options['before']);
        if ($beforeMs === null) {
            throw new InvalidArgumentException("Invalid paracrine purge 'before' instant: ".json_encode($options['before'], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        }

        return $this->transaction(function () use ($beforeMs, $options): int {
            $pdo = $this->db();
            $stmt = $pdo->prepare('DELETE FROM messages WHERE sent_ms < ? RETURNING id');
            $stmt->execute([$beforeMs]);
            $ids = $stmt->fetchAll(PDO::FETCH_COLUMN);

            if (($options['includeReceipts'] ?? false) === true && $ids !== []) {
                $remove = $pdo->prepare('DELETE FROM receipts WHERE message_id = ?');
                foreach ($ids as $id) {
                    $remove->execute([$id]);
                }
            }

            return count($ids);
        });
    }

    /**
     * @param  array{since?:string,limit?:int|float,leaseMs?:int|float}  $options
     * @return array{claims:list<ParacrineFileClaim>,hidden:int}
     */
    public function claimPending(string $recipient, array $options = []): array
    {
        self::assertAgentId($recipient, 'mailbox');
        $sinceMs = null;
        if (array_key_exists('since', $options)) {
            $sinceMs = self::parseInstantMs($options['since']);
            if ($sinceMs === null) {
                throw new InvalidArgumentException('Invalid paracrine since instant');
            }
        }
        $this->register($recipient);

        $rawLimit = $options['limit'] ?? 5;
        $limit = (! is_finite((float) $rawLimit)) ? 5 : $rawLimit;
        $maximum = max(0, min(20, (int) floor((float) $limit)));
        if ($maximum === 0) {
            return ['claims' => [], 'hidden' => 0];
        }

        $rawLease = $options['leaseMs'] ?? self::DEFAULT_LEASE_MS;
        $leaseMs = (! is_finite((float) $rawLease) || $rawLease < 0) ? self::DEFAULT_LEASE_MS : (int) $rawLease;
        $now = self::nowMs();
        $staleBefore = $now - $leaseMs;

        return $this->transaction(function () use ($recipient, $sinceMs, $maximum, $now, $staleBefore): array {
            $pdo = $this->db();
            $candidates = [];
            $sinceClause = $sinceMs !== null ? ' AND d.sent_ms >= ?' : '';

            foreach ([0, 1] as $group) {
                $pendingSql = "SELECT m.*, d.selection_group, d.state AS old_state,
                        d.claim_token AS old_token, d.claimed_at AS old_claimed_at
                    FROM deliveries d JOIN messages m ON m.id = d.message_id
                    WHERE d.recipient = ? AND d.selection_group = ?{$sinceClause}
                      AND d.state = 'pending'
                    ORDER BY d.selection_group, d.sent_ms, d.message_id
                    LIMIT ?";
                $pendingParams = $sinceMs !== null
                    ? [$recipient, $group, $sinceMs, $maximum + 1]
                    : [$recipient, $group, $maximum + 1];
                $pStmt = $pdo->prepare($pendingSql);
                $pStmt->execute($pendingParams);
                foreach ($pStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $candidates[] = $row;
                }

                $staleSql = "SELECT m.*, d.selection_group, d.state AS old_state,
                        d.claim_token AS old_token, d.claimed_at AS old_claimed_at
                    FROM deliveries d JOIN messages m ON m.id = d.message_id
                    WHERE d.recipient = ? AND d.selection_group = ?{$sinceClause}
                      AND d.state = 'claimed' AND d.claimed_at <= ?
                    ORDER BY d.selection_group, d.sent_ms, d.message_id
                    LIMIT ?";
                $staleParams = $sinceMs !== null
                    ? [$recipient, $group, $sinceMs, $staleBefore, $maximum + 1]
                    : [$recipient, $group, $staleBefore, $maximum + 1];
                $sStmt = $pdo->prepare($staleSql);
                $sStmt->execute($staleParams);
                foreach ($sStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $candidates[] = $row;
                }
            }

            usort($candidates, static function (array $left, array $right): int {
                return ((int) $left['selection_group'] <=> (int) $right['selection_group'])
                    ?: ((int) $left['sent_ms'] <=> (int) $right['sent_ms'])
                    ?: strcmp((string) $left['id'], (string) $right['id']);
            });

            $selected = array_slice($candidates, 0, $maximum);
            $update = $pdo->prepare(
                "UPDATE deliveries SET state = 'claimed', claim_token = ?, claimed_at = ?
                 WHERE message_id = ? AND recipient = ? AND state = ?
                   AND claim_token IS ? AND claimed_at IS ?",
            );

            $claims = [];
            foreach ($selected as $row) {
                $claimToken = Uuid::uuid4()->toString();
                $update->bindValue(1, $claimToken, PDO::PARAM_STR);
                $update->bindValue(2, $now, PDO::PARAM_INT);
                $update->bindValue(3, (string) $row['id'], PDO::PARAM_STR);
                $update->bindValue(4, $recipient, PDO::PARAM_STR);
                $update->bindValue(5, (string) $row['old_state'], PDO::PARAM_STR);
                if ($row['old_token'] === null) {
                    $update->bindValue(6, null, PDO::PARAM_NULL);
                } else {
                    $update->bindValue(6, (string) $row['old_token'], PDO::PARAM_STR);
                }
                if ($row['old_claimed_at'] === null) {
                    $update->bindValue(7, null, PDO::PARAM_NULL);
                } else {
                    $update->bindValue(7, (int) $row['old_claimed_at'], PDO::PARAM_INT);
                }
                $update->execute();

                if ($update->rowCount() === 1) {
                    $claims[] = [
                        'message' => self::toMessage($row),
                        'messageId' => (string) $row['id'],
                        'recipientId' => $recipient,
                        'claimToken' => $claimToken,
                    ];
                }
            }

            return ['claims' => $claims, 'hidden' => max(0, count($candidates) - count($claims))];
        });
    }

    /** @param list<array{messageId:string,recipientId:string,claimToken:string}> $claims */
    public function acknowledgeClaims(array $claims, string $by): void
    {
        self::assertAgentId($by, 'reader');
        foreach ($claims as $claim) {
            self::assertMessageId($claim['messageId']);
            self::assertAgentId($claim['recipientId'], 'mailbox');
        }

        $this->transaction(function () use ($claims): void {
            $pdo = $this->db();
            $update = $pdo->prepare(
                "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
                 WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?",
            );
            $receipt = $pdo->prepare(
                "INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) VALUES(?, 'delivery', ?, ?, 0)",
            );
            foreach ($claims as $claim) {
                $update->execute([$claim['messageId'], $claim['recipientId'], $claim['claimToken']]);
                if ($update->rowCount() === 1) {
                    $receipt->execute([$claim['messageId'], $claim['recipientId'], self::formatIsoMs(self::nowMs())]);
                }
            }
        });
    }

    /** @param list<array{messageId:string,recipientId:string,claimToken:string}> $claims */
    public function releaseClaims(array $claims): void
    {
        foreach ($claims as $claim) {
            self::assertMessageId($claim['messageId']);
            self::assertAgentId($claim['recipientId'], 'mailbox');
        }

        $this->transaction(function () use ($claims): void {
            $update = $this->db()->prepare(
                "UPDATE deliveries SET state = 'pending', claim_token = NULL, claimed_at = NULL
                 WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?",
            );
            foreach ($claims as $claim) {
                $update->execute([$claim['messageId'], $claim['recipientId'], $claim['claimToken']]);
            }
        });
    }

    /** @return array{unreadableLegacyFiles:list<string>} */
    public function status(): array
    {
        $stmt = $this->db()->query('SELECT path FROM legacy_unreadable ORDER BY path');
        $rows = $stmt !== false ? $stmt->fetchAll(PDO::FETCH_COLUMN) : [];
        $files = [];
        foreach ($rows as $relPath) {
            $files[] = $this->root.'/'.((string) $relPath);
        }

        return ['unreadableLegacyFiles' => $files];
    }

    public function close(): void
    {
        $this->pdo = null;
    }

    public static function assertAgentId(string $value, string $role): string
    {
        if (! Paracrine::isParacrineAgentId($value)) {
            throw new InvalidArgumentException(
                "Invalid paracrine {$role} id: ".json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)
                ." \u{2014} ids are flat [A-Za-z0-9_.:@-] strings (a path here would retarget the mailbox, so malformed ids are refused, not sanitized).",
            );
        }

        return $value;
    }

    public static function assertMessageId(string $value): void
    {
        if (preg_match(self::MESSAGE_ID, $value) !== 1) {
            throw new InvalidArgumentException('Invalid paracrine message id: '.json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        }
    }

    private function initialize(): void
    {
        if (! is_dir($this->root)) {
            mkdir($this->root, 0700, true);
        }
        @chmod($this->root, 0700);

        $filename = $this->root.'/paracrine.sqlite';
        $pdo = new PDO('sqlite:'.$filename);
        $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $this->pdo = $pdo;

        try {
            @chmod($filename, 0600);
            $pdo->exec('PRAGMA busy_timeout = '.self::BUSY_TIMEOUT_MS);
            $this->enableWalMode($pdo);
            $pdo->exec('PRAGMA synchronous = FULL');
            $pdo->exec('PRAGMA foreign_keys = ON');
            $this->transaction(static function () use ($pdo): void {
                $pdo->exec(<<<'SQL'
                CREATE TABLE IF NOT EXISTS messages (
                  id TEXT PRIMARY KEY,
                  sender TEXT NOT NULL,
                  recipient TEXT NOT NULL,
                  subject TEXT,
                  body TEXT NOT NULL,
                  sent_at TEXT NOT NULL,
                  sent_ms INTEGER NOT NULL,
                  thread_id TEXT
                );
                CREATE INDEX IF NOT EXISTS messages_recipient_sent
                  ON messages(recipient, sent_ms, id);
                CREATE TABLE IF NOT EXISTS recipients (
                  id TEXT PRIMARY KEY,
                  registered_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS deliveries (
                  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                  recipient TEXT NOT NULL,
                  state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'acknowledged')),
                  claim_token TEXT,
                  claimed_at INTEGER,
                  sent_ms INTEGER NOT NULL DEFAULT 0,
                  selection_group INTEGER NOT NULL DEFAULT 0,
                  emission_count INTEGER NOT NULL DEFAULT 0,
                  last_emitted_at INTEGER,
                  PRIMARY KEY(message_id, recipient)
                );
                CREATE TABLE IF NOT EXISTS migration (
                  key TEXT PRIMARY KEY,
                  value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS legacy_unreadable (
                  path TEXT PRIMARY KEY,
                  original_path TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS receipts (
                  message_id TEXT NOT NULL,
                  kind TEXT NOT NULL CHECK(kind IN ('read', 'delivery')),
                  recipient TEXT NOT NULL,
                  at TEXT NOT NULL,
                  legacy INTEGER NOT NULL DEFAULT 0,
                  PRIMARY KEY(message_id, kind, recipient)
                );
                CREATE INDEX IF NOT EXISTS deliveries_pending_selection
                  ON deliveries(recipient, selection_group, sent_ms, message_id)
                  WHERE state = 'pending';
                CREATE INDEX IF NOT EXISTS deliveries_stale_selection
                  ON deliveries(recipient, selection_group, sent_ms, message_id, claimed_at)
                  WHERE state = 'claimed';
                PRAGMA user_version = 1;
                SQL);
            });
        } catch (Throwable $error) {
            $this->close();
            throw $error;
        }
    }

    private function enableWalMode(PDO $pdo): void
    {
        $deadline = self::nowMs() + self::BUSY_TIMEOUT_MS;
        $delay = self::WAL_RETRY_BASE_MS;
        for (; ;) {
            try {
                $stmt = $pdo->query('PRAGMA journal_mode');
                $current = $stmt !== false ? $stmt->fetchColumn() : false;
                if ($stmt !== false) {
                    $stmt->closeCursor();
                }
                if (is_string($current) && strtolower($current) === 'wal') {
                    return;
                }
                $pdo->exec('PRAGMA journal_mode = WAL');

                return;
            } catch (PDOException $error) {
                $msg = strtolower($error->getMessage());
                $busy = str_contains($msg, 'locked') || str_contains($msg, 'busy');
                if (! $busy || self::nowMs() >= $deadline) {
                    throw $error;
                }
                $jitter = random_int(0, max(0, $delay - 1));
                $remaining = max(1, $deadline - self::nowMs());
                usleep(min($delay + $jitter, $remaining) * 1000);
                $delay = min($delay * 2, self::WAL_RETRY_CAP_MS);
            }
        }
    }

    private function importLegacy(): void
    {
        $this->transaction(function (): void {
            if ($this->legacyImportComplete()) {
                return;
            }
            $this->recordQuarantinedFiles($this->root.'/'.self::LEGACY_UNREADABLE);
            $this->importMessages();
            $this->importReceipts();
            $this->db()->exec("INSERT INTO migration(key, value) VALUES('legacy-complete', 'done')");
        });
    }

    private function legacyImportComplete(): bool
    {
        $stmt = $this->db()->query("SELECT value FROM migration WHERE key = 'legacy-complete'");

        return $stmt !== false && $stmt->fetchColumn() !== false;
    }

    private function recordQuarantinedFiles(string $directory): void
    {
        foreach ($this->directoryEntries($directory) as $name) {
            $path = $directory.'/'.$name;
            if (is_dir($path)) {
                $this->recordQuarantinedFiles($path);
            } elseif (is_file($path)) {
                $relFromRoot = ltrim(substr($path, strlen($this->root)), '/');
                $relFromQuarantine = ltrim(substr($path, strlen($this->root.'/'.self::LEGACY_UNREADABLE)), '/');
                $this->recordUnreadable($relFromRoot, $relFromQuarantine);
            }
        }
    }

    private function importMessages(): void
    {
        $pendingRoot = $this->root.'/pending';
        foreach ($this->directoryEntries($pendingRoot) as $entry) {
            if (is_dir($pendingRoot.'/'.$entry) && Paracrine::isParacrineAgentId($entry)) {
                $this->registerTransaction($entry);
            }
        }

        $messagesRoot = $this->root.'/messages';
        foreach ($this->directoryEntries($messagesRoot) as $mailbox) {
            $mailboxPath = $messagesRoot.'/'.$mailbox;
            if (! is_dir($mailboxPath) || ! ($mailbox === Paracrine::PARACRINE_BROADCAST || Paracrine::isParacrineAgentId($mailbox))) {
                continue;
            }
            foreach ($this->directoryEntries($mailboxPath) as $entry) {
                $path = $mailboxPath.'/'.$entry;
                if (! is_file($path) || ! str_ends_with($entry, '.json')) {
                    continue;
                }
                $parsed = $this->readLegacyJson($path, "messages/{$mailbox}/{$entry}");
                if ($parsed === null) {
                    continue;
                }
                $message = self::legacyMessage($parsed);
                if ($message !== null && $message['to'] === $mailbox) {
                    $this->importMessage($message);
                }
            }
        }
    }

    private function importReceipts(): void
    {
        $readsRoot = $this->root.'/reads';
        foreach ($this->directoryEntries($readsRoot) as $messageId) {
            $msgDir = $readsRoot.'/'.$messageId;
            if (! is_dir($msgDir) || preg_match(self::MESSAGE_ID, $messageId) !== 1) {
                continue;
            }
            foreach ($this->directoryEntries($msgDir) as $entry) {
                $path = $msgDir.'/'.$entry;
                if (! is_file($path) || ! str_ends_with($entry, '.json')) {
                    continue;
                }
                $parsed = $this->readLegacyJson($path, "reads/{$messageId}/{$entry}");
                if ($parsed !== null) {
                    $this->importReceipt($messageId, $entry, $parsed);
                }
            }
        }
    }

    /** @param ParacrineMessage $message */
    private function importMessage(array $message): void
    {
        $pdo = $this->db();
        $sentMs = self::parseInstantMs($message['sentAt']) ?? 0;
        $pdo->prepare(
            'INSERT OR IGNORE INTO messages (id, sender, recipient, subject, body, sent_at, sent_ms, thread_id)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        )->execute([
            $message['id'],
            $message['from'],
            $message['to'],
            $message['subject'] ?? null,
            $message['body'],
            $message['sentAt'],
            $sentMs,
            $message['threadId'] ?? null,
        ]);

        if ($message['to'] === Paracrine::PARACRINE_BROADCAST) {
            $pdo->prepare(
                "INSERT OR IGNORE INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
                 SELECT ?, id, 'pending', ?, 1 FROM recipients",
            )->execute([$message['id'], $sentMs]);
        } else {
            $pdo->prepare(
                "INSERT OR IGNORE INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
                 VALUES(?, ?, 'pending', ?, 0)",
            )->execute([$message['id'], $message['to'], $sentMs]);
        }
        $this->applyReceiptsForMessage($message['id']);
    }

    private function importReceipt(string $messageId, string $name, mixed $parsed): void
    {
        $recipient = substr($name, 0, -5);
        if (! Paracrine::isParacrineAgentId($recipient)) {
            return;
        }
        $pdo = $this->db();
        $stmt = $pdo->prepare('SELECT sent_at FROM messages WHERE id = ?');
        $stmt->execute([$messageId]);
        $existingSentAt = $stmt->fetchColumn();
        $at = is_string($existingSentAt) ? $existingSentAt : self::EPOCH;
        if (is_array($parsed) && is_string($parsed['at'] ?? null)) {
            $at = $parsed['at'];
        }
        $pdo->prepare(
            "INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) VALUES(?, 'read', ?, ?, 1)",
        )->execute([$messageId, $recipient, $at]);
        $pdo->prepare(
            "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
             WHERE message_id = ? AND recipient = ?",
        )->execute([$messageId, $recipient]);
    }

    private function readLegacyJson(string $path, string $originalPath): mixed
    {
        $raw = file_get_contents($path);
        if ($raw === false) {
            throw new RuntimeException("Failed to read legacy file: {$path}");
        }
        try {
            return json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
        } catch (JsonException $error) {
            $mtime = filemtime($path);
            if ($mtime === false || (self::nowMs() - ($mtime * 1000)) < self::RECENT_WRITE_MS) {
                throw $error;
            }
            $this->quarantineLegacyFile($path, $originalPath, $raw);

            return null;
        }
    }

    private function quarantineLegacyFile(string $path, string $originalPath, string $raw): void
    {
        $quarantinedPath = self::LEGACY_UNREADABLE.'/'.$originalPath;
        $destination = $this->root.'/'.$quarantinedPath;
        $dir = dirname($destination);
        if (! is_dir($dir)) {
            mkdir($dir, 0700, true);
        }
        if (is_file($destination)) {
            $existing = file_get_contents($destination);
            if ($existing !== $raw) {
                throw new RuntimeException("Refusing to overwrite a different quarantined file: {$destination}");
            }
            unlink($path);
        } else {
            rename($path, $destination);
        }
        $this->recordUnreadable($quarantinedPath, $originalPath);
    }

    private function recordUnreadable(string $path, string $originalPath): void
    {
        $this->db()->prepare(
            'INSERT OR IGNORE INTO legacy_unreadable(path, original_path) VALUES(?, ?)',
        )->execute([$path, $originalPath]);
    }

    /** @return list<string> */
    private function directoryEntries(string $path): array
    {
        if (! is_dir($path)) {
            return [];
        }
        $entries = scandir($path);
        if ($entries === false) {
            throw new RuntimeException("Failed to list directory: {$path}");
        }
        $filtered = array_values(array_filter($entries, static fn (string $n): bool => $n !== '.' && $n !== '..'));
        sort($filtered, SORT_STRING);

        return $filtered;
    }

    /** @return ParacrineMessage|null */
    private static function legacyMessage(mixed $value): ?array
    {
        if (! is_array($value) || ($value !== [] && array_is_list($value))) {
            return null;
        }
        $id = $value['id'] ?? null;
        $from = $value['from'] ?? null;
        $to = $value['to'] ?? null;
        $body = $value['body'] ?? null;
        $sentAt = $value['sentAt'] ?? null;
        if (
            ! is_string($id) || preg_match(self::MESSAGE_ID, $id) !== 1
            || ! is_string($from) || ! Paracrine::isParacrineAgentId($from)
            || ($to !== Paracrine::PARACRINE_BROADCAST && (! is_string($to) || ! Paracrine::isParacrineAgentId($to)))
            || ! is_string($body)
            || ! is_string($sentAt) || strlen($sentAt) > 32 || self::parseInstantMs($sentAt) === null
            || (array_key_exists('subject', $value) && $value['subject'] !== null && ! is_string($value['subject']))
            || (array_key_exists('threadId', $value) && $value['threadId'] !== null && ! is_string($value['threadId']))
        ) {
            return null;
        }
        $msg = [
            'id' => $id,
            'from' => $from,
            'to' => $to,
            'body' => $body,
            'sentAt' => $sentAt,
        ];
        if (is_string($value['subject'] ?? null)) {
            $msg['subject'] = $value['subject'];
        }
        if (is_string($value['threadId'] ?? null)) {
            $msg['threadId'] = $value['threadId'];
        }

        return $msg;
    }

    private function register(string $recipient): void
    {
        $this->transaction(fn () => $this->registerTransaction($recipient));
    }

    private function registerTransaction(string $recipient): void
    {
        $pdo = $this->db();
        $stmt = $pdo->prepare('INSERT OR IGNORE INTO recipients(id, registered_at) VALUES(?, ?)');
        $stmt->execute([$recipient, self::formatIsoMs(self::nowMs())]);
        if ($stmt->rowCount() === 0) {
            return;
        }
        $pdo->prepare(
            "INSERT OR IGNORE INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
             SELECT id, ?, 'pending', sent_ms, 1 FROM messages WHERE recipient = '*'",
        )->execute([$recipient]);
        $this->applyReceiptsForRecipient($recipient);
    }

    private function applyReceiptsForRecipient(string $recipient): void
    {
        $this->db()->prepare(
            "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
             WHERE recipient = ? AND state = 'pending' AND EXISTS (
               SELECT 1 FROM receipts r
               WHERE r.message_id = deliveries.message_id AND r.recipient = deliveries.recipient
             )",
        )->execute([$recipient]);
    }

    private function applyReceiptsForMessage(string $messageId): void
    {
        $this->db()->prepare(
            "UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
             WHERE message_id = ? AND state = 'pending' AND EXISTS (
               SELECT 1 FROM receipts r
               WHERE r.message_id = deliveries.message_id AND r.recipient = deliveries.recipient
             )",
        )->execute([$messageId]);
    }

    /**
     * @template T
     *
     * @param  callable():T  $work
     * @return T
     */
    private function transaction(callable $work): mixed
    {
        $pdo = $this->db();
        $pdo->exec('BEGIN IMMEDIATE');
        try {
            $value = $work();
            $pdo->exec('COMMIT');

            return $value;
        } catch (Throwable $error) {
            if ($pdo->inTransaction()) {
                $pdo->exec('ROLLBACK');
            } else {
                try {
                    $pdo->exec('ROLLBACK');
                } catch (Throwable) {
                    // Already rolled back.
                }
            }
            throw $error;
        }
    }

    private function db(): PDO
    {
        if ($this->pdo === null) {
            throw new RuntimeException('Paracrine database is closed.');
        }

        return $this->pdo;
    }

    /**
     * @param  array<string,mixed>  $row
     * @return ParacrineMessage
     */
    private static function toMessage(array $row): array
    {
        $msg = [
            'id' => (string) $row['id'],
            'from' => (string) $row['sender'],
            'to' => (string) $row['recipient'],
        ];
        if ($row['subject'] !== null) {
            $msg['subject'] = (string) $row['subject'];
        }
        $msg['body'] = (string) $row['body'];
        $msg['sentAt'] = (string) $row['sent_at'];
        if ($row['thread_id'] !== null) {
            $msg['threadId'] = (string) $row['thread_id'];
        }

        return $msg;
    }

    private static function nowMs(): int
    {
        return (int) floor(microtime(true) * 1000);
    }

    private static function formatIsoMs(int $ms): string
    {
        $sec = intdiv($ms, 1000);
        $rem = $ms % 1000;
        if ($rem < 0) {
            $sec -= 1;
            $rem += 1000;
        }
        $dt = (new DateTimeImmutable('@'.$sec))->setTimezone(new DateTimeZone('UTC'));

        return $dt->format('Y-m-d\TH:i:s').'.'.str_pad((string) $rem, 3, '0', STR_PAD_LEFT).'Z';
    }

    private static function parseInstantMs(string $value): ?int
    {
        $trimmed = trim($value);
        if ($trimmed === '') {
            return null;
        }
        // Reject relative English words that PHP DateTimeImmutable accepts but JS Date.parse rejects.
        if (preg_match('/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/iD', $trimmed) !== 1) {
            return null;
        }
        try {
            $dt = new DateTimeImmutable($trimmed, new DateTimeZone('UTC'));

            return ((int) $dt->format('U')) * 1000 + (int) $dt->format('v');
        } catch (Throwable) {
            return null;
        }
    }

    private static function toBase36(int $number): string
    {
        if ($number === 0) {
            return '0';
        }
        $alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
        $result = '';
        $n = $number;
        while ($n > 0) {
            $result = $alphabet[$n % 36].$result;
            $n = intdiv($n, 36);
        }

        return $result;
    }
}
