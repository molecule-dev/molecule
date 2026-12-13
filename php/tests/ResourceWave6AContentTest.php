<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Database\SQLiteConnection;
use Molecule\Bonds;
use Molecule\Core\AI;
use Molecule\Core\Database;
use Molecule\Providers\SqliteStore;
use Molecule\Resources\ActivityFeedResource;
use Molecule\Resources\AiConversationResource;
use Molecule\Resources\ArticleResource;
use Molecule\Resources\CourseNotFoundError;
use Molecule\Resources\CourseResource;
use Molecule\Resources\ForumThreadResource;
use Molecule\Resources\NotCourseStaffError;
use Molecule\Resources\NotEnrolledError;
use Molecule\Resources\ReputationResource;
use PDO;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ResourceWave6AContentTest extends TestCase
{
    /** @return array<string,mixed> */
    private function runNode(string $target): array
    {
        if (! is_dir(__DIR__.'/../integration/published/node_modules')) {
            self::markTestSkipped('Requires published SQLite contracts');
        }
        $node = new Process(['node', __DIR__.'/../integration/published/resource-wave6a-content.mjs', $target], null, ['LOG_LEVEL' => 'silent']);
        $out = $node->mustRun()->getOutput();

        /** @var array<string,mixed> $decoded */
        $decoded = json_decode($out, true, flags: JSON_THROW_ON_ERROR);

        return $decoded;
    }

    /** @return array{bonds:Bonds,db:Database,pool:SQLiteConnection} */
    private function sqliteEnv(): array
    {
        $bonds = new Bonds;
        $bonds->bond('logger', new class
        {
            public function trace(string $m, mixed ...$a): void {}

            public function debug(string $m, mixed ...$a): void {}

            public function info(string $m, mixed ...$a): void {}

            public function warn(string $m, mixed ...$a): void {}

            public function error(string $m, mixed ...$a): void {}
        });
        $pool = new SQLiteConnection(new PDO('sqlite::memory:'), ':memory:', '', ['driver' => 'sqlite']);
        $db = new Database($bonds);
        $db->setPool($pool);
        $db->setStore(new SqliteStore($pool));

        return ['bonds' => $bonds, 'db' => $db, 'pool' => $pool];
    }

    public function test_reputation(): void
    {
        $ref = $this->runNode('reputation');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        ReputationResource::installSchema($pool);
        $rep = new ReputationResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $levels = [
            'default' => array_map(static fn (int $s): int => ReputationResource::computeLevel($s), [-50, 0, 99, 100, 499, 500, 1000, 5000, 1000000]),
            'custom' => array_map(static fn (int $s): int => ReputationResource::computeLevel($s, [0, 10, 20, 30]), [0, 9, 10, 25, 100]),
            'empty' => ReputationResource::computeLevel(500, []),
        ];

        $zero = $rep->getScore($u2);
        $s1 = $rep->recordEvent($u1, 'upvote', 50, ['sourceId' => 'post-1', 'metadata' => ['weight' => 1]]);
        $s2 = $rep->recordEvent($u1, 'accepted', 60, ['sourceId' => 'ans-2']);
        $s3 = $rep->recordEvent($u1, 'undo', -20);
        $s4 = $rep->recordEvent($u1, 'bounty', 1000);
        $current = $rep->getScore($u1);
        $events = $rep->getEvents($u1, 10);

        $b1 = $rep->awardBadge($u1, 'first-post');
        $b1Dup = $rep->awardBadge($u1, 'first-post');
        $rep->awardBadge($u1, 'top-contributor');
        $badgesBefore = $rep->listBadges($u1);
        $revokedTrue = $rep->revokeBadge($u1, 'first-post');
        $revokedFalse = $rep->revokeBadge($u1, 'first-post');
        $badgesAfter = $rep->listBadges($u1);

        $hRepMissing = $rep->dispatch('GET', '/users//reputation');
        $hRepOk = $rep->dispatch('GET', "/users/{$u1}/reputation");
        $hBadgesMissing = $rep->dispatch('GET', '/users//badges');
        $hBadgesOk = $rep->dispatch('GET', "/users/{$u1}/badges");

        $beforeKinds = array_map(static fn (array $b): string => $b['kind'], $badgesBefore);
        sort($beforeKinds);

        $actual = [
            'levels' => $levels,
            'zero' => $zero,
            'scores' => array_map(
                static fn (array $s): array => ['userId' => $s['userId'], 'score' => $s['score'], 'level' => $s['level']],
                [$s1, $s2, $s3, $s4, $current],
            ),
            'eventsCount' => count($events),
            'eventKinds' => array_map(static fn (array $e): string => $e['kind'], $events),
            'eventDeltas' => array_map(static fn (array $e): int => $e['delta'], $events),
            'badgeIdempotent' => $b1['id'] === $b1Dup['id'],
            'badgesBeforeKinds' => $beforeKinds,
            'revokedTrue' => $revokedTrue,
            'revokedFalse' => $revokedFalse,
            'badgesAfterKinds' => array_map(static fn (array $b): string => $b['kind'], $badgesAfter),
            'http' => [
                'repMissing' => ['status' => $hRepMissing['status'], 'errorKey' => $hRepMissing['body']['errorKey'], 'error' => $hRepMissing['body']['error']],
                'repOk' => ['status' => $hRepOk['status'], 'userId' => $hRepOk['body']['userId'], 'score' => $hRepOk['body']['score'], 'level' => $hRepOk['body']['level']],
                'badgesMissing' => ['status' => $hBadgesMissing['status'], 'errorKey' => $hBadgesMissing['body']['errorKey']],
                'badgesOk' => ['status' => $hBadgesOk['status'], 'count' => count($hBadgesOk['body']), 'firstKind' => $hBadgesOk['body'][0]['kind'] ?? null],
            ],
        ];

        self::assertSame($ref['levels'], $actual['levels']);
        self::assertSame($ref['zero'], $actual['zero']);
        self::assertSame($ref['scores'], $actual['scores']);
        self::assertSame($ref['eventsCount'], $actual['eventsCount']);
        self::assertEqualsCanonicalizing($ref['eventKinds'], $actual['eventKinds']);
        self::assertEqualsCanonicalizing($ref['eventDeltas'], $actual['eventDeltas']);
        self::assertSame($ref['badgeIdempotent'], $actual['badgeIdempotent']);
        self::assertSame($ref['badgesBeforeKinds'], $actual['badgesBeforeKinds']);
        self::assertSame($ref['revokedTrue'], $actual['revokedTrue']);
        self::assertSame($ref['revokedFalse'], $actual['revokedFalse']);
        self::assertSame($ref['badgesAfterKinds'], $actual['badgesAfterKinds']);
        self::assertSame($ref['http'], $actual['http']);
    }

    public function test_resource_activity_feed(): void
    {
        $ref = $this->runNode('resource-activity-feed');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        ActivityFeedResource::installSchema($pool);
        $feed = new ActivityFeedResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $logUnauth = $feed->dispatch('POST', '/activities', ['action' => 'created', 'resourceType' => 'post', 'resourceId' => 'p1'], [], null);
        $logInvalid = $feed->dispatch('POST', '/activities', ['action' => '', 'resourceType' => 'post'], [], $u1);
        $log1 = $feed->dispatch('POST', '/activities', ['actorId' => $u2, 'action' => 'created', 'resourceType' => 'post', 'resourceId' => 'p1', 'metadata' => ['title' => 'Hi']], [], $u1);
        usleep(15_000);
        $feed->dispatch('POST', '/activities', ['action' => 'commented', 'resourceType' => 'post', 'resourceId' => 'p1'], [], $u2);
        usleep(15_000);
        $log3 = $feed->dispatch('POST', '/activities', ['action' => 'created', 'resourceType' => 'task', 'resourceId' => 't1'], [], $u1);

        $feedUnauth = $feed->dispatch('GET', '/activities/feed', [], [], null);
        $feedAll = $feed->dispatch('GET', '/activities/feed', [], [], $u1);
        $feedFiltered = $feed->dispatch('GET', '/activities/feed', [], ['resourceType' => 'post', 'action' => 'created'], $u1);
        $feedPaged = $feed->dispatch('GET', '/activities/feed', [], ['limit' => '1', 'offset' => '1'], $u1);
        $feedCap = $feed->dispatch('GET', '/activities/feed', [], ['limit' => '9999'], $u1);

        $timelineUnauth = $feed->dispatch('GET', '/activities/post/p1', [], [], null);
        $timelineOk = $feed->dispatch('GET', '/activities/post/p1', [], [], $u1);

        $unseenBefore = $feed->dispatch('GET', '/activities/unseen', [], [], $u1);
        $seenInvalid = $feed->dispatch('POST', '/activities/seen', ['upToId' => ''], [], $u1);
        $seenOk = $feed->dispatch('POST', '/activities/seen', ['upToId' => $log3['body']['id']], [], $u1);
        $unseenAfterU1 = $feed->dispatch('GET', '/activities/unseen', [], [], $u1);
        $unseenAfterU2 = $feed->dispatch('GET', '/activities/unseen', [], [], $u2);
        usleep(15_000);
        $log4 = $feed->dispatch('POST', '/activities', ['action' => 'updated', 'resourceType' => 'post', 'resourceId' => 'p1'], [], $u2);
        $unseenAfterNew = $feed->dispatch('GET', '/activities/unseen', [], [], $u1);

        $actual = [
            'logUnauth' => ['status' => $logUnauth['status'], 'errorKey' => $logUnauth['body']['errorKey']],
            'logInvalid' => ['status' => $logInvalid['status'], 'errorKey' => $logInvalid['body']['errorKey']],
            'log1ActorSpoofBlocked' => $log1['status'] === 201 && $log1['body']['actorId'] === $u1,
            'feedUnauth' => ['status' => $feedUnauth['status'], 'errorKey' => $feedUnauth['body']['errorKey']],
            'feedAllTotal' => $feedAll['body']['total'],
            'feedAllOrder' => array_map(static fn (array $a): string => $a['resourceType'].':'.$a['action'], $feedAll['body']['data']),
            'feedFilteredTotal' => $feedFiltered['body']['total'],
            'feedPaged' => ['total' => $feedPaged['body']['total'], 'limit' => $feedPaged['body']['limit'], 'offset' => $feedPaged['body']['offset'], 'count' => count($feedPaged['body']['data'])],
            'feedCapLimit' => $feedCap['body']['limit'],
            'timelineUnauth' => ['status' => $timelineUnauth['status'], 'errorKey' => $timelineUnauth['body']['errorKey'], 'error' => $timelineUnauth['body']['error']],
            'timelineTotal' => $timelineOk['body']['total'],
            'unseenBefore' => $unseenBefore['body']['count'],
            'seenInvalid' => ['status' => $seenInvalid['status'], 'errorKey' => $seenInvalid['body']['errorKey']],
            'seenOkStatus' => $seenOk['status'],
            'unseenAfterU1' => $unseenAfterU1['body']['count'],
            'unseenAfterU2' => $unseenAfterU2['body']['count'],
            'unseenAfterNew' => $unseenAfterNew['body']['count'],
            'log4Status' => $log4['status'],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_ai_conversation(): void
    {
        $ref = $this->runNode('resource-ai-conversation');
        ['bonds' => $bonds, 'db' => $db, 'pool' => $pool] = $this->sqliteEnv();
        $db->query('CREATE TABLE projects (id TEXT PRIMARY KEY, userId TEXT NOT NULL, updatedAt TEXT)');
        AiConversationResource::installSchema($pool);
        $conv = new AiConversationResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';
        $p1 = 'aaaaaaaa-1234-4234-8234-aaaaaaaaaaaa';
        $db->getStore()->create('projects', ['id' => $p1, 'userId' => $u1, 'updatedAt' => '2026-01-01T00:00:00.000Z']);

        $unauth = $conv->dispatch('GET', "/projects/{$p1}/chat", [], [], null);
        $forbidden = $conv->dispatch('GET', "/projects/{$p1}/chat", [], [], $u2);
        $emptyHistory = $conv->dispatch('GET', "/projects/{$p1}/chat", [], [], $u1);
        $readMissing = $conv->read($p1, $u1);
        $badMsg = $conv->dispatch('POST', "/projects/{$p1}/chat", ['message' => ''], [], $u1);
        $noAi = $conv->dispatch('POST', "/projects/{$p1}/chat", ['message' => 'Hello without AI'], [], $u1);

        $seenChatParams = [];
        (new AI($bonds))->setProvider(new class($seenChatParams)
        {
            /** @param list<array<string,mixed>> $seen */
            public function __construct(private array &$seen) {}

            /**
             * @param  array<string,mixed>  $params
             * @return iterable<array<string,mixed>>
             */
            public function chat(array $params): iterable
            {
                $this->seen[] = $params;
                yield ['type' => 'text', 'content' => 'Hi '];
                yield ['type' => 'text', 'content' => 'there!'];
                yield ['type' => 'tool_use', 'id' => 't1', 'name' => 'lookup', 'input' => ['q' => 'x']];
                yield ['type' => 'usage', 'usage' => ['inputTokens' => 12, 'outputTokens' => 8]];
            }
        });

        $withAi = $conv->dispatch('POST', "/projects/{$p1}/chat", [
            'message' => 'Second turn',
            'model' => 'test-model',
            'attachments' => [
                ['mediaType' => 'image/png', 'data' => 'abc'],
                ['mediaType' => 'application/pdf', 'data' => 'def', 'filename' => 'doc.pdf'],
                ['mediaType' => 'text/plain', 'data' => 'ghi', 'filename' => 'note.txt'],
            ],
        ], [], $u1);

        $histAfter = $conv->dispatch('GET', "/projects/{$p1}/chat", [], [], $u1);
        $readAfter = $conv->read($p1, $u1);
        $badUpdate = $conv->update($p1, $u1, ['aiContext' => ['nope']]);
        $okUpdate = $conv->update($p1, $u1, ['aiContext' => ['system' => 'Be brief', 'model' => 'm1']]);

        $extra = $db->getStore()->create('conversations', [
            'projectId' => $p1,
            'messages' => '[]',
            'aiContext' => '{}',
        ]);
        $extraId = (string) ($extra['data']['id'] ?? '');
        $clearAmbiguous = $conv->dispatch('DELETE', "/projects/{$p1}/chat", [], [], $u1);
        $clearSecond = $conv->dispatch('DELETE', "/projects/{$p1}/chat", [], ['conversationId' => $extraId], $u1);
        $clearFirst = $conv->dispatch('DELETE', "/projects/{$p1}/chat", [], [], $u1);
        $histCleared = $conv->dispatch('GET', "/projects/{$p1}/chat", [], [], $u1);

        $normEvents = static fn (array $ev): array => array_map(
            static fn (array $e): array => $e['type'] === 'conversation' ? ['type' => 'conversation', 'hasId' => isset($e['id']) && $e['id'] !== ''] : $e,
            $ev,
        );

        /** @var list<array<string,mixed>> $sentMsgs */
        $sentMsgs = $seenChatParams[0]['messages'];
        $lastSentMsg = $sentMsgs[count($sentMsgs) - 1];

        $actual = [
            'unauth' => ['status' => $unauth['status'], 'errorKey' => $unauth['body']['errorKey']],
            'forbidden' => ['status' => $forbidden['status'], 'errorKey' => $forbidden['body']['errorKey']],
            'emptyHistory' => $emptyHistory['body'],
            'readMissing' => ['status' => $readMissing['status'], 'errorKey' => $readMissing['body']['errorKey']],
            'badMsg' => ['status' => $badMsg['status'], 'errorKey' => $badMsg['body']['errorKey']],
            'noAiEvents' => $normEvents($noAi['events'] ?? []),
            'withAiEvents' => $normEvents($withAi['events'] ?? []),
            'attachmentBlocks' => $lastSentMsg['content'],
            'historyRoles' => array_map(
                static fn (array $m): array => [$m['role'], $m['content'], count($m['toolCalls'] ?? [])],
                $histAfter['body']['messages'],
            ),
            'readHasContext' => $readAfter['status'] === 200 && is_array($readAfter['body']['aiContext']),
            'badUpdate' => ['status' => $badUpdate['status'], 'errorKey' => $badUpdate['body']['errorKey']],
            'okUpdateContext' => $okUpdate['body']['aiContext'],
            'clearAmbiguous' => ['status' => $clearAmbiguous['status'], 'errorKey' => $clearAmbiguous['body']['errorKey']],
            'clearSecondStatus' => $clearSecond['status'],
            'clearFirstStatus' => $clearFirst['status'],
            'histCleared' => $histCleared['body'],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_article(): void
    {
        $ref = $this->runNode('resource-article');
        ['bonds' => $bonds, 'db' => $db, 'pool' => $pool] = $this->sqliteEnv();
        ArticleResource::installSchema($pool);
        $db->query('CREATE TABLE reactions (id TEXT PRIMARY KEY, resourceType TEXT, resourceId TEXT, userId TEXT, type TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)');
        $db->query('CREATE TABLE follows (id TEXT PRIMARY KEY, followerId TEXT, targetType TEXT, targetId TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP)');
        $articles = new ArticleResource($bonds);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';

        $createUnauth = $articles->dispatch('POST', '/articles', ['title' => 'Hi', 'body' => 'World'], [], null);
        $createInvalid = $articles->dispatch('POST', '/articles', ['title' => '', 'body' => 'World'], [], $u1);

        $a1 = $articles->dispatch('POST', '/articles', ['title' => 'Hello World', 'description' => 'Intro post', 'body' => 'First body', 'tagList' => [' php ', 'js', 'php']], [], $u1);
        $a2 = $articles->dispatch('POST', '/articles', ['title' => 'Hello World', 'body' => 'Second body', 'tagList' => ['php', 'rust']], [], $u1);
        $aFeed = $articles->dispatch('POST', '/articles', ['title' => 'Feed', 'body' => 'Reserved slug test'], [], $u1);
        $aDraft = $articles->dispatch('POST', '/articles', ['title' => 'Secret Draft', 'body' => 'Draft body', 'tagList' => ['draft-only'], 'status' => 'draft'], [], $u1);

        $readDraftAnon = $articles->dispatch('GET', '/articles/'.$aDraft['body']['slug'], [], [], null);
        $readDraftAuthor = $articles->dispatch('GET', '/articles/'.$aDraft['body']['slug'], [], [], $u1);
        $listPub = $articles->dispatch('GET', '/articles', [], [], null);
        $listDraftsAnon = $articles->dispatch('GET', '/articles', [], ['status' => 'draft'], null);
        $listDraftsAuthor = $articles->dispatch('GET', '/articles', [], ['status' => 'draft'], $u1);
        $listAllAuthor = $articles->dispatch('GET', '/articles', [], ['status' => 'all'], $u1);
        $listSearch = $articles->dispatch('GET', '/articles', [], ['q' => 'SECOND'], null);
        $listTag = $articles->dispatch('GET', '/articles', [], ['tag' => 'rust'], null);
        $tagsAll = $articles->dispatch('GET', '/articles/tags', [], [], null);
        $tagsTop1 = $articles->dispatch('GET', '/articles/tags', [], ['limit' => '1'], null);

        $updDraftOther = $articles->dispatch('PUT', '/articles/'.$aDraft['body']['slug'], ['title' => 'Hacked'], [], $u2);
        $updPubOther = $articles->dispatch('PUT', '/articles/'.$a1['body']['slug'], ['title' => 'Hacked'], [], $u2);
        $updKeepSlug = $articles->dispatch('PUT', '/articles/'.$a1['body']['slug'], ['title' => 'Hello World Updated', 'preserveSlug' => 'published'], [], $u1);
        $updNewSlug = $articles->dispatch('PUT', '/articles/'.$a2['body']['slug'], ['title' => 'Brand New Title', 'preserveSlug' => false], [], $u1);
        $publishDraft = $articles->dispatch('PUT', '/articles/'.$aDraft['body']['slug'], ['status' => 'published'], [], $u1);

        $fav1 = $articles->setFavorite($a1['body']['slug'], $u2, true);
        $favDup = $articles->setFavorite($a1['body']['slug'], $u2, true);
        $unfav = $articles->setFavorite($a1['body']['slug'], $u2, false);

        $db->getStore()->create('follows', ['followerId' => $u2, 'targetType' => 'user', 'targetId' => $u1]);
        $feedU2 = $articles->dispatch('GET', '/articles/feed', [], [], $u2);

        $aDraft2 = $articles->createArticle($u1, ['title' => 'Another Draft', 'body' => 'B', 'status' => 'draft']);
        $access = [
            'pubReadAnon' => $articles->checkArticleResourceAccess(['resourceId' => $a1['body']['slug'], 'action' => 'read', 'viewerId' => null]),
            'pubCreateAnon' => $articles->checkArticleResourceAccess(['resourceId' => $a1['body']['slug'], 'action' => 'create', 'viewerId' => null]),
            'pubModOther' => $articles->checkArticleResourceAccess(['resourceId' => $a1['body']['slug'], 'action' => 'moderate', 'viewerId' => $u2]),
            'pubModAuthor' => $articles->checkArticleResourceAccess(['resourceId' => $a1['body']['slug'], 'action' => 'moderate', 'viewerId' => $u1]),
            'draftReadAnon' => $articles->checkArticleResourceAccess(['resourceId' => (string) $aDraft2['slug'], 'action' => 'read', 'viewerId' => null]),
            'draftReadAuthor' => $articles->checkArticleResourceAccess(['resourceId' => (string) $aDraft2['slug'], 'action' => 'read', 'viewerId' => $u1]),
            'draftCreateAuthor' => $articles->checkArticleResourceAccess(['resourceId' => (string) $aDraft2['slug'], 'action' => 'create', 'viewerId' => $u1]),
        ];

        $delOther = $articles->dispatch('DELETE', '/articles/'.$a1['body']['slug'], [], [], $u2);
        $delAuthor = $articles->dispatch('DELETE', '/articles/'.$a1['body']['slug'], [], [], $u1);
        $readDeleted = $articles->dispatch('GET', '/articles/'.$a1['body']['slug'], [], [], $u1);

        $actual = [
            'createUnauth' => ['status' => $createUnauth['status'], 'errorKey' => $createUnauth['body']['errorKey']],
            'createInvalid' => ['status' => $createInvalid['status'], 'errorKey' => $createInvalid['body']['errorKey']],
            'slugs' => [$a1['body']['slug'], $a2['body']['slug'], $aFeed['body']['slug'], $aDraft['body']['slug']],
            'a1Tags' => $a1['body']['tagList'],
            'aDraftPublishedAt' => $aDraft['body']['publishedAt'],
            'readDraftAnon' => $readDraftAnon['status'],
            'readDraftAuthor' => $readDraftAuthor['status'],
            'listPubTotal' => $listPub['body']['total'],
            'listDraftsAnonTotal' => $listDraftsAnon['body']['total'],
            'listDraftsAuthorTotal' => $listDraftsAuthor['body']['total'],
            'listAllAuthorTotal' => $listAllAuthor['body']['total'],
            'listSearchSlugs' => array_map(static fn (array $a): string => $a['slug'], $listSearch['body']['data']),
            'listTagSlugs' => array_map(static fn (array $a): string => $a['slug'], $listTag['body']['data']),
            'tagsAll' => $tagsAll['body'],
            'tagsTop1' => $tagsTop1['body'],
            'updDraftOther' => $updDraftOther['status'],
            'updPubOther' => ['status' => $updPubOther['status'], 'errorKey' => $updPubOther['body']['errorKey']],
            'updKeepSlug' => $updKeepSlug['body']['slug'],
            'updNewSlug' => $updNewSlug['body']['slug'],
            'publishDraftNowPublished' => $publishDraft['body']['status'] === 'published' && $publishDraft['body']['publishedAt'] !== null,
            'favCounts' => [$fav1['favoritesCount'] ?? null, $fav1['favorited'] ?? null, $favDup['favoritesCount'] ?? null, $unfav['favoritesCount'] ?? null, $unfav['favorited'] ?? null],
            'feedU2Total' => $feedU2['body']['total'],
            'access' => $access,
            'delOther' => ['status' => $delOther['status'], 'errorKey' => $delOther['body']['errorKey']],
            'delAuthor' => $delAuthor['status'],
            'readDeleted' => $readDeleted['status'],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_course(): void
    {
        $ref = $this->runNode('resource-course');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        CourseResource::installSchema($pool);
        $courses = new CourseResource($bonds);

        $orgId = '00000000-1234-4234-8234-000000000001';
        $creator = '11111111-1234-4234-8234-111111111111';
        $ta = '22222222-1234-4234-8234-222222222222';
        $student = '33333333-1234-4234-8234-333333333333';
        $outsider = '44444444-1234-4234-8234-444444444444';
        $missingId = '99999999-1234-4234-8234-999999999999';

        $c1 = $courses->createCourse(['org_id' => $orgId, 'title' => 'Algebra 101', 'created_by' => $creator, 'slug' => 'alg-101']);
        $c2 = $courses->createCourse(['org_id' => $orgId, 'title' => 'Calculus 201', 'created_by' => $creator, 'status' => 'published']);
        $updated = $courses->updateCourse((string) $c1['id'], ['status' => 'published', 'description' => 'Intro']);
        $listedPub = $courses->listCourses($orgId, ['status' => 'published']);

        $m2 = $courses->createModule(['course_id' => (string) $c1['id'], 'title' => 'Week 2', 'sort_order' => 2]);
        $m1 = $courses->createModule(['course_id' => (string) $c1['id'], 'title' => 'Week 1', 'sort_order' => 1]);
        $mods = $courses->listModules((string) $c1['id']);
        $m1Upd = $courses->updateModule((string) $m1['id'], ['title' => 'Week 1 Revised']);

        $item1 = $courses->createModuleItem(['module_id' => (string) $m1['id'], 'kind' => 'video', 'payload' => ['url' => 'https://v.test/1'], 'sort_order' => 1]);
        $item2 = $courses->createModuleItem(['module_id' => (string) $m1['id'], 'kind' => 'reading', 'payload' => 'plain-text-scalar', 'sort_order' => 2]);
        $items = $courses->listModuleItems((string) $m1['id']);

        $eTa = $courses->createEnrollment(['user_id' => $ta, 'course_id' => (string) $c1['id'], 'role' => 'ta']);
        $eTaDup = $courses->createEnrollment(['user_id' => $ta, 'course_id' => (string) $c1['id'], 'role' => 'student']);
        $eStu = $courses->createEnrollment(['user_id' => $student, 'course_id' => (string) $c1['id'], 'role' => 'student']);
        $enrolls = $courses->listEnrollments((string) $c1['id']);
        $enrollsTa = $courses->listEnrollments((string) $c1['id'], ['role' => 'ta']);

        $c1Id = (string) $c1['id'];
        $captureErr = static function (callable $fn) use ($c1Id): array {
            try {
                $fn();

                return ['ok' => true];
            } catch (CourseNotFoundError $e) {
                return ['ok' => false, 'name' => 'CourseNotFoundError', 'errorKey' => $e->errorKey, 'message' => str_replace($c1Id, '<courseId>', $e->getMessage())];
            } catch (NotCourseStaffError $e) {
                return ['ok' => false, 'name' => 'NotCourseStaffError', 'errorKey' => $e->errorKey, 'message' => str_replace($c1Id, '<courseId>', $e->getMessage())];
            } catch (NotEnrolledError $e) {
                return ['ok' => false, 'name' => 'NotEnrolledError', 'errorKey' => $e->errorKey, 'message' => str_replace($c1Id, '<courseId>', $e->getMessage())];
            }
        };
        $aclBeforeDrop = [
            'creatorStaff' => $courses->isCourseStaff($creator, $c1Id),
            'taStaff' => $courses->isCourseStaff($ta, $c1Id),
            'studentStaff' => $courses->isCourseStaff($student, $c1Id),
            'studentEnrolled' => $courses->isEnrolled($student, $c1Id),
            'outsiderEnrolled' => $courses->isEnrolled($outsider, $c1Id),
            'assertCreatorStaff' => $captureErr(static fn () => $courses->assertCourseStaff($creator, $c1Id)),
            'assertStudentStaff' => $captureErr(static fn () => $courses->assertCourseStaff($student, $c1Id)),
            'assertMissingStaff' => $captureErr(static fn () => $courses->assertCourseStaff($creator, $missingId)),
            'assertStudentEnrolled' => $captureErr(static fn () => $courses->assertEnrolled($student, $c1Id)),
            'assertOutsiderEnrolled' => $captureErr(static fn () => $courses->assertEnrolled($outsider, $c1Id)),
            'assertMissingEnrolled' => $captureErr(static fn () => $courses->assertEnrolled($student, $missingId)),
        ];

        $courses->updateEnrollment((string) $eTa['id'], ['status' => 'dropped']);
        $taStaffAfterDrop = $courses->isCourseStaff($ta, $c1Id);
        $delItem = $courses->deleteModuleItem((string) $item2['id']);
        $delMod = $courses->deleteModule((string) $m2['id']);
        $delEnroll = $courses->deleteEnrollment((string) $eStu['id']);
        $delCourse = $courses->deleteCourse((string) $c2['id']);

        $actual = [
            'c1Status' => $c1['status'],
            'updatedStatus' => $updated['status'] ?? null,
            'listedPubTotal' => $listedPub['total'],
            'modTitles' => array_map(static fn (array $m): string => (string) $m['title'], $mods),
            'm1UpdTitle' => $m1Upd['title'] ?? null,
            'itemKinds' => array_map(static fn (array $i): string => (string) $i['kind'], $items),
            'item1IdPresent' => isset($item1['id']) && $item1['id'] !== '',
            'enrollIdempotent' => $eTa['id'] === $eTaDup['id'] && $eTaDup['role'] === 'ta',
            'enrollsTotal' => count($enrolls),
            'enrollsTaCount' => count($enrollsTa),
            'aclBeforeDrop' => $aclBeforeDrop,
            'taStaffAfterDrop' => $taStaffAfterDrop,
            'deletedFlags' => [$delItem, $delMod, $delEnroll, $delCourse],
        ];

        self::assertSame($ref, $actual);
    }

    public function test_resource_forum_thread(): void
    {
        $ref = $this->runNode('resource-forum-thread');
        ['bonds' => $bonds, 'pool' => $pool] = $this->sqliteEnv();
        ForumThreadResource::installSchema($pool);

        $u1 = '11111111-1234-4234-8234-111111111111';
        $u2 = '22222222-1234-4234-8234-222222222222';
        $mod = '33333333-1234-4234-8234-333333333333';
        $cat = '44444444-1234-4234-8234-444444444444';

        $forum = new ForumThreadResource($bonds, static fn (string $id): bool => $id === $mod);

        $createUnauth = $forum->dispatch('POST', '/', ['title' => 'T', 'body' => 'B'], [], null);
        $createBad = $forum->dispatch('POST', '/', ['title' => '', 'body' => 'B'], [], $u1);
        $t1 = $forum->dispatch('POST', '/', ['title' => 'Hello Forum!', 'body' => 'Body 1', 'category_id' => $cat], [], $u1);
        $t2 = $forum->dispatch('POST', '/', ['title' => 'Second Thread', 'body' => 'Body 2'], [], $u2);

        $t1Id = (string) $t1['body']['id'];
        $t2Id = (string) $t2['body']['id'];

        $read1 = $forum->dispatch('GET', "/{$t1Id}");
        $read2 = $forum->dispatch('GET', "/{$t1Id}");

        $updOther = $forum->dispatch('PUT', "/{$t1Id}", ['title' => 'Nope'], [], $u2);
        $updAuthorPin = $forum->dispatch('PUT', "/{$t1Id}", ['is_pinned' => true], [], $u1);
        $updAuthorTitle = $forum->dispatch('PUT', "/{$t1Id}", ['title' => 'Hello Forum Edited'], [], $u1);
        $updModPin = $forum->dispatch('PUT', "/{$t2Id}", ['is_pinned' => true], [], $mod);

        $r1 = $forum->dispatch('POST', "/{$t1Id}/replies", ['body' => 'First reply'], [], $u2);
        $r1Id = (string) $r1['body']['id'];
        $forum->dispatch('POST', "/{$t1Id}/replies", ['body' => 'Nested reply', 'parent_reply_id' => $r1Id], [], $u1);
        $rCrossParent = $forum->dispatch('POST', "/{$t2Id}/replies", ['body' => 'Bad parent', 'parent_reply_id' => $r1Id], [], $u1);

        $forum->dispatch('PUT', "/{$t1Id}", ['status' => 'locked'], [], $mod);
        $rLocked = $forum->dispatch('POST', "/{$t1Id}/replies", ['body' => 'Too late'], [], $u1);

        $v1 = $forum->dispatch('POST', "/{$t1Id}/vote", ['value' => 1], [], $u1);
        $v2 = $forum->dispatch('POST', "/{$t1Id}/vote", ['value' => 1], [], $u1);
        $v3 = $forum->dispatch('POST', "/{$t1Id}/vote", ['value' => -1], [], $u1);
        $v4 = $forum->dispatch('POST', "/{$t1Id}/vote", ['value' => 1], [], $u2);
        $vr1 = $forum->dispatch('POST', "/replies/{$r1Id}/vote", ['value' => 1], [], $u1);

        $listPinned = $forum->dispatch('GET', '/', [], ['sort' => 'pinned']);
        $listCat = $forum->dispatch('GET', '/', [], ['category_id' => $cat]);
        $repliesBefore = $forum->dispatch('GET', "/{$t1Id}/replies");

        $delReplyOther = $forum->dispatch('DELETE', "/replies/{$r1Id}", [], [], $u1);
        $delReplyAuthor = $forum->dispatch('DELETE', "/replies/{$r1Id}", [], [], $u2);
        $repliesAfter = $forum->dispatch('GET', "/{$t1Id}/replies");

        $delThreadOther = $forum->dispatch('DELETE', "/{$t1Id}", [], [], $u2);
        $delThreadMod = $forum->dispatch('DELETE', "/{$t1Id}", [], [], $mod);
        $readGone = $forum->dispatch('GET', "/{$t1Id}");

        $actual = [
            'createUnauth' => $createUnauth['status'],
            'createBad' => $createBad['status'],
            't1Slug' => $t1['body']['slug'],
            'viewCounts' => [$read1['body']['view_count'], $read2['body']['view_count']],
            'updStatuses' => [$updOther['status'], $updAuthorPin['status'], $updAuthorTitle['status'], $updModPin['status']],
            'updAuthorNewTitle' => $updAuthorTitle['body']['title'],
            'rCrossParent' => $rCrossParent['status'],
            'rLocked' => ['status' => $rLocked['status'], 'error' => $rLocked['body']['error']],
            'votes' => [$v1['body']['score'], $v2['body']['score'], $v3['body']['score'], $v4['body']['score'], $vr1['body']['score']],
            'listPinnedFirstTitle' => $listPinned['body']['data'][0]['title'],
            'listCatTotal' => $listCat['body']['total'],
            'repliesCount' => count($repliesBefore['body']),
            'delReplyOther' => $delReplyOther['status'],
            'delReplyAuthor' => $delReplyAuthor['status'],
            'softDeletedBody' => $repliesAfter['body'][0]['body'],
            'softDeletedFlag' => (bool) $repliesAfter['body'][0]['is_deleted'],
            'delThreadOther' => $delThreadOther['status'],
            'delThreadMod' => $delThreadMod['status'],
            'readGone' => $readGone['status'],
        ];

        self::assertSame($ref, $actual);
    }
}
