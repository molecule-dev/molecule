# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'tmpdir'
require_relative '../lib/molecule/providers/embeddings/embeddinggemma'
require_relative '../lib/molecule/providers/embeddings/local'
require_relative '../lib/molecule/providers/translation/bergamot'
require_relative '../lib/molecule/providers/translation/madlad'
require_relative '../lib/molecule/providers/vector/pinecone'

# Deterministic mock ONNX runtime doubles for EmbeddingGemma and Local embeddings.
module LocalMlDoubles
  # Minimal tensor double exposing #tolist.
  Tensor = Data.define(:tolist)

  module_function

  def round_vec(vec) = vec.map { |num| (num * 1e10).round / 1e10 }

  def unit_vec(seed)
    raw = Array.new(768) { |i| i.zero? ? seed.to_f : 1.0 }
    norm = Math.sqrt(raw.sum { |val| val * val })
    raw.map { |val| val / norm }
  end

  def eg_loader(log)
    lambda do |_config, _settings|
      { tokenizer: eg_tokenizer(log), processor: eg_processor(log),
        load_image: ->(data) { { size: data.is_a?(Array) ? data.length : data.bytesize } },
        model: ->(inp) { { sentence_embedding: Tensor.new(eg_vectors(inp)) } } }
    end
  end

  def eg_tokenizer(log)
    lambda do |texts, **opts|
      log << ['tok', texts, opts]
      { texts: }
    end
  end

  def eg_processor(log)
    lambda do |text, img, aud|
      a_len = if aud
                aud.first.is_a?(Array) ? aud[0][0].length : aud.length
              end
      log << ['proc', text, img ? 'img' : nil, a_len]
      { processed: [text, img ? 'img' : nil, a_len] }
    end
  end

  def eg_vectors(inp)
    inp[:texts] ? inp[:texts].map { |text| unit_vec(text.length) } : [unit_vec(7)]
  end

  def local_pipeline
    lambda do |_task, _model, opts|
      threads = opts[:session_options][:intraOpNumThreads]
      lambda do |texts, pooling:, normalize:|
        Tensor.new(texts.map { |text| [text.length, pooling == 'mean' ? 2 : 1, normalize ? 1 : 0, threads] })
      end
    end
  end
end

# Helper methods for EmbeddingGemma and Local embeddings parity assertions.
module LocalMlVectorHelpers
  private

  def run_eg_case(item, idx, wav8)
    log = []
    actual = execute_eg(item.fetch(:config), idx, wav8, log)
    assert_equal item.fetch(:log), log
    assert_equal item.slice(:modalities, :result, :error), actual
  end

  def execute_eg(config, idx, wav8, log)
    modalities = nil
    provider = Molecule::Providers::Embeddings::EmbeddingGemma.new(**config, loader: LocalMlDoubles.eg_loader(log))
    modalities = provider.modalities
    { modalities:, result: dispatch_eg(provider, idx, wav8) }
  rescue StandardError => e
    { modalities:, error: e.message }.compact
  end

  def dispatch_eg(provider, idx, wav8)
    return dispatch_eg_success(provider, idx, wav8) if idx < 3

    dispatch_eg_error(provider, idx)
  end

  def dispatch_eg_success(provider, idx, wav8)
    return eg_case_zero(provider) if idx.zero?
    return eg_case_one(provider) if idx == 1

    eg_case_two(provider, wav8)
  end

  def dispatch_eg_error(provider, idx)
    case idx
    when 3 then provider.embed_content(inputs: [{ image: [1] }])
    when 4 then provider.embed_content(inputs: [{ video: 'x' }])
    when 5 then provider.embed_content(inputs: [{}])
    else provider.embed(input: 'x', dimensions: 300)
    end
  end

  def eg_case_zero(provider)
    eg_case_zero_search(provider).merge(eg_case_zero_tasks(provider))
  end

  def eg_case_zero_search(provider)
    q = provider.embed_query('red planet?')
    docs = provider.embed_documents(%w[Mars Venus Earth])
    { qLen: q.length, qHead: LocalMlDoubles.round_vec(q.first(4)), docLens: docs.map(&:length) }
  end

  def eg_case_zero_tasks(provider)
    code = provider.embed(input: 'fn()', task: 'code-retrieval', inputType: 'query', dimensions: 128)
    cls = provider.embed(input: ['news', 'task: clustering | query: pre'], task: 'classification', dimensions: 256)
    { codeLen: code[:embeddings][0].length, codeHead: LocalMlDoubles.round_vec(code[:embeddings][0].first(4)),
      codeModel: code[:model], codeUsage: code[:usage], clsLens: cls[:embeddings].map(&:length),
      empty: provider.embed(input: []) }
  end

  def eg_case_one(provider)
    vec = provider.embed_query('raw text')
    { len: vec.length, head: LocalMlDoubles.round_vec(vec.first(4)) }
  end

  def eg_case_two(provider, wav8)
    res = provider.embed_content(inputs: [
                                   { text: 'photo', image: { data: [1, 2, 3, 4], mimeType: 'image/png' } },
                                   { audio: { data: wav8, mimeType: 'audio/wav' } },
                                   { text: 'clip <|audio|>', audio: wav8 }
                                 ])
    { count: res[:embeddings].length, lens: res[:embeddings].map(&:length) }
  end

  def run_local_case(item)
    provider = Molecule::Providers::Embeddings::Local.new(**item.fetch(:config),
                                                          pipeline: LocalMlDoubles.local_pipeline)
    actual = item.fetch(:ops).map { |op, arg| execute_local_op(provider, op, arg) }
    provider.close
    assert_equal item.fetch(:outcomes), actual
  end

  def execute_local_op(provider, operation, arg)
    ruby_op = operation.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    res = arg.nil? ? provider.public_send(ruby_op) : provider.public_send(ruby_op, arg)
    { result: res }.compact
  rescue StandardError => e
    { error: e.message }
  end
end

# Bergamot, MADLAD and Pinecone test helpers kept compact for RuboCop limits.
module TranslationVectorHelpers
  private

  def build_bergamot_engine(calls)
    engine = Object.new
    engine.define_singleton_method(:translate) do |models:, texts:, html:|
      calls << { models: models.map { |m| m[:key] }, texts:, html: }
      texts.map do |text|
        next 'DROPPED_NO_TOKEN' if !html && text.include?('DROP')
        next text.sub('You have ', 'Du hast  ').sub(' items', 'Artikel') if html

        "[#{models.map { |m| m[:key] }.join('>')}] #{text}"
      end
    end
    engine
  end

  def build_bergamot_fetch(records)
    lambda do |url|
      return { status: 200, data: JSON.generate(data: records) } if url.end_with?('/records')

      found = records.find { |rec| url.end_with?(rec[:attachment][:location]) }
      found ? { status: 200, data: found[:name] } : { status: 404, data: 'missing' }
    end
  end

  def assert_bergamot_results(provider, ref, calls)
    assert_equal ref[:tDirect], provider.translate(
      text: ['Hi {{name}}', 'DROP You have {{count}} items & more'],
      sourceLang: 'EN-US', targetLang: 'DE', protect: %w[{{name}} {{count}}]
    )
    assert_equal ref[:tPivot], provider.translate(text: 'Hallo', sourceLang: 'de', targetLang: 'fr')
    assert_equal ref[:tHtml], provider.translate(text: '<b>Hi {{name}}</b>', sourceLang: 'en', targetLang: 'de',
                                                 protect: ['{{name}}'], tagHandling: 'html')
    assert_bergamot_extras(provider, ref, calls)
  end

  def assert_bergamot_extras(provider, ref, calls)
    assert_equal ref[:tSame], provider.translate(text: 'same', sourceLang: 'en', targetLang: 'en-GB')
    assert_equal ref[:tEmpty], provider.translate(text: [], targetLang: 'de')
    assert_equal ref[:unsupported], capture_bergamot_error(provider)
    assert_bergamot_meta(provider, ref, calls)
  end

  def assert_bergamot_meta(provider, ref, calls)
    assert_equal ref[:sources], provider.get_supported_languages('source')
    assert_equal ref[:targets], provider.get_supported_languages('target')
    assert_equal ref[:engineCalls], calls
    usage = provider.get_usage
    assert_equal ref[:usage], { count: usage[:characterCount], unlimited: usage[:characterLimit] == Float::INFINITY }
  end

  def capture_bergamot_error(provider)
    provider.translate(text: 'x', sourceLang: 'en', targetLang: 'ja')
  rescue Molecule::Providers::Translations::UnsupportedLanguagePairError => e
    { message: e.message, code: e.code, sourceLang: e.source_lang, targetLang: e.target_lang }
  end

  def capture_madlad_error(provider, params)
    provider.translate(params)
  rescue Molecule::Providers::Translations::MadladSidecarError => e
    { message: e.message, status: e.status }
  rescue Molecule::Providers::Translations::UnsupportedLanguageError => e
    { message: e.message, code: e.code, targetLang: e.target_lang }
  end

  def run_pinecone_sequence(ref)
    p1 = Molecule::Providers::Vector::Pinecone.new(apiKey: 'pc-test', waitUntilReady: false)
    p1.create_collection(name: 'items', dimension: 2, metric: 'cosine')
    assert_equal ref[:listed], p1.list_collections
    run_pinecone_crud(p1, ref)
    p2 = Molecule::Providers::Vector::Pinecone.new(apiKey: 'pc-test', waitUntilReady: true,
                                                   cloud: 'gcp', region: 'us-central1', sleeper: ->(_) {})
    p2.create_collection(name: 'euc', dimension: 2, metric: 'euclidean')
    assert_equal ref[:eucQuery], p2.query(collection: 'euc', embedding: [1, 0], minScore: 0.3)
  end

  def run_pinecone_crud(provider, ref)
    records = Array.new(102) do |i|
      base = { id: "r#{i}", embedding: [1, 0] }
      i.zero? ? base.merge(metadata: { n: 2 }, content: 'one') : base
    end
    provider.upsert(collection: 'items', records: [])
    provider.upsert(collection: 'items', records:)
    assert_pinecone_reads(provider, ref)
    provider.delete(collection: 'items', ids: [])
    provider.delete(collection: 'items', ids: ['a'])
    provider.delete_collection('items')
  end

  def assert_pinecone_reads(provider, ref)
    filters = [{ field: 'n', operator: 'gte', value: 2 }, { field: 'type', operator: 'in', value: %w[A B] }]
    assert_equal ref[:queried], provider.query(collection: 'items', embedding: [1, 0],
                                               topK: 5, minScore: 0.5, filter: filters)
    assert_equal ref[:fetchedEmpty], provider.fetch(collection: 'items', ids: [])
    assert_equal ref[:fetched], provider.fetch(collection: 'items', ids: %w[a b])
  end
end

# Parity tests for embeddinggemma, local embeddings, bergamot, madlad and pinecone.
class LocalMlVectorTest < Minitest::Test
  include LocalMlVectorHelpers
  include TranslationVectorHelpers

  Translations = Molecule::Providers::Translations
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/local_ml_vector.mjs'))
  raise 'Published local ML / vector providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **opts) = exchange('GET', url, nil, opts)
  def post(url, body = nil, **opts) = exchange('POST', url, body, opts)
  def delete(url, **opts) = exchange('DELETE', url, nil, opts)

  def test_embeddinggemma
    ref = REF.fetch(:embeddinggemma)
    ref.fetch(:cases).each_with_index { |item, idx| run_eg_case(item, idx, ref.fetch(:wav8)) }
  end

  def test_local
    REF.fetch(:local).each { |item| run_local_case(item) }
  end

  def test_bergamot
    ref = REF.fetch(:bergamot)
    ref[:langCodes].each { |code, exp| assert_equal exp, Translations::BergamotLanguages.to_bergamot_language(code) }
    ref[:filterChecks].each { |expr, exp| assert_equal exp, Translations::BergamotRegistry.matches_server?(expr) }
    run_bergamot_dir(ref)
  end

  def test_madlad
    ref = REF.fetch(:madlad)
    ref[:langCodes].each do |code, exp|
      assert_equal exp, Translations::MadladLanguages.to_madlad_language(code, Set['ms_Arab'])
    end
    @replies = ref.fetch(:replies).dup
    @calls = []
    assert_madlad_results(build_madlad, ref)
  end

  def test_pinecone
    ref = REF.fetch(:pinecone)
    err = assert_raises(ArgumentError) { Molecule::Providers::Vector::Pinecone.new(apiKey: '') }
    assert_equal ref[:emptyKeyErr], err.message
    @replies = ref.fetch(:responses).dup
    @calls = []
    run_pinecone_sequence(ref)
    assert_equal ref.fetch(:calls), @calls
  end

  private

  def run_bergamot_dir(ref)
    Dir.mktmpdir('bergamot-rb-') do |dir|
      calls = []
      provider = Translations::Bergamot.new(
        cacheDir: dir, recordsUrl: 'https://bergamot.test/records', attachmentsUrl: 'https://bergamot.test/',
        engine: build_bergamot_engine(calls), fetch: build_bergamot_fetch(ref[:records])
      )
      assert_bergamot_results(provider, ref, calls)
    end
  end

  def build_madlad
    Translations::Madlad.new(
      baseUrl: 'https://madlad.test/', apiKey: 'mk-1', batchSize: 2,
      beamSize: 2, maxLength: 128, sleeper: ->(_) {}
    )
  end

  def assert_madlad_results(provider, ref)
    assert_equal ref[:langs], provider.get_supported_languages
    assert_equal ref[:translated], provider.translate(
      text: ['Hello {u}!', 'Good {u}', 'Great {u}', 'Part one {u} part two'],
      sourceLang: 'en', targetLang: 'DE', protect: ['{u}']
    )
    assert_madlad_errors_and_usage(provider, ref)
  end

  def assert_madlad_errors_and_usage(provider, ref)
    assert_equal ref[:err400], capture_madlad_error(provider, text: 'fail', targetLang: 'zh-TW')
    assert_equal ref[:errUnsupported], capture_madlad_error(provider, text: 'x', targetLang: 'xx')
    assert_equal ref[:empty], provider.translate(text: [], targetLang: 'de')
    assert_equal ref.fetch(:calls), @calls
    usage = provider.get_usage
    assert_equal ref[:usage], { count: usage[:characterCount], unlimited: usage[:characterLimit] == Float::INFINITY }
  end

  def exchange(verb, url, body, opts)
    status_code, payload = @replies.shift
    headers = opts.fetch(:headers, {}).transform_keys { |key| key.to_s.downcase.to_sym }
    decoded = body.nil? ? nil : JSON.parse(JSON.generate(body), symbolize_names: true)
    @calls << [url, verb, headers, decoded]
    data = payload.is_a?(String) ? payload : JSON.generate(payload)
    { status: status_code, data:, headers: {} }
  end
end
