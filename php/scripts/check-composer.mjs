import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = mkdtempSync(join(tmpdir(), 'php-consumer-'))
try {
  const url = fileURLToPath(new URL('../packages/', import.meta.url)) + '*'
  writeFileSync(
    join(cwd, 'composer.json'),
    JSON.stringify({
      repositories: [{ type: 'path', url, options: { symlink: false } }],
      require: {
        'molecule/api-breach-check': '^0.1',
        'molecule/api-email-templates': '^0.1',
        'molecule/api-payroll-tax-us': '^0.1',
        'molecule/api-rank-score': '^0.1',
        'molecule/api-resource-ai-models': '^0.1',
        'molecule/api-slug': '^0.1',
        'molecule/api-spaced-repetition': '^0.1',
        'molecule/api-utilities-validation': '^0.1',
        'molecule/api-cache-memory': '^0.1',
        'molecule/api-agent-transcript-autodetect': '^0.1',
      },
    }),
  )
  execFileSync(
    'composer',
    ['install', '--no-interaction', '--no-plugins', '--no-scripts', '--quiet'],
    { cwd, stdio: 'inherit' },
  )
  execFileSync(
    'php',
    [
      '-r',
      String.raw`
    require 'vendor/autoload.php';
    $templates = new Molecule\Catalogs\EmailTemplates(new Molecule\Bonds());
    $models = new Molecule\Catalogs\Models();
    $tax = new Molecule\Utilities\PayrollTaxUs();
    if (!$models->getModel('gpt-6.3-astra') || !$templates->listTemplates()
        || !$tax->isSupportedTaxYear(2025)
        || Molecule\Utilities\Slug::slugify('Café au lait') !== 'cafe-au-lait'
        || !Molecule\Utilities\Validation::isEmail('name@example.com')
        || Molecule\Utilities\RankScore::hoursBetween(0, 3600000) != 1
        || !Molecule\Utilities\SpacedRepetition::initialSm2State()
        || Molecule\Utilities\BreachCheck::sha1Split('abc')['prefix'] !== 'A9993') {
        throw new RuntimeException('Standalone package data or autoloading failed.');
    }
    $reader = new Molecule\Providers\AutoTranscript();
    $session = $reader->read(['text' => "User: hello\nAssistant: hi"]);
    if ($session['format'] !== 'markdown-chat' || $session['turns'][1]['text'] !== 'hi') {
        throw new RuntimeException('Automatic transcript detection failed in a standalone consumer.');
    }
    $cache = new Molecule\Core\Cache(new Molecule\Bonds());
    $cache->setProvider(new Molecule\Providers\MemoryCache());
    $cache->set('key', 42);
    if ($cache->getOrSet('key', fn () => 0) !== 42 || !$cache->del('key') || $cache->has('key')) {
        throw new RuntimeException('Cache provider failed in a standalone consumer.');
    }
  `,
    ],
    { cwd, stdio: 'inherit' },
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
