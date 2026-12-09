"""Check rotated fields and streamed archives against the Molecule TypeScript bond."""

import asyncio
import json
import shutil
import subprocess
from base64 import b64decode, b64encode
from pathlib import Path
from secrets import token_hex

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.encryption import (
    ENCRYPTED_STREAM_FORMAT,
    Encryption,
    EncryptionStreamError,
    has_stream_encryption,
    is_encryption_stream_error,
)


async def chunks(data, size=513):
    yield b""
    for offset in range(0, len(data), size):
        yield data[offset : offset + size]


async def collect(stream):
    return b"".join([part async for part in stream])


async def test_encryption_core_key_rotation_and_restart(monkeypatch):
    old, active, replacement = (token_hex(32) for _ in range(3))
    bonds = BondRegistry()
    encryption = Encryption(bonds)
    assert not encryption.has_provider()
    with pytest.raises(LookupError, match="encryption"):
        await encryption.encrypt("unconfigured")
    original = AesEncryption(old, key_version=3)
    encrypted_old = await original.encrypt("data – old", "record-1")
    provider = AesEncryption(active, key_version=2, prior_keys={3: old})
    encryption.set_provider(provider)
    assert encryption.get_provider() is provider and has_stream_encryption(provider)
    encrypted_active = await encryption.encrypt("data – active", "record-2")
    assert await encryption.decrypt(encrypted_old, "record-1") == "data – old"
    assert encrypted_active.startswith("v2:")
    assert await encryption.encrypt("data – active", "record-2") != encrypted_active
    with pytest.raises(ValueError, match="authentication"):
        await encryption.decrypt(encrypted_active, "record-other")
    with pytest.raises(ValueError, match="format"):
        await encryption.decrypt(encrypted_active + "a", "record-2")
    with pytest.raises(ValueError, match="exactly 64"):
        await encryption.rotate_key(active, "not-a-hex-key")
    with pytest.raises(ValueError, match="Old key"):
        await encryption.rotate_key(old, replacement)
    digest = await encryption.hash("molecule")
    assert await encryption.verify("molecule", digest)
    assert not await encryption.verify("molecule", "é" * len(digest))
    assert not await encryption.verify("other", digest)
    await encryption.rotate_key(active, replacement)
    encrypted_new = await encryption.encrypt("data – new")
    assert encrypted_new.startswith("v4:")
    assert await encryption.decrypt(encrypted_active, "record-2") == "data – active"
    assert provider.prune_key_versions([2]) == [3]
    with pytest.raises(ValueError, match="key version 3"):
        await encryption.decrypt(encrypted_old, "record-1")
    restarted = AesEncryption(replacement, key_version=4, prior_keys={2: active})
    assert await restarted.decrypt(encrypted_active, "record-2") == "data – active"
    assert await restarted.decrypt(encrypted_new) == "data – new"
    with pytest.raises(ValueError, match="65535"):
        AesEncryption(old, key_version=65_536)
    with pytest.raises(ValueError, match="Prior key versions"):
        AesEncryption(old, key_version=3, prior_keys={3: active})
    monkeypatch.delenv("ENCRYPTION_KEY", raising=False)
    default_provider = AesEncryption()
    with pytest.raises(RuntimeError, match="ENCRYPTION_KEY"):
        await default_provider.encrypt("deferred")
    monkeypatch.setenv("ENCRYPTION_KEY", active)
    token = await default_provider.encrypt("deferred")
    assert await default_provider.decrypt(token) == "deferred"


@pytest.mark.parametrize("size", [0, 1, 4096, 8195])
async def test_stream_pipeline_and_framing(size):
    data = b"m" * size
    provider = AesEncryption(token_hex(32), key_version=17, stream_chunk_bytes=4096)
    ciphertext = await collect(provider.encrypt_stream(chunks(data), context="blob"))
    assert ENCRYPTED_STREAM_FORMAT == "mol-aead-chunked-v2"
    assert ciphertext[:8] == b"MOLAEAD2"
    assert int.from_bytes(ciphertext[8:10], "big") == 17
    assert len(ciphertext) == 54 + size + 16 * (size // 4096 + 1)
    assert (
        await collect(provider.decrypt_stream(chunks(ciphertext, 127), context="blob"))
        == data
    )


async def test_stream_error_classes_and_snapshot_after_rotation(monkeypatch):
    old, active = token_hex(32), token_hex(32)
    provider = AesEncryption(old, stream_chunk_bytes=4096)
    before_rotate = provider.encrypt_stream(
        chunks(b"a" * 4096 + b"b" * 4096), context="archive"
    )
    await provider.rotate_key(old, active)
    stream = await collect(before_rotate)
    assert int.from_bytes(stream[8:10], "big") == 1
    first_end = 54 + 4096 + 16
    second_end = first_end + 4096 + 16
    cases = [
        (stream[:53], "archive", provider, "bad-header"),
        (b"!" + stream[1:], "archive", provider, "bad-header"),
        (stream, "wrong-context", provider, "auth"),
        (
            stream[:54]
            + stream[first_end:second_end]
            + stream[54:first_end]
            + stream[second_end:],
            "archive",
            provider,
            "auth",
        ),
        (
            stream[:54] + bytes([stream[54] ^ 1]) + stream[55:],
            "archive",
            provider,
            "auth",
        ),
        (stream[:-16], "archive", provider, "truncated"),
        (
            stream,
            "archive",
            AesEncryption(active, key_version=2),
            "unknown-key-version",
        ),
        (stream, "archive", AesEncryption(active), "unknown-key"),
    ]
    for payload, context, decoder, code in cases:
        with pytest.raises(EncryptionStreamError) as failed:
            await collect(decoder.decrypt_stream(chunks(payload), context=context))
        assert is_encryption_stream_error(failed.value) and failed.value.code == code
    decipher = provider.decrypt_stream(chunks(stream, 211), context="wrong-context")
    with pytest.raises(EncryptionStreamError, match="failed authentication"):
        await anext(decipher)
    with pytest.raises(EncryptionStreamError) as invalid:
        await collect(provider.encrypt_stream(chunks(b"data"), chunk_bytes=1024))
    assert invalid.value.code == "internal"
    monkeypatch.setattr("molecule_api.bonds.aes_stream._MAX_COUNTER", 0)
    with pytest.raises(EncryptionStreamError) as overflow:
        await collect(provider.encrypt_stream(chunks(b"a" * 4096)))
    assert overflow.value.code == "overflow"


_NODE_CHECK = """
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
const moduleUrl = process.argv[1];
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === moduleUrl) {
      if (specifier === './stream.js') {
        return { url: new URL('./stream.ts', moduleUrl).href, shortCircuit: true };
      }
      if (specifier === './secrets.js') {
        return { url: 'data:text/javascript,export%20%7B%7D', shortCircuit: true };
      }
    }
    return next(specifier, context);
  }
});
const options = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(moduleUrl);
const provider = createProvider({ key: options.key, keyVersion: 15 });
const collect = async (data, transform) => {
  const chunks = [];
  for await (const chunk of Readable.from([data]).pipe(transform)) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const decoded = await provider.decrypt(options.field, 'field');
const field = await provider.encrypt(decoded, 'field');
const opened = await collect(Buffer.from(options.stream, 'base64'), provider.decryptStream({ context: 'archive' }));
const sealed = await collect(opened, provider.encryptStream({ context: 'archive', chunkBytes: 4096 }));
process.stdout.write(JSON.stringify({ decoded, field, opened: opened.toString('base64'), sealed: sealed.toString('base64') }));
"""


async def test_bidirectional_typescript_aes_compatibility():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/encryption/aes/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the Molecule TypeScript source are required for cross-language verification"
        )
    key = token_hex(32)
    provider = AesEncryption(key, key_version=15, stream_chunk_bytes=4096)
    binary = bytes(range(256)) * 33
    ciphertext = await collect(
        provider.encrypt_stream(chunks(binary), context="archive")
    )
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            _NODE_CHECK,
            source.as_uri(),
        ],
        input=json.dumps(
            {
                "key": key,
                "field": await provider.encrypt("cross-language ✓", "field"),
                "stream": b64encode(ciphertext).decode("ascii"),
            }
        ),
        text=True,
        capture_output=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == 0, "The TypeScript AES verification subprocess failed."
    decoded = json.loads(result.stdout)
    assert decoded["decoded"] == "cross-language ✓"
    assert await provider.decrypt(decoded["field"], "field") == decoded["decoded"]
    assert b64decode(decoded["opened"]) == binary
    assert (
        await collect(
            provider.decrypt_stream(
                chunks(b64decode(decoded["sealed"])), context="archive"
            )
        )
        == binary
    )
