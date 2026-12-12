<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\Content;
use Molecule\Core\ContentModeration;
use Molecule\Core\DeployRollout;
use Molecule\Core\EmailsInbound;
use Molecule\Core\ExternalAuth;
use Molecule\Core\InstanceLeadership;
use Molecule\Core\NotificationCenter;
use Molecule\Core\Paracrine;
use Molecule\Core\Payments;
use Molecule\Core\Pdf;
use Molecule\Core\ProjectArchive;
use Molecule\Core\Service;
use Molecule\Core\UpstreamBalancer;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ServiceAdaptersTest extends TestCase
{
    /** @var array<string,mixed>|null */
    private static ?array $reference = null;

    private function compare(string $slug, Service|Paracrine|ProjectArchive|ContentModeration $service): void
    {
        self::$reference ??= json_decode((new Process(['node', __DIR__.'/published/services.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $ref = self::$reference[$slug] ?? throw new \LogicException('Missing reference');
        foreach ($ref['cases'] as $case) {
            if (in_array($case['method'], ['getMetadata', 'toImages', 'replyTo', 'supportsReply'], true)) {
                $service->setProvider(new \stdClass);
            }
            try {
                $value = $service->{$case['method']}(...$case['args']);
                self::assertArrayHasKey('value', $case);
                self::assertSame($case['value'], $value);
            } catch (\LogicException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
        }
        $provider = new class
        {
            /** @var list<array<mixed>> */
            public array $calls = [];

            /** @param array<mixed> $args */
            public function __call(string $name, array $args): mixed
            {
                $this->calls[] = [$name, $args];

                return $name === 'supportsReply' ? true : 'called-'.$name;
            }
        };
        $service->setProvider($provider);
        $after = [$service->hasProvider(), $service->getProvider() === $provider];
        if (method_exists($service, 'requireProvider')) {
            $after[] = $service->requireProvider() === $provider;
        }
        if ($service instanceof Paracrine) {
            array_push($after, $service::PARACRINE_BOND_TYPE, $service::PARACRINE_BROADCAST);
        }
        if ($service instanceof ProjectArchive) {
            $state = (object) ['kind' => 'sqlite'];
            $service->setExternalStateProvider($state);
            array_push($after, $service::ARCHIVE_FORMAT_VERSION, $service->hasExternalStateProviders(), $service->getExternalStateProvider('sqlite') === $state, array_keys($service->getExternalStateProviders()));
        }
        if ($service instanceof ContentModeration) {
            $service->setClassifier($provider);
            array_push($after, $service->hasClassifier(), $service->getClassifier() === $provider, $service->requireClassifier() === $provider);
        }
        self::assertSame($ref['after'], $after);
        $returns = [];
        foreach ($ref['operations'] as $operation) {
            $method = array_shift($operation);
            $returns[] = $service->$method(...$operation);
        }
        self::assertSame($ref['calls'], $provider->calls);
        self::assertSame($ref['returns'], $returns);
    }

    public function test_external_auth(): void
    {
        $this->compare('external-auth', new ExternalAuth(new Bonds));
    }

    public function test_instance_leadership(): void
    {
        $this->compare('instance-leadership', new InstanceLeadership(new Bonds));
    }

    public function test_deploy_rollout(): void
    {
        $this->compare('deploy-rollout', new DeployRollout(new Bonds));
    }

    public function test_content(): void
    {
        $this->compare('content', new Content(new Bonds));
    }

    public function test_upstream_balancer(): void
    {
        $this->compare('upstream-balancer', new UpstreamBalancer(new Bonds));
    }

    public function test_emails_inbound(): void
    {
        $this->compare('emails-inbound', new EmailsInbound(new Bonds));
    }

    public function test_notification_center(): void
    {
        $this->compare('notification-center', new NotificationCenter(new Bonds));
    }

    public function test_pdf(): void
    {
        $this->compare('pdf', new Pdf(new Bonds));
    }

    public function test_paracrine(): void
    {
        $this->compare('paracrine', new Paracrine(new Bonds));
    }

    public function test_project_archive(): void
    {
        $this->compare('project-archive', new ProjectArchive(new Bonds));
    }

    public function test_content_moderation(): void
    {
        $this->compare('content-moderation', new ContentModeration(new Bonds));
    }

    public function test_payments(): void
    {
        $ref = json_decode((new Process(['node', __DIR__.'/published/payments.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        foreach ($ref['environments'] as $case) {
            $payments = new Payments($case['env']);
            self::assertSame($case['origin'], $payments->resolveAppOrigin());
            self::assertSame($case['checkout'], $payments->resolveCheckoutRedirectUrls($case['options']));
            foreach ($case['paths'] as [$path,$expected]) {
                self::assertSame($expected, $payments->resolveBillingPortalReturnUrl($path));
            }
        }
        foreach ($ref['statuses'] as [$status,$expected]) {
            self::assertSame($expected, Payments::isActiveStatus($status));
        }
        foreach ($ref['errors'] as [$error,$expected]) {
            self::assertSame($expected, Payments::isConfigNotConfiguredError($error));
        }
    }
}
