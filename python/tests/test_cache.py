"""Shared cache expectations for memory, live Redis and live Memcached."""

import asyncio
import json
import os
import subprocess
from pathlib import Path
from shutil import which
from urllib.parse import unquote, urlsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.cache import Cache, CacheOptions


@pytest.fixture(params=["memory", "redis", "memcached"])
async def cache(request):
    if request.param == "memory":
        provider = MemoryCache()
    elif request.param == "redis":
        url = os.getenv("MOLECULE_TEST_REDIS_URL")
        if not url:
            pytest.skip("MOLECULE_TEST_REDIS_URL is required for the Redis cache bond")
        from molecule_api.bonds.redis_cache import RedisCache

        provider = RedisCache.from_url(url, prefix=f"parity:{uuid4().hex}:")
        await provider.ping()
    else:
        servers = os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")
        if not servers:
            pytest.skip(
                "MOLECULE_TEST_MEMCACHED_SERVERS is required for the Memcached bond"
            )
        from molecule_api.bonds.memcached_cache import MemcachedCache

        provider = MemcachedCache(servers, prefix=f"parity:{uuid4().hex}:")
        await provider.ping()
    try:
        yield provider
    finally:
        await provider.clear()
        await provider.close()


async def test_cache_wire_operations_and_cache_aside(cache):
    api = Cache(BondRegistry())
    assert not api.has_provider()
    with pytest.raises(LookupError):
        api.get_provider()
    api.set_provider(cache)
    await cache.set_many([("ready", {"bool": False}), ("none", None)])
    assert await cache.get_many(["ready", "missing", "none"]) == {
        "ready": {"bool": False},
        "none": None,
    }
    assert await api.has("none")
    calls = 0

    async def factory():
        nonlocal calls
        calls += 1
        return "computed"

    assert await api.get_or_set("computed", factory) == "computed"
    assert await api.get_or_set("computed", factory) == "computed"
    assert await api.get_or_set("none", factory) is None
    assert calls == 1
    assert await cache.delete_many(["ready", "ready", "missing", "computed"]) == 2
    assert await api.get("computed") is None


async def test_replacing_entry_removes_old_tags_and_optimistic_indexes(cache):
    await cache.set_many([("one", 1), ("two", 2)], CacheOptions(tags=("red", "blue")))
    await cache.set("one", 10, CacheOptions(tags=("green",)))
    await cache.invalidate_tag("red")
    await cache.set("two", 20)
    await cache.invalidate_tag("blue")
    assert await cache.get_many(["one", "two"]) == {"one": 10, "two": 20}
    await cache.invalidate_tag("green")
    assert await cache.get_many(["one", "two"]) == {"two": 20}


async def test_expired_tag_does_not_invalidate_reassigned_value(cache):
    await cache.set("expires", "old", CacheOptions(ttl=0.01, tags=("old",)))
    await asyncio.sleep(0.06)
    assert not await cache.has("expires")
    await cache.set("expires", "new", CacheOptions(tags=("new",)))
    await cache.invalidate_tag("old")
    assert await cache.get("expires") == "new"


async def test_memory_lru_reassignment_keeps_other_entries():
    cache = MemoryCache(max_size=2)
    await cache.set_many([("one", 1), ("two", 2)])
    await cache.set("one", 10)
    assert await cache.has("two")
    await cache.set("three", 3)
    assert await cache.get_many(["one", "two", "three"]) == {"one": 10, "three": 3}


@pytest.mark.parametrize("cleanup_interval_ms", [0, 5])
async def test_memory_cleanup_prunes_expired_entries_before_eviction(
    cleanup_interval_ms,
):
    now = [10.0]
    cache = MemoryCache(
        max_size=2,
        default_ttl=0.02,
        cleanup_interval_ms=cleanup_interval_ms,
        clock=lambda: now[0],
    )
    try:
        await cache.set("durable", "keep", CacheOptions(ttl=0))
        await cache.set("expires", "old", CacheOptions(tags=("old",)))
        now[0] += 0.1
        await asyncio.sleep(0.02)
        await cache.set("new", "replacement", CacheOptions(ttl=0))
        assert await cache.has("durable") == (cleanup_interval_ms > 0)
        assert not await cache.has("expires")
        await cache.set("expires", "new")
        await cache.invalidate_tag("old")
        assert await cache.get("expires") == "new"
    finally:
        await cache.close()


async def test_memory_cache_matches_pinned_node_lru_and_tags():
    root = os.environ.get("MOLECULE_TEST_MEMORY_CACHE_JS_DIR")
    if root is None:
        pytest.skip("The pinned Node memory cache oracle is unavailable")
    package = Path(root) / "node_modules/@molecule/api-cache-memory"
    assert json.loads((package / "package.json").read_text())["version"] == "1.0.5"
    script = """
const {createProvider} = await import(process.argv[1]);
const provider = createProvider({maxSize: 3, defaultTtl: 10, cleanupInterval: 0});
const result = [];
await provider.setMany([['a', 1], ['b', null], ['c', 3]], {tags: ['old']});
await provider.set('a', 10, {tags: ['new'], ttl: 0});
result.push(await provider.has('b'));
await provider.set('d', 4);
result.push([...await provider.getMany(['b', 'a', 'c', 'd'])]);
await provider.invalidateTag('old');
result.push([...await provider.getMany(['a', 'c', 'd'])]);
result.push(await provider.deleteMany(['a', 'a', 'missing']));
await provider.clear();
result.push(await provider.has('d'));
await provider.close();
process.stdout.write(JSON.stringify(result));
"""
    node = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--input-type=module",
            "-e",
            script,
            (package / "dist/index.js").as_uri(),
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    cache = MemoryCache(max_size=3, default_ttl=10, cleanup_interval_ms=0)
    try:
        await cache.set_many(
            [("a", 1), ("b", None), ("c", 3)], CacheOptions(tags=("old",))
        )
        await cache.set("a", 10, CacheOptions(ttl=0, tags=("new",)))
        before = await cache.has("b")
        await cache.set("d", 4)
        after = await cache.get_many(["b", "a", "c", "d"])
        await cache.invalidate_tag("old")
        tagged = await cache.get_many(["a", "c", "d"])
        deleted = await cache.delete_many(["a", "a", "missing"])
        await cache.clear()
        result = [
            before,
            list(after.items()),
            list(tagged.items()),
            deleted,
            await cache.has("d"),
        ]
        assert json.loads(json.dumps(result)) == json.loads(node.stdout)
    finally:
        await cache.close()


async def test_memcached_shared_namespace_and_tag_invalidation():
    servers = os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")
    if not servers:
        pytest.skip("MOLECULE_TEST_MEMCACHED_SERVERS is required for namespace checks")
    from molecule_api.bonds.memcached_cache import MemcachedCache

    prefix = f"parity:{uuid4().hex}:"
    first = MemcachedCache(servers, prefix=prefix)
    second = MemcachedCache(servers, prefix=prefix)
    third = MemcachedCache(servers, prefix=prefix + "other")
    try:
        await first.set("tagged", "first", CacheOptions(ttl=3_000_000, tags=("group",)))
        await third.set("tagged", "isolated", CacheOptions(tags=("group",)))
        assert await second.get("tagged") == "first"
        await second.invalidate_tag("group")
        assert await first.get("tagged") is None
        assert await third.get("tagged") == "isolated"
        await first.set("next", 2)
        assert await second.get("next") == 2
        await second.clear()
        assert not await first.has("next")
        assert await third.get("tagged") == "isolated"
    finally:
        for provider in (first, second, third):
            await provider.close()

    unavailable = MemcachedCache("127.0.0.1:1", timeout=0.1)
    try:
        assert await unavailable.get("absent") is None
        assert not await unavailable.delete("absent")
        with pytest.raises(OSError):
            await unavailable.ping()
    finally:
        await unavailable.close()


async def test_memcached_explicit_connection_takes_precedence_and_registers_default(
    monkeypatch,
):
    servers = os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")
    if not servers:
        pytest.skip(
            "MOLECULE_TEST_MEMCACHED_SERVERS is required for Memcached option checks"
        )
    from molecule_api.bonds.memcached_cache import MemcachedCache
    from molecule_api.bonds.sqlite import SQLitePool
    from molecule_api.project import from_environment
    from molecule_api.secrets import Secrets

    configured = urlsplit(f"//{servers.split(',')[0]}")
    monkeypatch.setenv("MEMCACHED_SERVERS", "127.0.0.1:1")
    monkeypatch.setenv("MEMCACHED_HOST", configured.hostname or "127.0.0.1")
    requested = MemcachedCache(port=configured.port)
    explicit = MemcachedCache(servers.split(","), host="127.0.0.1", port=1)
    with pytest.raises(ValueError, match="Memcached servers must be"):
        MemcachedCache([])
    try:
        await requested.ping()
        await explicit.ping()
        monkeypatch.delenv("MEMCACHED_SERVERS")
        app = from_environment(
            SQLitePool(":memory:"), [], providers={"cache": explicit}
        )
        report = await Secrets(app.state.bonds).build_config_report(
            ["MEMCACHED_SERVERS"]
        )
        assert report.ok
        assert [
            (entry.key, entry.status, entry.required) for entry in report.entries
        ] == [
            ("MEMCACHED_SERVERS", "default", False),
        ]
    finally:
        await requested.close()
        await explicit.close()


async def test_memcached_interoperates_with_the_node_provider_on_two_servers():
    primary = os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")
    secondary = os.getenv("MOLECULE_TEST_MEMCACHED_SECONDARY")
    oracle = os.getenv("MOLECULE_TEST_MEMCACHED_JS_DIR")
    if not primary or not secondary or not oracle:
        pytest.skip(
            "Two Memcached servers and the pinned Node cache oracle are required"
        )
    from aiomcache import Client
    from molecule_api.bonds.memcached_cache import MemcachedCache

    package = Path(oracle) / "node_modules/@molecule/api-cache-memcached"
    assert json.loads((package / "package.json").read_text())["version"] == "1.1.3"
    node_path = which("node")
    assert node_path is not None
    servers = [primary, secondary]
    prefix = f"shared:{uuid4().hex}:"
    cache = MemcachedCache(servers, prefix=prefix)
    keys = [f"python:{index}" for index in range(24)]
    values = {
        key: {"integer": index, "unicode": "雪"} for index, key in enumerate(keys)
    }
    script = """
const {createProvider} = await import(process.argv[1]);
const servers = JSON.parse(process.argv[2]);
const provider = createProvider({
  servers,
  keyPrefix: process.argv[3],
  options: {timeout: 1000, retries: 0}
});
try {
  if (process.argv[4] === 'clear') {
    await provider.clear();
  } else {
    const keys = JSON.parse(process.argv[4]);
    const values = await provider.getMany(keys);
    await provider.invalidateTag('python-group');
    await provider.setMany([['node', {source: 'node'}], ['none', null]],
                           {tags: ['node-group'], ttl: 3_000_000});
    process.stdout.write(JSON.stringify(Object.fromEntries(values)));
  }
} finally {
  await provider.close();
}
"""

    async def run_oracle(action: str) -> str:
        result = await asyncio.to_thread(
            subprocess.run,
            [
                node_path,
                "--input-type=module",
                "-e",
                script,
                (package / "dist/provider.js").as_uri(),
                json.dumps(servers),
                prefix,
                action,
            ],
            env={},
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert result.returncode == 0
        return result.stdout

    try:
        await asyncio.gather(
            *(
                cache.set(key, value, CacheOptions(tags=("python-group",)))
                for key, value in values.items()
            )
        )
        physical = [f"{prefix}v1:{key}".encode() for key in keys]
        counts = []
        for server in servers:
            address = urlsplit(f"//{server}")
            direct = Client(address.hostname, address.port or 11211)
            try:
                counts.append(
                    sum(
                        value is not None for value in await direct.multi_get(*physical)
                    )
                )
            finally:
                await direct.close()
        assert all(counts) and sum(counts) == len(keys)
        assert json.loads(await run_oracle(json.dumps(keys))) == values
        assert await cache.get_many(keys) == {}
        assert await cache.get_many(["node", "none"]) == {
            "node": {"source": "node"},
            "none": None,
        }
        await cache.invalidate_tag("node-group")
        assert await cache.get_many(["node", "none"]) == {}
        await cache.set("before-clear", True)
        await run_oracle("clear")
        assert not await cache.has("before-clear")
    finally:
        await cache.clear()
        await cache.close()


async def test_memcached_reads_and_retires_entries_from_old_python_namespaces():
    server = os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")
    if not server:
        pytest.skip("MOLECULE_TEST_MEMCACHED_SERVERS is required for old namespaces")
    from hashlib import sha256

    from aiomcache import Client
    from molecule_api.bonds.memcached_cache import MemcachedCache

    prefix = f"legacy:{uuid4().hex}:"
    root = sha256(prefix.encode()).hexdigest().encode()
    generation = b"original-generation"
    digest = sha256(b"legacy").hexdigest().encode()
    legacy = b":".join((root, generation, b"value", digest))
    address = urlsplit(f"//{server}")
    wire = Client(address.hostname, address.port or 11211)
    cache = MemcachedCache(server, prefix=prefix)
    try:
        await wire.set(root, generation)
        await wire.set(legacy, b'["old",null,{}]')
        assert await cache.get("legacy") == "old"
        await cache.set("legacy", "new")
        assert await wire.get(legacy) is None
        assert await cache.get("legacy") == "new"
        assert await cache.delete("legacy")
        assert not await cache.has("legacy")
    finally:
        await cache.clear()
        await cache.close()
        await wire.close()


async def test_redis_clear_is_prefix_scoped_and_ping_is_strict():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for prefix isolation")
    from molecule_api.bonds.redis_cache import RedisCache
    from redis.exceptions import RedisError

    prefix = f"scope:{uuid4().hex}"
    first = RedisCache.from_url(url, prefix=f"{prefix}[one]:")
    other = RedisCache.from_url(url, prefix=f"{prefix}-other:")
    try:
        await first.set("key", 1, CacheOptions(tags=("tag",)))
        await other.set("key", 2)
        await first.clear()
        assert not await first.has("key")
        assert await other.get("key") == 2
    finally:
        for provider in (first, other):
            await provider.clear()
            await provider.close()
    unavailable = RedisCache.from_url("redis://127.0.0.1:1", timeout=0.1)
    try:
        assert await unavailable.get("missing") is None
        assert not await unavailable.has("missing")
        with pytest.raises(RedisError):
            await unavailable.ping()
    finally:
        await unavailable.close()


async def test_redis_reads_legacy_tags_and_preserves_prefix_like_user_keys():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for tag compatibility")
    from molecule_api.bonds.redis_cache import RedisCache
    from redis.asyncio import Redis

    prefix = f"parity:{uuid4().hex}:"
    redis = Redis.from_url(url)
    cache = RedisCache(redis, prefix=prefix)
    try:
        await redis.set(prefix + "legacy", '"old"')
        await redis.set(prefix + "_tags:legacy", '["team"]')
        await redis.sadd(prefix + "_tag:team", prefix + "legacy")
        await cache.set(
            prefix + "legacy", "prefix-like key", CacheOptions(tags=("team",))
        )
        await cache.set("legacy", "updated")
        await cache.set("other", "new membership", CacheOptions(tags=("team",)))
        assert await redis.smembers(prefix + "_tag:team") == {
            (prefix + "legacy").encode(),
            b"other",
        }
        await cache.invalidate_tag("team")
        assert await cache.get_many(["legacy", prefix + "legacy", "other"]) == {
            "legacy": "updated"
        }
        await redis.set(prefix + "plain", b"obsolete\xff")
        await redis.set(prefix + "not-json", "NaN")
        assert await cache.get("plain") == "obsolete\ufffd"
        assert await cache.get("not-json") == "NaN"
        await cache.set("corrupt", "old")
        await redis.set(prefix + "_tags:corrupt", '{"78":null}')
        await cache.set("corrupt", "repaired", CacheOptions(tags=("repair",)))
        await cache.invalidate_tag("repair")
        assert not await cache.has("corrupt")
    finally:
        await cache.clear()
        await cache.close()


async def test_redis_tag_index_interoperates_with_pinned_node_provider():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    root = os.environ.get("MOLECULE_TEST_REDIS_CACHE_JS_DIR")
    if not url or not root:
        pytest.skip("Live Redis and the pinned Node cache oracle are required")
    from molecule_api.bonds.redis_cache import RedisCache

    package = Path(root) / "node_modules/@molecule/api-cache-redis"
    assert json.loads((package / "package.json").read_text())["version"] == "1.1.3"
    prefix = f"interop:{uuid4().hex}:"
    cache = RedisCache.from_url(url, prefix=prefix)
    script = """
const {createProvider} = await import(process.argv[1]);
const provider = createProvider({
  url: process.env.MOLECULE_TEST_REDIS_URL,
  keyPrefix: process.argv[2],
  maxRetriesPerRequest: 0,
  commandTimeout: 2000
});
try {
  const value = await provider.get('python');
  await provider.invalidateTag('python-group');
  await provider.set('node', {source: 'node'}, {tags: ['node-group']});
  process.stdout.write(JSON.stringify(value));
} finally {
  await provider.close();
}
"""
    try:
        await cache.set(
            "python", {"source": "python"}, CacheOptions(tags=("python-group",))
        )
        node = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                script,
                (package / "dist/provider.js").as_uri(),
                prefix,
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        assert json.loads(node.stdout) == {"source": "python"}
        assert not await cache.has("python")
        assert await cache.get("node") == {"source": "node"}
        await cache.invalidate_tag("node-group")
        assert not await cache.has("node")
    finally:
        await cache.clear()
        await cache.close()


async def test_redis_cache_prefers_explicit_target_and_exposes_unprefixed_client(
    monkeypatch,
):
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for connection options")
    from molecule_api.bonds.redis_cache import RedisCache, create_client

    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:1/0")
    target = urlsplit(url)
    prefix = f"explicit:{uuid4().hex}:"
    provider = RedisCache.from_environment(
        host=target.hostname,
        port=target.port,
        password=unquote(target.password) if target.password else None,
        db=int(target.path.lstrip("/") or 0),
        prefix=prefix,
        enable_offline_queue=False,
        command_timeout_ms=1000,
    )
    raw = create_client(url, host="127.0.0.1", port=1, max_retries_per_request=0)
    key = uuid4().hex
    try:
        await provider.ping()
        await provider.set(key, "fixture")
        assert await raw.get(prefix + key) == b'"fixture"'
        assert not await raw.exists(key)
    finally:
        await provider.clear()
        await provider.close()
        await raw.aclose()


async def test_redis_default_is_lazy_and_closes_in_the_asgi_lifecycle(monkeypatch):
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for cache lifecycle")
    from molecule_api.bonds.asgi_lifecycle import ASGILifecycle
    from molecule_api.bonds.redis_cache import RedisCache
    from molecule_api.bonds.redis_queue import RedisQueues
    from molecule_api.bonds.sqlite import SQLitePool
    from molecule_api.process_lifecycle import ProcessLifecycle, ShutdownHook
    from molecule_api.project import from_environment
    from molecule_api.secrets import Secrets

    class TrackedRedis(RedisCache):
        async def close(self):
            phases.append("cache")
            await super().close()

    phases = []
    # The default provider resolves its environment at first use.
    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:1")
    provider = TrackedRedis.from_environment(prefix=f"lifecycle:{uuid4().hex}:")
    database = SQLitePool(":memory:")
    app = from_environment(
        database,
        (),
        providers={"cache": provider, "process-lifecycle": ASGILifecycle()},
    )
    lifecycle = ProcessLifecycle(app.state.bonds)
    lifecycle.register_shutdown_hook(
        ShutdownHook("consumer", lambda: phases.append("consumer"), order=10)
    )

    async def check_stopped_cache():
        assert not provider.default_provider_created()
        await database.query("SELECT 1")
        phases.append("database-alive")

    lifecycle.register_shutdown_hook(
        ShutdownHook("verify-cache-closed", check_stopped_cache, order=30)
    )
    assert not provider.default_provider_created()
    monkeypatch.setenv("REDIS_URL", url)
    secret = Secrets(app.state.bonds).get_secret_definition("REDIS_URL")
    assert secret == RedisQueues.secret_definitions[0]
    assert secret is not None and not secret.required
    async with app.router.lifespan_context(app):
        assert not provider.default_provider_created()
        ready = await lifecycle.is_ready()
        assert [
            (check["name"], check["ok"], check["critical"]) for check in ready["checks"]
        ] == [
            ("database", True, True),
            ("cache", True, False),
        ]
        assert provider.default_provider_created()
    assert phases == ["consumer", "cache", "database-alive"]
    assert not provider.default_provider_created()
    await provider.ping()
    assert provider.default_provider_created()
    await provider.close()


async def test_memcached_unavailability_keeps_read_and_tag_paths_fail_open(monkeypatch, caplog):
    pytest.importorskip("aiomcache")
    from molecule_api.bonds.memcached_cache import MemcachedCache

    provider = MemcachedCache(servers="127.0.0.1:11211")
    attempted = []

    async def failed(self, key):
        attempted.append(key)
        raise OSError("private memcached diagnostic")

    client = provider._clients[0]
    monkeypatch.setattr(type(client), "get", failed)
    try:
        assert await provider.get("key") is None
        assert await provider.has("key") is False
        assert await provider.get_many(["key"]) == {}
        assert await provider.delete("key") is False
        assert await provider.invalidate_tag("tag") is None
        with pytest.raises(OSError):
            await provider.ping()
        assert attempted[-1] == b"__molecule_readiness_probe__"
        assert "private memcached diagnostic" not in caplog.text
        assert "Memcached tag invalidation failed (OSError)" in caplog.text
    finally:
        await provider.close()
