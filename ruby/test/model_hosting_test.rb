# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'uri'
require_relative '../lib/molecule/providers/model_hosting/factories'

Molecule::Bond.unexpect_bond('model-hosting')

# Deterministic in-memory helpers for model-hosting contract tests.
module ModelHostingFakes
  def capture
    { ok: yield }
  rescue StandardError => e
    { error: e.message, status: e.respond_to?(:status) ? e.status : nil,
      code: e.respond_to?(:code) ? e.code : nil }
  end

  def normalize(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def ok_http_stub
    stub = Object.new
    stub.define_singleton_method(:request) { |*| { status: 200, data: 'ok' } }
    stub
  end
end

# Fake Cloud Run v2 REST + OAuth HTTP router.
class CloudRunFakeHttp
  def initialize
    @calls = 0
    @services = {}
  end

  def request(url, method: 'GET', body: nil, **)
    @calls += 1
    return token_reply if url.include?('/token')

    route_service(URI(url), method, body)
  end

  private

  def token_reply
    key = @calls == 1 ? :access_token : :id_token
    val = @calls == 1 ? 'acc-1' : 'id-tok-1'
    { status: 200, data: JSON.generate({ key => val, expires_in: 3600 }) }
  end

  def route_service(uri, method, body)
    path = uri.path.sub(%r{\A/v2/}, '')
    return list_reply(path) if method == 'GET' && path.end_with?('/services')
    return get_reply(path) if method == 'GET'
    return post_reply(uri, path, body) if method == 'POST'
    return patch_reply(path, body) if method == 'PATCH'

    @services.delete(path)
    { status: 200, data: JSON.generate(name: 'op/3') }
  end

  def list_reply(path)
    loc = path.split('/')[3]
    list = @services.values.select { |s| s[:name].include?("/locations/#{loc}/") }
    { status: 200, data: JSON.generate(services: list) }
  end

  def get_reply(path)
    svc = @services[path]
    return { status: 200, data: JSON.generate(svc) } if svc

    raise Molecule::HTTP::Error.new('404', request: {}, response: { status: 404, data: '{}' })
  end

  def post_reply(uri, path, body)
    sid = URI.decode_www_form(uri.query.to_s).to_h.fetch('serviceId')
    full = "#{path}/#{sid}"
    @services[full] = JSON.parse(body, symbolize_names: true).merge(
      name: full, uri: "https://#{sid}.run.app", createTime: '2026-01-01T00:00:00Z',
      reconciling: false, terminalCondition: { state: 'CONDITION_SUCCEEDED' }
    )
    { status: 200, data: JSON.generate(name: 'op/1') }
  end

  def patch_reply(path, body)
    @services[path] = (@services[path] || {}).merge(JSON.parse(body, symbolize_names: true), name: path)
    { status: 200, data: JSON.generate(name: 'op/2') }
  end
end

# Fake Docker Engine API transport matching reference/model_hosting.mjs.
class DockerFakeTransport
  attr_reader :calls

  def initialize
    @calls = []
    @containers = {}
  end

  def call(method, path, body = nil)
    @calls << { method:, path:, body: }
    return post_reply(path, body) if method == 'POST'
    return delete_reply(path) if method == 'DELETE' && path.start_with?('/containers/')

    read_reply(path)
  end

  def post_reply(path, body)
    return pull_reply(path) if path.start_with?('/images/create')
    return create_reply(path, body) if path.start_with?('/containers/create')
    return toggle_reply(path) if path.end_with?('/start', '/stop')

    read_reply(path)
  end

  private

  def pull_reply(path)
    return { status: 200, body: "{\"status\":\"pulling\"}\n{\"error\":\"not found\"}\n" } if path.include?('bad-pull')

    { status: 200, body: "{\"status\":\"ok\"}\n" }
  end

  def delete_reply(path)
    id = path.delete_prefix('/containers/').split('?').first
    @containers.delete(id) ? { status: 204, body: '' } : { status: 404, body: '' }
  end

  def create_reply(path, body)
    name = URI.decode_www_form(URI("http://x#{path}").query.to_s).to_h.fetch('name')
    port = body.dig(:Labels, :'molecule.model-hosting.port')
    @containers[name] = {
      Id: "cid-#{name}", Name: "/#{name}", Created: '2026-01-01T00:00:00Z',
      Config: { Labels: body[:Labels], Image: body[:Image] }, HostConfig: body[:HostConfig],
      State: { Status: 'created', Running: false },
      NetworkSettings: { Ports: { "#{port}/tcp": [{ HostPort: '49152' }] } }
    }
    { status: 201, body: JSON.generate(Id: "cid-#{name}") }
  end

  def toggle_reply(path)
    container = @containers[path.split('/')[2]]
    return { status: 404, body: '' } unless container

    running = path.end_with?('/start')
    container[:State] = { Status: running ? 'running' : 'exited', Running: running }
    { status: 204, body: '' }
  end

  def read_reply(path)
    if path.start_with?('/containers/json')
      return { status: 200, body: JSON.generate(@containers.values.map { |c| { Names: [c[:Name]] } }) }
    end

    container = @containers[path.split('/')[2]]
    container ? { status: 200, body: JSON.generate(container) } : { status: 404, body: '' }
  end
end

# Fake Koyeb REST API router matching reference/model_hosting.mjs.
class KoyebFakeHttp
  def initialize
    @apps = {}
    @services = {}
    @defs = {}
  end

  def request(url, method: 'GET', body: nil, **)
    uri = URI(url)
    data = body ? JSON.parse(body, symbolize_names: true) : nil
    return route_apps(uri, method, data) if uri.path.start_with?('/v1/apps')
    return route_services(uri, method, data) if uri.path.start_with?('/v1/services')

    dep = @defs[uri.path.split('/').last]
    dep ? ok(deployment: { definition: dep }) : not_found
  end

  private

  def route_apps(uri, method, data)
    return list_apps(uri) if method == 'GET' && uri.path == '/v1/apps'
    return create_app(data) if method == 'POST'
    return delete_app(uri.path.split('/').last) if method == 'DELETE'

    app = @apps[uri.path.split('/').last]
    app ? ok(app:) : not_found
  end

  def list_apps(uri)
    name = URI.decode_www_form(uri.query.to_s).to_h['name']
    ok(apps: @apps.values.select { |a| name.nil? || a[:name] == name })
  end

  def create_app(data)
    app = { id: "app-#{@apps.size + 1}", name: data[:name], domains: [{ name: "#{data[:name]}.koyeb.app" }] }
    @apps[app[:id]] = app
    ok(app:)
  end

  def delete_app(id)
    @apps.delete(id)
    @services.delete_if { |_, s| s[:app_id] == id }
    ok({})
  end

  def route_services(uri, method, data)
    return list_services(uri) if method == 'GET' && uri.path == '/v1/services'
    return create_service(data) if method == 'POST'
    return update_service(uri.path.split('/').last, data) if method == 'PUT'

    svc = @services[uri.path.split('/').last]
    svc ? ok(service: svc) : not_found
  end

  def list_services(uri)
    q = URI.decode_www_form(uri.query.to_s).to_h
    list = @services.values.select do |s|
      (q['app_id'].nil? || s[:app_id] == q['app_id']) && (q['name'].nil? || s[:name] == q['name'])
    end
    ok(services: list, has_next: false)
  end

  def create_service(data)
    dep_id = store_def(data[:definition])
    svc = { id: "svc-#{@services.size + 1}", name: data[:definition][:name], app_id: data[:app_id],
            status: 'HEALTHY', created_at: '2026-01-01T00:00:00Z', latest_deployment_id: dep_id }
    @services[svc[:id]] = svc
    ok(service: svc)
  end

  def update_service(id, data)
    dep_id = store_def(data[:definition])
    @services[id] = @services[id].merge(latest_deployment_id: dep_id)
    ok(service: @services[id])
  end

  def store_def(definition)
    id = "dep-#{@defs.size + 1}"
    @defs[id] = definition
    id
  end

  def ok(payload) = { status: 200, data: JSON.generate(payload) }

  def not_found
    raise Molecule::HTTP::Error.new('404', request: {}, response: { status: 404, data: '{"code":"not_found"}' })
  end
end

# Fake RunPod REST + GraphQL router matching reference/model_hosting.mjs.
class RunPodFakeHttp
  def initialize
    @templates = {}
    @endpoints = {}
  end

  def request(url, method: 'GET', body: nil, **)
    uri = URI(url)
    return { status: 200, data: 'ok' } if uri.host.end_with?('.ep.runpod.test')

    data = body ? JSON.parse(body, symbolize_names: true) : nil
    return graphql_reply(data) if uri.path == '/graphql'
    return route_templates(uri, method, data) if uri.path.start_with?('/v1/templates')

    route_endpoints(uri, method, data)
  end

  private

  def graphql_reply(data)
    id = "rp-#{@endpoints.size + 1}"
    name = data[:query][/name:\s*"([^"]+)"/, 1]
    tpl_id = data[:query][/templateId:\s*"([^"]+)"/, 1]
    @endpoints[id] = { id:, name:, templateId: tpl_id, workersMin: 1, workersMax: 2, idleTimeout: 300,
                       gpuTypeIds: ['AMPERE_24'], dataCenterIds: %w[CZ FR], createdAt: '2026-01-01T00:00:00Z',
                       workers: [{ id: 'w1' }] }
    { status: 200, data: JSON.generate(data: { saveEndpoint: { id:, name: } }) }
  end

  def route_templates(uri, method, data)
    return { status: 200, data: JSON.generate(@templates.values) } if method == 'GET'
    return create_template(data) if method == 'POST'
    return { status: 200, data: '{}' } if method == 'PATCH'

    @templates.delete(uri.path.split('/').last)
    { status: 204, data: '' }
  end

  def create_template(data)
    tpl = { id: "tpl-#{@templates.size + 1}", name: data[:name] }
    @templates[tpl[:id]] = tpl
    { status: 200, data: JSON.generate(tpl) }
  end

  def route_endpoints(uri, method, data)
    return { status: 200, data: JSON.generate(@endpoints.values) } if method == 'GET' && uri.path == '/v1/endpoints'

    id = uri.path.split('/').last
    return delete_endpoint(id) if method == 'DELETE'
    return update_endpoint(id, data) if method == 'PATCH'

    ep = @endpoints[id]
    ep ? { status: 200, data: JSON.generate(ep) } : not_found
  end

  def delete_endpoint(id)
    @endpoints.delete(id)
    { status: 204, data: '' }
  end

  def update_endpoint(id, data)
    ep = @endpoints[id]
    return not_found unless ep

    ep.merge!(data)
    { status: 200, data: JSON.generate(ep) }
  end

  def not_found
    raise Molecule::HTTP::Error.new('404', request: {}, response: { status: 404, data: '' })
  end
end

# Cloud Run and Docker parity assertions.
module CloudRunDockerChecks
  MH = Molecule::Providers::ModelHosting

  def assert_cloud_run_helpers(ref, expected)
    errs = ['', '{bad', '{"client_email":"a"}'].map { |s| capture { MH::CloudRunApi.parse_service_account_key(s) } }
    assert_equal expected[:keyErrors], errs
    jwt = MH::CloudRunApi.sign_service_account_jwt(ref[:saKey], { scope: 's' },
                                                   'https://oauth.test/token', 1_700_000_000)
    assert_equal expected[:jwt], jwt
    assert_cloud_run_specs(ref, expected)
  end

  def assert_cloud_run_specs(ref, expected)
    svc = MH::CloudRunSpec.to_run_service(ref[:cpuSpec], 'run@proj-1.iam.gserviceaccount.com')
    assert_equal expected[:toServiceCpu], svc
    assert_equal expected[:toServiceGpu], MH::CloudRunSpec.to_run_service(ref[:gpuSpec])
    failed = MH::CloudRunSpec.from_run_service(
      name: 'projects/p/locations/us-central1/services/bad',
      terminalCondition: { state: 'CONDITION_FAILED', message: 'boom' }
    )
    assert_equal expected[:fromFailed], failed
  end

  def assert_cloud_run_lifecycle(ref, expected)
    prov = build_cloud_run(ref)
    assert_equal(expected[:badGpuRegion], capture { prov.deploy(ref[:gpuSpec].merge(region: 'us-west99')) })
    dep = assert_cloud_run_deploy(prov, ref, expected)
    assert_cloud_run_mutations(prov, dep[:id], ref, expected)
  end

  def assert_cloud_run_deploy(prov, ref, expected)
    dep = prov.deploy(ref[:cpuSpec])
    assert_equal expected[:deployed], dep
    assert_equal expected[:authPrivate], normalize(prov.auth_headers(dep[:id]))
    dep
  end

  def build_cloud_run(ref)
    MH::CloudRun.new(projectId: 'proj-1', serviceAccountJson: ref[:saJson],
                     runtimeServiceAccount: 'run@proj-1.iam.gserviceaccount.com',
                     apiBaseUrl: 'https://run.test', tokenUrl: 'https://oauth.test/token', pollIntervalMs: 0)
  end

  def assert_cloud_run_mutations(prov, id, ref, expected)
    assert_equal expected[:listed], prov.list
    scaled = prov.scale(id, { minInstances: 1, maxInstances: 5, idleTimeoutSeconds: 0, concurrency: 8 })
    assert_equal expected[:scaled], scaled
    assert_cloud_run_public_and_remove(prov, id, ref, expected)
  end

  def assert_cloud_run_public_and_remove(prov, id, ref, expected)
    pub = prov.deploy(ref[:gpuSpec])
    assert_equal [expected[:publicEp], expected[:authPublic]], [pub, normalize(prov.auth_headers(pub[:id]))]
    prov.remove(id)
    assert_nil prov.get(id)
  end

  def assert_docker_helpers(ref, expected)
    imgs = %w[nginx ghcr.io/acme/laya:1.2 localhost:5000/repo/img:v2 ghcr.io/acme/laya@sha256:abc]
    assert_equal(expected[:splits], imgs.map { |img| MH::DockerSpec.split_image(img) })
    assert_equal expected[:createBodyCpu], MH::DockerSpec.to_create_body(ref[:dockerSpec], '127.0.0.1', 1)
    assert_equal expected[:createBodyGpu], MH::DockerSpec.to_create_body(ref[:gpuSpec], '0.0.0.0', -1)
  end

  def assert_docker_lifecycle(ref, expected)
    transport = DockerFakeTransport.new
    prov = MH::Docker.new(publicHost: 'models.local', bindAddress: '0.0.0.0', gpus: 'all',
                          transport:, pollIntervalMs: 0)
    dep = prov.deploy(ref[:dockerSpec])
    assert_equal expected[:deployed], dep
    assert_equal expected[:listed], prov.list
    assert_equal expected[:stopped], prov.scale(dep[:id], { minInstances: 0, maxInstances: 1, idleTimeoutSeconds: 0 })
    assert_docker_cleanup(prov, dep[:id], ref, expected, transport)
  end

  def assert_docker_cleanup(prov, id, ref, expected, transport)
    assert_equal expected[:auth], prov.auth_headers(id)
    prov.remove(id)
    assert_nil prov.get(id)
    assert_equal(expected[:pullErr], capture { prov.deploy(ref[:dockerSpec].merge(image: 'bad-pull:1')) })
    assert_equal expected[:calls], normalize(transport.calls)
  end
end

# Koyeb, Modal and RunPod parity assertions.
module CloudHostsChecks
  MH = Molecule::Providers::ModelHosting

  def assert_koyeb_helpers(ref, expected)
    oversized = ref[:gpuSpec].merge(accelerator: { kind: 'gpu', minVramGb: 500 })
    types = [ref[:cpuSpec], ref[:gpuSpec]].map { |spec| MH::KoyebSpec.instance_type_for(spec, 'large') }
    types << capture { MH::KoyebSpec.instance_type_for(oversized, 'large') }
    assert_equal expected[:instanceTypes], types
    assert_koyeb_definition_and_statuses(ref, expected)
  end

  def assert_koyeb_definition_and_statuses(ref, expected)
    assert_equal expected[:definition], MH::KoyebSpec.to_definition(ref[:cpuSpec], 'was', 'large')
    states = %w[HEALTHY PAUSED UNHEALTHY DELETING DELETED STARTING]
    assert_equal(expected[:statuses], states.map { |st| MH::KoyebSpec.status_of(st) })
  end

  def assert_koyeb_lifecycle(ref, expected)
    prov = MH::Koyeb.new(apiToken: 'ky-tok', apiBaseUrl: 'https://koyeb.test', pollIntervalMs: 0)
    dep = prov.deploy(ref[:cpuSpec])
    assert_equal [expected[:deployed], expected[:got], expected[:listed]], [dep, prov.get(dep[:id]), prov.list]
    assert_koyeb_mutations(prov, dep[:id], expected)
  end

  def assert_koyeb_mutations(prov, id, expected)
    scaled = prov.scale(id, { minInstances: 0, maxInstances: 4, idleTimeoutSeconds: 900, concurrency: 6 })
    assert_equal [expected[:scaled], expected[:auth]], [scaled, prov.auth_headers(id)]
    prov.remove(id)
    assert_nil prov.get(id)
  end

  def assert_modal_helpers(ref, expected)
    assert_equal expected[:appSourceCpu], MH::ModalSource.app_source(ref[:cpuSpec], add_python: '3.12')
    assert_equal expected[:appSourceGpu], MH::ModalSource.app_source(ref[:gpuSpec], startup_timeout_seconds: 300)
    literals = [nil, true, false, 42, 'hi', [1, 'a'], { k: true }].map { |v| MH::ModalSource.to_python(v) }
    assert_equal expected[:pyLiterals], literals
    assert_modal_urls(ref, expected)
  end

  def assert_modal_urls(ref, expected)
    urls = [MH::ModalApi.endpoint_url({ workspace: 'acme' }, 'laya'),
            MH::ModalApi.endpoint_url({ workspace: 'acme', environmentSuffix: 'dev' }, 'laya'),
            capture { MH::ModalApi.endpoint_url({ workspace: 'bad_ws' }, 'laya') }]
    assert_equal expected[:urls], urls
    assert_equal(expected[:noCmdErr], capture { MH::ModalSource.app_source(ref[:cpuSpec].merge(command: [])) })
  end

  def assert_modal_lifecycle(ref, expected)
    calls, runner = build_modal_runner
    prov = build_modal_provider(runner)
    dep = prov.deploy(ref[:cpuSpec])
    assert_equal [expected[:deployed], expected[:auth], expected[:got]],
                 [dep, normalize(prov.auth_headers(dep[:id])), prov.get(dep[:id])]
    assert_modal_scale_and_estimates(prov, dep[:id], ref, expected, calls)
  end

  def build_modal_provider(runner)
    MH::Modal.new(tokenId: 'ak-1', tokenSecret: 'as-1', workspace: 'acme', environmentSuffix: 'dev',
                  proxyTokenId: 'epk-1', proxyTokenSecret: 'eps-1', addPython: '3.12',
                  runner:, pollIntervalMs: 1)
  end

  def assert_modal_scale_and_estimates(prov, id, ref, expected, calls)
    assert_equal expected[:listed], prov.list
    assert_equal expected[:scaled], prov.scale(id, { minInstances: 1, maxInstances: 4, idleTimeoutSeconds: 120 })
    bad = { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 60, concurrency: 2 }
    assert_equal(expected[:scaleConcErr], capture { prov.scale(id, bad) })
    assert_modal_estimates(prov, id, ref, expected, calls)
  end

  def assert_modal_estimates(prov, id, ref, expected, calls)
    load = { requestsPerDay: 1000, busyMsPerRequest: 250 }
    assert_equal [expected[:estCpu], expected[:estGpu]],
                 [prov.estimate(ref[:cpuSpec], load), prov.estimate(ref[:gpuSpec], load)]
    assert_modal_cleanup(prov, id, ref, expected, calls)
  end

  def assert_modal_cleanup(prov, id, ref, expected, calls)
    bad_gpu = ref[:gpuSpec].merge(accelerator: { kind: 'gpu', minVramGb: 80, model: 'H100' })
    assert_equal(expected[:estErr], capture { prov.estimate(bad_gpu, { requestsPerDay: 10, busyMsPerRequest: 100 }) })
    prov.remove(id)
    assert_nil prov.get(id)
    assert_equal expected[:calls], normalize(calls)
  end

  def build_modal_runner
    calls = []
    apps = {}
    runner = lambda do |bin, args, opts|
      calls << { bin:, args:, env: opts[:env] }
      modal_runner_reply(args, apps)
    end
    [calls, runner]
  end

  def modal_runner_reply(args, apps)
    if args[0] == 'deploy'
      apps['laya'] = { app_id: 'ap-1', description: 'laya', state: 'deployed', created_at: '2026-01-01T00:00:00Z' }
      return { code: 0, stdout: 'deployed', stderr: '' }
    end

    return { code: 0, stdout: JSON.generate(apps.values), stderr: '' } if args[0] == 'app' && args[1] == 'list'

    apps.delete(args[4]) if args[0] == 'app' && args[1] == 'stop'
    { code: 0, stdout: '', stderr: '' }
  end
end

# RunPod parity assertions.
module RunPodChecks
  MH = Molecule::Providers::ModelHosting

  def assert_runpod_helpers(ref, expected)
    assert_equal expected[:graphqlLiteral], MH::RunPodApi.to_graphql_literal(name: 'a', count: 2, tags: ['x', nil])
    assert_equal(expected[:badGraphqlKey], capture { MH::RunPodApi.to_graphql_literal('bad-key': 1) })
    assert_equal expected[:template], MH::RunPodSpec.to_template(ref[:gpuSpec], 20)
    assert_runpod_gpu_ids(ref, expected)
  end

  def assert_runpod_gpu_ids(ref, expected)
    gpu_ids = [
      MH::RunPodSpec.gpu_ids_for(ref[:gpuSpec]),
      MH::RunPodSpec.gpu_ids_for(ref[:gpuSpec].merge(accelerator: { kind: 'gpu', minVramGb: 16 })),
      capture { MH::RunPodSpec.gpu_ids_for(ref[:cpuSpec]) },
      capture { MH::RunPodSpec.gpu_ids_for(ref[:gpuSpec].merge(accelerator: { kind: 'gpu', minVramGb: 999 })) }
    ]
    assert_equal expected[:gpuIds], gpu_ids
  end

  def assert_runpod_lifecycle(ref, expected)
    prov = MH::RunPod.new(apiKey: 'rpa-1', restBaseUrl: 'https://rest.runpod.test/v1',
                          graphqlUrl: 'https://api.runpod.test/graphql',
                          endpointUrlTemplate: 'https://{id}.ep.runpod.test', pollIntervalMs: 0)
    dep = prov.deploy(ref[:gpuSpec])
    assert_equal expected[:deployed], dep
    assert_equal expected[:got], prov.get(dep[:id])
    assert_runpod_mutations(prov, dep[:id], expected)
  end

  def assert_runpod_mutations(prov, id, expected)
    assert_equal expected[:listed], prov.list
    scaled = prov.scale(id, { minInstances: 0, maxInstances: 4, idleTimeoutSeconds: 9999, concurrency: 3 })
    assert_equal expected[:scaled], scaled
    assert_equal expected[:auth], normalize(prov.auth_headers(id))
    prov.remove(id)
    assert_nil prov.get(id)
  end
end

# Behavioral parity tests for all five @molecule/api-model-hosting-* packages.
class ModelHostingTest < Minitest::Test
  include ModelHostingFakes
  include CloudRunDockerChecks
  include CloudHostsChecks
  include RunPodChecks

  MH = Molecule::Providers::ModelHosting
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/model_hosting.mjs'))
  raise 'Published model-hosting reference unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def teardown
    Molecule::Bond.reset
  end

  def test_model_hosting_cloud_run
    Molecule::HTTP.client = CloudRunFakeHttp.new
    assert_equal REF[:cloudRun][:capabilities], MH::CloudRunSpec::CLOUD_RUN_CAPABILITIES
    assert_cloud_run_helpers(REF, REF[:cloudRun])
    assert_cloud_run_lifecycle(REF, REF[:cloudRun])
  end

  def test_model_hosting_docker
    Molecule::HTTP.client = ok_http_stub
    assert_equal REF[:docker][:capabilities], MH::DockerSpec::DOCKER_CAPABILITIES
    assert_docker_helpers(REF, REF[:docker])
    assert_docker_lifecycle(REF, REF[:docker])
  end

  def test_model_hosting_koyeb
    Molecule::HTTP.client = KoyebFakeHttp.new
    assert_equal REF[:koyeb][:capabilities], MH::KoyebSpec::KOYEB_CAPABILITIES
    assert_koyeb_helpers(REF, REF[:koyeb])
    assert_koyeb_lifecycle(REF, REF[:koyeb])
  end

  def test_model_hosting_modal
    Molecule::HTTP.client = ok_http_stub
    assert_equal REF[:modal][:capabilities], MH::ModalPricing::MODAL_CAPABILITIES
    assert_modal_helpers(REF, REF[:modal])
    assert_modal_lifecycle(REF, REF[:modal])
  end

  def test_model_hosting_runpod
    Molecule::HTTP.client = RunPodFakeHttp.new
    assert_equal REF[:runpod][:capabilities], MH::RunPodSpec::RUNPOD_CAPABILITIES
    assert_runpod_helpers(REF, REF[:runpod])
    assert_runpod_lifecycle(REF, REF[:runpod])
  end
end
