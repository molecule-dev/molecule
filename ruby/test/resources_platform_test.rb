# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/providers/notification_center'
require_relative '../lib/molecule/resources/platform/registry'

# Shared test harness helpers for 1:1 npm parity comparisons.
module PlatformTestHelpers
  P = Molecule::Resources::Platform

  module_function

  def with_sqlite(*ddls)
    pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(pool)
    ddls.each { |sql| pool.query(sql) }
    yield pool
  ensure
    pool&.close
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def call_handler(handler, opts = {}, locals = {})
    req = P::Request.new(**opts)
    res = P::Response.new(locals:)
    handler.call(req, res)
    { 'status' => res.status_code, 'headers' => res.headers, 'data' => res.body, 'chunks' => res.chunks }
  end

  def hit(mod, action, opts = {}, locals = {}) = call_handler(mod.method(action), opts, locals)
  def hit_sd(mod, action, opts = {}, locals = {}) = status_data(hit(mod, action, opts, locals))
  def status_data(result) = { 'status' => result['status'], 'data' => result['data'] }
  def json_roundtrip(obj) = JSON.parse(JSON.generate(obj))
  def norm_routes(routes) = json_roundtrip(routes)

  def strip_sse(chunks)
    chunks.map do |chunk|
      parsed = JSON.parse(chunk.sub(/\Adata: /, '').strip)
      parsed['id'] = '<UUID>' if parsed['type'] == 'conversation'
      parsed
    end
  end

  def strip_msgs(msgs) = msgs.map { |m| m.except('timestamp') }
  def strip_version(ver) = ver.except('id', 'createdAt')
  def strip_activity(act) = act.except('id', 'createdAt')
end

# Synthetic pricing fixtures and multiplier checks for @molecule/api-resource-ai-models.
module AiModelsPricingScenario
  M = Molecule::Resources::Platform::AiModels
  H = PlatformTestHelpers
  BEFORE_AT = Time.iso8601('2026-05-31T23:59:59.000Z')
  EXACT_AT = Time.iso8601('2026-06-01T00:00:00.000Z')

  module_function

  def build_synthetic
    base_synthetic.merge('scheduledPricing' => scheduled_synthetic)
  end

  def base_synthetic
    synthetic_meta.merge(
      'inputPricePerMTok' => 1, 'outputPricePerMTok' => 2, 'cacheReadPricePerMTok' => 0.1,
      'cacheWritePricePerMTok' => 1, 'regions' => %w[cn us],
      'regionPricing' => { 'us' => { 'inputPricePerMTok' => 3, 'outputPricePerMTok' => 6 } },
      'peakPricing' => { 'windows' => [{ 'startMinuteUtc' => 1380, 'endMinuteUtc' => 120, 'daysOfWeekUtc' => [5] }],
                         'multiplier' => 2, 'excludedDatesUtc' => ['2026-10-02'] },
      'longContextPricing' => { 'aboveInputTokens' => 100_000, 'inputPricePerMTok' => 5, 'outputPricePerMTok' => 10,
                                'cacheReadPricePerMTok' => 0.5, 'cacheWritePricePerMTok' => 5 },
      'knowledgeCutoff' => '2026-01-01'
    )
  end

  def synthetic_meta
    { 'id' => 'test-sched', 'provider' => 'deepseek', 'label' => 'Test Sched', 'description' => 'Scheduled test model',
      'contextWindow' => 128_000, 'maxOutputTokens' => 8192, 'supportsThinking' => false, 'thinkingBudgetTokens' => 0,
      'thinkingConfigurable' => false, 'supportsVision' => false, 'supportsPromptCaching' => true,
      'supportsTools' => true }
  end

  def scheduled_synthetic
    { 'effectiveFrom' => '2026-06-01T00:00:00.000Z', 'inputPricePerMTok' => 1.5, 'outputPricePerMTok' => 3,
      'cacheReadPricePerMTok' => 0.15, 'cacheWritePricePerMTok' => 1.5,
      'peakPricing' => { 'windows' => [], 'multiplier' => 1 },
      'longContextPricing' => { 'aboveInputTokens' => 100_000, 'inputPricePerMTok' => 7.5, 'outputPricePerMTok' => 15,
                                'cacheReadPricePerMTok' => 0.75, 'cacheWritePricePerMTok' => 7.5 } }
  end

  def pricing_checks(syn)
    bad = syn.merge('scheduledPricing' => syn['scheduledPricing'].merge('effectiveFrom' => 'not-a-date'))
    base_pricing_checks(syn, bad).merge(band_pricing_checks(syn))
  end

  def base_pricing_checks(syn, bad_sched)
    { 'beforeBase' => M.effective_base_rates(syn, BEFORE_AT), 'exactBase' => M.effective_base_rates(syn, EXACT_AT),
      'badDateBase' => M.effective_base_rates(bad_sched, EXACT_AT),
      'beforePeak' => M.effective_peak_pricing(syn, BEFORE_AT), 'exactPeak' => M.effective_peak_pricing(syn, EXACT_AT),
      'beforeLong' => M.effective_long_context_pricing(syn, BEFORE_AT),
      'exactLong' => M.effective_long_context_pricing(syn, EXACT_AT),
      'projectedBefore' => M.with_effective_pricing(syn, BEFORE_AT),
      'projectedExact' => M.with_effective_pricing(syn, EXACT_AT) }
  end

  def band_pricing_checks(syn)
    { 'regionUsRates' => M.model_region_rates(syn, 'us', BEFORE_AT, 200_000),
      'cnShortRates' => M.model_region_rates(syn, 'cn', BEFORE_AT, 100_000),
      'cnLongBefore' => M.model_region_rates(syn, 'cn', BEFORE_AT, 100_001),
      'cnLongExact' => M.model_region_rates(syn, 'cn', EXACT_AT, 100_001),
      'catalogLongCtx' => catalog_long_ctx }
  end

  def catalog_long_ctx
    lc = M::MODELS.find { |m| m['longContextPricing'] }
    return nil unless lc

    threshold = lc['longContextPricing']['aboveInputTokens']
    { 'id' => lc['id'], 'atThreshold' => M.model_region_rates(lc, nil, BEFORE_AT, threshold),
      'aboveThreshold' => M.model_region_rates(lc, nil, BEFORE_AT, threshold + 1) }
  end

  def multiplier_checks(syn)
    no_sched = syn.except('scheduledPricing')
    { 'undef' => mult(nil, '2026-05-29T23:30:00.000Z'), 'usOverride' => mult(syn, '2026-05-29T23:30:00.000Z', 'us'),
      'friPeak' => mult(syn, '2026-05-29T23:30:00.000Z', 'cn'),
      'satTail' => mult(syn, '2026-05-30T00:30:00.000Z', 'cn'),
      'sunOff' => mult(syn, '2026-05-31T00:30:00.000Z', 'cn'),
      'afterScheduledEnd' => mult(syn, '2026-06-05T23:30:00.000Z', 'cn'),
      'holidayPeak' => mult(no_sched, '2026-10-02T23:30:00.000Z', 'cn'),
      'holidayTail' => mult(no_sched, '2026-10-03T00:30:00.000Z', 'cn') }
  end

  def mult(model, iso, region = nil) = M.price_multiplier_at(model, Time.iso8601(iso), region)
end

# Catalog lookup and HTTP handler checks for @molecule/api-resource-ai-models.
module AiModelsScenario
  M = Molecule::Resources::Platform::AiModels
  H = PlatformTestHelpers
  P = AiModelsPricingScenario

  module_function

  def run
    syn = P.build_synthetic
    available = M.get_available_models(%w[anthropic deepseek]).map { |m| m['id'] }
    { 'routes' => H.norm_routes(M::ROUTES), 'modelCount' => M::MODELS.length, 'modelIds' => M::MODEL_IDS.to_a.sort,
      'selectableChecks' => selectable_checks, 'getModel' => lookup_checks, 'resolveSelectable' => resolve_checks,
      'byProvider' => provider_checks, 'available' => available,
      'regions' => region_checks(syn), 'pricing' => P.pricing_checks(syn),
      'multipliers' => P.multiplier_checks(syn), 'http' => http_checks }
  end

  def sample_models
    [M::MODELS.find { |m| M.selectable_model?(m) }, M::MODELS.find { |m| m['disabled'] },
     M::MODELS.find { |m| m['supersededBy'] }]
  end

  def selectable_checks
    sel, dis, sup = sample_models
    { 'selectable' => M.is_selectable_model(sel), 'disabled' => dis ? M.is_selectable_model(dis) : nil,
      'superseded' => sup ? M.is_selectable_model(sup) : nil }
  end

  def lookup_checks
    sel, dis, sup = sample_models
    { 'selectable' => M.get_model(sel['id'])&.fetch('id'),
      'disabled' => dis ? M.get_model(dis['id'])&.fetch('id') : nil,
      'superseded' => sup ? M.get_model(sup['id'])&.fetch('id') : nil, 'unknown' => M.get_model('does-not-exist') }
  end

  def resolve_checks
    sel, dis, sup = sample_models
    { 'selectable' => M.resolve_selectable_model_id(sel['id']),
      'superseded' => sup ? M.resolve_selectable_model_id(sup['id']) : nil,
      'disabled' => dis ? M.resolve_selectable_model_id(dis['id']) : nil,
      'unknown' => M.resolve_selectable_model_id('does-not-exist') }
  end

  def provider_checks
    { 'anthropic' => M.get_models_by_provider('anthropic').map { |m| m['id'] },
      'deepseek' => M.get_models_by_provider('deepseek').map { |m| m['id'] } }
  end

  def region_checks(syn)
    { 'defaultCn' => M.effective_model_region(syn), 'validUs' => M.effective_model_region(syn, 'us'),
      'invalidEu' => M.effective_model_region(syn, 'eu'),
      'emptyList' => M.effective_model_region(syn.merge('regions' => [])),
      'undefinedModel' => M.effective_model_region(nil), 'catalogRegionModel' => catalog_region_check }
  end

  def catalog_region_check
    reg = M::MODELS.find { |m| m['regionPricing'].is_a?(Hash) && !m['regionPricing'].empty? }
    return nil unless reg

    first_key = reg['regionPricing'].keys.first
    { 'id' => reg['id'], 'defaultRegion' => M.effective_model_region(reg),
      'ratesDefault' => M.model_region_rates(reg, nil, P::BEFORE_AT),
      'ratesOverride' => M.model_region_rates(reg, first_key, P::BEFORE_AT) }
  end

  def http_checks
    Molecule::Bond.unbond_all('ai')
    unauth = H.hit_sd(M, :list)
    empty = H.hit_sd(M, :list, {}, { session: { userId: 'u1' } })
    { 'unauth' => unauth, 'empty' => empty, 'bonded' => bonded_http_check }
  end

  def bonded_http_check
    Molecule::Bond.bond('ai', 'anthropic', { name: 'anthropic' })
    Molecule::Bond.bond('ai', 'openai', { name: 'openai' })
    bonded = H.hit(M, :list, {}, { session: { userId: 'u1' } })
    Molecule::Bond.unbond_all('ai')
    { 'status' => bonded['status'], 'ids' => bonded['data']['models'].map { |m| m['id'] } }
  end
end

# Scenario runner for @molecule/api-resource-api-key.
module ApiKeyScenario
  K = Molecule::Resources::Platform::ApiKey
  H = PlatformTestHelpers
  DDL = <<~SQL
    CREATE TABLE api_keys (id TEXT PRIMARY KEY,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
      user_id TEXT NOT NULL, name TEXT NOT NULL, hashed_token TEXT UNIQUE NOT NULL,
      masked TEXT NOT NULL, scopes JSONB NOT NULL DEFAULT '[]',
      last_used_at TEXT, expires_at TEXT, revoked_at TEXT, version INTEGER NOT NULL DEFAULT 1)
  SQL

  module_function

  def run
    H.with_sqlite(DDL) do
      created = create_primary
      expired = K.create_api_key(user_id: 'user-2', name: 'Old Key', expires_at: Time.at(0).utc)
      { 'constants' => constants_trace, 'masks' => mask_traces, 'comparisons' => compare_traces,
        'created' => created_trace(created), 'verify' => verify_trace(created, expired),
        'rotate' => rotate_trace(created) }
    end
  end

  def create_primary
    K.create_api_key(user_id: 'user-1', name: 'CI Key', prefix: 'sk_live_', scopes: %w[read write],
                     expires_at: Time.iso8601('2099-01-02T03:04:05.321Z'))
  end

  def constants_trace
    { 'defaultPrefix' => K::DEFAULT_PREFIX, 'plaintextBytes' => K::PLAINTEXT_BYTES,
      'maskedTailLength' => K::MASKED_TAIL_LENGTH, 'resource' => H.json_roundtrip(K::RESOURCE) }
  end

  def mask_traces
    [['hi', nil], ['sk_live_DEMO1234', nil], ['pat_test_ABC_def', nil], ['no-prefix', nil],
     %w[sk_live_DEMO1234 custom_]].map do |val, prefix|
      [val, prefix, K.mask_plaintext_token(val, prefix), K.hash_plaintext_token(val)]
    end
  end

  def compare_traces
    [['', ''], %w[abc abc], ['a', "a\0"], %w[abc abd], %w[é é]].map { |a, b| [a, b, K.constant_time_equal(a, b)] }
  end

  def created_trace(created)
    key = created[:apiKey]
    { 'prefixMatch' => /\Ask_live_[\w-]{43}\z/.match?(created[:plaintext]),
      'maskedPrefix' => key[:masked].start_with?('sk_live_…'), 'maskedLen' => key[:masked].length,
      'user_id' => key[:user_id], 'name' => key[:name], 'scopes' => key[:scopes],
      'expires_at' => key[:expires_at]&.iso8601(3), 'revoked_at' => key[:revoked_at],
      'last_used_at' => key[:last_used_at], 'version' => key[:version] }
  end

  def verify_trace(created, expired)
    valid = K.verify_api_key(created[:plaintext])
    K.record_api_key_use(created[:apiKey][:id])
    after_use = K.verify_api_key(created[:plaintext])
    { 'validIdMatches' => valid&.fetch(:id) == created[:apiKey][:id],
      'expired' => K.verify_api_key(expired[:plaintext]), 'missing' => K.verify_api_key('sk_nope'),
      'nonString' => K.verify_api_key(nil), 'lastUsedRecorded' => after_use&.fetch(:last_used_at).is_a?(Time) }
  end

  def rotate_trace(created)
    rotated = K.rotate_api_key(created[:apiKey][:id])
    key = rotated[:apiKey]
    verified_new = K.verify_api_key(rotated[:plaintext])
    K.revoke_api_key(key[:id])
    rotate_fields(created, rotated, key, verified_new)
  end

  def rotate_fields(created, rotated, key, verified_new)
    { 'oldRevoked' => K.verify_api_key(created[:plaintext]).nil?,
      'newPrefixMatch' => /\Ask_[\w-]{43}\z/.match?(rotated[:plaintext]),
      'inheritedUser' => key[:user_id], 'inheritedName' => key[:name], 'inheritedScopes' => key[:scopes],
      'inheritedExpires' => key[:expires_at]&.iso8601(3), 'verifiedNew' => verified_new&.fetch(:id) == key[:id],
      'revokedAfter' => K.verify_api_key(rotated[:plaintext]).nil?, 'rotateMissingErr' => rotate_missing_err }
  end

  def rotate_missing_err
    K.rotate_api_key('missing-id')
    nil
  rescue RuntimeError => e
    e.message
  end
end

# Streaming and clear helpers for @molecule/api-resource-ai-conversation.
module AiConversationStreamScenario
  C = Molecule::Resources::Platform::AiConversation
  H = PlatformTestHelpers
  OWNER = { session: { userId: 'alice' } }.freeze
  PROJ = { projectId: 'proj-1' }.freeze

  # Minimal mock AI provider yielding deterministic streaming events.
  MockProvider = Struct.new(:events, :captured) do
    def chat(params)
      self.captured = params
      events
    end
  end

  # Mock AI provider raising a streaming error.
  ErrorProvider = Struct.new(:name) do
    def chat(_params) = raise('boom')
  end

  module_function

  def streaming_provider_trace
    prov = MockProvider.new(mock_events, nil)
    Molecule::Bond.bond('ai', prov)
    res = H.hit(C, :chat, { params: PROJ, body: attachment_chat_body }, OWNER)
    hist = H.hit(C, :history, { params: PROJ }, OWNER)['data']['messages']
    { 'chatWithProvider' => { 'status' => res['status'], 'headers' => res['headers'],
                              'events' => H.strip_sse(res['chunks']),
                              'capturedParams' => H.json_roundtrip(prov.captured),
                              'historyMessages' => H.strip_msgs(hist) } }
  end

  def mock_events
    [{ type: 'text', content: 'Hi ' }, { type: 'text', content: 'there!' },
     { type: 'tool_use', id: 'tc-1', name: 'search', input: { q: 'docs' } },
     { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } }]
  end

  def attachment_chat_body
    { 'message' => 'check files', 'model' => 'gpt-5',
      'attachments' => [{ 'mediaType' => 'image/png', 'data' => 'abc' },
                        { 'mediaType' => 'application/pdf', 'data' => 'def', 'filename' => 'a.pdf' },
                        { 'mediaType' => 'audio/mp3', 'data' => 'ghi' },
                        { 'mediaType' => 'video/mp4', 'data' => 'jkl' },
                        { 'mediaType' => 'text/plain', 'data' => 'mno', 'filename' => 'note.txt' }] }
  end

  def stream_error_trace
    Molecule::Bond.bond('ai', ErrorProvider.new('err-ai'))
    res = H.hit(C, :chat, { params: PROJ, body: { 'message' => 'fail' } }, OWNER)
    Molecule::Bond.unbond('ai')
    H.strip_sse(res['chunks'])
  end

  def clear_trace
    bad_uuid = H.hit(C, :clear, { params: PROJ, query: { 'conversationId' => 'not-a-uuid' } }, OWNER)['status']
    second = Molecule::Database.create('conversations', projectId: 'proj-1', messages: '[]', aiContext: '{}')[:data]
    ambig = H.hit_sd(C, :clear, { params: PROJ }, OWNER)
    by_id = H.hit(C, :clear, { params: PROJ, query: { 'conversationId' => second['id'] } }, OWNER)['status']
    { 'badUuid' => bad_uuid, 'ambiguous' => ambig, 'byId' => by_id,
      'single' => H.hit(C, :clear, { params: PROJ }, OWNER)['status'],
      'empty' => H.hit(C, :clear, { params: PROJ }, OWNER)['status'] }
  end
end

# Scenario runner for @molecule/api-resource-ai-conversation.
module AiConversationScenario
  C = Molecule::Resources::Platform::AiConversation
  H = PlatformTestHelpers
  S = AiConversationStreamScenario
  OWNER = S::OWNER
  OTHER = { session: { userId: 'bob' } }.freeze
  PROJ = S::PROJ
  DDLS = [
    "CREATE TABLE projects (id TEXT PRIMARY KEY, userId TEXT NOT NULL,
      updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    "CREATE TABLE conversations (id TEXT PRIMARY KEY, projectId TEXT NOT NULL,
      messages JSONB NOT NULL DEFAULT '[]', aiContext JSONB NOT NULL DEFAULT '{}',
      createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
    "INSERT INTO projects (id, userId) VALUES ('proj-1', 'alice')"
  ].freeze

  module_function

  def run
    H.with_sqlite(*DDLS) do
      pre_chat_trace.merge(chat_and_update_trace)
                    .merge('chatErrEvents' => S.stream_error_trace, 'clear' => S.clear_trace)
    end
  end

  def pre_chat_trace
    { 'routes' => H.norm_routes(C::ROUTES), 'auth' => auth_trace,
      'empty' => empty_trace, 'badMsgs' => bad_msg_traces }
  end

  def auth_trace
    { 'unauthHistory' => H.hit_sd(C, :history, { params: PROJ }, {}),
      'otherHistory' => H.hit_sd(C, :history, { params: PROJ }, OTHER),
      'missingProj' => H.hit_sd(C, :history, { params: { projectId: 'nope' } }, OWNER) }
  end

  def empty_trace
    { 'history' => H.hit_sd(C, :history, { params: PROJ }, OWNER),
      'read' => H.hit_sd(C, :read, { params: PROJ }, OWNER),
      'update' => H.hit_sd(C, :update, { params: PROJ, body: { 'aiContext' => {} } }, OWNER) }
  end

  def bad_msg_traces
    [{}, { 'message' => '' }, { 'message' => 'hi', 'model' => 123 }, { 'message' => 'hi', 'attachments' => 'nope' },
     { 'message' => 'hi', 'attachments' => [{ 'mediaType' => 'image/png' }] }].map do |body|
      H.hit_sd(C, :chat, { params: PROJ, body: }, OWNER)
    end
  end

  def chat_and_update_trace
    no_prov = H.hit(C, :chat, { params: PROJ, body: { 'message' => 'hello' } }, OWNER)
    first_hist = H.hit(C, :history, { params: PROJ }, OWNER)
    { 'chatNoProvider' => { 'status' => no_prov['status'], 'headers' => no_prov['headers'],
                            'events' => H.strip_sse(no_prov['chunks']) },
      'afterFirstMessages' => H.strip_msgs(first_hist['data']['messages']) }
      .merge(update_traces).merge(S.streaming_provider_trace)
  end

  def update_traces
    bad = [{ 'aiContext' => nil }, { 'aiContext' => [] }, { 'aiContext' => 'bad' }].map do |body|
      H.hit_sd(C, :update, { params: PROJ, body: }, OWNER)
    end
    ok = H.hit(C, :update, { params: PROJ, body: { 'aiContext' => { 'system' => 'Be brief', 'model' => 'gpt-5' } } },
               OWNER)
    { 'updateBadCtx' => bad, 'updateOkAiContext' => ok['data']['aiContext'],
      'readAiContext' => H.hit(C, :read, { params: PROJ }, OWNER)['data']['aiContext'] }
  end
end

# Scenario runner for @molecule/api-resource-notification.
module NotificationScenario
  N = Molecule::Resources::Platform::Notification
  H = PlatformTestHelpers
  ALICE = { session: { userId: 'alice' } }.freeze
  BOB = { session: { userId: 'bob' } }.freeze
  DDLS = [
    'CREATE TABLE notifications (id TEXT PRIMARY KEY,user_id TEXT,type TEXT,title TEXT NOT NULL,body TEXT,' \
    'read BOOLEAN,data JSONB,channels JSONB,created_at TEXT)',
    'CREATE TABLE notification_preferences (id TEXT PRIMARY KEY,user_id TEXT UNIQUE,email BOOLEAN,push BOOLEAN,' \
    'sms BOOLEAN,channels JSONB)'
  ].freeze

  module_function

  def run
    H.with_sqlite(*DDLS) do |pool|
      provider = Molecule::Providers::DatabaseNotificationCenter.new
      Molecule::Bond.bond('notification-center', provider)
      unauth = unauth_traces
      first, second = seed_notifications(pool, provider)
      { 'routes' => H.norm_routes(N::ROUTES), 'unauth' => unauth }
        .merge(list_traces(first)).merge(mark_traces).merge(delete_traces(second)).merge(pref_traces)
    end
  end

  def unauth_traces
    %i[list unread_count mark_read_handler mark_all_read_handler del
       get_preferences_handler update_preferences_handler].map do |op|
      H.hit_sd(N, op, { params: { id: 'x' } }, {})
    end
  end

  def seed_notifications(pool, provider)
    first = provider.send('alice', title: 'Hello', body: 'one', type: 'comment', data: { n: 1 })
    second = provider.send('alice', title: 'Alert', body: 'two', type: 'system', data: { n: 2 })
    provider.send('bob', title: 'Bob', body: 'three', type: 'comment')
    pool.query('UPDATE notifications SET created_at = $1 WHERE id = $2', ['2026-01-01T00:00:01.000Z', first[:id]])
    pool.query('UPDATE notifications SET created_at = $1 WHERE id = $2', ['2026-01-01T00:00:02.000Z', second[:id]])
    [first, second]
  end

  def norm_list(res)
    { 'status' => res['status'], 'total' => res['data']['total'], 'limit' => res['data']['limit'],
      'offset' => res['data']['offset'], 'items' => res['data']['items'].map { |i| i.except('id', 'createdAt') } }
  end

  def list_traces(first)
    all = norm_list(H.hit(N, :list, { query: { 'limit' => '501', 'offset' => '-1' } }, ALICE))
    filt = norm_list(H.hit(N, :list, { query: { 'type' => 'comment', 'read' => 'false', 'limit' => 'abc' } }, ALICE))
    { 'listAll' => all, 'listFiltered' => filt, 'unread1' => H.hit(N, :unread_count, {}, ALICE)['data'],
      'bobIdorRead' => H.hit_sd(N, :mark_read_handler, { params: { id: first[:id] } }, BOB),
      'aliceReadStatus' => H.hit(N, :mark_read_handler, { params: { id: first[:id] } }, ALICE)['status'] }
  end

  def mark_traces
    u2 = H.hit(N, :unread_count, {}, ALICE)['data']
    read_true = norm_list(H.hit(N, :list, { query: { 'read' => 'true' } }, ALICE))
    mark_all = H.hit(N, :mark_all_read_handler, {}, ALICE)['status']
    { 'unread2' => u2, 'listReadTrue' => read_true, 'markAllStatus' => mark_all,
      'unreadAliceAfterAll' => H.hit(N, :unread_count, {}, ALICE)['data'],
      'unreadBobAfterAll' => H.hit(N, :unread_count, {}, BOB)['data'] }
  end

  def delete_traces(second)
    params = { id: second[:id] }
    { 'bobIdorDel' => H.hit_sd(N, :del, { params: }, BOB),
      'aliceDelStatus' => H.hit(N, :del, { params: }, ALICE)['status'],
      'aliceDelAgain' => H.hit_sd(N, :del, { params: }, ALICE) }
  end

  def pref_traces
    p0 = H.hit(N, :get_preferences_handler, {}, ALICE)['data']
    upd = H.hit(N, :update_preferences_handler,
                { body: { 'email' => false, 'sms' => true, 'channels' => { 'comment' => false } } }, ALICE)['status']
    { 'prefsDefault' => p0, 'prefsUpdateStatus' => upd,
      'prefsAfter' => H.hit(N, :get_preferences_handler, {}, ALICE)['data'] }
  end
end

# Scenario runner for @molecule/api-resource-activity-feed.
module ActivityFeedScenario
  F = Molecule::Resources::Platform::ActivityFeed
  H = PlatformTestHelpers
  ALICE = { session: { userId: 'alice' } }.freeze
  DDLS = [
    'CREATE TABLE activities (id TEXT PRIMARY KEY, actorId TEXT NOT NULL, action TEXT NOT NULL, ' \
    'resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, metadata JSONB, ' \
    'createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE activity_seen_status (userId TEXT PRIMARY KEY NOT NULL, lastSeenActivityId TEXT NOT NULL, ' \
    'updatedAt TEXT NOT NULL)'
  ].freeze

  module_function

  def run
    H.with_sqlite(*DDLS) do |pool|
      unauth = unauth_traces
      vals = validation_traces
      first, third = seed_activities(pool)
      { 'routes' => H.norm_routes(F::ROUTES), 'unauth' => unauth, 'validationErrors' => vals,
        'created1' => { 'status' => first['status'], 'item' => H.strip_activity(first['data']) } }
        .merge(query_traces).merge(seen_traces(first['data']['id'], third['data']['id']))
    end
  end

  def unauth_traces
    %w[log feed unseen seen timeline].to_h do |name|
      [name, H.hit_sd(F, name, { params: { resourceType: 'post', resourceId: '1' } }, {})]
    end
  end

  def validation_traces
    bad = { 'action' => '', 'resourceType' => 123, 'resourceId' => 'a' * 256, 'metadata' => [] }
    { 'logEmpty' => H.hit_sd(F, :log, { body: {} }, ALICE), 'logBad' => H.hit_sd(F, :log, { body: bad }, ALICE),
      'seenEmpty' => H.hit_sd(F, :seen, { body: {} }, ALICE),
      'seenBad' => H.hit_sd(F, :seen, { body: { 'upToId' => '' } }, ALICE),
      'timelineMissing' => H.hit_sd(F, :timeline, { params: {} }, ALICE) }
  end

  def seed_activities(pool)
    first = log_at(pool, { 'actorId' => 'spoofed', 'action' => 'created', 'resourceType' => 'post',
                           'resourceId' => 'p1', 'metadata' => { 'title' => 'First' } },
                   ALICE, '2026-01-01T00:00:01.000Z')
    log_at(pool, { 'action' => 'updated', 'resourceType' => 'post', 'resourceId' => 'p1' },
           { session: { userId: 'bob' } }, '2026-01-01T00:00:02.000Z')
    third = log_at(pool, { 'action' => 'created', 'resourceType' => 'task', 'resourceId' => 't1',
                           'metadata' => { 'priority' => 1 } }, ALICE, '2026-01-01T00:00:03.000Z')
    [first, third]
  end

  def log_at(pool, body, locals, timestamp)
    res = H.hit(F, :log, { body: }, locals)
    pool.query('UPDATE activities SET createdAt = $1 WHERE id = $2', [timestamp, res['data']['id']])
    res
  end

  def norm_page(res)
    { 'status' => res['status'], 'total' => res['data']['total'], 'limit' => res['data']['limit'],
      'offset' => res['data']['offset'], 'data' => res['data']['data'].map { |a| H.strip_activity(a) } }
  end

  def query_traces
    { 'feedAll' => norm_page(H.hit(F, :feed, { query: { 'limit' => '501' } }, ALICE)),
      'feedFiltered' => norm_page(H.hit(F, :feed, { query: { 'resourceType' => 'post', 'action' => 'created' } },
                                        ALICE)),
      'feedPaged' => norm_page(H.hit(F, :feed, { query: { 'limit' => '1', 'offset' => '1' } }, ALICE)),
      'timelineRes' => norm_page(H.hit(F, :timeline, { params: { resourceType: 'post', resourceId: 'p1' } }, ALICE)) }
  end

  def seen_traces(id1, id3)
    first_half = { 'unseenInitial' => H.hit(F, :unseen, {}, ALICE)['data'],
                   'markSeen1Status' => H.hit(F, :seen, { body: { 'upToId' => id1 } }, ALICE)['status'],
                   'unseenAfter1' => H.hit(F, :unseen, {}, ALICE)['data'] }
    s3 = H.hit(F, :seen, { body: { 'upToId' => id3 } }, ALICE)['status']
    u3 = H.hit(F, :unseen, {}, ALICE)['data']
    H.hit(F, :seen, { body: { 'upToId' => 'missing-id' } }, ALICE)
    first_half.merge('markSeen3Status' => s3, 'unseenAfter3' => u3,
                     'unseenFallback' => H.hit(F, :unseen, {}, ALICE)['data'])
  end
end

# Scenario runner for @molecule/api-trash.
module TrashScenario
  T = Molecule::Resources::Platform::Trash
  H = PlatformTestHelpers
  ALICE = { session: { userId: 'alice' } }.freeze
  BOB = { session: { userId: 'bob' } }.freeze
  ADMIN = { session: { userId: 'admin', role: 'admin' }, trashAdmin: true }.freeze
  DDL = "CREATE TABLE trashedItems (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL,
    userId TEXT, snapshot JSONB NOT NULL, reason TEXT,
    trashedAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expiresAt TEXT, restoredAt TEXT, restoredBy TEXT, purgedAt TEXT)"

  module_function

  def run
    H.with_sqlite(DDL) do
      T.clear_restore_callbacks
      run_steps
    ensure
      T.clear_restore_callbacks
    end
  end

  def run_steps
    vals = validation_traces
    first, second = seed_trash
    { 'routes' => H.norm_routes(T::ROUTES), 'constants' => constants_trace, 'adminChecks' => admin_checks,
      'unauthTrash' => H.hit_sd(T, :trash, { params: { resourceType: 'doc', resourceId: '1' } }, {}),
      'valResults' => vals, 'created' => created_trace(first), 'scoping' => scoping_trace(first['data']['id']),
      'restore' => restore_trace(first['data']['id']), 'purge' => purge_trace(second['data']['id']) }
  end

  def constants_trace
    { 'action' => T::TRASH_PERMISSION_ACTION, 'resource' => T::TRASH_PERMISSION_RESOURCE,
      'permission' => T::TRASH_ADMIN_PERMISSION }
  end

  def admin_checks
    [{}, { session: { userId: 'u1' } }, { session: { userId: 'u1', isAdmin: true } },
     { session: { userId: 'u1', role: 'admin' } }, { session: { userId: 'u1', roles: ['admin'] } },
     { session: { userId: 'u1', permissions: ['admin'] } },
     { session: { userId: 'u1', permissions: ['trash:manage'] } },
     { session: { userId: 'u1', permissions: ['other'] } }]
      .map { |locals| T.is_trash_admin(Molecule::Resources::Platform::Response.new(locals:)) }
  end

  def validation_traces
    [{}, { 'snapshot' => { 'a' => 1 }, 'reason' => 'x' * 2001, 'ttlMs' => -5 },
     { 'snapshot' => 1, 'ttlMs' => 1.5 }, { 'snapshot' => 1, 'ttlMs' => 4_000_000_000_000 }]
      .map { |body| H.hit_sd(T, :trash, { params: { resourceType: 'doc', resourceId: '1' }, body: }, ALICE) }
  end

  def seed_trash
    body1 = { 'snapshot' => { 'title' => 'A' }, 'reason' => 'cleanup', 'ttlMs' => 60_000 }
    f = H.hit(T, :trash, { params: { resourceType: 'doc', resourceId: 'd1' }, body: body1 }, ALICE)
    s = H.hit(T, :trash, { params: { resourceType: 'doc', resourceId: 'd2' },
                           body: { 'snapshot' => { 'title' => 'B' } } }, ALICE)
    H.hit(T, :trash, { params: { resourceType: 'note', resourceId: 'n1' },
                       body: { 'snapshot' => { 'body' => 'Bob note' } } }, BOB)
    [f, s]
  end

  def created_trace(item)
    { 't1Status' => item['status'], 't1HasExpires' => item['data']['expiresAt'].is_a?(String),
      't1Snapshot' => item['data']['snapshot'], 't1Reason' => item['data']['reason'] }
  end

  def scoping_trace(id1)
    list_scoping.merge('bobReadAlice' => H.hit_sd(T, :read, { params: { trashId: id1 } }, BOB),
                       'aliceReadOwnStatus' => H.hit(T, :read, { params: { trashId: id1 } }, ALICE)['status'],
                       'adminReadAliceStatus' => H.hit(T, :read, { params: { trashId: id1 } }, ADMIN)['status'])
  end

  def list_scoping
    { 'aliceListTotal' => H.hit(T, :list, { query: { 'userId' => 'bob' } }, ALICE)['data']['total'],
      'adminListAllTotal' => H.hit(T, :list, {}, ADMIN)['data']['total'],
      'adminListBobTotal' => H.hit(T, :list, { query: { 'userId' => 'bob' } }, ADMIN)['data']['total'],
      'aliceCount' => H.hit(T, :trash_count, { query: { 'userId' => 'bob' } }, ALICE)['data'],
      'adminCount' => H.hit(T, :trash_count, {}, ADMIN)['data'] }
  end

  def restore_trace(id1)
    no_cb = H.hit_sd(T, :restore, { params: { trashId: id1 } }, ALICE)
    T.register_restore_callback('doc') { raise 'restore fail' }
    cb_err = H.hit_sd(T, :restore, { params: { trashId: id1 } }, ALICE)
    still = !T.get_active_trashed_item('doc', 'd1').nil?
    { 'noCb' => no_cb, 'cbErr' => cb_err, 'stillActiveAfterErr' => still }.merge(restore_success_trace(id1))
  end

  def restore_success_trace(id1)
    snaps = []
    T.register_restore_callback('doc') { |snap, _item| snaps << snap }
    ok = H.hit(T, :restore, { params: { trashId: id1 } }, ALICE)
    { 'okStatus' => ok['status'], 'okRestoredBy' => ok['data']['restoredBy'],
      'okHasRestoredAt' => ok['data']['restoredAt'].is_a?(String), 'restoredSnapshots' => snaps,
      'conflict' => H.hit_sd(T, :restore, { params: { trashId: id1 } }, ALICE) }
  end

  def purge_trace(id2)
    bob_p = H.hit_sd(T, :purge, { params: { trashId: id2 } }, BOB)
    ok = H.hit(T, :purge, { params: { trashId: id2 } }, ALICE)
    purge_service_trace.merge('bobPurgeAlice' => bob_p, 'alicePurgeOkStatus' => ok['status'],
                              'alicePurgeHasPurgedAt' => ok['data']['purgedAt'].is_a?(String),
                              'alicePurgeAgain' => H.hit_sd(T, :purge, { params: { trashId: id2 } }, ALICE))
  end

  def purge_service_trace
    inact = H.hit(T, :list, { query: { 'includeInactive' => 'true' } }, ALICE)['data']['total']
    exp = T.trash_item(resourceType: 'temp', resourceId: 'x1', userId: 'alice', snapshot: { 'x' => 1 }, ttlMs: 1000)
    { 'aliceInactiveTotal' => inact, 'purgedExpiredCount' => T.purge_expired(Time.now + 5),
      'hardDeleted' => T.purge_item_hard(exp['id']), 'hardDeletedAgain' => T.purge_item_hard(exp['id']),
      'deletedForRes' => T.delete_trash_for_resource('note', 'n1') }
  end
end

# Diff and restore trace helpers for @molecule/api-resource-version-history.
module VersionHistoryDiffScenario
  V = Molecule::Resources::Platform::VersionHistory
  H = PlatformTestHelpers
  ALICE = { session: { userId: 'alice' } }.freeze
  BOB = { session: { userId: 'bob' } }.freeze
  ADMIN = { session: { userId: 'admin', role: 'admin' }, versionHistoryAdmin: true }.freeze
  DOC1 = { resourceType: 'doc', resourceId: 'd1' }.freeze

  module_function

  def read_traces(id1)
    list = H.hit(V, :list, { params: DOC1 }, ALICE)['data']
    read_number_traces.merge(
      'list' => { 'total' => list['total'], 'versions' => list['data'].map { |v| H.strip_version(v) } },
      'count' => H.hit(V, :version_count, { params: DOC1 }, ALICE)['data'],
      'bobReadV1' => H.hit_sd(V, :read, { params: { versionId: id1 } }, BOB),
      'adminReadV1Status' => H.hit(V, :read, { params: { versionId: id1 } }, ADMIN)['status']
    )
  end

  def read_number_traces
    { 'badNum' => H.hit_sd(V, :read_by_number, { params: DOC1.merge(version: '0') }, ALICE),
      'missingNum' => H.hit_sd(V, :read_by_number, { params: DOC1.merge(version: '9') }, ALICE),
      'num2' => H.strip_version(H.hit(V, :read_by_number, { params: DOC1.merge(version: '2') }, ALICE)['data']) }
  end

  def diff_traces(id1, id2, id_other)
    fwd = H.hit(V, :diff, { params: { fromVersionId: id1, toVersionId: id2 } }, ALICE)['data']
    rev = H.hit(V, :diff, { params: { fromVersionId: id2, toVersionId: id1 } }, ALICE)['data']
    { 'diffForward' => norm_diff(fwd), 'diffReversed' => norm_diff(rev),
      'diffCross' => H.hit_sd(V, :diff, { params: { fromVersionId: id1, toVersionId: id_other } }, ALICE),
      'diffUnauth' => H.hit_sd(V, :diff, { params: { fromVersionId: id1, toVersionId: id2 } }, BOB) }
  end

  def norm_diff(diff)
    { 'fromVersion' => diff['from']['version'], 'toVersion' => diff['to']['version'], 'changes' => diff['changes'] }
  end

  def restore_traces(id1, id2)
    r_def = H.hit(V, :restore, { params: { versionId: id1 }, body: {} }, ALICE)
    r_cus = H.hit(V, :restore, { params: { versionId: id2 }, body: { 'reason' => 'rollback' } }, ALICE)
    { 'restoreBad' => H.hit_sd(V, :restore, { params: { versionId: id1 }, body: { 'reason' => 42 } }, ALICE),
      'restoreDefault' => { 'status' => r_def['status'], 'item' => H.strip_version(r_def['data']) },
      'restoreCustom' => { 'status' => r_cus['status'], 'item' => H.strip_version(r_cus['data']) },
      'deletedCount' => V.delete_versions_for_resource('doc', 'd2') }
  end
end

# Scenario runner for @molecule/api-resource-version-history.
module VersionHistoryScenario
  V = Molecule::Resources::Platform::VersionHistory
  H = PlatformTestHelpers
  D = VersionHistoryDiffScenario
  ALICE = D::ALICE
  BOB = D::BOB
  DOC1 = D::DOC1
  DOC2 = { resourceType: 'doc', resourceId: 'd2' }.freeze
  DDL = "CREATE TABLE versions (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL,
    version INTEGER NOT NULL, userId TEXT, snapshot JSONB NOT NULL, changes JSONB, reason TEXT,
    createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (resourceType, resourceId, version))"

  module_function

  def run
    H.with_sqlite(DDL) do
      V.clear_ownership_resolvers
      run_steps
    ensure
      V.clear_ownership_resolvers
    end
  end

  def run_steps
    base = intro_traces
    register_resolver
    rows = create_versions
    ids = rows.map { |r| r['data']['id'] }
    base.merge(creation_traces(rows[0], rows[1]), D.read_traces(ids[0]),
               D.diff_traces(*ids), D.restore_traces(ids[0], ids[1]))
  end

  def intro_traces
    fail_opts = { params: DOC1, body: { 'snapshot' => { 'title' => 'V1' } } }
    { 'routes' => H.norm_routes(V::ROUTES), 'constants' => constants_trace,
      'diffCases' => diff_cases, 'adminChecks' => admin_checks,
      'unauthCreate' => H.hit_sd(V, :create, { params: DOC1, body: { 'snapshot' => {} } }, {}),
      'failClosedNoResolver' => H.hit_sd(V, :create, fail_opts, ALICE) }
  end

  def constants_trace
    { 'action' => V::VERSION_HISTORY_PERMISSION_ACTION, 'resource' => V::VERSION_HISTORY_PERMISSION_RESOURCE,
      'permission' => V::VERSION_HISTORY_ADMIN_PERMISSION }
  end

  def diff_cases
    { 'nullToObj' => V.diff_snapshots(nil, { 'a' => 1, 'b' => 'x' }),
      'nullToPrim' => V.diff_snapshots(nil, 42), 'primSame' => V.diff_snapshots('a', 'a'),
      'primDiff' => V.diff_snapshots('a', 'b'), 'objToArr' => V.diff_snapshots({ 'a' => 1 }, [1, 2]),
      'objDiff' => V.diff_snapshots(
        { 'same' => [1, { 'k' => true }], 'mod' => 1, 'removed' => 'old', 'nulled' => nil },
        { 'same' => [1, { 'k' => true }], 'mod' => 2, 'added' => 'new', 'nulled' => 'val' }
      ) }
  end

  def admin_checks
    [{}, { session: { userId: 'u1' } }, { session: { userId: 'u1', isAdmin: true } },
     { session: { userId: 'u1', permissions: ['versionHistory:manage'] } }].map do |locals|
      V.is_version_history_admin(Molecule::Resources::Platform::Response.new(locals:))
    end
  end

  def register_resolver
    V.register_ownership_resolver('doc') do |ctx|
      (ctx[:resourceId] == 'd1' && ctx[:userId] == 'alice') || (ctx[:resourceId] == 'd2' && ctx[:userId] == 'bob')
    end
  end

  def create_versions
    first = H.hit(V, :create, { params: DOC1, body: { 'snapshot' => { 'title' => 'V1', 'body' => 'Hello' },
                                                      'reason' => 'init' } }, ALICE)
    snap2 = { 'title' => 'V2', 'body' => 'Hello', 'tag' => 'draft' }
    second = H.hit(V, :create, { params: DOC1, body: { 'snapshot' => snap2, 'reason' => 'edit' } }, ALICE)
    other = H.hit(V, :create, { params: DOC2, body: { 'snapshot' => { 'title' => 'Bob doc' } } }, BOB)
    [first, second, other]
  end

  def creation_traces(first, second)
    { 'bobDenied' => H.hit_sd(V, :create, { params: DOC1, body: { 'snapshot' => { 'title' => 'Nope' } } }, BOB),
      'valBadCreate' => H.hit_sd(V, :create, { params: DOC1, body: {} }, ALICE),
      'valBadReason' => H.hit_sd(V, :create, { params: DOC1, body: { 'snapshot' => {}, 'reason' => 123 } }, ALICE),
      'v1' => { 'status' => first['status'], 'item' => H.strip_version(first['data']) },
      'v2' => { 'status' => second['status'], 'item' => H.strip_version(second['data']) } }
  end
end

# Grant mutation and share-link traces for @molecule/api-resource-share.
module ShareDetailsScenario
  S = Molecule::Resources::Platform::Share
  H = PlatformTestHelpers
  ALICE = { session: { userId: 'alice' } }.freeze
  BOB = { session: { userId: 'bob' } }.freeze
  CAROL = { session: { userId: 'carol', teamIds: ['team-1'] } }.freeze
  EVE = { session: { userId: 'eve' } }.freeze
  DOC1 = { resourceType: 'doc', resourceId: 'd1' }.freeze
  DOC1_STR = { 'resourceType' => 'doc', 'resourceId' => 'd1' }.freeze

  module_function

  def grant_read_traces(first, second)
    { 'upsertSameId' => first['data']['id'] == second['data']['id'], 'upsertRole' => second['data']['role'],
      'createCache' => first['headers']['Cache-Control'],
      'listTotal' => H.hit(S, :list, { params: DOC1 }, ALICE)['data']['total'],
      'listTeamTotal' => H.hit(S, :list, { params: DOC1, query: { 'principalType' => 'team' } }, ALICE)
                          .dig('data', 'total'),
      'listBobForbidden' => H.hit_sd(S, :list, { params: DOC1 }, BOB), 'roles' => role_read_traces }
  end

  def role_read_traces
    { 'anon' => H.hit(S, :read, { params: DOC1 }, {})['data'], 'bob' => H.hit(S, :read, { params: DOC1 }, BOB)['data'],
      'carol' => H.hit(S, :read, { params: DOC1 }, CAROL)['data'],
      'eve' => H.hit(S, :read, { params: DOC1 }, EVE)['data'] }
  end

  def grant_mutation_traces(id)
    update_traces(id).merge(revoke_traces(id))
  end

  def update_traces(id)
    ok = H.hit(S, :update, { params: { id: }, body: { 'role' => 'owner', 'expiresAt' => '2099-01-01T00:00:00.000Z' } },
               ALICE)
    { 'updBad' => H.hit_sd(S, :update, { params: { id: }, body: { 'role' => 'bad' } }, ALICE),
      'updForbidden' => H.hit_sd(S, :update, { params: { id: }, body: { 'role' => 'owner' } }, BOB),
      'updOkRole' => ok['data']['role'],
      'updEmptyRole' => H.hit(S, :update, { params: { id: }, body: {} }, ALICE)['data']['role'] }
  end

  def revoke_traces(id)
    { 'userSharesBobCount' => S.list_shares_for_user('bob').length,
      'userSharesEveCount' => S.list_shares_for_user('eve').length, 'requireRoleErr' => capture_require_err,
      'delForbidden' => H.hit_sd(S, :del, { params: { id: } }, BOB),
      'delOkStatus' => H.hit(S, :del, { params: { id: } }, ALICE)['status'],
      'delMissing' => H.hit_sd(S, :del, { params: { id: } }, ALICE) }
  end

  def capture_require_err
    S.require_role('doc', 'd1', 'owner', 'carol', ['team-1'])
    nil
  rescue Molecule::Resources::Platform::ShareForbiddenError => e
    { 'message' => e.message, 'code' => e.code }
  end

  def link_traces
    active = H.hit(S, :create_link, { body: DOC1_STR.merge('role' => 'commenter') }, ALICE)
    expired = H.hit(S, :create_link,
                    { body: DOC1_STR.merge('role' => 'viewer', 'expiresAt' => '2000-01-01T00:00:00.000Z') }, ALICE)
    resolve_link_traces(active, expired).merge(revoke_link_traces(active))
  end

  def resolve_link_traces(active, expired)
    slug = active['data']['slug']
    ok = H.hit(S, :resolve_link, { params: { slug: } }, {})
    { 'slugValid' => /\A[0-9a-f]{32}\z/.match?(slug),
      'linksCount' => H.hit(S, :list_links, { params: DOC1 }, ALICE)['data']['data'].length,
      'resolveOk' => { 'status' => ok['status'], 'role' => ok['data']['role'],
                       'cache' => ok['headers']['Cache-Control'] },
      **resolve_link_errors(expired['data']['slug']) }
  end

  def resolve_link_errors(expired_slug)
    { 'resolveExpired' => H.hit_sd(S, :resolve_link, { params: { slug: expired_slug } }, {}),
      'resolveUnknown' => H.hit_sd(S, :resolve_link, { params: { slug: 'does-not-exist' } }, {}) }
  end

  def revoke_link_traces(active)
    id = active['data']['id']
    rev_forb = H.hit_sd(S, :revoke_link, { params: { id: } }, BOB)
    rev_ok = H.hit(S, :revoke_link, { params: { id: } }, ALICE)
    { 'revokeForbidden' => rev_forb, 'revokeOkRevoked' => rev_ok['data']['revokedAt'].is_a?(String),
      'resolveRevoked' => H.hit_sd(S, :resolve_link, { params: { slug: active['data']['slug'] } }, {}) }
  end
end

# Scenario runner for @molecule/api-resource-share.
module ShareScenario
  S = Molecule::Resources::Platform::Share
  H = PlatformTestHelpers
  D = ShareDetailsScenario
  ALICE = D::ALICE
  DOC1 = D::DOC1
  DOC1_STR = D::DOC1_STR
  DDLS = [
    'CREATE TABLE "resource-shares" (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, ' \
    'principalType TEXT NOT NULL, principalId TEXT NOT NULL, role TEXT NOT NULL, grantedBy TEXT, expiresAt TEXT, ' \
    'createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, ' \
    'UNIQUE (resourceType, resourceId, principalType, principalId))',
    'CREATE TABLE "resource-share-links" (id TEXT PRIMARY KEY, resourceType TEXT NOT NULL, resourceId TEXT NOT NULL, ' \
    'slug TEXT NOT NULL UNIQUE, role TEXT NOT NULL, createdBy TEXT, expiresAt TEXT, revokedAt TEXT, ' \
    'createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'
  ].freeze

  module_function

  def run
    H.with_sqlite(*DDLS) do
      S.set_share_admin_authorizer(nil)
      gates = gate_traces
      { 'routes' => H.norm_routes(S::ROUTES), 'roleOps' => role_ops_trace,
        'gates' => gates, 'grants' => grant_traces, 'links' => D.link_traces }
    ensure
      S.set_share_admin_authorizer(nil)
    end
  end

  def role_ops_trace
    { 'roles' => S::SHARE_ROLES, 'compareViewerEditor' => S.compare_roles('viewer', 'editor'),
      'compareOwnerViewer' => S.compare_roles('owner', 'viewer'),
      'editorSatisfiesCommenter' => S.role_satisfies('editor', 'commenter'),
      'viewerSatisfiesEditor' => S.role_satisfies('viewer', 'editor'),
      'expiredNull' => S.is_expired(nil), 'expiredFuture' => S.is_expired('2099-01-01T00:00:00.000Z'),
      'expiredPast' => S.is_expired('2000-01-01T00:00:00.000Z'), 'expiredInvalid' => S.is_expired('not-a-date') }
  end

  def gate_traces
    body = DOC1_STR.merge('principalType' => 'user', 'principalId' => 'bob', 'role' => 'viewer')
    deny_create = H.hit_sd(S, :create, { body: }, ALICE)
    deny_list = H.hit_sd(S, :list, { params: DOC1 }, ALICE)
    anon = H.hit(S, :read, { params: DOC1 }, {})
    S.set_share_admin_authorizer { |_t, id, uid| id == 'd1' && uid == 'alice' }
    { 'defaultDenyCreate' => deny_create, 'defaultDenyList' => deny_list,
      'unauthCreate' => H.hit_sd(S, :create, { body: {} }, {}),
      'anonReadEmpty' => { 'status' => anon['status'], 'data' => anon['data'],
                           'cache' => anon['headers']['Cache-Control'] } }.merge(validation_gate_traces)
  end

  def validation_gate_traces
    bad_g = DOC1_STR.merge('principalType' => 'bot', 'principalId' => 'x', 'role' => 'super', 'expiresAt' => 'bad')
    bad_l = { 'resourceType' => '', 'resourceId' => 'd1', 'role' => 'admin' }
    { 'valGrantBad' => H.hit_sd(S, :create, { body: bad_g }, ALICE),
      'valLinkBad' => H.hit_sd(S, :create_link, { body: bad_l }, ALICE) }
  end

  def seed_grants
    grants = [
      { 'principalType' => 'user', 'principalId' => 'bob', 'role' => 'viewer' },
      { 'principalType' => 'user', 'principalId' => 'bob', 'role' => 'editor' },
      { 'principalType' => 'team', 'principalId' => 'team-1', 'role' => 'commenter' },
      { 'principalType' => 'public', 'principalId' => '*', 'role' => 'viewer' },
      { 'principalType' => 'user', 'principalId' => 'eve', 'role' => 'owner',
        'expiresAt' => '2000-01-01T00:00:00.000Z' }
    ]
    grants.map { |grant| H.hit(S, :create, { body: DOC1_STR.merge(grant) }, ALICE) }
  end

  def grant_traces
    first, second = seed_grants
    D.grant_read_traces(first, second).merge(D.grant_mutation_traces(first['data']['id']))
  end
end

# 1:1 published-npm parity tests for all 8 Cluster O1b platform resources.
class ResourcesPlatformTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/resources_platform.mjs'))
  raise 'Published platform resources reference unavailable' unless status.success?

  REF = JSON.parse(output.force_encoding('UTF-8'))

  def test_resource_ai_models
    assert_equal REF['aiModels'], AiModelsScenario.run
    model = Molecule::Resources::Platform::AiModels::MODELS.first
    cost = Molecule::Resources::Platform::AiModels.calculate_cost(model, { inputTokens: 1_000_000, outputTokens: 0 })
    assert_in_delta model['inputPricePerMTok'], cost, 1e-6
    vision = Molecule::Resources::Platform::AiModels.filter_by_capabilities(supportsVision: true)
    assert(vision.all? { |m| m['supportsVision'] == true })
  end

  def test_resource_ai_conversation
    assert_equal REF['aiConversation'], AiConversationScenario.run
  end

  def test_resource_api_key
    assert_equal REF['apiKey'], ApiKeyScenario.run
    verify_api_key_middleware_and_handlers
  end

  def test_resource_notification
    assert_equal REF['notification'], NotificationScenario.run
  end

  def test_resource_activity_feed
    assert_equal REF['activityFeed'], ActivityFeedScenario.run
  end

  def test_trash
    assert_equal REF['trash'], TrashScenario.run
  end

  def test_resource_version_history
    assert_equal REF['versionHistory'], VersionHistoryScenario.run
  end

  def test_resource_share
    assert_equal REF['share'], ShareScenario.run
    assert_equal 37, Molecule::Resources::Platform::Routes::ENGINE_ROUTES.length
  end

  private

  def verify_api_key_middleware_and_handlers
    PlatformTestHelpers.with_sqlite(ApiKeyScenario::DDL) do
      created = PlatformTestHelpers.hit(Molecule::Resources::Platform::ApiKeyHandlers, :create,
                                        { body: { 'name' => 'Deploy', 'scopes' => ['deploy:write'] } },
                                        { session: { userId: 'u1' } })
      assert_equal 201, created['status']
      assert_key_auth_checks(created['data']['plaintext'])
    end
  end

  def assert_key_auth_checks(token)
    res_ok = Molecule::Resources::Platform::Response.new
    req = Molecule::Resources::Platform::Request.new(headers: { 'Authorization' => "Bearer #{token}" })
    assert Molecule::Resources::Platform::ApiKey.authenticate_request?(req, res_ok, required_scopes: ['deploy:write'])
    assert_equal 'u1', res_ok.locals[:session][:userId]
    res_denied = Molecule::Resources::Platform::Response.new
    refute Molecule::Resources::Platform::ApiKey.authenticate_request?(req, res_denied, required_scopes: ['admin'])
    assert_equal 403, res_denied.status_code
  end
end
