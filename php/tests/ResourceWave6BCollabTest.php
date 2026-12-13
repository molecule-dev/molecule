<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Contracts\LogWriter;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\MessageResource;
use Molecule\Resources\ShareResource;
use Molecule\Resources\ThreadResource;
use Molecule\Resources\VersionHistoryResource;
use Molecule\Resources\WikiPageResource;
use Molecule\Resources\WorkspaceResource;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ResourceWave6BCollabTest extends TestCase
{
    /** @return array<string,mixed> */
    private function reference(string $kind): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(
            ['node', __DIR__.'/../integration/published/resource-wave6b-collab.mjs', $kind],
            null,
            ['LOG_LEVEL' => 'silent'],
        );

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    /** @return array{0:Bonds,1:SQLiteConnection} */
    private function makeEnv(): array
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class implements LogWriter
        {
            public function trace(mixed ...$args): void {}

            public function debug(mixed ...$args): void {}

            public function info(mixed ...$args): void {}

            public function warn(mixed ...$args): void {}

            public function error(mixed ...$args): void {}
        });
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return [$bonds, $pool];
    }

    /**
     * Strip dynamic UUIDs/timestamps/tokens/slugs for structural parity comparisons.
     *
     * @param  list<string>  $dynamicKeys
     */
    private static function scrub(
        mixed $value,
        array $dynamicKeys = [
            'id',
            'threadId',
            'workspaceId',
            'parent_id',
            'createdAt',
            'updatedAt',
            'editedAt',
            'deletedAt',
            'lastMessageAt',
            'expiresAt',
            'revokedAt',
            'joinedAt',
            'acceptedAt',
            'created_at',
            'updated_at',
            'token',
        ],
    ): mixed {
        if (! is_array($value)) {
            return $value;
        }
        $out = [];
        foreach ($value as $k => $v) {
            if (is_string($k) && in_array($k, $dynamicKeys, true) && is_string($v) && $v !== '') {
                $out[$k] = '<dyn>';
            } else {
                $out[$k] = self::scrub($v, $dynamicKeys);
            }
        }

        return $out;
    }

    public function test_resource_message(): void
    {
        $ref = $this->reference('message');
        [$bonds] = $this->makeEnv();
        $res = new MessageResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $userC = '33333333-3333-4333-8333-333333333333';

        self::assertSame($ref['canonicalAB'], MessageResource::canonicaliseParticipants($userB, $userA));
        self::assertSame($ref['roomId'], MessageResource::threadRoomId('abc'));

        $unauth = $res->handle('POST', '/message-threads', ['participantId' => $userB]);
        $selfThread = $res->handle('POST', '/message-threads', ['participantId' => $userA], [], ['userId' => $userA]);
        $badBody = $res->handle('POST', '/message-threads', ['participantId' => ''], [], ['userId' => $userA]);

        $t1 = $res->handle('POST', '/message-threads', ['participantId' => $userA], [], ['userId' => $userB]);
        $threadId = (string) $t1['body']['id'];

        $t1Again = $res->handle('POST', '/message-threads', ['participantId' => $userB], [], ['userId' => $userA]);
        self::assertSame($ref['t1SameId'], $t1Again['body']['id'] === $threadId);
        self::assertSame($ref['t1AgainStatus'], $t1Again['status']);

        $readA = $res->handle('GET', "/message-threads/{$threadId}", [], [], ['userId' => $userA]);
        $readC = $res->handle('GET', "/message-threads/{$threadId}", [], [], ['userId' => $userC]);
        $readMissing = $res->handle('GET', '/message-threads/99999999-9999-4999-8999-999999999999', [], [], ['userId' => $userA]);

        $sendBad = $res->handle('POST', "/message-threads/{$threadId}/messages", ['body' => ''], [], ['userId' => $userA]);
        $sendForbidden = $res->handle('POST', "/message-threads/{$threadId}/messages", ['body' => 'Intruder'], [], ['userId' => $userC]);

        $msg1 = $res->handle('POST', "/message-threads/{$threadId}/messages", [
            'body' => 'Hello Bob',
            'attachments' => [['url' => 'https://example.com/a.png', 'mime' => 'image/png']],
        ], [], ['userId' => $userA]);
        usleep(5000);
        $msg2 = $res->handle('POST', "/message-threads/{$threadId}/messages", [
            'body' => 'Second from Alice',
        ], [], ['userId' => $userA]);

        $unreadA = $res->handle('GET', '/message-threads/unread-count', [], [], ['userId' => $userA]);
        $unreadB = $res->handle('GET', '/message-threads/unread-count', [], [], ['userId' => $userB]);
        $listThreadsB = $res->handle('GET', '/message-threads', [], [], ['userId' => $userB]);

        $listMsgsB = $res->handle('GET', "/message-threads/{$threadId}/messages", [], ['limit' => '10'], ['userId' => $userB]);
        $listMsgsC = $res->handle('GET', "/message-threads/{$threadId}/messages", [], [], ['userId' => $userC]);

        $markReadC = $res->handle('POST', "/message-threads/{$threadId}/read", [], [], ['userId' => $userC]);
        $markReadB = $res->handle('POST', "/message-threads/{$threadId}/read", [], [], ['userId' => $userB]);
        $unreadBAfterRead = $res->handle('GET', '/message-threads/unread-count', [], [], ['userId' => $userB]);

        $msg1Id = (string) $msg1['body']['id'];
        $msg2Id = (string) $msg2['body']['id'];

        $editOther = $res->handle('PATCH', "/message-threads/messages/{$msg1Id}", ['body' => 'Hacked'], [], ['userId' => $userB]);
        $editBad = $res->handle('PATCH', "/message-threads/messages/{$msg1Id}", ['body' => ''], [], ['userId' => $userA]);
        $editOwn = $res->handle('PATCH', "/message-threads/messages/{$msg1Id}", ['body' => 'Hello Bob (edited)'], [], ['userId' => $userA]);

        $deleteOther = $res->handle('DELETE', "/message-threads/messages/{$msg2Id}", [], [], ['userId' => $userB]);
        $deleteOwn = $res->handle('DELETE', "/message-threads/messages/{$msg2Id}", [], [], ['userId' => $userA]);
        $editDeleted = $res->handle('PATCH', "/message-threads/messages/{$msg2Id}", ['body' => 'After delete'], [], ['userId' => $userA]);
        $listMsgsAfter = $res->handle('GET', "/message-threads/{$threadId}/messages", [], [], ['userId' => $userA]);

        $cases = [
            'unauth' => $unauth,
            'selfThread' => $selfThread,
            'badBody' => $badBody,
            't1' => $t1,
            'readA' => $readA,
            'readC' => $readC,
            'readMissing' => $readMissing,
            'sendBad' => $sendBad,
            'sendForbidden' => $sendForbidden,
            'msg1' => $msg1,
            'msg2' => $msg2,
            'unreadA' => $unreadA,
            'unreadB' => $unreadB,
            'listThreadsB' => $listThreadsB,
            'listMsgsB' => $listMsgsB,
            'listMsgsC' => $listMsgsC,
            'markReadC' => $markReadC,
            'markReadB' => $markReadB,
            'unreadBAfterRead' => $unreadBAfterRead,
            'editOther' => $editOther,
            'editBad' => $editBad,
            'editOwn' => $editOwn,
            'deleteOther' => $deleteOther,
            'deleteOwn' => $deleteOwn,
            'editDeleted' => $editDeleted,
            'listMsgsAfter' => $listMsgsAfter,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "message.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "message.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "message.{$name} body");
            }
        }
    }

    public function test_resource_thread(): void
    {
        $ref = $this->reference('thread');
        [$bonds] = $this->makeEnv();
        $res = new ThreadResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';

        $unauth = $res->handle('POST', '/threads', ['title' => 'Hi']);
        $badTitle = $res->handle('POST', '/threads', ['title' => ''], [], ['userId' => $userA]);

        $t1 = $res->handle('POST', '/threads', [
            'title' => 'Design Review',
            'resourceType' => 'project',
            'resourceId' => 'proj-1',
        ], [], ['userId' => $userA]);
        $tid = (string) $t1['body']['id'];

        $t2 = $res->handle('POST', '/threads', [
            'title' => 'General',
            'resourceType' => 'project',
            'resourceId' => 'proj-2',
        ], [], ['userId' => $userB]);

        $listAll = $res->handle('GET', '/threads', [], [], ['userId' => $userA]);
        $listFiltered = $res->handle('GET', '/threads', [], ['resourceType' => 'project', 'resourceId' => 'proj-1'], ['userId' => $userA]);
        $readT1 = $res->handle('GET', "/threads/{$tid}", [], [], ['userId' => $userA]);
        $readMissing = $res->handle('GET', '/threads/99999999-9999-4999-8999-999999999999', [], [], ['userId' => $userA]);

        $addMsgBad = $res->handle('POST', "/threads/{$tid}/messages", ['body' => ''], [], ['userId' => $userA]);
        $m1 = $res->handle('POST', "/threads/{$tid}/messages", ['body' => 'Opening note'], [], ['userId' => $userA]);
        usleep(5000);
        $m2Forbidden = $res->handle('POST', "/threads/{$tid}/messages", ['body' => 'Intruder reply'], [], ['userId' => $userB]);
        $m2 = $res->handle('POST', "/threads/{$tid}/messages", ['body' => 'Follow-up from Alice'], [], ['userId' => $userA]);
        $m1Id = (string) $m1['body']['id'];
        $m2Id = (string) $m2['body']['id'];

        $listMsgs = $res->handle('GET', "/threads/{$tid}/messages", [], ['limit' => '20', 'offset' => '0'], ['userId' => $userA]);

        $unreadABefore = $res->handle('GET', '/threads/unread', [], [], ['userId' => $userA]);
        $markReadBadBody = $res->handle('POST', "/threads/{$tid}/read", [], [], ['userId' => $userA]);
        $markReadMissing = $res->handle('POST', "/threads/{$tid}/read", ['lastReadMessageId' => '99999999-9999-4999-8999-999999999999'], [], ['userId' => $userA]);
        $markReadA = $res->handle('POST', "/threads/{$tid}/read", ['lastReadMessageId' => $m2Id], [], ['userId' => $userA]);
        $unreadAAfter = $res->handle('GET', '/threads/unread', [], [], ['userId' => $userA]);

        $updateMsgForbidden = $res->handle('PUT', "/threads/messages/{$m1Id}", ['body' => 'Bob edit'], [], ['userId' => $userB]);
        $updateMsgOwn = $res->handle('PUT', "/threads/messages/{$m1Id}", ['body' => 'Opening note v2'], [], ['userId' => $userA]);

        $updateThreadForbidden = $res->handle('PATCH', "/threads/{$tid}", ['title' => 'Hijack'], [], ['userId' => $userB]);
        $closeThread = $res->handle('PATCH', "/threads/{$tid}", ['title' => 'Design Review (Closed)', 'closed' => true], [], ['userId' => $userA]);
        $addMsgClosed = $res->handle('POST', "/threads/{$tid}/messages", ['body' => 'Late reply'], [], ['userId' => $userA]);
        $reopenThread = $res->handle('PATCH', "/threads/{$tid}", ['closed' => false], [], ['userId' => $userA]);
        $addMsgReopened = $res->handle('POST', "/threads/{$tid}/messages", ['body' => 'Reopened reply'], [], ['userId' => $userA]);

        $deleteMsgForbidden = $res->handle('DELETE', "/threads/messages/{$m1Id}", [], [], ['userId' => $userB]);
        $deleteMsgOwn = $res->handle('DELETE', "/threads/messages/{$m1Id}", [], [], ['userId' => $userA]);

        $deleteThreadForbidden = $res->handle('DELETE', "/threads/{$tid}", [], [], ['userId' => $userB]);
        $deleteThreadOwn = $res->handle('DELETE', "/threads/{$tid}", [], [], ['userId' => $userA]);
        $readAfterDelete = $res->handle('GET', "/threads/{$tid}", [], [], ['userId' => $userA]);

        $cases = [
            'unauth' => $unauth,
            'badTitle' => $badTitle,
            't1' => $t1,
            't2' => $t2,
            'listAll' => $listAll,
            'listFiltered' => $listFiltered,
            'readT1' => $readT1,
            'readMissing' => $readMissing,
            'addMsgBad' => $addMsgBad,
            'm1' => $m1,
            'm2Forbidden' => $m2Forbidden,
            'm2' => $m2,
            'listMsgs' => $listMsgs,
            'unreadABefore' => $unreadABefore,
            'markReadBadBody' => $markReadBadBody,
            'markReadMissing' => $markReadMissing,
            'markReadA' => $markReadA,
            'unreadAAfter' => $unreadAAfter,
            'updateMsgForbidden' => $updateMsgForbidden,
            'updateMsgOwn' => $updateMsgOwn,
            'updateThreadForbidden' => $updateThreadForbidden,
            'closeThread' => $closeThread,
            'addMsgClosed' => $addMsgClosed,
            'reopenThread' => $reopenThread,
            'addMsgReopened' => $addMsgReopened,
            'deleteMsgForbidden' => $deleteMsgForbidden,
            'deleteMsgOwn' => $deleteMsgOwn,
            'deleteThreadForbidden' => $deleteThreadForbidden,
            'deleteThreadOwn' => $deleteThreadOwn,
            'readAfterDelete' => $readAfterDelete,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "thread.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "thread.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "thread.{$name} body");
            }
        }
    }

    public function test_resource_share(): void
    {
        $ref = $this->reference('share');
        [$bonds] = $this->makeEnv();
        $res = new ShareResource($bonds);
        $res->createTables();

        $owner = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $userC = '33333333-3333-4333-8333-333333333333';

        $res->setAdminAuthorizer(null);
        $defaultDenyCreate = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userB,
            'role' => 'viewer',
        ], [], ['userId' => $owner]);

        $res->setAdminAuthorizer(
            static fn (string $rt, string $rid, string $uid): bool => $rt === 'doc' && $rid === 'doc-1' && $uid === $owner,
        );

        $unauth = $res->handle('POST', '/resource-shares', []);
        $badRole = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userB,
            'role' => 'superadmin',
        ], [], ['userId' => $owner]);
        $forbiddenCreate = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userC,
            'role' => 'viewer',
        ], [], ['userId' => $userB]);

        $s1 = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userB,
            'role' => 'viewer',
        ], [], ['userId' => $owner]);
        $s1Id = (string) $s1['body']['id'];

        $s1Upsert = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userB,
            'role' => 'editor',
        ], [], ['userId' => $owner]);
        self::assertSame($ref['s1SameId'], $s1Upsert['body']['id'] === $s1Id);

        usleep(5000);
        $sTeam = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'team',
            'principalId' => 'team-eng',
            'role' => 'commenter',
        ], [], ['userId' => $owner]);
        usleep(5000);

        $past = gmdate('Y-m-d\TH:i:s.000\Z', time() - 60);
        $future = gmdate('Y-m-d\TH:i:s.000\Z', time() + 3600);
        $sExpired = $res->handle('POST', '/resource-shares', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'principalType' => 'user',
            'principalId' => $userC,
            'role' => 'viewer',
            'expiresAt' => $past,
        ], [], ['userId' => $owner]);

        $listForbidden = $res->handle('GET', '/resource-shares/doc/doc-1', [], [], ['userId' => $userB]);
        $listActive = $res->handle('GET', '/resource-shares/doc/doc-1', [], [], ['userId' => $owner]);
        $listAll = $res->handle('GET', '/resource-shares/doc/doc-1', [], ['includeExpired' => 'true'], ['userId' => $owner]);

        $readRoleB = $res->handle('GET', '/resource-shares/doc/doc-1/role', [], [], ['userId' => $userB]);
        $readRoleC = $res->handle('GET', '/resource-shares/doc/doc-1/role', [], [], ['userId' => $userC]);

        self::assertSame($ref['effectiveWithTeam'], $res->getEffectiveRole('doc', 'doc-1', $userC, ['team-eng']));
        self::assertSame($ref['canAccessEditor'], $res->canAccess('doc', 'doc-1', $userB, 'editor'));
        self::assertSame($ref['canAccessOwner'], $res->canAccess('doc', 'doc-1', $userB, 'owner'));
        self::assertSame($ref['roleSat'], [
            ShareResource::roleSatisfies('editor', 'viewer'),
            ShareResource::roleSatisfies('viewer', 'editor'),
            ShareResource::compareRoles('owner', 'commenter') > 0,
        ]);

        $updateForbidden = $res->handle('PATCH', "/resource-shares/{$s1Id}", ['role' => 'commenter'], [], ['userId' => $userB]);
        $updateShare = $res->handle('PATCH', "/resource-shares/{$s1Id}", ['role' => 'commenter', 'expiresAt' => $future], [], ['userId' => $owner]);

        $createLinkForbidden = $res->handle('POST', '/resource-share-links', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'role' => 'viewer',
        ], [], ['userId' => $userB]);
        $link = $res->handle('POST', '/resource-share-links', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'role' => 'viewer',
            'expiresAt' => $future,
        ], [], ['userId' => $owner]);
        $linkId = (string) $link['body']['id'];
        $linkSlug = (string) $link['body']['slug'];

        $expiredLink = $res->handle('POST', '/resource-share-links', [
            'resourceType' => 'doc',
            'resourceId' => 'doc-1',
            'role' => 'viewer',
            'expiresAt' => $past,
        ], [], ['userId' => $owner]);
        $expiredSlug = (string) $expiredLink['body']['slug'];

        $listLinks = $res->handle('GET', '/resource-share-links/doc/doc-1', [], [], ['userId' => $owner]);
        $resolveValid = $res->handle('GET', "/resource-share-links/resolve/{$linkSlug}");
        $resolveExpired = $res->handle('GET', "/resource-share-links/resolve/{$expiredSlug}");
        $resolveMissing = $res->handle('GET', '/resource-share-links/resolve/does-not-exist');

        $revokeForbidden = $res->handle('POST', "/resource-share-links/{$linkId}/revoke", [], [], ['userId' => $userB]);
        $revokeLink = $res->handle('POST', "/resource-share-links/{$linkId}/revoke", [], [], ['userId' => $owner]);
        $resolveAfterRevoke = $res->handle('GET', "/resource-share-links/resolve/{$linkSlug}");

        $deleteForbidden = $res->handle('DELETE', "/resource-shares/{$s1Id}", [], [], ['userId' => $userB]);
        $deleteShare = $res->handle('DELETE', "/resource-shares/{$s1Id}", [], [], ['userId' => $owner]);
        $readRoleBAfterDel = $res->handle('GET', '/resource-shares/doc/doc-1/role', [], [], ['userId' => $userB]);

        $dynKeys = ['id', 'slug', 'createdAt', 'updatedAt', 'expiresAt', 'revokedAt'];
        $cases = [
            'defaultDenyCreate' => $defaultDenyCreate,
            'unauth' => $unauth,
            'badRole' => $badRole,
            'forbiddenCreate' => $forbiddenCreate,
            's1' => $s1,
            's1Upsert' => $s1Upsert,
            'sTeam' => $sTeam,
            'sExpired' => $sExpired,
            'listForbidden' => $listForbidden,
            'listActive' => $listActive,
            'listAll' => $listAll,
            'readRoleB' => $readRoleB,
            'readRoleC' => $readRoleC,
            'updateForbidden' => $updateForbidden,
            'updateShare' => $updateShare,
            'createLinkForbidden' => $createLinkForbidden,
            'link' => $link,
            'listLinks' => $listLinks,
            'resolveValid' => $resolveValid,
            'resolveExpired' => $resolveExpired,
            'resolveMissing' => $resolveMissing,
            'revokeForbidden' => $revokeForbidden,
            'revokeLink' => $revokeLink,
            'resolveAfterRevoke' => $resolveAfterRevoke,
            'deleteForbidden' => $deleteForbidden,
            'deleteShare' => $deleteShare,
            'readRoleBAfterDel' => $readRoleBAfterDel,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "share.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "share.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body'], $dynKeys), self::scrub($actual['body'], $dynKeys), "share.{$name} body");
            }
        }
    }

    public function test_resource_wiki_page(): void
    {
        $ref = $this->reference('wiki-page');
        [$bonds, $pool] = $this->makeEnv();
        $res = new WikiPageResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $privSpace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        $pubSpace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

        $pool->insert(
            'INSERT INTO "wiki_spaces" ("id", "owner_id", "name", "slug", "is_public", "visibility") VALUES (?, ?, ?, ?, ?, ?)',
            [$privSpace, $userA, 'Private Docs', 'private-docs', 0, 'private'],
        );
        $pool->insert(
            'INSERT INTO "wiki_spaces" ("id", "owner_id", "name", "slug", "is_public", "visibility") VALUES (?, ?, ?, ?, ?, ?)',
            [$pubSpace, $userA, 'Public Docs', 'public-docs', 1, 'public'],
        );

        $unauthList = $res->handle('GET', '/', [], ['space_id' => $privSpace]);
        $missingSpace = $res->handle('GET', '/', [], [], ['userId' => $userA]);
        $badUuid = $res->handle('GET', '/', [], ['space_id' => 'not-a-uuid'], ['userId' => $userA]);
        $badCreate = $res->handle('POST', '/', ['space_id' => $privSpace, 'title' => ''], [], ['userId' => $userA]);
        $badSlug = $res->handle('POST', '/', ['space_id' => $privSpace, 'title' => 'Ok', 'slug' => 'Bad_Slug!'], [], ['userId' => $userA]);

        $root = $res->handle('POST', '/', [
            'space_id' => $privSpace,
            'title' => 'Getting Started!',
            'body' => 'Welcome',
            'is_published' => true,
            'position' => 1,
        ], [], ['userId' => $userA]);
        $rootId = (string) $root['body']['id'];
        $rootSlug = (string) $root['body']['slug'];

        $dupSlug = $res->handle('POST', '/', [
            'space_id' => $privSpace,
            'title' => 'Another',
            'slug' => $rootSlug,
        ], [], ['userId' => $userA]);

        $child = $res->handle('POST', '/', [
            'space_id' => $privSpace,
            'parent_id' => $rootId,
            'title' => 'Install Guide',
            'body' => 'Step 1',
            'is_published' => false,
            'position' => 2,
        ], [], ['userId' => $userA]);
        $childId = (string) $child['body']['id'];
        $childSlug = (string) $child['body']['slug'];

        $grandchild = $res->handle('POST', '/', [
            'space_id' => $privSpace,
            'parent_id' => $childId,
            'title' => 'Linux Setup',
            'body' => 'Run apt',
            'is_published' => true,
            'position' => 3,
        ], [], ['userId' => $userA]);
        $grandchildId = (string) $grandchild['body']['id'];

        $invalidParent = $res->handle('POST', '/', [
            'space_id' => $privSpace,
            'parent_id' => '99999999-9999-4999-8999-999999999999',
            'title' => 'Orphan',
        ], [], ['userId' => $userA]);

        $selfParent = $res->handle('PUT', "/{$rootId}", ['parent_id' => $rootId], [], ['userId' => $userA]);
        $cycleParent = $res->handle('PUT', "/{$rootId}", ['parent_id' => $grandchildId], [], ['userId' => $userA]);

        $listAll = $res->handle('GET', '/', [], ['space_id' => $privSpace], ['userId' => $userA]);
        $listPublished = $res->handle('GET', '/', [], ['space_id' => $privSpace, 'is_published' => 'true'], ['userId' => $userA]);
        $listChildren = $res->handle('GET', '/', [], ['space_id' => $privSpace, 'parent_id' => $rootId], ['userId' => $userA]);
        $listPrivateByB = $res->handle('GET', '/', [], ['space_id' => $privSpace], ['userId' => $userB]);

        $bySlug = $res->handle('GET', "/by-slug/{$privSpace}/{$childSlug}", [], [], ['userId' => $userA]);
        $breadcrumbs = $res->handle('GET', "/{$grandchildId}/breadcrumbs", [], [], ['userId' => $userA]);
        $readPrivateByB = $res->handle('GET', "/{$rootId}", [], [], ['userId' => $userB]);

        $pubPage = $res->handle('POST', '/', [
            'space_id' => $pubSpace,
            'title' => 'Public Home',
            'body' => 'Hello world',
            'is_published' => true,
        ], [], ['userId' => $userA]);
        $pubPageId = (string) $pubPage['body']['id'];

        $pubReadB = $res->handle('GET', "/{$pubPageId}", [], [], ['userId' => $userB]);
        $pubCreateB = $res->handle('POST', '/', ['space_id' => $pubSpace, 'title' => 'B Page'], [], ['userId' => $userB]);
        $pubUpdateB = $res->handle('PUT', "/{$pubPageId}", ['title' => 'Hacked'], [], ['userId' => $userB]);
        $pubDeleteB = $res->handle('DELETE', "/{$pubPageId}", [], [], ['userId' => $userB]);

        $updateChild = $res->handle('PUT', "/{$childId}", [
            'title' => 'Install Guide Updated',
            'slug' => 'install-v2',
            'is_published' => true,
            'position' => 10,
        ], [], ['userId' => $userA]);
        $updateSlugConflict = $res->handle('PUT', "/{$childId}", ['slug' => $rootSlug], [], ['userId' => $userA]);

        $deleteRoot = $res->handle('DELETE', "/{$rootId}", [], [], ['userId' => $userA]);
        $readGrandchildAfterDel = $res->handle('GET', "/{$grandchildId}", [], [], ['userId' => $userA]);

        $cases = [
            'unauthList' => $unauthList,
            'missingSpace' => $missingSpace,
            'badUuid' => $badUuid,
            'badCreate' => $badCreate,
            'badSlug' => $badSlug,
            'root' => $root,
            'dupSlug' => $dupSlug,
            'child' => $child,
            'grandchild' => $grandchild,
            'invalidParent' => $invalidParent,
            'selfParent' => $selfParent,
            'cycleParent' => $cycleParent,
            'listAll' => $listAll,
            'listPublished' => $listPublished,
            'listChildren' => $listChildren,
            'listPrivateByB' => $listPrivateByB,
            'bySlug' => $bySlug,
            'breadcrumbs' => $breadcrumbs,
            'readPrivateByB' => $readPrivateByB,
            'pubPage' => $pubPage,
            'pubReadB' => $pubReadB,
            'pubCreateB' => $pubCreateB,
            'pubUpdateB' => $pubUpdateB,
            'pubDeleteB' => $pubDeleteB,
            'updateChild' => $updateChild,
            'updateSlugConflict' => $updateSlugConflict,
            'deleteRoot' => $deleteRoot,
            'readGrandchildAfterDel' => $readGrandchildAfterDel,
        ];

        $dynKeys = ['id', 'parent_id', 'created_at', 'updated_at'];
        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "wiki-page.{$name} status");
            if ($ref[$name]['status'] >= 400) {
                self::assertArrayHasKey('error', $actual['body'], "wiki-page.{$name} has error");
            } else {
                self::assertSame(self::scrub($ref[$name]['body'], $dynKeys), self::scrub($actual['body'], $dynKeys), "wiki-page.{$name} body");
            }
        }
    }

    public function test_resource_workspace(): void
    {
        $ref = $this->reference('workspace');
        [$bonds, $pool] = $this->makeEnv();
        $res = new WorkspaceResource($bonds);
        $res->createTables();

        $pool->statement('CREATE TABLE "users" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL)');
        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $userC = '33333333-3333-4333-8333-333333333333';
        $pool->insert('INSERT INTO "users" ("id", "email") VALUES (?, ?)', [$userA, 'alice@example.com']);
        $pool->insert('INSERT INTO "users" ("id", "email") VALUES (?, ?)', [$userB, 'bob@example.com']);
        $pool->insert('INSERT INTO "users" ("id", "email") VALUES (?, ?)', [$userC, 'carol@example.com']);

        $unauth = $res->handle('POST', '/workspaces', ['name' => 'Acme']);
        $badName = $res->handle('POST', '/workspaces', ['name' => ''], [], ['userId' => $userA]);
        $badSlug = $res->handle('POST', '/workspaces', ['name' => 'Acme', 'slug' => 'BAD SLUG'], [], ['userId' => $userA]);

        $ws = $res->handle('POST', '/workspaces', ['name' => 'Acme Corp!'], [], ['userId' => $userA]);
        $wid = (string) $ws['body']['id'];
        $wSlug = (string) $ws['body']['slug'];

        $dupSlug = $res->handle('POST', '/workspaces', ['name' => 'Other', 'slug' => $wSlug], [], ['userId' => $userB]);

        $listA = $res->handle('GET', '/workspaces', [], [], ['userId' => $userA]);
        $listB = $res->handle('GET', '/workspaces', [], [], ['userId' => $userB]);
        $readA = $res->handle('GET', "/workspaces/{$wid}", [], [], ['userId' => $userA]);
        $readB = $res->handle('GET', "/workspaces/{$wid}", [], [], ['userId' => $userB]);

        $updateB = $res->handle('PATCH', "/workspaces/{$wid}", ['name' => 'Hacked'], [], ['userId' => $userB]);
        $updateA = $res->handle('PATCH', "/workspaces/{$wid}", ['name' => 'Acme Updated'], [], ['userId' => $userA]);

        $inviteNonMember = $res->handle('POST', "/workspaces/{$wid}/invites", ['email' => 'carol@example.com', 'role' => 'member'], [], ['userId' => $userB]);
        $invB = $res->handle('POST', "/workspaces/{$wid}/invites", ['email' => 'Bob@Example.com', 'role' => 'admin'], [], ['userId' => $userA]);
        $invBToken = (string) $invB['body']['token'];

        $listInvitesA = $res->handle('GET', "/workspaces/{$wid}/invites", [], [], ['userId' => $userA]);

        $acceptWrongEmail = $res->handle('POST', '/workspaces/invites/accept', ['token' => $invBToken], [], ['userId' => $userC]);
        $acceptB = $res->handle('POST', '/workspaces/invites/accept', ['token' => $invBToken], [], ['userId' => $userB]);
        $acceptReplay = $res->handle('POST', '/workspaces/invites/accept', ['token' => $invBToken], [], ['userId' => $userB]);

        $inviteEscalate = $res->handle('POST', "/workspaces/{$wid}/invites", ['email' => 'carol@example.com', 'role' => 'owner'], [], ['userId' => $userB]);
        $invC = $res->handle('POST', "/workspaces/{$wid}/invites", ['email' => 'carol@example.com', 'role' => 'member'], [], ['userId' => $userB]);
        $invCToken = (string) $invC['body']['token'];
        $acceptC = $res->handle('POST', '/workspaces/invites/accept', ['token' => $invCToken], [], ['userId' => $userC]);

        $invRev = $res->handle('POST', "/workspaces/{$wid}/invites", ['email' => 'dave@example.com', 'role' => 'member'], [], ['userId' => $userA]);
        $invRevId = (string) $invRev['body']['id'];
        $revokeInv = $res->handle('DELETE', "/workspaces/{$wid}/invites/{$invRevId}", [], [], ['userId' => $userA]);

        $listMembers = $res->handle('GET', "/workspaces/{$wid}/members", [], [], ['userId' => $userC]);

        $promoteEscalate = $res->handle('PATCH', "/workspaces/{$wid}/members/{$userC}", ['role' => 'owner'], [], ['userId' => $userB]);
        $demoteLastOwner = $res->handle('PATCH', "/workspaces/{$wid}/members/{$userA}", ['role' => 'admin'], [], ['userId' => $userA]);
        $removeLastOwner = $res->handle('DELETE', "/workspaces/{$wid}/members/{$userA}", [], [], ['userId' => $userA]);
        $promoteC = $res->handle('PATCH', "/workspaces/{$wid}/members/{$userC}", ['role' => 'admin'], [], ['userId' => $userA]);
        $removeC = $res->handle('DELETE', "/workspaces/{$wid}/members/{$userC}", [], [], ['userId' => $userB]);

        $deleteByAdmin = $res->handle('DELETE', "/workspaces/{$wid}", [], [], ['userId' => $userB]);
        $deleteByOwner = $res->handle('DELETE', "/workspaces/{$wid}", [], [], ['userId' => $userA]);
        $readAfterDel = $res->handle('GET', "/workspaces/{$wid}", [], [], ['userId' => $userA]);
        $listAAfterDel = $res->handle('GET', '/workspaces', [], [], ['userId' => $userA]);

        $cases = [
            'unauth' => $unauth,
            'badName' => $badName,
            'badSlug' => $badSlug,
            'ws' => $ws,
            'dupSlug' => $dupSlug,
            'listA' => $listA,
            'listB' => $listB,
            'readA' => $readA,
            'readB' => $readB,
            'updateB' => $updateB,
            'updateA' => $updateA,
            'inviteNonMember' => $inviteNonMember,
            'invB' => $invB,
            'listInvitesA' => $listInvitesA,
            'acceptWrongEmail' => $acceptWrongEmail,
            'acceptB' => $acceptB,
            'acceptReplay' => $acceptReplay,
            'inviteEscalate' => $inviteEscalate,
            'invC' => $invC,
            'acceptC' => $acceptC,
            'revokeInv' => $revokeInv,
            'listMembers' => $listMembers,
            'promoteEscalate' => $promoteEscalate,
            'demoteLastOwner' => $demoteLastOwner,
            'removeLastOwner' => $removeLastOwner,
            'promoteC' => $promoteC,
            'removeC' => $removeC,
            'deleteByAdmin' => $deleteByAdmin,
            'deleteByOwner' => $deleteByOwner,
            'readAfterDel' => $readAfterDel,
            'listAAfterDel' => $listAAfterDel,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "workspace.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "workspace.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "workspace.{$name} body");
            }
        }
    }

    public function test_resource_version_history(): void
    {
        $ref = $this->reference('version-history');
        [$bonds] = $this->makeEnv();
        $res = new VersionHistoryResource($bonds);
        $res->createTables();

        $userA = '11111111-1111-4111-8111-111111111111';
        $userB = '22222222-2222-4222-8222-222222222222';
        $admin = '99999999-9999-4999-8999-999999999999';

        $unauth = $res->handle('POST', '/doc/doc-1/versions', ['snapshot' => ['a' => 1]]);
        $failClosed = $res->handle('POST', '/doc/doc-1/versions', ['snapshot' => ['a' => 1]], [], ['userId' => $userA]);

        $vAdmin = $res->handle(
            'POST',
            '/secret/s-1/versions',
            ['snapshot' => ['k' => 'v'], 'reason' => 'Admin init'],
            [],
            ['userId' => $admin, 'role' => 'admin'],
            true,
        );
        $vAdminId = (string) $vAdmin['body']['id'];

        $res->registerOwnershipResolver(
            'doc',
            static fn (array $ctx): bool => $ctx['resourceId'] === 'doc-1' && $ctx['userId'] === $userA,
        );

        $badSnapshot = $res->handle('POST', '/doc/doc-1/versions', [
            'reason' => str_repeat('x', 2001),
            'snapshot' => ['a' => 1],
        ], [], ['userId' => $userA]);
        $forbiddenCreate = $res->handle('POST', '/doc/doc-1/versions', [
            'snapshot' => ['title' => 'Nope'],
        ], [], ['userId' => $userB]);

        $v1 = $res->handle('POST', '/doc/doc-1/versions', [
            'snapshot' => ['title' => 'Draft', 'count' => 1, 'tags' => ['a', 'b']],
            'reason' => 'Initial',
        ], [], ['userId' => $userA]);
        $v1Id = (string) $v1['body']['id'];

        $v2 = $res->handle('POST', '/doc/doc-1/versions', [
            'snapshot' => ['title' => 'Published', 'count' => 2, 'extra' => true],
            'reason' => 'Publish',
        ], [], ['userId' => $userA]);
        $v2Id = (string) $v2['body']['id'];

        $v3 = $res->handle('POST', '/doc/doc-1/versions', [
            'snapshot' => ['title' => 'Published', 'count' => 2, 'extra' => true],
        ], [], ['userId' => $userA]);

        $listForbidden = $res->handle('GET', '/doc/doc-1/versions', [], [], ['userId' => $userB]);
        $listA = $res->handle('GET', '/doc/doc-1/versions', [], ['limit' => '10', 'offset' => '0'], ['userId' => $userA]);
        $countA = $res->handle('GET', '/doc/doc-1/versions/count', [], [], ['userId' => $userA]);
        $readById = $res->handle('GET', "/versions/{$v2Id}", [], [], ['userId' => $userA]);
        $readByIdForbidden = $res->handle('GET', "/versions/{$v2Id}", [], [], ['userId' => $userB]);
        $readByNum = $res->handle('GET', '/doc/doc-1/versions/2', [], [], ['userId' => $userA]);
        $readByNumBad = $res->handle('GET', '/doc/doc-1/versions/abc', [], [], ['userId' => $userA]);
        $readByNumMissing = $res->handle('GET', '/doc/doc-1/versions/99', [], [], ['userId' => $userA]);

        $diffV1V2 = $res->handle('GET', "/versions/{$v1Id}/diff/{$v2Id}", [], [], ['userId' => $userA]);
        $diffCrossResource = $res->handle('GET', "/versions/{$v1Id}/diff/{$vAdminId}", [], [], ['userId' => $admin, 'role' => 'admin'], true);

        $restoreForbidden = $res->handle('POST', "/versions/{$v1Id}/restore", [], [], ['userId' => $userB]);
        $restoreV1 = $res->handle('POST', "/versions/{$v1Id}/restore", ['reason' => 'Rollback to draft'], [], ['userId' => $userA]);
        $countAfterRestore = $res->handle('GET', '/doc/doc-1/versions/count', [], [], ['userId' => $userA]);

        self::assertSame($ref['jsonEqualChecks'], [
            VersionHistoryResource::jsonEqual(['a' => 1, 'b' => [2, 3]], ['b' => [2, 3], 'a' => 1]),
            VersionHistoryResource::jsonEqual(['a' => 1], ['a' => 2]),
        ]);

        $cases = [
            'unauth' => $unauth,
            'failClosed' => $failClosed,
            'vAdmin' => $vAdmin,
            'badSnapshot' => $badSnapshot,
            'forbiddenCreate' => $forbiddenCreate,
            'v1' => $v1,
            'v2' => $v2,
            'v3' => $v3,
            'listForbidden' => $listForbidden,
            'listA' => $listA,
            'countA' => $countA,
            'readById' => $readById,
            'readByIdForbidden' => $readByIdForbidden,
            'readByNum' => $readByNum,
            'readByNumBad' => $readByNumBad,
            'readByNumMissing' => $readByNumMissing,
            'diffV1V2' => $diffV1V2,
            'diffCrossResource' => $diffCrossResource,
            'restoreForbidden' => $restoreForbidden,
            'restoreV1' => $restoreV1,
            'countAfterRestore' => $countAfterRestore,
        ];

        foreach ($cases as $name => $actual) {
            self::assertSame($ref[$name]['status'], $actual['status'], "version-history.{$name} status");
            if (isset($ref[$name]['body']['errorKey'])) {
                self::assertSame($ref[$name]['body']['errorKey'], $actual['body']['errorKey'] ?? null, "version-history.{$name} errorKey");
            } else {
                self::assertSame(self::scrub($ref[$name]['body']), self::scrub($actual['body']), "version-history.{$name} body");
            }
        }
    }
}
