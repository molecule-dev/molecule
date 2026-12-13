# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/ai/pipelines/document_extraction'
require_relative '../lib/molecule/ai/pipelines/email_composer'
require_relative '../lib/molecule/ai/pipelines/image_generation_pipeline'
require_relative '../lib/molecule/ai/pipelines/moderation_pipeline'
require_relative '../lib/molecule/ai/pipelines/quiz_generation'
require_relative '../lib/molecule/ai/pipelines/rag_qa'
require_relative '../lib/molecule/ai/pipelines/workflow_engine'

%w[ai ai-image-generation database datastore ai-embeddings ai-vector-store].each do |slot|
  Molecule::Bond.unexpect_bond(slot)
end

# Deterministic doubles for AI chat, embeddings, vector store, images, DB, logger, and HTTP.
module AiPipelineDoubles
  # Recorded AI chat adapter yielding scripted event sequences or raising errors.
  class ChatAdapter
    attr_reader :calls

    def initialize(replies)
      @replies = replies
      @calls = []
      @idx = 0
    end

    def chat(**req)
      @calls << req
      reply = @replies[@idx]
      @idx += 1
      raise reply[:throw_sync] if reply.is_a?(Hash) && reply[:throw_sync]
      return throwing_enum(reply[:throw_stream]) if reply.is_a?(Hash) && reply[:throw_stream]

      reply
    end

    private

    def throwing_enum(msg)
      Enumerator.new { |_y| raise msg }
    end
  end

  # Recorded image generation provider stub.
  class ImageAdapter
    attr_reader :calls

    def initialize(replies)
      @replies = replies
      @calls = []
      @idx = 0
    end

    def generate(params)
      @calls << params
      reply = @replies[@idx]
      @idx += 1
      raise reply[:throw_msg] if reply[:throw_msg]

      reply
    end
  end

  # Recorded logger stub capturing warn and error arguments.
  class LogSpy
    attr_reader :logs

    def initialize
      @logs = { error: [], warn: [] }
    end

    def trace(*) = nil
    def debug(*) = nil
    def info(*) = nil

    def warn(*args)
      @logs[:warn] << args.map { |arg| arg.is_a?(Exception) ? arg.message : arg }
    end

    def error(*args)
      @logs[:error] << args.map { |arg| normalize_arg(arg) }
    end

    private

    def normalize_arg(arg)
      arg.is_a?(Hash) && arg[:error].is_a?(Exception) ? { error: arg[:error].message } : arg
    end
  end

  # Recorded DataStore stub for moderation audit log rows.
  class StoreSpy
    attr_reader :rows
    attr_accessor :fail_writes

    def initialize
      @rows = []
      @fail_writes = false
    end

    def create(table, data)
      raise 'db down' if @fail_writes

      @rows << { table:, data: }
      { data: { id: "audit-#{@rows.length}" } }
    end
  end

  # Recorded embeddings provider stub.
  class EmbeddingsSpy
    attr_reader :calls

    def initialize
      @calls = { docs: [], queries: [] }
    end

    def embed_documents(texts)
      @calls[:docs] << texts
      texts.each_with_index.map { |text, i| [i + 1, text.length] }
    end

    def embed_query(query)
      @calls[:queries] << query
      [0.5, query.length]
    end
  end

  # Recorded vector store stub.
  class VectorSpy
    attr_reader :calls

    def initialize(query_replies)
      @replies = query_replies
      @calls = { upserts: [], deletes: [], queries: [] }
      @idx = 0
    end

    def upsert(**args)
      @calls[:upserts] << args
    end

    def delete(**args)
      @calls[:deletes] << args
    end

    def query(**args)
      @calls[:queries] << args
      res = @replies[@idx]
      @idx += 1
      res
    end
  end

  # Recorded HTTP client stub for workflow HTTP steps.
  class HttpSpy
    attr_reader :calls

    def initialize(replies)
      @replies = replies
      @calls = []
      @idx = 0
    end

    def request(url, **options)
      @calls << { url:, options: }
      reply = @replies[@idx]
      @idx += 1
      raise reply[:throw_msg] if reply[:throw_msg]

      reply
    end
  end
end

# Scenario runners for document extraction, email composer, and quiz generation.
module AiTextPipelines
  D = AiPipelineDoubles
  P = Molecule::Ai::Pipelines

  DOC_REPLIES = [
    [{ type: 'text', content: '{"data":{"invoice_number":"INV-1","total":100,"notes":"x"},' \
                              '"confidence":{"invoice_number":0.99},"reasoning":"r"}' }],
    [{ type: 'text', content: "```json\n{\"data\":{\"invoice_number\":\"INV-2\"},\"reasoning\":\"r\"}\n```" }],
    [{ type: 'text', content: "Here is data:\n```json\n{\"data\":{\"invoice_number\":\"INV-9\"}," \
                              "\"reasoning\":\"r\"}\n```\nThanks!" }],
    [{ type: 'text', content: 'totally not json' }],
    [{ type: 'tool_use', name: 'x' }, { type: 'text', content: '{"data":{"invoice_number":"INV-5"}}' }]
  ].freeze

  EMAIL_REPLIES = [
    [{ type: 'text', content: '{"subject":"Hi","body":"Hello.\\n\\nThanks,\\nA","reasoning":"r"}' }],
    [{ type: 'text', content: 'not json at all' }],
    [{ type: 'text', content: "```json\n{\"subject\":\"S\",\"body\":\"B\"}\n```" }],
    [{ type: 'text', content: '{"subject":"R1","body":"B1"}' }],
    [{ type: 'text', content: '{"subject":"R2","body":"B2"}' }],
    [{ type: 'tool_use', name: 'x' }, { type: 'text', content: '{"subject":"S3","body":"B3"}' }]
  ].freeze

  QUIZ_REPLIES = [
    [{ type: 'text', content: '{"source_summary":"about cats","questions":[{"id":"q1",' \
                              '"type":"multiple_choice","prompt":"P","options":["A","B"],"answer":"A"}]}' }],
    [{ type: 'text', content: 'junk' }],
    [{ type: 'text', content: "```json\n{\"questions\":[]}\n```" }],
    [{ type: 'text', content: '[{"question_id":"q1","submitted":"A","correct":true,"score":1.0,"feedback":"yes"},' \
                              '{"question_id":"q2","submitted":"a defn","correct":false,' \
                              '"score":0.5,"feedback":"close"}]' }],
    [{ type: 'text', content: "Grades:\n```json\n[{\"question_id\":\"q1\",\"submitted\":\"x\"," \
                              '"correct":false,"score":0.333},{"question_id":"q2","submitted":"y",' \
                              "\"correct\":false,\"score\":0.334}]\n```" }],
    [{ type: 'text', content: '[]' }], [{ type: 'text', content: 'nope' }],
    [{ type: 'text', content: '[{"question_id":"q1","submitted":"A","correct":true}]' }]
  ].freeze

  module_function

  def run_doc_extraction(ref)
    adapter = D::ChatAdapter.new(DOC_REPLIES)
    Molecule::Ai.provider = adapter
    results = ref[:inputs].map { |inp| P::DocumentExtraction.extract_fields(inp) }
    missing = ref[:missingCases].map { |row| P::DocumentExtraction.missing_required_fields(row[:result], row[:fields]) }
    { calls: adapter.calls, results:, missing: }
  end

  def run_email_composer(ref)
    adapter = D::ChatAdapter.new(EMAIL_REPLIES)
    Molecule::Ai.provider = adapter
    { calls: adapter.calls, results: ref[:inputs].map { |inp| P::EmailComposer.compose_email(inp) } }
  end

  def run_quiz_generation
    adapter = D::ChatAdapter.new(QUIZ_REPLIES)
    Molecule::Ai.provider = adapter
    { calls: adapter.calls, genOuts: quiz_gen_inputs.map { |inp| P::QuizGeneration.generate_quiz(inp) },
      gradeOuts: quiz_grade_inputs.map { |inp| P::QuizGeneration.grade_responses(inp) } }
  end

  def quiz_gen_inputs
    [{ source: 'cats are felines' }, { source: 'x' },
     { source: 'MITOSIS', questionCount: 8, types: %w[true_false short_answer],
       difficulty: 'hard', model: 'q-model' }]
  end

  def quiz_grade_inputs
    quiz = { questions: [
      { id: 'q1', type: 'multiple_choice', prompt: 'A?', options: %w[A B], answer: 'A', explanation: 'hidden' },
      { id: 'q2', type: 'short_answer', prompt: 'Define X', answer: 'a definition' }
    ] }
    [{ quiz:, responses: [{ question_id: 'q1', submitted: 'A' }, { question_id: 'q2', submitted: 'a defn' }] },
     { quiz:, responses: [{ question_id: 'q1', submitted: 'x' }, { question_id: 'q2', submitted: 'y' }] },
     { quiz: { questions: [] }, responses: [] },
     { quiz:, responses: [{ question_id: 'q1', submitted: 'A' }] },
     { quiz:, responses: [{ question_id: 'q1', submitted: 'A' }], model: 'g-model' }]
  end
end

# Scenario runners for image generation pipeline.
module AiImageScenarios
  D = AiPipelineDoubles
  P = Molecule::Ai::Pipelines::ImageGenerationPipeline

  module_function

  def run_all(ref)
    pure = run_pure_checks(ref)
    gen_calls, gen_results = run_generations
    pure.merge(genCalls: gen_calls, genResults: gen_results).merge(run_enhance)
  end

  def run_pure_checks(ref)
    Molecule::AiImageGeneration.provider = nil
    { styles: ref[:styleCases].map { |c| P.apply_style_to_prompt(c[:prompt], c[:modifier]) },
      models: ref[:modelCases].map { |c| P.default_resolve_model(c[:brandModel], c[:provider]) },
      noProvider: P.run_image_generation({ prompt: 'a cat' }) }
  end

  def run_generations
    img = D::ImageAdapter.new([
                                { images: [{ url: 'https://x/img.png', revisedPrompt: 'fluffy cat' }] },
                                { images: [{ base64: 'iVBORw0KG' }] },
                                { images: [{ url: 'https://x/u.png', base64: 'zzz' }] },
                                { images: [] }, { throw_msg: 'rate limited' },
                                { images: [{ url: 'https://x/custom.png' }] }
                              ])
    Molecule::AiImageGeneration.provider = img
    [img.calls, gen_inputs.map { |inp| P.run_image_generation(inp) }]
  end

  def gen_inputs
    [{ prompt: 'a cat', stylePromptModifier: 'photorealistic' },
     { prompt: 'a dog', model: 'reverie-xl-v3', provider: 'openai' },
     { prompt: 'a bird', size: '512x512', style: 'vivid', model: 'reverie-print' },
     { prompt: 'empty' }, { prompt: 'boom' },
     { prompt: 'custom', model: 'reverie-xl-v3', provider: 'openai',
       resolveModel: ->(model, prov) { "#{prov}:#{model}" } }]
  end

  def run_enhance
    Molecule::Bond.unbond_all('ai')
    enh_none = P.enhance_prompt({ prompt: 'a cat' })
    enh = D::ChatAdapter.new(enhance_replies)
    named = D::ChatAdapter.new([[{ type: 'text', content: 'named enhanced' }]])
    Molecule::Ai.provider = enh
    Molecule::Ai.register('special', named)
    { enhNone: enh_none, enhCalls: enh.calls, namedCalls: named.calls,
      enhResults: enhance_inputs.map { |inp| P.enhance_prompt(inp) } }
  end

  def enhance_replies
    [[{ type: 'text', content: 'A-' }, { type: 'text', text: 'B' }],
     [{ type: 'text', text: 'partial-' }, { type: 'error', message: 'boom' }],
     [{ type: 'text', content: "   \n  " }], { throw_sync: 'boom' },
     [{ type: 'text', content: 'custom sys' }], [{ type: 'text', content: 'fallback enhanced' }]]
  end

  def enhance_inputs
    [{ prompt: 'x' }, { prompt: 'orig' }, { prompt: 'ws' }, { prompt: 'sync' },
     { prompt: 'c', maxTokens: 200, temperature: 0.2, system: 'SYS' },
     { prompt: 'n', providerName: 'special' }, { prompt: 'fb', providerName: 'missing' }]
  end
end

# Scenario runners for moderation pipeline.
module AiModerationScenarios
  D = AiPipelineDoubles
  M = Molecule::Ai::Pipelines::ModerationPipeline

  REPLIES = [
    [{ type: 'text', content: '{"scores":{"hate":0.1,"harassment":0.2,"sexual":0,"self_harm":0,' \
                              '"violence":0.05,"illegal":0,"spam":0,"misinformation":0,"pii":0},' \
                              '"reasoning":"benign"}' }],
    [{ type: 'text', content: "```json\n{\"scores\":{\"hate\":2.5,\"harassment\":-0.3," \
                              '"spam":"not-a-number","pii":null,"violence":"0.45"},' \
                              "\"reasoning\":\"clamped\"}\n```" }],
    [{ type: 'text', content: '{"scores":{"bogus":0.5},"reasoning":"bad"}' }],
    [{ type: 'text', content: 'not json at all' }], [{ type: 'error', message: 'rate limited' }],
    { throw_stream: 'connection reset' },
    [{ type: 'text', content: '{"scores":{"hate":0.9},"reasoning":"slur"}' }],
    [{ type: 'text', content: '{"scores":{"hate":0.1},"reasoning":"ok"}' }],
    [{ type: 'text', content: '{"scores":{"hate":0.9},"reasoning":"auditfail"}' }]
  ].concat(Array.new(5) { [{ type: 'text', content: 'garbage' }] }).freeze

  module_function

  def run_all
    logger = D::LogSpy.new
    store = D::StoreSpy.new
    Molecule::Logger.logger = logger
    Molecule::Database.store = store
    adapter = D::ChatAdapter.new(REPLIES)
    Molecule::Ai.provider = adapter
    { defaultPolicy: M::DEFAULT_POLICY, calls: adapter.calls,
      classifyOuts: Array.new(6) { |i| project_classify(M.classify("payload-#{i}")) },
      policyCases: run_policy_cases, modOuts: run_moderate_cases(store),
      dbRows: store.rows, logs: logger.logs }
  end

  def project_classify(out)
    { scores: out[:scores], reasoning: out[:reasoning], error: out[:error]&.message }
  end

  def run_policy_cases
    [M.apply_policy([{ category: 'hate', score: 0.1 }, { category: 'spam', score: 0.2 }], 'r'),
     M.apply_policy([{ category: 'hate', score: 0.9 }], 'r'),
     M.apply_policy([{ category: 'hate', score: 0.75 }, { category: 'violence', score: 0.99 },
                     { category: 'spam', score: 0.95 }], 'r'),
     M.apply_policy([{ category: 'self_harm', score: 0.6 }], 'r'),
     M.apply_policy([{ category: 'violence', score: 1.0 }, { category: 'hate', score: 0.6 }], 'r',
                    { thresholds: { hate: 0.5 }, action: 'block' }),
     M.apply_policy([{ category: 'hate', score: 0.1 }], 'r', { thresholds: { hate: 0.9 }, action: 'block' })]
  end

  def run_moderate_cases(store)
    out = [M.moderate({ content: 'evil words', ownerId: 'user-1', resource: { type: 'comment', id: 'c-9' } }),
           M.moderate({ content: "#{'a' * 499}\u{1F600}tail" })]
    store.fail_writes = true
    out << M.moderate({ content: 'audit fail test' })
    store.fail_writes = false
    out.concat(run_error_modes)
  end

  def run_error_modes
    base = [M.moderate({ content: 'err-default' }),
            M.moderate({ content: 'err-block', policy: M::DEFAULT_POLICY.merge(onError: 'block'), audit: false }),
            M.moderate({ content: 'err-allow', policy: M::DEFAULT_POLICY.merge(onError: 'allow'), audit: false })]
    base.concat(run_env_error_modes)
  end

  def run_env_error_modes
    ENV['MODERATION_ON_ERROR'] = 'block'
    r1 = M.moderate({ content: 'err-env', policy: { thresholds: { hate: 0.7 }, action: 'flag' }, audit: false })
    ENV['MODERATION_ON_ERROR'] = 'allow'
    r2 = M.moderate({ content: 'err-override',
                      policy: { thresholds: { hate: 0.7 }, action: 'flag', onError: 'block' }, audit: false })
    [r1, r2]
  ensure
    ENV.delete('MODERATION_ON_ERROR')
  end
end

# Scenario runners for RAG QA pipeline.
module AiRagScenarios
  D = AiPipelineDoubles
  R = Molecule::Ai::Pipelines::RagQa

  module_function

  def run_all(ref)
    chunks = ref[:chunkCases].map { |c| R.chunk_text(c[:text], c[:opts]) }
    emb, vec, chat = wire_doubles
    run_calls.merge(chunks:, embedCalls: emb.calls, vectorCalls: vec.calls, chatCalls: chat.calls)
  end

  def wire_doubles
    emb = D::EmbeddingsSpy.new
    vec = D::VectorSpy.new(query_replies)
    chat = D::ChatAdapter.new(chat_replies)
    Molecule::AiEmbeddings.provider = emb
    Molecule::AiVectorStore.provider = vec
    Molecule::Ai.provider = chat
    [emb, vec, chat]
  end

  def chat_replies
    [[{ type: 'text', content: 'Part-A. ' }, { type: 'tool_use', name: 'x' }, { type: 'text', content: 'Part-B.' }],
     [{ type: 'text', content: 'custom-ans' }]]
  end

  def query_replies
    [[{ score: 0.95, record: { id: 'doc::0', content: 'hello', metadata: { source: 's' } } },
      { score: 0.42, record: { id: 'doc::1', content: nil } }], [],
     [{ score: 1, record: { id: 'a::0', content: 'cats are felines.' } },
      { score: 0.9, record: { id: 'b::0', content: 'dogs are canines.' } }],
     [{ score: 1, record: { id: 'a::0', content: 'a' * 80 } }]]
  end

  def run_calls
    idx_res = index_and_delete
    idx_res.merge(answer_calls)
  end

  def index_and_delete
    indexed = R.index_document({ collection: 'docs', documentId: 'd-9', text: 'a' * 25,
                                 metadata: { source: 'manual' }, chunking: { maxChars: 10, overlap: 2 } })
    empty = R.index_document({ collection: 'docs', documentId: 'empty', text: "   \n\n   " * 10,
                               chunking: { maxChars: 20, overlap: 2 } })
    R.delete_document({ collection: 'docs', documentId: 'd-7', maxChunks: 4 })
    retrieved = R.retrieve({ collection: 'docs', query: 'hello?', topK: 3,
                             filter: [{ field: 'source', operator: 'eq', value: 'manual' }] })
    { indexed:, indexedEmpty: empty, retrieved: }
  end

  def answer_calls
    { ansEmpty: R.answer_question({ collection: 'docs', question: 'unknown?' }),
      ansGrounded: R.answer_question({ collection: 'docs', question: 'what are cats and dogs?' }),
      ansCustom: R.answer_question({ collection: 'docs', question: 'q', topK: 8,
                                     promptTemplate: "CTX={{CONTEXT}}\nQ={{QUESTION}}",
                                     temperature: 0.7, model: 'rag-model' }) }
  end
end

# Scenario runners for workflow engine pipeline.
module AiWorkflowScenarios
  D = AiPipelineDoubles
  W = Molecule::Ai::Pipelines::WorkflowEngine

  EVAL_CTX = { user: { role: 'admin', age: 30 }, active: true, zero: 0, empty: '', nil: nil,
               list: [10, 20], arr: [], obj: {}, str: 'abc' }.freeze

  module_function

  def run_all(ref)
    evals = ref[:evalExpressions].map do |row|
      { expr: row[:expr], result: W.safe_evaluate_condition?(row[:expr], EVAL_CTX) }
    end
    http_spy, action_calls, engine = build_engine
    runs, ai_calls, custom_calls = execute_runs(engine)
    { evalExpressions: evals, httpCalls: http_spy.calls, actionCalls: action_calls,
      aiCalls: ai_calls, customEvalCalls: custom_calls, runs: }
  end

  def build_engine
    http = D::HttpSpy.new([
                            { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' },
                              data: { id: 7 } },
                            { status: 201, statusText: 'Created', headers: {}, data: nil },
                            { throw_msg: 'HTTP 404: Not Found' }
                          ])
    Molecule::HTTP.client = http
    action_calls = []
    [http, action_calls, W.create_workflow_engine(engine_opts(action_calls))]
  end

  def engine_opts(action_calls)
    { triggers: { ok: ->(ctx) { { derived: (ctx[:x] || 0) + 1 } }, boom: ->(_) { raise 'trigger boom' } },
      actions: { send: lambda { |params|
                         action_calls << params
                         { sent: true, id: 42 }
                       }, fail: ->(_) { raise 'action boom' } } }
  end

  def execute_runs(engine)
    Molecule::Bond.unbond_all('ai')
    runs = base_defs.map { |defn| engine.execute(defn) }
    ai_adapter = D::ChatAdapter.new([[{ type: 'text', content: 'Hi Alice' }]])
    Molecule::Ai.provider = ai_adapter
    runs << engine.execute({ trigger: 'ok', triggerInput: { name: 'Alice' },
                             steps: [{ type: 'ai_prompt', prompt: 'Greet ${$.name}', output: 'message' }] })
    runs.concat(extra_runs(custom_calls = []))
    [runs, ai_adapter.calls, custom_calls]
  end

  def base_defs
    [{ trigger: 'nope', steps: [] }, { trigger: 'boom', steps: [] }, full_def,
     { trigger: 'ok', triggerInput: { x: 1 },
       steps: [{ type: 'condition', expression: '$.x > 10' }, { type: 'action', action: 'send' }] },
     { trigger: 'ok', steps: [{ type: 'action', action: 'missing' }, { type: 'action', action: 'send' }] },
     { trigger: 'ok', steps: [{ type: 'action', action: 'fail' }] },
     { trigger: 'ok', steps: [{ type: 'http', url: 'https://api.test/404' }] },
     { trigger: 'ok', steps: [{ type: 'ai_prompt', prompt: 'hi', output: 'ans' }] },
     { trigger: 'ok', steps: [{ type: 'bogus' }] }]
  end

  def full_def
    { trigger: 'ok', triggerInput: { x: 5, name: 'Alice', token: 'tok' },
      steps: [{ type: 'condition', expression: '$.derived === 6' }, { type: 'delay', ms: 1 },
              { type: 'action', action: 'send', output: 'res.out',
                params: { msg: 'Hi ${$.name}', nested: { tags: ['u-${$.x}', '${$.missing.deep}'] } } },
              { type: 'http', url: 'https://api.test/items/${$.x}', output: 'item' },
              { type: 'http', method: 'POST', url: 'https://api.test/post',
                headers: { Authorization: 'Bearer ${$.token}' }, params: { q: '${$.name}' },
                body: { n: '${$.derived}' } }] }
  end

  def extra_runs(custom_calls)
    unsafe = W.create_workflow_engine({ triggers: { t: ->(_) { { a: 1, b: 2 } } }, actions: {},
                                        allowUnsafeConditionEval: true })
    custom = W.create_workflow_engine(custom_engine_opts(custom_calls))
    [unsafe.execute({ trigger: 't', steps: [{ type: 'condition', expression: '$.a + $.b === 3' }] }),
     custom.execute({ trigger: 't', steps: [{ type: 'condition', expression: 'anything' }] })]
  end

  def custom_engine_opts(custom_calls)
    { triggers: { t: ->(_) { { x: 1 } } }, actions: {},
      conditionEvaluator: lambda { |expr, ctx|
        custom_calls << { expr:, ctx: ctx.dup }
        true
      } }
  end
end

# Parity tests for the 7 @molecule/api-ai-* pipeline packages.
class AiPipelinesTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/ai_pipelines.mjs'))
  raise 'Published AI pipeline packages unavailable' unless status.success?

  REF = JSON.parse(raw.force_encoding(Encoding::UTF_8), symbolize_names: true)

  def teardown
    Molecule::Bond.reset
    Molecule::Logger.reset
  end

  def test_ai_document_extraction
    ref = REF.fetch(:documentExtraction)
    actual = AiTextPipelines.run_doc_extraction(ref)
    assert_equal ref[:calls], actual[:calls]
    assert_equal ref[:results], actual[:results]
    assert_equal ref[:missingCases].map { |c| c[:missing] }, actual[:missing]
  end

  def test_ai_email_composer
    ref = REF.fetch(:emailComposer)
    actual = AiTextPipelines.run_email_composer(ref)
    assert_equal ref[:calls], actual[:calls]
    assert_equal ref[:results], actual[:results]
  end

  def test_ai_image_generation_pipeline
    ref = REF.fetch(:imageGenerationPipeline)
    expected = ref.except(:styleCases, :modelCases).merge(
      styles: ref[:styleCases].map { |c| c[:out] },
      models: ref[:modelCases].map { |c| c[:out] }
    )
    assert_equal expected, AiImageScenarios.run_all(ref)
  end

  def test_ai_moderation_pipeline
    assert_equal REF.fetch(:moderationPipeline), AiModerationScenarios.run_all
  end

  def test_ai_quiz_generation
    assert_equal REF.fetch(:quizGeneration), AiTextPipelines.run_quiz_generation
  end

  def test_ai_rag_qa
    ref = REF.fetch(:ragQa)
    expected = ref.except(:chunkCases).merge(chunks: ref[:chunkCases].map { |c| c[:chunks] })
    assert_equal expected, AiRagScenarios.run_all(ref)
  end

  def test_ai_workflow_engine
    assert_equal REF.fetch(:workflowEngine), AiWorkflowScenarios.run_all(REF.fetch(:workflowEngine))
  end
end
