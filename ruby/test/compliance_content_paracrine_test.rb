# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'tmpdir'
require_relative '../lib/molecule/providers/compliance/gdpr'
require_relative '../lib/molecule/providers/content/markdown'
require_relative '../lib/molecule/providers/paracrine/cli'
require_relative '../lib/molecule/providers/paracrine/file'

# Parity checks for @molecule/api-compliance-gdpr.
module ComplianceChecks
  def verify_gdpr(ref)
    deleted_calls = []
    provider = build_gdpr_provider(deleted_calls)
    seed_gdpr_consents(provider)
    actual = collect_gdpr_outcomes(provider, deleted_calls)
    assert_equal ref, normalize_json(actual)
  end

  def build_gdpr_provider(deleted_calls)
    Molecule::Providers::Compliance::Gdpr.new(
      categories: %w[profile activity billing preferences],
      legalObligationCategories: ['billing'],
      defaultLegalBasis: 'contract',
      dataCollectors: gdpr_collectors(deleted_calls)
    )
  end

  def gdpr_collectors(deleted_calls)
    [{ category: 'profile', collect: ->(uid) { { id: uid, name: 'Alice' } },
       delete: ->(uid) { deleted_calls << ['profile', uid] } },
     { category: 'activity', collect: ->(uid) { [{ event: 'login', uid: }] } },
     { category: 'billing', collect: ->(uid) { { invoices: 2, uid: } },
       delete: ->(uid) { deleted_calls << ['billing', uid] } }]
  end

  def seed_gdpr_consents(provider)
    provider.set_consent('u1', { purpose: 'marketing', granted: true, legalBasis: 'consent' })
    provider.set_consent('u1', { purpose: 'tax', granted: true, legalBasis: 'legal_obligation' })
    provider.set_consent('u1', { purpose: 'marketing', granted: false })
  end

  def collect_gdpr_outcomes(provider, deleted_calls)
    consent_before = strip_consent_dates(provider.get_consent('u1'))
    exported = summarize_export(provider.export_user_data('u1', 'json'))
    deletions = run_gdpr_deletions(provider)
    logs = summarize_logs(provider.get_data_processing_log('u1'))
    { deletedCalls: deleted_calls, consentBefore: consent_before, exported:, **deletions, logs: }
  end

  def run_gdpr_deletions(provider)
    first = run_primary_deletions(provider)
    second = run_remaining_deletions(provider)
    first.merge(second)
  end

  def run_primary_deletions(provider)
    partial = strip_del(provider.delete_user_data('u1', { categories: %w[profile activity billing] }))
    after_partial = strip_consent_dates(provider.get_consent('u1'))
    failed = strip_del(provider.delete_user_data('u1', { categories: ['activity'] }))
    retained_only = strip_del(provider.delete_user_data('u1', { categories: ['billing'] }))
    { delPartial: partial, consentAfterPartial: after_partial, delFailed: failed, delRetainedOnly: retained_only }
  end

  def run_remaining_deletions(provider)
    empty = strip_del(provider.delete_user_data('u1', { categories: [] }))
    opts = { categories: %w[profile billing], retainLegalObligations: false }
    full = strip_del(provider.delete_user_data('u1', opts))
    { delEmpty: empty, delAllCompleted: full, consentAfterFull: strip_consent_dates(provider.get_consent('u1')) }
  end

  def summarize_export(exp)
    data = exp[:data]
    { userId: exp[:userId], format: exp[:format], categories: exp[:categories], dataKeys: data.keys,
      profile: data['profile'], activity: data['activity'], billing: data['billing'],
      consentPurposes: data['consents'].map { |c| [c[:purpose], c[:granted], c[:legalBasis]] } }
  end

  def strip_consent_dates(rec)
    consents = rec[:consents].map { |c| c.except(:updatedAt).merge(hasDate: c[:updatedAt].is_a?(Time)) }
    { userId: rec[:userId], consents:, hasUpdatedAt: rec[:updatedAt].is_a?(Time) }
  end

  def strip_del(res)
    res.except(:requestedAt, :completedAt)
       .merge(hasRequestedAt: res[:requestedAt].is_a?(Time), hasCompletedAt: res[:completedAt].is_a?(Time))
  end

  def summarize_logs(logs)
    logs.map do |entry|
      entry.except(:id, :timestamp)
           .merge(hasId: entry[:id].is_a?(String) && entry[:id].include?('-'), hasDate: entry[:timestamp].is_a?(Time))
    end
  end
end

# Parity checks for @molecule/api-content-markdown.
module ContentChecks
  def verify_content(ref)
    provider = Molecule::Providers::Content::Markdown.new
    parsed = ref[:parseCases].map { |c| { name: c[:name], result: provider.parse(c, c[:options]) } }
    filename_slug = parse_custom_content
    error_cases = ref[:badCases].map { |c| run_bad_parse(provider, c) }
    dir_results = run_content_dir_checks(provider)
    actual = { parsed:, filenameSlug: filename_slug, errorCases: error_cases, **dir_results }
    assert_equal ref.except(:parseCases, :badCases), normalize_json(actual)
  end

  def parse_custom_content
    custom = Molecule::Providers::Content::Markdown.new(slugFrom: 'filename', draftField: 'wip', dateField: 'published')
    custom.parse(path: 'posts/File-Slug.md', source: "---\nslug: ignored\nwip: true\npublished: 2026-05-01\n---\n\nHi")
  end

  def run_bad_parse(provider, item)
    provider.parse(item, item[:options])
    { name: item[:name], error: nil }
  rescue Molecule::Providers::Content::ValidationError => e
    reason_val = item[:name] == 'bad-yaml' ? e.reason.start_with?('front matter is not valid YAML:') : e.reason
    { name: item[:name], code: e.code, path: e.path, line: e.line, reasonPrefix: reason_val }
  end

  def run_content_dir_checks(provider)
    Dir.mktmpdir('content-rb-') do |dir|
      seed_content_dir(dir)
      collect_dir_results(provider, dir).merge(run_content_dir_errors(provider, dir))
    end
  end

  def collect_dir_results(provider, dir)
    norm = ->(recs) { recs.map { |rec| rec.merge(path: rec[:path][(dir.length + 1)..]) } }
    non_rec = Molecule::Providers::Content::Markdown.new(recursive: false)
    { dirDefault: norm.call(provider.read_directory(dir)),
      dirWithDrafts: norm.call(provider.read_directory(dir, { includeDrafts: true })),
      dirNonRecursive: norm.call(non_rec.read_directory(dir)) }
  end

  SAMPLE_FILES = {
    'b-nodate.md' => "---\ntitle: No Date B\n---\n\nB",
    'a-nodate.md' => "---\ntitle: No Date A\n---\n\nA",
    'old.md' => "---\ntitle: Old\ndate: 2026-01-01\n---\n\nOld",
    'sub/new.markdown' => "---\ntitle: New\ndate: 2026-06-01\n---\n\nNew",
    'draft.md' => "---\ntitle: Draft\ndate: 2026-12-01\ndraft: true\n---\n\nDraft",
    'ignore.txt' => 'not markdown'
  }.freeze

  def seed_content_dir(dir)
    Dir.mkdir(File.join(dir, 'sub'))
    SAMPLE_FILES.each { |rel, body| File.write(File.join(dir, rel), body) }
  end

  def run_content_dir_errors(provider, dir)
    dup_dir = File.join(dir, 'dup')
    Dir.mkdir(dup_dir)
    File.write(File.join(dup_dir, 'one.md'), "---\nslug: same\n---\nOne")
    File.write(File.join(dup_dir, 'two.md'), "---\nslug: same\n---\nTwo")
    dup_err = capture_content_err { provider.read_directory(dup_dir) }
    dup_err[:reason] = dup_err[:reason].gsub(dup_dir, '<DUP>')
    { dupErr: dup_err, notDirErr: capture_content_err { provider.read_directory(File.join(dir, 'ignore.txt')) } }
  end

  def capture_content_err
    yield
    nil
  rescue Molecule::Providers::Content::ValidationError => e
    { code: e.code, reason: e.reason }
  end
end

# Parity checks for @molecule/api-paracrine-file.
module ParacrineChecks
  def verify_paracrine(ref)
    Dir.mktmpdir('paracrine-rb-') do |dir|
      seed_legacy_paracrine(dir)
      actual = run_paracrine_store(dir).merge(run_paracrine_cli(File.join(dir, 'cli')))
      assert_equal ref, normalize_json(actual)
    end
  end

  def seed_legacy_paracrine(dir)
    %w[pending/agent-a messages/agent-a messages/* reads/legacy-1].each { |p| FileUtils.mkdir_p(File.join(dir, p)) }
    legacy_msg = { id: 'legacy-1', from: 'sender-1', to: 'agent-a', subject: 'old:hi',
                   body: 'from legacy', sentAt: '2026-01-01T00:00:00.000Z' }
    File.write(File.join(dir, 'messages/agent-a/legacy-1.json'), JSON.generate(legacy_msg))
    File.write(File.join(dir, 'reads/legacy-1/agent-a.json'), JSON.generate(at: '2026-01-01T00:05:00.000Z'))
    seed_corrupt_legacy_file(dir)
  end

  def seed_corrupt_legacy_file(dir)
    corrupt = File.join(dir, 'messages/agent-a/corrupt.json')
    File.write(corrupt, '{bad json')
    aged = Time.now - 120
    File.utime(aged, aged, corrupt)
  end

  def run_paracrine_store(dir)
    store = Molecule::Providers::Paracrine::FileStore.new(rootDir: dir)
    legacy = inspect_legacy_state(store, dir)
    msgs = exercise_send_and_receive(store)
    claims = exercise_claims_and_purge(store, msgs[:m1][:id], msgs[:m2][:id])
    errs = exercise_paracrine_errors(store)
    legacy.merge(msgs.except(:m1, :m2), claims, validationErrors: errs)
  ensure
    store&.close
  end

  def inspect_legacy_state(store, dir)
    { quarantinedRelative: store.status[:unreadableLegacyFiles].map { |path| path[(dir.length + 1)..] },
      legacyReads: store.reads('legacy-1'), pendingBefore: store.pending('agent-a') }
  end

  def exercise_send_and_receive(store)
    m1 = store.send(from: 'agent-b', to: 'agent-a', subject: 'ops:deploy', threadId: 'th-1', body: 'ship it')
    m2 = store.send(from: 'agent-b', to: '*', subject: 'news:all', body: 'broadcast hello')
    pending_after = store.pending('agent-a')
    { m1:, m2:, pendingCountAfter: pending_after.length,
      pendingEndsWithJson: pending_after.all? { |item| item.end_with?('.json') },
      **query_sample_messages(store) }
  end

  def query_sample_messages(store)
    { recvAllBodies: map_fields(store.receive(for: 'agent-a'), %i[from to subject body]),
      recvUnreadBodies: map_fields(store.receive(for: 'agent-a', unreadOnly: true), %i[from to body]),
      recvPrefixBodies: map_fields(store.receive(for: 'agent-a', subjectPrefix: 'ops:'), %i[subject body threadId]) }
  end

  def map_fields(messages, keys)
    messages.map { |msg| keys.map { |key| msg[key] } }
  end

  def exercise_claims_and_purge(store, first_id, second_id)
    claim1 = store.claim_pending('agent-a', { limit: 1 })
    store.release_claims(claim1[:claims])
    claim2 = store.claim_pending('agent-a', { limit: 5 })
    receipts = settle_claimed_messages(store, claim2[:claims].first, first_id, second_id)
    purged = store.purge(before: '2026-01-02T00:00:00.000Z', includeReceipts: true)
    summarize_claims(claim1, claim2).merge(receipts, pendingFinal: store.pending('agent-a'),
                                                     purged:, readsAfterPurge: store.reads('legacy-1'))
  end

  def summarize_claims(claim1, claim2)
    { claim1: { count: claim1[:claims].length, firstTo: claim1[:claims].first[:message][:to], hidden: claim1[:hidden] },
      claim2: { count: claim2[:claims].length, orderTo: claim2[:claims].map { |c| c[:message][:to] },
                hidden: claim2[:hidden] } }
  end

  def settle_claimed_messages(store, first_claim, first_id, second_id)
    store.acknowledge_claims([{ messageId: first_claim[:messageId], recipientId: 'agent-a',
                                claimToken: 'wrong-token' }], 'agent-a')
    bad_count = store.reads(first_id).length
    store.acknowledge_claims([first_claim], 'agent-a')
    delivery_by = store.reads(first_id).map { |rec| rec[:by] }
    store.ack(second_id, 'agent-a')
    { readsAfterBadTokenCount: bad_count, readsAfterDeliveryAckBy: delivery_by,
      readsAfterReadAckBy: store.reads(second_id).map { |rec| rec[:by] } }
  end

  def exercise_paracrine_errors(store)
    [-> { store.send(from: '../bad', to: 'agent-a', body: 'x') },
     -> { store.ack('../bad', 'agent-a') },
     -> { store.receive(for: 'agent-a', since: 'nope') },
     -> { store.purge(before: 'nope') }].map { |fn| capture_error(&fn) }
  end
end

# CLI parity checks for @molecule/api-paracrine-file.
module ParacrineCliChecks
  def run_paracrine_cli(cli_dir)
    cli = Molecule::Providers::Paracrine::Cli
    cfg = { rootDir: cli_dir }
    sent = JSON.parse(cli.run(%w[send --from a1 --to a2 --subject hi hello world], cfg).first)
    recv_text = cli.run(%w[recv --for a2 --unread --text], cfg)
    ack_and_status_cli(cli, cfg, sent['id'], recv_text.first)
  end

  def ack_and_status_cli(cli, cfg, sent_id, recv_line)
    { cliAck: cli.run(['ack', '--for', 'a2', sent_id], cfg),
      cliRecvEmpty: cli.run(%w[recv --for a2 --unread], cfg),
      cliStatusText: cli.run(%w[status --text], cfg),
      cliRecvTextHasBody: recv_line.include?("a1 -> a2 — hi\nhello world"),
      cliBadCmd: capture_error { cli.run(['bogus'], cfg) } }
  end
end

# Published-npm parity tests for compliance-gdpr, content-markdown, and paracrine-file.
class ComplianceContentParacrineTest < Minitest::Test
  include ComplianceChecks
  include ContentChecks
  include ParacrineChecks
  include ParacrineCliChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/compliance_content_paracrine.mjs'))
  raise "Published compliance_content_paracrine reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_compliance_gdpr = verify_gdpr(REF.fetch(:complianceGdpr))
  def test_content_markdown = verify_content(REF.fetch(:contentMarkdown))
  def test_paracrine_file = verify_paracrine(REF.fetch(:paracrineFile))

  private

  def normalize_json(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_error
    yield
    nil
  rescue StandardError => e
    e.message
  end
end
