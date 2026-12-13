<?php

declare(strict_types=1);

namespace Molecule\Tests;

use InvalidArgumentException;
use LogicException;
use Molecule\Bonds;
use Molecule\Catalogs\EmailTemplates;
use Molecule\Contracts\EmailTransport;
use Molecule\Emails;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class EmailContractTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        static $reference;

        return $reference ??= json_decode((new Process(['node', __DIR__.'/published/email-templates.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_published_template_registry_and_rendering(): void
    {
        $templates = new EmailTemplates(new Bonds);
        $reference = self::reference();
        self::assertSame($reference['keys'], $templates->keys);
        self::assertSame($reference['defaults'], $templates->listTemplates());
        self::assertNull($templates->getTemplate('missing'));
        $templates->registerTemplates([$reference['custom'], $reference['override']]);
        self::assertSame($reference['registered'], $templates->listTemplates());
        foreach ($reference['rendering'] as $case) {
            self::assertSame($case['expected'], $templates->renderTemplate($case['template'], $case['values']));
        }
        $templates->clearRegistry();
        self::assertSame($reference['cleared'], $templates->listTemplates());
    }

    public function test_published_localized_template(): void
    {
        $reference = self::reference();
        $bonds = new Bonds;
        $bonds->bond('i18n', new class($reference['translations'])
        {
            /** @param array<string,string> $translations */
            public function __construct(private array $translations) {}

            /**
             * @param  array<string,string>  $values
             * @param  array{locale:string,defaultValue:string}  $options
             */
            public function t(string $key, array $values, array $options): string
            {
                $text = $options['locale'] === 'fr' ? ($this->translations[$key] ?? $options['defaultValue']) : $options['defaultValue'];

                return preg_replace_callback('/\{\{\s*(\w+)\s*\}\}/', static fn (array $m): string => $values[$m[1]] ?? '', $text) ?? '';
            }
        });
        $templates = new EmailTemplates($bonds);
        self::assertSame($reference['localized'], $templates->renderTemplate($reference['custom'], $reference['options']['variables'], 'fr'));
    }

    public function test_published_transport_and_template_delivery(): void
    {
        $bonds = new Bonds;
        $emails = new Emails($bonds);
        $reference = self::reference();
        self::assertSame($reference['transport']['before'], $emails->hasTransport());
        try {
            $emails->getTransport();
            self::fail('Expected missing transport error');
        } catch (LogicException $exception) {
            self::assertSame($reference['transport']['error'], $exception->getMessage());
        }

        $transport = new class implements EmailTransport
        {
            /** @var list<array<string,mixed>> */
            public array $sent = [];

            public function sendMail(array $message): array
            {
                $this->sent[] = $message;

                return ['accepted' => [$message['to']], 'rejected' => [], 'messageId' => (string) count($this->sent)];
            }
        };
        $emails->setTransport($transport);
        self::assertSame($reference['transport']['after'], $emails->hasTransport());
        self::assertSame($transport, $emails->getTransport());
        self::assertSame($reference['transport']['receipt'], $emails->sendMail(['to' => 'recipient@example.test', 'subject' => 'notice']));
        $templates = new EmailTemplates($bonds);
        $templates->registerTemplates([$reference['custom'], $reference['override']]);
        foreach ($reference['receipts'] as $receipt) {
            self::assertSame($receipt['result'], $templates->sendTemplate($receipt['key'], $reference['options']));
        }
        self::assertSame($reference['sent'], $transport->sent);
        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage($reference['missing']);
        $templates->sendTemplate('missing', $reference['options']);
    }
}
