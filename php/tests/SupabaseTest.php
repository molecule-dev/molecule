<?php

declare(strict_types=1);

namespace Molecule\Tests;

use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\Psr7\Response;
use Molecule\Bonds;
use Molecule\Core\ExternalAuth;
use Molecule\Providers\Supabase;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Process\Process;

final class SupabaseTest extends TestCase
{
    public function test_supabase(): void
    {
        $node = new Process(['node', __DIR__.'/published/supabase.mjs']);
        $data = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $mock = new MockHandler;
        $p = new Supabase([], $mock(...), static fn () => null);
        $errors = [];
        foreach ([[[], false], [[], true], [['url' => 'https://example.test'], false], [['anonKey' => 'test'], false], [['serviceRoleKey' => 'test'], true]] as [$options,$admin]) {
            $p->resetSupabase();
            $p->configureSupabase($options);
            try {
                $admin ? $p->getServiceClient() : $p->getAnonClient();
                self::fail('expected missing settings');
            } catch (RuntimeException $ex) {
                $errors[] = $ex->getMessage();
            }
        }
        self::assertSame($data['errors'], $errors);
        $p->resetSupabase();
        $roles = [$p->hasServiceRole()];
        $p->configureSupabase(['url' => 'https://example.test/', 'anonKey' => 'public-fixture']);
        $initial = $p->getAnonClient();
        $roles[] = $initial === $p->getAnonClient();
        $p->configureSupabase(['serviceRoleKey' => 'server-fixture']);
        array_push($roles, $initial === $p->getAnonClient(), $p->hasServiceRole(), $p->getServiceClient() === $p->getServiceClient());
        $auth = new ExternalAuth(new Bonds);
        $auth->setProvider($p);
        foreach ($data['rows'] as $row) {
            if (isset($row['request'])) {
                $mock->append(new Response($row['status'], [], json_encode($row['profile'], JSON_THROW_ON_ERROR)));
            }
            self::assertSame($row['result'], $auth->verifyUserToken($row['token']));
            $req = $mock->getLastRequest();
            if (! isset($row['request'])) {
                self::assertNull($req);

                continue;
            }
            self::assertNotNull($req);
            self::assertSame($row['request'], ['url' => (string) $req->getUri(), 'method' => $req->getMethod(), 'key' => $req->getHeaderLine('apikey'), 'authorization' => $req->getHeaderLine('authorization')]);
            self::assertFalse($mock->getLastOptions()['allow_redirects']);
        }
        $p->resetSupabase();
        $roles[] = $p->hasServiceRole();
        self::assertSame($data['roles'], $roles);
    }
}
