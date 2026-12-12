# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/deploy/factories'

# Deterministic in-memory S3 mock matching Aws::S3::Client methods used by S3Target.
class FakeS3Client
  ObjectEntry = Struct.new(:key)
  ListPage = Struct.new(:contents, :is_truncated, :next_continuation_token)
  DeleteResult = Struct.new(:errors)
  StatusError = Class.new(StandardError) do
    attr_reader :status

    def initialize(message, status)
      super(message)
      @status = status
    end
  end

  attr_reader :store

  def initialize
    @store = {}
  end

  def head_object(bucket:, key:)
    raise StatusError.new('NotFound', 404) unless @store.key?(key)

    { bucket:, key: }
  end

  def put_object(**opts)
    key = opts.fetch(:key)
    raise StatusError.new('PreconditionFailed', 412) if opts[:if_none_match] == '*' && @store.key?(key)

    @store[key] = { bucket: opts[:bucket], body: opts[:body].dup.force_encoding('UTF-8'),
                    contentType: opts[:content_type], cacheControl: opts[:cache_control] }
  end

  def list_objects_v2(bucket:, prefix:, continuation_token: nil)
    _ = [bucket, continuation_token]
    items = @store.keys.select { |k| k.start_with?(prefix) }.sort.map { |k| ObjectEntry.new(k) }
    ListPage.new(items, false, nil)
  end

  def delete_objects(bucket:, delete:)
    _ = bucket
    delete.fetch(:objects).each { |obj| @store.delete(obj.fetch(:key)) }
    DeleteResult.new([])
  end
end

# Fake grow-then-shrink provider recording events for rollout parity tests.
class FakeGrowProvider
  attr_reader :events

  def initialize(prefix: 'new', fail_ready_id: nil)
    @prefix = prefix
    @fail_ready_id = fail_ready_id
    @events = []
  end

  def create(index)
    inst = { id: "#{@prefix}-#{index}", upstreamUrl: "http://#{@prefix}-#{index}" }
    @events << ['create', inst[:id]]
    inst
  end

  def wait_ready?(inst, _timeout_ms = nil)
    @events << ['waitReady', inst[:id]] if @prefix == 'new'
    inst[:id] != @fail_ready_id
  end
  alias wait_ready wait_ready?

  def serving?(inst)
    @events << ['isServing', inst[:id]]
    true
  end

  def join(inst) = @events << ['join', inst[:id]]
  def leave(inst) = @events << ['leave', inst[:id]]
  def drain(inst, millis) = @events << ['drain', inst[:id], millis]
  def destroy(inst) = @events << ['destroy', inst[:id]]
end

# Default and Fly rollout parity assertions.
module DefaultFlyChecks
  D = Molecule::Providers::Deploy

  def capture
    { ok: yield }
  rescue StandardError => e
    { error: e.message, code: err_attr(e, :code), role: err_attr(e, :role), failed: err_attr(e, :failed),
      rolledBack: err_attr(e, :rolled_back), rollbackFailures: format_failures(e) }
  end

  def err_attr(error, name) = error.respond_to?(name) ? error.public_send(name) : nil

  def format_failures(error)
    return nil unless error.respond_to?(:rollback_failures)

    error.rollback_failures.map { |f| { id: f[:instance][:id], step: f[:step] } }
  end

  def normalize(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def assert_default_policies(expected)
    p1 = D::RolloutPolicy.resolve_rollout_policy(nil, 2)
    p2 = D::RolloutPolicy.resolve_rollout_policy({ maxUnavailable: 1, soakMs: 5000, resume: false }, 3)
    assert_equal expected[:policies], [p1, p2]
    descs = [[[], 1], [[{ id: 'o1' }], 2], [[{ id: 'o1' }, { id: 'o2' }], 3]].map do |retired, replicas|
      D::RolloutPolicy.describe_rollout_result({ retired: }, replicas)
    end
    assert_equal expected[:descriptions], descs
  end

  def assert_default_grow(expected)
    clock = 1000
    log = []
    fake = FakeGrowProvider.new
    res = D::RolloutDefault.new.run(
      provider: fake, current: [{ id: 'old-1' }, { id: 'old-2' }], primaryServing: true,
      policy: { replicas: 3, soakMs: 4000, soakProbeMs: 2000, drainMs: 5000 },
      log: ->(l) { log << l }, now: -> { clock }, sleep: ->(ms) { clock += ms }
    )
    assert_equal [expected[:growOk], expected[:growEvents], expected[:growLog]], [res, fake.events, log]
    assert_default_abort(expected)
  end

  def assert_default_abort(expected)
    fake = FakeGrowProvider.new(prefix: 'b', fail_ready_id: 'b-1')
    abort_res = capture do
      D::RolloutDefault.new.run(provider: fake, current: [{ id: 'old-1' }], policy: { replicas: 3 })
    end
    assert_equal expected[:abortRes], abort_res
    assert_equal expected[:abortEvents], fake.events
  end

  def assert_default_in_place(expected)
    events = []
    clock = 0
    ok = D::RolloutDefault.new.run_in_place(
      machines: [{ id: 'm1' }, { id: 'm2' }], apply: ->(m) { events << ['apply', m[:id]] },
      rollback: ->(m) { events << ['rollback', m[:id]] }, probeServing: ->(_) { true },
      policy: { soakMs: 2000, soakProbeMs: 1000 }, betweenMs: 500, now: -> { clock }, sleep: ->(ms) { clock += ms }
    )
    assert_equal [expected[:inPlaceOk], expected[:inPlaceEvents]], [ok, events]
    assert_in_place_failure(expected)
  end

  def assert_in_place_failure(expected)
    events = []
    apply = lambda do |machine|
      events << ['apply', machine[:id]]
      raise 'boom' if machine[:id] == 'm2'
    end
    opts = { machines: [{ id: 'm1' }, { id: 'm2' }], apply:,
             rollback: ->(m) { events << ['rollback', m[:id]] }, probeServing: ->(_) { true } }
    assert_equal(expected[:inPlaceFail], capture { D::RolloutDefault.new.run_in_place(opts) })
    assert_equal expected[:inPlaceFailEvents], events
  end

  def assert_fly_errors_and_restart(expected, parsed)
    assert_fly_parse_errors(expected, parsed)
    calls, runner = build_fly_runner
    opts = { app: 'demo-api', run: runner, restartBudgetMs: 1000, pollMs: 1 }
    assert_equal expected[:restarted], D::Fly.restart_fly_machine(opts, '0123456789abcd')
    assert_equal expected[:flyCalls], calls
  end

  def assert_fly_parse_errors(expected, parsed)
    mixed = [parsed[0], parsed[1].merge(imageRef: 'registry.fly.io/app:v2')]
    assert_equal(expected[:mixedErr], capture { D::FlyParser.assert_homogeneous_fly_machines(mixed) })
    assert_equal(expected[:badJsonErr], capture { D::FlyParser.parse_fly_machine_list('{bad') })
    assert_equal(expected[:nonArrayErr], capture { D::FlyParser.parse_fly_machine_list('{}') })
  end

  def build_fly_runner
    calls = []
    step = 0
    runner = lambda do |args|
      calls << args
      next { status: 0, stdout: '' } unless args[1] == 'list'

      step += 1
      { status: 0, stdout: fly_list_json(step == 1 ? 'stopped' : 'started') }
    end
    [calls, runner]
  end

  def fly_list_json(state)
    JSON.generate([{ id: '0123456789abcd', state:, instance_id: 'v1', config: { image: 'r/a:1' } }])
  end
end

# Sandbox rollout and S3 static deploy-target parity assertions.
module SandboxS3Checks
  D = Molecule::Providers::Deploy

  def assert_sandbox_probe(expected)
    urls = []
    Molecule::HTTP.client = sandbox_probe_http(urls)
    assert_equal expected[:probeReady], D::Sandbox.probe_sandbox_readiness(id: 'sb1', upstreamUrl: 'http://sb.local/')
    assert_equal expected[:probeUrls], urls
  end

  def sandbox_probe_http(urls)
    http = Object.new
    http.define_singleton_method(:request) do |url, **|
      urls << url
      if url.end_with?('/health/ready')
        raise Molecule::HTTP::Error.new('404', request: {}, response: { status: 404, data: 'missing' })
      end

      { status: 200, data: 'ok' }
    end
    http
  end

  def assert_sandbox_lifecycle(expected)
    execs = []
    destroyed = []
    prov = D::Sandbox.create_sandbox_instance_provider(sandbox_options(execs, destroyed))
    inst = prov.create(0)
    assert_equal [expected[:name], expected[:createdId], expected[:createdUrl]],
                 [prov.name, inst[:id], inst[:upstreamUrl]]
    assert_sandbox_teardown(prov, inst, execs, destroyed, expected)
  end

  def assert_sandbox_teardown(prov, inst, execs, destroyed, expected)
    assert_equal expected[:waited], prov.wait_ready(inst, 50)
    prov.drain(inst, 3500)
    prov.destroy(inst)
    assert_equal [expected[:execs], expected[:destroyed]], [execs, destroyed]
  end

  def sandbox_options(execs, destroyed)
    backing = Struct.new(:name).new('docker')
    backing.define_singleton_method(:destroy) { |id| destroyed << id }
    {
      provider: backing, readinessProbe: ->(_) { true }, readinessPollMs: 1,
      launch: ->(idx) { { sandbox: fake_sandbox("sb-#{idx}", execs), upstreamUrl: "http://sb-#{idx}.local" } }
    }
  end

  def fake_sandbox(id, execs)
    box = Struct.new(:id).new(id)
    box.define_singleton_method(:exec) do |cmd, opts|
      execs << { cmd:, opts: }
      { exitCode: 0, stdout: '', stderr: '' }
    end
    box
  end

  def assert_s3_helpers(expected)
    types = [
      D::S3ContentTypes.content_type_for('/index.html'), D::S3ContentTypes.content_type_for('/a/app.mjs'),
      D::S3ContentTypes.content_type_for('/font.woff2'), D::S3ContentTypes.content_type_for('/Makefile'),
      D::S3ContentTypes.content_type_for('/x.bin', ' application/custom ')
    ]
    assert_equal expected[:contentTypes], types
    paths = ['no-slash', '/dir/', '/a\\b', '/a//b', '/a/../b', '/ok.html'].map do |p|
      D::S3ContentTypes.invalid_site_path(p)
    end
    assert_equal expected[:invalidPaths], paths
  end

  def assert_s3_lifecycle(expected)
    client = FakeS3Client.new
    target = D::S3Target.new(bucket: 'my-sites', publicBaseUrl: 'https://cdn.example.com/',
                             keyPrefix: '/static/', client:)
    rel1 = deploy_s3_v1(target)
    assert_equal expected[:release1], rel1
    manifest = JSON.parse(client.store.fetch('static/site_1/rel_1/manifest.json').fetch(:body), symbolize_names: true)
    assert_equal expected[:manifest1], manifest.except(:publishedAt)
    assert_s3_mutations(target, client, expected)
  end

  def deploy_s3_v1(target)
    files = [{ path: '/index.html', body: '<h1>hi</h1>' }, { path: '/assets/app.js', body: 'console.log(1)' }]
    target.deploy(siteId: 'site_1', releaseId: 'rel_1', files:,
                  routing: { basePath: '/blog/', unmatchedPaths: 'serve-index' })
  end

  def assert_s3_mutations(target, client, expected)
    routing = { basePath: nil, unmatchedPaths: 'not-found' }
    dup_req = { siteId: 'site_1', releaseId: 'rel_1', files: [{ path: '/index.html', body: 'x' }], routing: }
    assert_equal(expected[:dupRelErr], capture { target.deploy(dup_req) })
    target.deploy(siteId: 'site_1', releaseId: 'rel_2', files: [{ path: '/index.html', body: '<h1>v2</h1>' }], routing:)
    assert_s3_removals(target, client, routing, expected)
  end

  def assert_s3_removals(target, client, routing, expected)
    target.remove('site_1', keepReleaseIds: ['rel_2'])
    assert_equal expected[:keysAfterKeep], client.store.keys.sort
    target.remove('site_1')
    assert_equal expected[:keysAfterRemove], client.store.keys.sort
    bad_req = { siteId: 'site_1', releaseId: 'rel_3', files: [{ path: '/other.html', body: 'x' }], routing: }
    assert_equal(expected[:noIndexErr], capture { target.deploy(bad_req) })
  end
end

# Behavioral parity tests for deploy-rollout-{default,fly,sandbox} and deploy-target-s3.
class DeployRolloutTest < Minitest::Test
  include DefaultFlyChecks
  include SandboxS3Checks

  D = Molecule::Providers::Deploy
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/deploy_rollout.mjs'))
  raise 'Published deploy-rollout reference unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def teardown
    Molecule::Bond.reset
  end

  def test_deploy_rollout_default
    assert_default_policies(REF[:default])
    assert_default_grow(REF[:default])
    assert_default_in_place(REF[:default])
  end

  def test_deploy_rollout_fly
    durs = ['500ms', '5s', '1m30s', '1h2m3s', ' 5s', 'bad', nil].map { |v| D::FlyParser.parse_fly_duration_ms(v) }
    parsed = D::FlyParser.parse_fly_machine_list(REF[:flyRawJson])
    homog = normalize(D::FlyParser.assert_homogeneous_fly_machines(parsed, app_name: 'demo-api'))
    assert_equal [REF[:fly][:durations], REF[:fly][:parsed], REF[:fly][:homogeneous]], [durs, parsed, homog]
    assert_fly_errors_and_restart(REF[:fly], parsed)
  end

  def test_deploy_rollout_sandbox
    assert_equal REF[:sandbox][:sigterm], D::Sandbox.sigterm_node_processes_command(3500)
    assert_sandbox_probe(REF[:sandbox])
    assert_sandbox_lifecycle(REF[:sandbox])
  end

  def test_deploy_target_s3
    assert_s3_helpers(REF[:s3])
    assert_s3_lifecycle(REF[:s3])
  end
end
