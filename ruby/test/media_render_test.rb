# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'tmpdir'
require_relative '../lib/molecule/utilities/audio_render'
require_relative '../lib/molecule/utilities/video_render'

Molecule::Bond.unexpect_bond(:queue)

# Shared normalization, fake child processes, mock queue, and HTTP shims for media render tests.
module MediaRenderDoubles
  UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
  VRJ_RE = /vrj_[0-9a-f]{16}/
  TIME_KEYS = %i[enqueuedAt startedAt finishedAt].freeze

  # Minimal mock queue recording sent messages and dispatching synchronously to subscribers.
  class MockQueue
    attr_reader :sent

    Delivery = Data.define(:id, :body) do
      def ack = nil
    end

    def initialize(fail_send: false)
      @fail_send = fail_send
      @sent = []
      @subs = Hash.new { |h, k| h[k] = [] }
    end

    def queue(name) = Channel.new(self, name)

    def dispatch(name, id, body)
      raise 'queue unavailable' if @fail_send

      msg_id = id || "q-#{@sent.length + 1}"
      @sent << { queueName: name, id: msg_id, body: }
      @subs[name].each { |handler| handler.call(Delivery.new(msg_id, body)) }
      msg_id
    end

    def add_subscriber(name, handler)
      @subs[name] << handler
      -> { @subs[name].delete(handler) }
    end

    # Per-queue handle returned by MockQueue#queue.
    class Channel
      def initialize(owner, name)
        @owner = owner
        @name = name
      end

      def send_message(id: nil, body: nil, **) = @owner.dispatch(@name, id, body)
      def subscribe(**, &handler) = @owner.add_subscriber(@name, handler)
    end
  end

  # EventEmitter-shaped fake child process for worker lifecycle tests.
  class FakeChild
    attr_reader :stderr, :killed

    # Fake stderr stream exposing #on('data').
    class FakeStderr
      def initialize
        @listeners = []
      end

      def on(event, &block)
        @listeners << block if event.to_s == 'data'
      end

      def emit_data(chunk)
        @listeners.each { |listener| listener.call(chunk) }
      end
    end

    def initialize
      @stderr = FakeStderr.new
      @listeners = Hash.new { |h, k| h[k] = [] }
      @killed = false
    end

    def on(event, &block) = (@listeners[event.to_s] << block)
    alias once on

    def emit(event, payload)
      @listeners[event.to_s].each { |listener| listener.call(payload) }
    end

    def kill(_signal = nil)
      @killed = true
    end
  end

  # Error carrying a Node-style .code attribute (e.g. ENOENT).
  class CodedError < StandardError
    attr_reader :code

    def initialize(message, code)
      @code = code
      super(message)
    end
  end

  module_function

  def make_response
    state = { status: 0, body: nil }
    res = { setStatus: ->(code) { state[:status] = code }, sendJson: ->(payload) { state[:body] = payload } }
    [res, state]
  end

  def capture
    { ok: yield }.compact
  rescue TypeError => e
    { error: e.message, errorType: 'TypeError' }
  rescue StandardError => e
    { error: e.message, errorType: 'Error' }
  end

  def normalize_path(str, dirs)
    out = str.dup
    dirs.each { |token, path| out = out.gsub(path, token) if path }
    out.gsub(UUID_RE, '<UUID>').gsub(VRJ_RE, 'vrj_<HEX16>')
  end

  def normalize_deep(val, dirs)
    case val
    when Time then '<DATE>'
    when String then normalize_path(val, dirs)
    when Array then val.map { |item| normalize_deep(item, dirs) }
    when Hash then normalize_hash(val, dirs)
    else val
    end
  end

  def normalize_hash(hash, dirs)
    hash.each_with_object({}) do |(key, val), acc|
      next if val.nil? && %i[error startedAt finishedAt bitrate].include?(key)

      acc[key] = TIME_KEYS.include?(key) && val.is_a?(String) ? '<ISO>' : normalize_deep(val, dirs)
    end
  end

  def with_fixture_dirs(spec)
    Dir.mktmpdir('mr-media-') do |raw_media|
      Dir.mktmpdir('mr-out-') do |raw_out|
        Dir.mktmpdir('mr-work-') do |raw_work|
          media, outside, work = [raw_media, raw_out, raw_work].map { |dir| File.realpath(dir) }
          populate_fixtures(media, outside, spec)
          yield media, outside, work, { '<MEDIA>' => media, '<OUTSIDE>' => outside, '<WORK>' => work }
        end
      end
    end
  end

  def populate_fixtures(media, outside, spec)
    spec[:files].each { |rel| create_empty_file(File.join(media, rel)) }
    secret_path = File.join(outside, spec[:secret])
    create_empty_file(secret_path)
    create_fixture_links(media, outside, secret_path, spec)
  end

  def create_fixture_links(media, outside, secret_path, spec)
    File.symlink(secret_path, File.join(media, spec[:escape]))
    File.symlink(File.join(media, spec[:alias_target]), File.join(media, spec[:alias_name]))
    File.symlink(media, File.join(outside, 'root-link'))
  end

  def create_empty_file(path)
    FileUtils.mkdir_p(File.dirname(path))
    File.write(path, '')
  end
end

# Audio-render validator and enqueue/store parity runners.
module AudioRenderScenarios
  API = Molecule::Utilities::AudioRender
  D = MediaRenderDoubles

  SAMPLE_SESSION = {
    duration: 8, masterVolume: 0.75,
    channels: [
      { id: 'drums', clips: [{ audioUrl: '/tmp/drums.wav', startTime: 0, duration: 8, sourceOffset: 1.5 }],
        volume: 0.9 },
      { id: 'muted_ch', muted: true, clips: [{ audioUrl: '/tmp/muted.wav', startTime: 0, duration: 4 }] },
      { id: 'empty_ch', clips: [] },
      { id: 'lead', pan: 0.3,
        clips: [{ audioUrl: '/tmp/lead-a.wav', startTime: 2, duration: 4 },
                { audioUrl: '/tmp/lead-b.wav', startTime: 5.25, duration: 3 }],
        effects: [
          { kind: 'gain', params: { gain: 1.5 } }, { kind: 'gain', params: { value: 0.8 } },
          { kind: 'gain', params: {} }, { kind: 'lowpass', params: { frequency: 800 } },
          { kind: 'lowpass', params: { f: 500 } }, { kind: 'highpass' }, { kind: 'reverb' },
          { kind: 'reverb', params: { delays: '80', decays: '0.5' } }, { kind: 'unknown_fx', params: { x: 1 } }
        ] }
    ]
  }.freeze

  module_function

  def check_validators(test, ref)
    check_row_group(test, ref[:sanitizePaths]) { |row| API.sanitize_audio_path(row[:value], row[:label]) }
    check_row_group(test, ref[:channelIds]) { |row| API.assert_safe_channel_id(row[:value]) }
    check_row_group(test, ref[:formats]) { |row| API.assert_allowed_audio_format(row[:value]) }
    check_ffmpeg_cases(test, ref[:ffmpegCases])
  end

  def check_ffmpeg_cases(test, rows)
    check_row_group(test, rows) { |row| API.build_ffmpeg_args(row[:session], row[:options], row[:outputPath]) }
  end

  def check_row_group(test, rows, &block)
    rows.each { |row| test.assert_equal(row[:res], D.capture { block.call(row) }) }
  end

  def check_media_paths(test, ref, dirs)
    ref[:mediaPathCases].each do |row|
      src = expand_token(row[:src], dirs)
      root = expand_token(row[:root], dirs)
      actual = D.normalize_deep(D.capture { API.resolve_media_source(src, root, 'audioUrl') }, dirs)
      test.assert_equal(row[:res], actual)
    end
  end

  def expand_token(str, dirs)
    dirs.reduce(str.dup) { |acc, (token, path)| acc.gsub(token, path) }
  end

  def run_render_suite(work, dirs)
    API.audio_job_store = nil
    API.reset_job_store
    Molecule::Queue.provider = D::MockQueue.new
    job1 = API.render_audio(SAMPLE_SESSION, { format: 'mp3' })
    job2 = API.render_audio(SAMPLE_SESSION, { format: 'flac', outputPath: File.join(work, 'custom.flac'),
                                              queueName: 'special-q' })
    D.normalize_deep(collect_render_summary(job1, job2), dirs)
  end

  def collect_render_summary(job1, job2)
    base = { job1Status: job1[:status], job1Format: job1[:format], job1Queue: job1[:queueName],
             job1Options: job1[:options], job2Output: job2[:outputPath], job2Queue: job2[:queueName] }
    base.merge(collect_cancel_and_errors(job1[:id]))
  end

  def collect_cancel_and_errors(job_id)
    cancels = { cancel1: API.cancel_render?(job_id), cancel1Again: API.cancel_render?(job_id),
                cancelMissing: API.cancel_render?('missing-id'),
                status1Status: API.get_render_status(job_id)&.dig(:status),
                jobIdsCount: API.list_job_ids.length }
    errs = render_error_cases.map { |sess, opts| D.capture { API.render_audio(sess, opts) } }
    fail_err, after_rb = rollback_case
    cancels.merge(renderErrResults: errs, failQueueErr: fail_err, idsAfterRollback: after_rb)
  end

  def render_error_cases
    [[nil, {}], [{ duration: 1, channels: 'nope' }, {}], [{ duration: -1, channels: [] }, {}],
     [{ duration: 1, channels: [{ id: '', clips: [] }] }, {}],
     [{ duration: 1, channels: [{ id: 'a', clips: 'bad' }] }, {}],
     [{ duration: 1, channels: [{ id: 'a', clips: [{ audioUrl: '/a.wav', startTime: -1, duration: 1 }] }] }, {}],
     [{ duration: 1, channels: [{ id: 'a', clips: [{ audioUrl: '/a.wav', startTime: 0, duration: -2 }] }] }, {}],
     [SAMPLE_SESSION, { format: 'aac' }], [SAMPLE_SESSION, { outputPath: "/tmp/out\n.wav" }]]
  end

  def rollback_case
    Molecule::Queue.provider = D::MockQueue.new(fail_send: true)
    API.reset_job_store
    [D.capture { API.render_audio(SAMPLE_SESSION) }, API.list_job_ids.length]
  end
end

# Spawn stub helpers for audio worker lifecycle tests.
module AudioSpawnStubs
  API = Molecule::Utilities::AudioRender
  D = MediaRenderDoubles

  module_function

  def spawn_ok(content)
    lambda do |_bin, args, _opts|
      child = D::FakeChild.new
      Thread.new do
        sleep(0.01)
        File.write(args.last, content)
        child.emit('close', 0)
      end
      child
    end
  end

  def spawn_exit(code)
    lambda do |*_args|
      child = D::FakeChild.new
      Thread.new do
        sleep(0.01)
        child.emit('close', code)
      end
      child
    end
  end

  def spawn_mid_cancel(job_id)
    lambda do |_bin, args, _opts|
      child = D::FakeChild.new
      File.write(args.last, 'discard-me')
      API.cancel_render?(job_id)
      Thread.new do
        sleep(0.01)
        child.emit('close', 0)
      end
      child
    end
  end

  def spawn_async_error(err)
    lambda do |*_args|
      child = D::FakeChild.new
      Thread.new do
        sleep(0.01)
        child.emit('error', err)
      end
      child
    end
  end
end

# Audio-render worker lifecycle parity runners.
module AudioWorkerScenarios
  API = Molecule::Utilities::AudioRender
  D = MediaRenderDoubles
  S = AudioSpawnStubs
  SESSION = AudioRenderScenarios::SAMPLE_SESSION

  module_function

  def run_worker_suite(work, dirs)
    API.audio_job_store = nil
    queue = D::MockQueue.new
    Molecule::Queue.provider = queue
    part1 = run_basic_workers(queue, work)
    part2 = run_error_and_sub_workers(queue, work)
    D.normalize_deep(part1.merge(part2).merge(env_and_desc_checks), dirs)
  end

  def run_basic_workers(queue, work)
    w_ok, content = run_ok_worker(queue, work)
    API.render_audio(SESSION, { format: 'wav', outputPath: File.join(work, 'fail.wav') })
    w_fail = API.process_audio_render_job(queue.sent.last[:body], { spawn: S.spawn_exit(2) })
    w_pre, pre_spawned = run_pre_cancel(queue, work)
    w_mid, mid_kept = run_mid_cancel(queue, work)
    { workerOk: w_ok, workerOkContent: content, workerFail: w_fail,
      workerPre: w_pre, preSpawned: pre_spawned, workerMid: w_mid, midKept: mid_kept }
  end

  def run_ok_worker(queue, work)
    out_ok = File.join(work, 'ok.wav')
    API.render_audio(SESSION, { format: 'wav', outputPath: out_ok })
    res = API.process_audio_render_job(queue.sent.last[:body], { spawn: S.spawn_ok('rendered-audio') })
    [res, File.read(out_ok)]
  end

  def run_pre_cancel(queue, work)
    job = API.render_audio(SESSION, { format: 'wav', outputPath: File.join(work, 'pre.wav') })
    API.cancel_render?(job[:id])
    spawned = false
    res = API.process_audio_render_job(queue.sent.last[:body], { spawn: lambda { |*|
      spawned = true
      D::FakeChild.new
    } })
    [res, spawned]
  end

  def run_mid_cancel(queue, work)
    path = File.join(work, 'mid.wav')
    File.write(path, 'keep-me')
    job = API.render_audio(SESSION, { format: 'wav', outputPath: path })
    res = API.process_audio_render_job(queue.sent.last[:body], { spawn: S.spawn_mid_cancel(job[:id]) })
    [res, File.read(path)]
  end

  def run_error_and_sub_workers(queue, work)
    w_sync = run_enoent_sync(queue, work)
    w_async = run_enoent_async(queue, work)
    API.render_audio(SESSION, { format: 'wav', outputPath: File.join(work, 'nostage.wav') })
    w_pub = API.process_audio_render_job(queue.sent.last[:body], { spawn: S.spawn_exit(0) })
    sub_events, sub_content = run_sub_worker(work)
    { workerEnoentSync: w_sync, workerEnoentAsync: w_async, workerPublishFail: w_pub,
      subEvents: sub_events, subContent: sub_content }
  end

  def run_enoent_sync(queue, work)
    API.render_audio(SESSION, { format: 'wav', outputPath: File.join(work, 'enoent.wav') })
    API.process_audio_render_job(queue.sent.last[:body], {
                                   ffmpegPath: '/opt/ffmpeg',
                                   spawn: ->(*_) { raise D::CodedError.new('spawn /opt/ffmpeg ENOENT', 'ENOENT') }
                                 })
  end

  def run_enoent_async(queue, work)
    API.render_audio(SESSION, { format: 'wav', outputPath: File.join(work, 'enoent2.wav') })
    API.process_audio_render_job(queue.sent.last[:body], {
                                   ffmpegPath: 'ffmpeg',
                                   spawn: S.spawn_async_error(D::CodedError.new('spawn ENOENT', 'ENOENT'))
                                 })
  end

  def run_sub_worker(work)
    events = []
    out = File.join(work, 'sub.wav')
    stop = API.start_audio_render_worker({ queueName: 'sub-q', spawn: S.spawn_ok('sub-rendered'),
                                           onJobComplete: ->(res) { events << res } })
    API.render_audio(SESSION, { format: 'wav', outputPath: out, queueName: 'sub-q' })
    stop.call
    [events, File.read(out)]
  end

  def env_and_desc_checks
    orig = ENV.fetch('FFMPEG_PATH', nil)
    paths = probe_ffmpeg_paths
    paths.merge(descEnoent: API.describe_spawn_failure(D::CodedError.new('spawn', 'ENOENT'), '/opt/ffmpeg'),
                descOther: API.describe_spawn_failure(StandardError.new('permission denied'), 'ffmpeg'))
  ensure
    orig ? ENV['FFMPEG_PATH'] = orig : ENV.delete('FFMPEG_PATH')
  end

  def probe_ffmpeg_paths
    ENV.delete('FFMPEG_PATH')
    p_def = API.resolve_ffmpeg_path
    ENV['FFMPEG_PATH'] = '/env/ffmpeg'
    { pathDefault: p_def, pathEnv: API.resolve_ffmpeg_path,
      pathExplicit: API.resolve_ffmpeg_path('/explicit/ffmpeg') }
  end
end

# Audio-render HTTP route handler parity runners.
module AudioRoutesScenarios
  API = Molecule::Utilities::AudioRender
  D = MediaRenderDoubles
  VALID_SESSION = { duration: 4,
                    channels: [{ id: 'a', clips: [{ audioUrl: 'loops/a.wav', startTime: 0, duration: 4 }] }] }.freeze

  module_function

  def run_routes_suite(media, dirs)
    API.audio_job_store = nil
    Molecule::Queue.provider = D::MockQueue.new
    ctors = [D.capture { API.create_audio_render_routes({ outputDir: '/srv/renders' }) },
             D.capture { API.create_audio_render_routes({ mediaRoot: media }) }]
    routes = API.create_audio_render_routes({ mediaRoot: media, outputDir: '/srv/renders' })
    posts, created_id = run_route_posts(routes)
    rest = run_route_reads_and_cancels(routes, created_id, media)
    D.normalize_deep({ routeCtorErrors: ctors, postResults: posts }.merge(rest), dirs)
  end

  def run_route_posts(routes)
    created_id = nil
    posts = route_post_bodies.map do |body|
      state = call_route(routes, :enqueue, { body: })
      created_id = state[:body][:id] if state[:status] == 202
      state
    end
    [posts, created_id]
  end

  def route_post_bodies
    esc = { duration: 1, channels: [{ id: 'a', clips: [{ audioUrl: 'escape.wav', startTime: 0, duration: 1 }] }] }
    bad_vol = { duration: 4, channels: [{ id: 'a', volume: 'loud', clips: VALID_SESSION[:channels][0][:clips] }] }
    [nil, { session: 'bad' }, { session: { duration: 1, channels: 'bad' } },
     { session: VALID_SESSION, options: 'bad' }, { session: VALID_SESSION, options: { format: 'hls' } },
     { session: VALID_SESSION, options: { sampleRate: 'fast' } }, { session: bad_vol }, { session: esc },
     { session: VALID_SESSION, options: { format: 'flac', outputPath: '../../evil.html', queueName: 'other',
                                          allowRemoteSources: true } }]
  end

  def run_route_reads_and_cancels(routes, created_id, media)
    v_routes = API.create_audio_render_routes({ mediaRoot: media, outputDir: '/srv/renders',
                                                validate: ->(*_) { raise 'forbidden session' } })
    reads = { statusMissing: call_route(routes, :status, { params: {} }),
              statusUnknown: call_route(routes, :status, { params: { id: 'nope' } }),
              statusFound: call_route(routes, :status, { params: { id: created_id } }) }
    reads.merge(cancelMissing: call_route(routes, :cancel, { params: {} }),
                cancelUnknown: call_route(routes, :cancel, { params: { id: 'nope' } }),
                cancelOk: call_route(routes, :cancel, { params: { id: created_id } }),
                cancelConflict: call_route(routes, :cancel, { params: { id: created_id } }),
                validateRes: call_route(v_routes, :enqueue, { body: { session: VALID_SESSION } }))
  end

  def call_route(routes, name, req)
    res, state = D.make_response
    routes.public_send(name, req, res)
    state
  end
end

# Video-render validators, config, and enqueue parity runners.
module VideoRenderScenarios
  API = Molecule::Utilities::VideoRender
  D = MediaRenderDoubles

  BASE_TIMELINE = {
    duration: 10, resolution: { width: 1920, height: 1080 }, fps: 30,
    tracks: [
      { id: 'v0', kind: 'video',
        clips: [{ id: 'c0', source: '/uploads/intro.mp4', start: 0, duration: 5 },
                { id: 'c1', source: '/uploads/main.mp4', start: 5, duration: 5, sourceStart: 2 }],
        effects: [{ id: 'fx0', kind: 'fade-in', start: 0, duration: 1 }] }
    ]
  }.freeze

  module_function

  def check_pure_functions(test, ref)
    check_group(test, ref[:safePaths]) { |row| API.assert_safe_path(expand_long(row[:value]), 'x') }
    check_group(test, ref[:dims]) { |row| API.assert_even_dimension(row[:value], 'dim') }
    check_filters_and_argv(test, ref)
    check_progress_cases(test, ref[:progressCases])
  end

  def check_filters_and_argv(test, ref)
    check_group(test, ref[:effects]) { |row| API.effect_to_filter(row[:effect]) }
    check_group(test, ref[:argvCases]) { |row| API.build_ffmpeg_args(row[:msg]) }
  end

  def expand_long(val) = val == '<LONG>' ? "/#{'a' * 2048}" : val

  def check_group(test, rows, &block)
    rows.each { |row| test.assert_equal(row[:res], D.capture { block.call(row) }) }
  end

  def check_progress_cases(test, rows)
    rows.each do |row|
      actual = API.parse_ffmpeg_progress_seconds(row[:chunk])
      row[:sec].nil? ? test.assert_nil(actual) : test.assert_equal(row[:sec], actual)
    end
  end

  def check_ffmpeg_config(test, ref)
    orig = ENV.fetch('FFMPEG_PATH', nil)
    API.ffmpeg_binary_path = nil
    ENV.delete('FFMPEG_PATH')
    test.assert_equal(ref[:ffmpegConfig], collect_ffmpeg_config)
  ensure
    API.ffmpeg_binary_path = nil
    orig ? ENV['FFMPEG_PATH'] = orig : ENV.delete('FFMPEG_PATH')
  end

  def collect_ffmpeg_config
    bin_def = API.ffmpeg_binary_path
    ENV['FFMPEG_PATH'] = '/env/bin/ffmpeg'
    bin_env = API.ffmpeg_binary_path
    API.ffmpeg_binary_path = '/explicit/ffmpeg'
    bin_exp = API.ffmpeg_binary_path
    API.ffmpeg_binary_path = nil
    { binDefault: bin_def, binEnv: bin_env, binExplicit: bin_exp,
      spawnErrEnoent: API.to_actionable_spawn_error(D::CodedError.new('spawn', 'ENOENT'), '/bin/ffmpeg').message,
      spawnErrOther: API.to_actionable_spawn_error(StandardError.new('perm'), 'ffmpeg').message }
  end

  def run_render_suite(dirs)
    API.job_store = nil
    queue = D::MockQueue.new
    Molecule::Queue.provider = queue
    job1 = API.render_video(BASE_TIMELINE, { outputPath: '/tmp/out.mp4' })
    job2 = API.render_video(BASE_TIMELINE, { outputPath: '/tmp/out.webm', format: 'webm',
                                             jobId: 'vrj_explicit', queueName: 'custom-vq' })
    dup = D.capture { API.render_video(BASE_TIMELINE, { outputPath: '/tmp/out.mp4', jobId: 'vrj_explicit' }) }
    D.normalize_deep(collect_render_data(queue, job1, job2, dup), dirs)
  end

  def collect_render_data(queue, job1, job2, dup)
    head = { j1: job1, j2: job2, sent1Codec: queue.sent[0][:body][:options][:codec],
             sent2Codec: queue.sent[1][:body][:options][:codec], dupErr: dup }
    head.merge(collect_status_and_cancels(job1[:jobId]))
  end

  def collect_status_and_cancels(job_id)
    { s1: API.get_render_status(job_id), sUnknown: API.get_render_status('vrj_unknown'),
      sEmpty: D.capture { API.get_render_status('') }, c1: API.cancel_render(job_id),
      c1Again: API.cancel_render(job_id), cUnknown: API.cancel_render('vrj_unknown') }
  end
end

# Video-render worker lifecycle parity runners.
module VideoWorkerScenarios
  API = Molecule::Utilities::VideoRender
  D = MediaRenderDoubles

  module_function

  def run_worker_suite(work, dirs)
    out1 = File.join(work, 'v1.mp4')
    msg = worker_message(out1)
    D.normalize_deep(run_worker_ok(msg, out1).merge(run_worker_errors(msg)), dirs)
  end

  def worker_message(out_path)
    { jobId: 'vrj_w1',
      timeline: { duration: 4, resolution: { width: 1280, height: 720 }, fps: 30,
                  tracks: [{ id: 'v0', kind: 'video',
                             clips: [{ id: 'c0', source: '/uploads/x.mp4', start: 0, duration: 4 }] }] },
      options: { outputPath: out_path, format: 'mp4', codec: 'libx264' } }
  end

  def run_worker_ok(msg, out1)
    store = API.create_memory_job_store
    captured = nil
    mid_progress = nil
    w_ok = API.process_render_job(msg, { jobStore: store, ffmpegRunner: lambda { |argv|
      captured = argv.dup
      File.write(argv.last, 'vid-data')
      spawn_progress_child(store) { |prog| mid_progress = prog }
    } })
    { capturedArgv: captured, midProgress: mid_progress, wOk: w_ok, out1Content: File.read(out1) }
  end

  def spawn_progress_child(store)
    child = D::FakeChild.new
    Thread.new do
      sleep(0.01)
      child.stderr.emit_data('frame=60 time=00:00:02.00')
      yield store.get('vrj_w1')&.dig(:progress)
      child.emit('close', 0)
    end
    child
  end

  def run_worker_errors(msg)
    w_fail = API.process_render_job(msg, { jobStore: API.create_memory_job_store, ffmpegRunner: runner_close(1) })
    w_err = API.process_render_job(msg, { jobStore: API.create_memory_job_store,
                                          ffmpegRunner: runner_err(StandardError.new('ENOENT: missing')) })
    w_pre, pre_ran = run_worker_pre(msg)
    bad_msg = msg.merge(options: msg[:options].merge(outputPath: '/tmp/$(evil)'))
    w_bad = API.process_render_job(bad_msg, { jobStore: API.create_memory_job_store,
                                              ffmpegRunner: ->(_) { D::FakeChild.new } })
    { wFail: w_fail, wSpawnErr: w_err, wPre: w_pre, preRan: pre_ran, wBad: w_bad }
  end

  def run_worker_pre(msg)
    store = API.create_memory_job_store
    store.set('vrj_w1', { status: 'cancelled' })
    ran = false
    res = API.process_render_job(msg, { jobStore: store, ffmpegRunner: lambda { |_|
      ran = true
      D::FakeChild.new
    } })
    [res, ran]
  end

  def runner_close(code)
    lambda do |_|
      child = D::FakeChild.new
      Thread.new do
        sleep(0.01)
        child.emit('close', code)
      end
      child
    end
  end

  def runner_err(err)
    lambda do |_|
      child = D::FakeChild.new
      Thread.new do
        sleep(0.01)
        child.emit('error', err)
      end
      child
    end
  end
end

# Video-render HTTP handler parity runners.
module VideoHandlerScenarios
  API = Molecule::Utilities::VideoRender
  D = MediaRenderDoubles

  module_function

  def run_handlers_suite(media, dirs)
    API.job_store = nil
    queue = D::MockQueue.new
    Molecule::Queue.provider = queue
    ctors = [D.capture { API.create_enqueue_render_handler({ outputDir: '/srv/renders' }) },
             D.capture { API.create_enqueue_render_handler({ mediaRoot: media }) }]
    posts, job_id = run_handler_posts(media)
    D.normalize_deep(collect_handler_data(ctors, posts, queue.sent.last, job_id), dirs)
  end

  def run_handler_posts(media)
    enqueue = API.create_enqueue_render_handler({ mediaRoot: media, outputDir: '/srv/renders' })
    job_id = nil
    posts = handler_post_bodies.map do |body|
      state = invoke_handler(enqueue, { body: })
      job_id = state[:body][:jobId] if state[:status] == 202
      state
    end
    [posts, job_id]
  end

  def handler_post_bodies
    tl = { duration: 4, resolution: { width: 1280, height: 720 }, fps: 30,
           tracks: [{ id: 'v0', kind: 'video', clips: [{ id: 'c0', source: 'clips/a.mp4', start: 0, duration: 4 }] }] }
    esc_tl = tl.merge(tracks: [{ id: 'v0', kind: 'video',
                                 clips: [{ id: 'c0', source: 'escape.mp4', start: 0, duration: 4 }] }])
    [nil, { options: {} }, { timeline: tl, options: 'bad' }, { timeline: tl, options: { format: 'hls' } },
     { timeline: tl, options: { codec: 'evil' } }, { timeline: esc_tl },
     { video: tl, options: { format: 'webm', outputPath: '../../evil.html', jobId: 'vrj_bad',
                             queueName: 'bad', allowRemoteSources: true } }]
  end

  def collect_handler_data(ctors, posts, sent, job_id)
    head = { handlerCtorErrors: ctors, hPosts: posts, hSentQueue: sent[:queueName],
             hSentOutput: sent.dig(:body, :options, :outputPath),
             hSentSource: sent.dig(:body, :timeline, :tracks, 0, :clips, 0, :source),
             hSentAllowRemote: sent.dig(:body, :options, :allowRemoteSources) }
    head.merge(collect_handler_reads(job_id))
  end

  def collect_handler_reads(job_id)
    get_s = API.create_get_render_status_handler
    cancel = API.create_cancel_render_handler
    { hStatusMissing: invoke_handler(get_s, { params: {} }),
      hStatusUnknown: invoke_handler(get_s, { params: { id: 'vrj_nope' } }),
      hStatusFound: invoke_handler(get_s, { params: { id: job_id } }),
      hCancelMissing: invoke_handler(cancel, { params: {} }),
      hCancelUnknown: invoke_handler(cancel, { params: { id: 'vrj_nope' } }),
      hCancelOk: invoke_handler(cancel, { params: { id: job_id } }) }
  end

  def invoke_handler(handler, req)
    res, state = D.make_response
    handler.call(req, res)
    state
  end
end

# Parity contract tests for @molecule/api-audio-render and @molecule/api-video-render.
class MediaRenderTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/media_render.mjs'))
  raise 'Published media render packages unavailable' unless status.success?

  REF = JSON.parse(raw.force_encoding(Encoding::UTF_8), symbolize_names: true)

  AUDIO_SPEC = { files: %w[drums.wav lead-a.wav lead-b.wav loops/a.wav], secret: 'secret.wav',
                 alias_target: 'drums.wav', escape: 'escape.wav', alias_name: 'alias.wav' }.freeze
  VIDEO_SPEC = { files: %w[x.mp4 clips/a.mp4], secret: 'secret.mp4',
                 alias_target: 'x.mp4', escape: 'escape.mp4', alias_name: 'alias.mp4' }.freeze

  def teardown
    Molecule::Bond.reset
    Molecule::Utilities::AudioRender.audio_job_store = nil
    Molecule::Utilities::VideoRender.job_store = nil
    Molecule::Utilities::VideoRender.ffmpeg_runner = nil
    Molecule::Utilities::VideoRender.ffmpeg_binary_path = nil
  end

  def test_audio_render
    ref = REF.fetch(:audio)
    AudioRenderScenarios.check_validators(self, ref)
    MediaRenderDoubles.with_fixture_dirs(AUDIO_SPEC) do |media, _out, work, dirs|
      AudioRenderScenarios.check_media_paths(self, ref, dirs)
      assert_equal ref[:render], AudioRenderScenarios.run_render_suite(work, dirs)
      assert_equal ref[:worker], AudioWorkerScenarios.run_worker_suite(work, dirs)
      assert_equal ref[:routes], AudioRoutesScenarios.run_routes_suite(media, dirs)
    end
  end

  def test_video_render
    ref = REF.fetch(:video)
    VideoRenderScenarios.check_pure_functions(self, ref)
    VideoRenderScenarios.check_ffmpeg_config(self, ref)
    MediaRenderDoubles.with_fixture_dirs(VIDEO_SPEC) do |media, _out, work, dirs|
      assert_equal ref[:render], VideoRenderScenarios.run_render_suite(dirs)
      assert_equal ref[:worker], VideoWorkerScenarios.run_worker_suite(work, dirs)
      assert_equal ref[:handlers], VideoHandlerScenarios.run_handlers_suite(media, dirs)
    end
  end
end
