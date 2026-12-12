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
