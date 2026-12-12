# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/providers/code_sandbox/docker'
require_relative '../lib/molecule/providers/code_sandbox/e2b'
require_relative '../lib/molecule/providers/code_sandbox/flyio'
require_relative '../lib/molecule/providers/code_sandbox/flyio_sprites'
require_relative '../lib/molecule/providers/staging/docker_compose'

# Cross-runtime contracts using the published packages as the reference.
class CodeSandboxStagingTest < Minitest::Test
  Sandbox = Molecule::Providers::CodeSandbox
  Staging = Molecule::Providers::Staging::DockerCompose

  # Capture the HTTP payload before routing it to a fake Docker Engine.
  class DockerEngine
    attr_reader :calls

    def initialize
      @calls = []
    end

    def call(req)
      @calls << [req.fetch(:method), req.fetch(:path), req[:body] && JSON.parse(req[:body])]
      body = response_for(req.fetch(:path))
      body ? { status: 200, body: } : { status: 404, body: { message: 'gone' } }
    end

    private

    def response_for(path)
      case path
      when '/v1.44/containers/abc123/json' then { Id: 'abc123', Config: { Labels: {} }, State: { Running: true } }
      when '/v1.44/containers/abc123/exec' then { Id: 'exec1' }
      when '/v1.44/exec/exec1/start' then frame(1, "one\n") + frame(2, "warn\n") + frame(1, "two\n")
      when '/v1.44/exec/exec1/json' then { Running: false, ExitCode: 7 }
      end
    end

    def frame(stream, line) = [stream, 0, 0, 0, line.bytesize].pack('CCCCN') + line
  end

  # E2B's asynchronous SDK methods return a background command handle.
  class E2bClient
    Command = Struct.new(:result) do
      def wait = result
    end

    Handle = Struct.new(:sandbox_id, :commands) do
      def get_host(port) = "#{port}-#{sandbox_id}.example.test"
    end

    attr_reader :calls

    def initialize
      @calls = []
    end

    def create(template, options)
      @calls << ['create', template, options]
      Handle.new('sandbox-1', self)
    end

    def run(command, options)
      @calls << ['run', command, options]
      Command.new({ stdout: "partial\n", stderr: "failed\n", exitCode: 5 })
    end
  end

  # Fake Machines endpoint records the exact request and sends scripted replies.
  class FlyEndpoint
    attr_reader :requests

    def initialize
      @requests = []
      @replies = [
        { status: 429, headers: { 'Retry-After' => '1' }, body: 'retry' },
        { status: 200, body: '{"id":"m1"}' },
        { status: 404, body: 'missing' },
        { status: 200, body: 'invalid json' }
      ]
    end

    def call(url, opts)
      @requests << [url, opts[:method], opts[:headers].transform_keys(&:downcase).fetch('authorization'), opts[:body]]
      @replies.shift || raise('Unexpected Fly API request')
    end
  end

  # Simulate the paginated Sprites SDK and the service startup log stream.
  class SpritesClient
    attr_reader :calls

    def initialize
      @calls = []
      @definition = { cmd: 'old', args: [] }
    end

    def list_sprites(opts)
      token = opts[:continuationToken]
      @calls << ['list', opts[:prefix], opts[:maxResults], token]
      return { sprites: [{ name: 'demo-second', status: 'warm' }], hasMore: false } if token

      { sprites: [{ name: 'demo-first', status: 'running' }], hasMore: true, nextContinuationToken: 'next' }
    end

    def sprite(name) = { name:, url: "https://#{name}.example.test" }

    def get_service(name)
      @calls << ['get', name]
      @definition
    end

    def stop_service(name) = @calls << ['stop', name]
    def delete_service(name) = @calls << ['delete', name]

    def create_service(name, spec)
      @calls << ['create', name, spec]
      @definition = spec
      Enumerator.new do |stream|
        @calls << ['drain']
        stream << { message: 'started' }
      end
    end
  end

  def setup
    @original_env = ENV.to_h
    ENV['FLY_API_MIN_REQUEST_GAP_MS'] = '0'
    Molecule::Bond.reset
  end

  def teardown
    ENV.replace(@original_env)
    Molecule::Bond.reset
  end

  def test_code_sandbox_docker
    check_reference('docker', docker_observations)
  end

  def test_code_sandbox_e2b
    check_reference('e2b', e2b_observations)
  end

  def test_code_sandbox_flyio
    check_reference('flyio', flyio_observations)
  end

  def test_code_sandbox_flyio_sprites
    check_reference('sprites', sprites_observations)
  end

  def test_staging_docker_compose
    check_reference('staging', staging_observations)
  end

  # Reference process and shared assertion helpers.
  module Reference
    private

    def check_reference(section, actual)
      expected = reference.fetch(section)
      observed = JSON.parse(JSON.generate(actual))
      assert_equal expected, observed, section
    end

    def reference
      self.class.instance_variable_get(:@reference) || load_reference
    end

    def load_reference
      stdout, stderr, status = Open3.capture3('node', File.join(__dir__, 'reference/code_sandbox_staging.mjs'))
      assert status.success?, stderr
      JSON.parse(stdout).tap { |result| self.class.instance_variable_set(:@reference, result) }
    end
  end

  # Contract observations for the two container-backed sandbox APIs.
  module ContainerObservations
    private

    def docker_observations
      engine = DockerEngine.new
      driver = Sandbox::Docker
      provider = driver.create_provider(host: '127.0.0.1', transport: engine)
      sandbox = provider.get('abc123')
      result = docker_sandbox_result(sandbox)
      result.merge(missing: provider.get('abc124'), invalidId: provider.get('invalid/id'),
                   calls: engine.calls, **docker_port_observations(driver))
    end

    def docker_port_observations(driver)
      ports = [driver.resolve_publish_ports, driver.resolve_publish_ports([3000, 8080, 3000])]
      invalid = assert_raises(StandardError) { driver.resolve_publish_ports([65_536]) }
      { ports:, invalidPort: invalid.message }
    end

    def docker_sandbox_result(sandbox)
      {
        sandbox: [sandbox.id, sandbox.status, sandbox.preview_url],
        exec: sandbox.exec("printf 'hello'", { cwd: '/workspace/examples', timeout: 1250, env: { DEMO: '1' } })
      }
    end

    def e2b_observations
      client = E2bClient.new
      provider = Sandbox::E2B.create_provider({ templateId: 'fixture', defaultTimeoutMs: 42_000,
                                                defaultPreviewPort: 8080 }, client)
      e2b_sandbox_result(provider).merge(egress: e2b_verdicts, calls: client.calls)
    end

    def e2b_sandbox_result(provider)
      sandbox = provider.create({ projectId: 'project', labels: { tier: 'demo' }, env: { MODE: 'fixture' },
                                  volumeName: 'data', volumeMountPath: '/workspace/data' })
      {
        sandbox: [sandbox.id, sandbox.preview_url, sandbox.get_preview_url(3000)],
        exec: sandbox.exec('echo fixture', { cwd: '/workspace', timeout: 900, env: { MODE: 'exec' } }),
        invalidMount: assert_raises(StandardError) do
          provider.create({ projectId: 'project', volumeName: 'data' })
        end.message
      }
    end

    def e2b_verdicts
      cases = [%w[200 000] + [''], %w[000 403 000], %w[000 000 000], %w[200 unreadable 000]]
      cases.map do |allowed, denied_host, denied_ip|
        Sandbox::E2B.classify_egress_probe({ allowed:, deniedHost: denied_host, deniedIp: denied_ip })
      end
    end
  end

  # Contract observations for the Fly APIs and the Compose file builders.
  module FlyAndStagingObservations
    private

    def flyio_observations
      endpoint = FlyEndpoint.new
      waits = []
      client = Sandbox::Flyio::FlyApiClient.new(token: -> { 'fixture-token' },
                                                base_url: 'https://machines.example.test/v1',
                                                fetch: endpoint, sleep: waits.method(:push))
      {
        **flyio_responses(client), **flyio_helpers, requests: endpoint.requests, waits:
      }
    end

    def flyio_responses(client)
      {
        created: client.request('/apps/app-one/machines', method: 'POST', body: { region: 'iad' }, attempts: 2),
        missing: client.request('/apps/app-one/machines/missing', null_on: [404]),
        invalidJson: assert_raises(Sandbox::Flyio::FlyApiError) do
          client.request('/apps/app-one', require_json: true)
        end.status
      }
    end

    def flyio_helpers
      driver = Sandbox::Flyio
      {
        id: driver.parse_sandbox_id(driver.to_sandbox_id('app-one', 'm1')),
        script: driver.build_script('echo fixture', { env: { LABEL: "Ada's sandbox" } }, '/workspace/demo'),
        exec: [driver.to_exec_result({ stdout: 'hello', stderr: '', exit_code: 3 }), driver.to_exec_result({})],
        probes: driver.parse_egress_probe_targets('192.0.2.1:443, [2001:db8::1]:80, bad:443, 192.0.2.2:0'),
        ports: driver.parse_egress_allowed_ports('443,udp:53, TCP:443'),
        invalidPolicy: assert_raises(StandardError) { driver.parse_egress_allowed_ports('udp:65536') }.message
      }
    end

    def sprites_observations
      client = SpritesClient.new
      driver = Sandbox::FlyioSprites
      provider = driver.create_provider({ token: 'fixture-token', namePrefix: 'demo-' }, client)
      listed = provider.list.map { |handle| [handle.id, handle.status, handle.preview_url] }
      spec = { name: 'web', cmd: 'node', args: ['server.js'], dir: '/workspace', httpPort: 8080 }
      2.times { driver.ensure_service(client, spec) }
      sprites_helpers(driver).merge(listed:, calls: client.calls)
    end

    def sprites_helpers(driver)
      {
        name: driver.sprite_name_for('demo-', ' An Example/Project '),
        invalidName: assert_raises(StandardError) { driver.sprite_name_for('demo-', '!!!') }.message,
        env: driver.render_platform_env({ SIMPLE: 'value', QUOTED: "Ada's $HOME" })
      }
    end

    def staging_observations
      version = Staging.parse_compose_version('Docker Compose version v2.24.6-desktop.1')
      versions = [version, Staging.compose_version_sufficient?(version), Staging.parse_compose_version('not compose')]
      ports = [Staging.fallback_port(4001, 'review'), Staging.fallback_port(5433, 'review')]
      staging_artifacts.merge(health: staging_health, version: versions, ports:)
    end

    def staging_artifacts
      env = { slug: 'review', branch: 'feature/review', createdAt: '2026-01-02T03:04:05.000Z' }
      {
        compose: Staging.generate_compose_file(env, { apiPort: 4100, appPort: 5200, dbPort: 5500,
                                                      dockerfilePath: './stage' }),
        api: Staging.generate_api_deployment_artifacts({ buildCommand: %w[npm run compile], port: 4100 }),
        app: Staging.generate_app_dockerfile({ 'VITE_API_URL' => 'https://api.example.test' }),
        nginx: Staging.generate_nginx_conf
      }
    end

    def staging_health
      containers = [{ State: 'running', Health: 'healthy' }, { State: 'running', Health: 'starting' },
                    { State: 'exited', Health: '' }, {}]
      containers.map { |row| [Staging.container_healthy?(row), Staging.container_status(row)] }
    end
  end

  include Reference
  include ContainerObservations
  include FlyAndStagingObservations
end
