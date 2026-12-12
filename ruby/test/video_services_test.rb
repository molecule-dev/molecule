# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require 'jwt'
require_relative '../lib/molecule/providers/video/zoom'
require_relative '../lib/molecule/providers/video/daily_co'
require_relative '../lib/molecule/providers/video/livekit'

# Mock transport and JWT/payload normalizers for video service parity tests.
module VideoServicesSupport
  LIVEKIT_SECRET = 'super-secret-value-32chars-long!!'

  # Mock Molecule::HTTP client recording REST calls and returning queued responses.
  class MockHttp
    attr_reader :calls

    def initialize(replies, jwt_secret: nil)
      @replies = replies.dup
      @jwt_secret = jwt_secret
      @calls = []
    end

    def get(url, **) = request(url, **, method: 'GET')
    def post(url, body = nil, **) = request(url, **, method: 'POST', body:)

    def request(url, **options)
      record(url, options)
      deliver(@replies.shift || { status: 200, body: {} })
    end

    private

    def record(url, options)
      headers = options.fetch(:headers, {}).transform_keys { |k| k.to_s.downcase.to_sym }
      method = options.fetch(:method, 'GET').to_s.upcase
      body = options[:body]
      @calls << (@jwt_secret ? twirp_entry(url, method, headers, body) : rest_entry(url, method, headers, body))
    end

    def rest_entry(url, method, headers, body) = { url:, method:, headers:, body: }

    def twirp_entry(url, method, headers, body)
      token = headers[:authorization].to_s.delete_prefix('Bearer ')
      payload, = JWT.decode(token, @jwt_secret, true, algorithm: 'HS256')
      claims = JSON.parse(JSON.generate(payload), symbolize_names: true)
      { url:, method:, body: body ? JSON.parse(body, symbolize_names: true) : nil,
        authIss: claims[:iss], authVideo: claims[:video] }
    end

    def deliver(reply)
      status = reply[:status] || 200
      return { status: 204, data: '', headers: {} } if status == 204

      res = build_response(reply, status)
      return res if status.between?(200, 299)

      raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response: res)
    end

    def build_response(reply, status)
      raw = reply[:body].is_a?(String) ? reply[:body] : JSON.generate(reply[:body] || {})
      { status:, statusText: reply[:statusText] || '', data: raw,
        headers: reply[:headers] || { 'content-type' => 'application/json' } }
    end
  end

  module_function

  def normalize(value)
    case value
    when Time then value.utc.iso8601(3)
    when Array then value.map { |item| normalize(item) }
    when Hash then value.transform_values { |val| normalize(val) }
    else value
    end
  end

  def decode_lk_token(token, expect_sub:)
    payload, header = JWT.decode(token, LIVEKIT_SECRET, true, algorithm: 'HS256')
    claims = JSON.parse(JSON.generate(payload), symbolize_names: true)
    sub = expect_sub ? claims[:sub] : '<UUID>'
    { alg: header['alg'], iss: claims[:iss], sub:, name: claims[:name],
      video: claims[:video], ttl: claims[:exp] - claims[:nbf] }
  end

  def decode_room_token(room)
    payload, header = JWT.decode(room[:token], LIVEKIT_SECRET, true, algorithm: 'HS256')
    claims = JSON.parse(JSON.generate(payload), symbolize_names: true)
    room.merge(token: { alg: header['alg'], iss: claims[:iss], video: claims[:video],
                        ttl: claims[:exp] - claims[:nbf] })
  end

  def zoom_target(base, cfg, user, name)
    return user if name == 'user_token_mode'
    return Molecule::Providers::Video::Zoom.new(**cfg, clientSecret: 'wrong') if name == 'oauth_fail_401'
    return Molecule::Providers::Video::Zoom.new(**cfg) if name == 'oauth_no_token'

    base
  end
end

class VideoServicesTest < Minitest::Test
  Video = Molecule::Providers::Video
  Support = VideoServicesSupport
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/video_services.mjs'))
  raise 'Published video providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  METHODS = {
    'createMeeting' => :create_meeting, 'getMeeting' => :get_meeting,
    'updateMeeting' => :update_meeting, 'deleteMeeting' => :delete_meeting,
    'listMeetings' => :list_meetings, 'createRoom' => :create_room,
    'deleteRoom' => :delete_room, 'getRoom' => :get_room,
    'createMeetingToken' => :create_meeting_token, 'listRecordings' => :list_recordings
  }.freeze

  def teardown
    Molecule::Bond.reset
  end

  def test_video_meetings_zoom
    clock = [1_700_000_000_000]
    cfg = { accountId: 'acc-1', clientId: 'cid-1', clientSecret: 'csec-1',
            baseUrl: 'https://zoom.test/v2/', oauthUrl: 'https://zoom.test/oauth/token', now: -> { clock[0] } }
    base = Video::Zoom.new(**cfg)
    user = Video::Zoom.new(baseUrl: 'https://zoom.test/v2', accessToken: -> { 'user-tok-9' })
    REF.fetch(:zoom).each { |row| verify_zoom(row, clock, base, cfg, user) }
  end

  def test_video_rooms_daily_co
    provider = Video::DailyCo.new(apiKey: 'daily-key-1', baseUrl: 'https://daily.test/v1/')
    REF.fetch(:dailyCo).each { |row| verify_daily(provider, row) }
  end

  def test_video_rooms_livekit
    cfg = { host: 'wss://lk.example.test/', apiKey: 'lk-key', apiSecret: Support::LIVEKIT_SECRET }
    base = Video::LiveKit.new(**cfg)
    rec = Video::LiveKit.new(**cfg, recordingEgress: ->(room) { { room: { roomName: room } } })
    REF.fetch(:livekit).each { |row| verify_livekit(row[:name] == 'create_rec_with_egress' ? rec : base, row) }
  end

  private

  def verify_zoom(row, clock, base, cfg, user)
    clock[0] += row[:advanceMs]
    return verify_ctor(Video::Zoom, row) if row[:op] == 'ctor'

    target = Support.zoom_target(base, cfg, user, row[:name])
    verify_rest(target, row)
  end

  def verify_daily(provider, row)
    return verify_ctor(Video::DailyCo, row) if row[:op] == 'ctor'

    verify_rest(provider, row)
  end

  def verify_ctor(klass, row)
    outcome = begin
      klass.new(**row[:args][0])
      { result: :ok }
    rescue StandardError => e
      { error: e.message }
    end
    assert_equal row[:outcome], outcome, row[:name]
  end

  def verify_rest(target, row)
    mock = Support::MockHttp.new(row[:replies])
    Molecule::HTTP.client = mock
    outcome = invoke_simple(target, row)
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], outcome, row[:name]
  end

  def invoke_simple(target, row)
    { result: Support.normalize(target.public_send(METHODS.fetch(row[:op]), *row[:args])) }
  rescue StandardError => e
    { error: e.message }
  end

  def verify_livekit(target, row)
    return verify_ctor(Video::LiveKit, row) if row[:op] == 'ctor'

    mock = Support::MockHttp.new(row[:replies], jwt_secret: Support::LIVEKIT_SECRET)
    Molecule::HTTP.client = mock
    outcome = invoke_livekit(target, row)
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], outcome, row[:name]
  end

  def invoke_livekit(target, row)
    res = target.public_send(METHODS.fetch(row[:op]), *row[:args])
    { result: project_livekit(row, res) }
  rescue StandardError => e
    { error: e.message }
  end

  def project_livekit(row, res)
    if row[:op] == 'createMeetingToken'
      return Support.decode_lk_token(res, expect_sub: !row[:args][1]&.dig(:userName).nil?)
    end

    return Support.decode_room_token(Support.normalize(res)) if row[:op] == 'createRoom' && res[:token]

    Support.normalize(res)
  end
end
