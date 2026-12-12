# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/ai_tools/analysis/failure_kind'
require_relative '../lib/molecule/ai_tools/analysis/no_test_run'
require_relative '../lib/molecule/ai_tools/core/command_plan'
require_relative '../lib/molecule/ai_tools/core/input_normalizer'
require_relative '../lib/molecule/ai_tools/core/line_diff'
require_relative '../lib/molecule/ai_tools/playwright/trace_artifacts'
require_relative '../lib/molecule/ai_tools/tools/tools'
require_relative '../lib/molecule/providers/agent_runtime/claude_code'
require_relative '../lib/molecule/providers/agent_runtime/pi'
require_relative '../lib/molecule/providers/ai_agents/llm'

%w[ai code-sandbox].each { |slot| Molecule::Bond.unexpect_bond(slot) }

# Runtime parity with fake sandbox and streaming chat transports.
class AiToolsAgentsTest < Minitest::Test
  Tools = Molecule::Core::AiTools
  Agents = Molecule::Providers::AiAgents
  Runtime = Molecule::Providers::AgentRuntime
  SECRET = %w[fixture secret 123].join('-')
  CLAUDE_ENV = { 'ANTHROPIC_API_KEY' => SECRET, 'UNUSED_KEY' => 'never-forward-this' }.freeze
  PI_ENV = { 'OPENAI_API_KEY' => SECRET, 'UNUSED_KEY' => 'never-forward-this' }.freeze
  README_PATCH = <<~DIFF
    diff --git a/README.md b/README.md
    --- a/README.md
    +++ b/README.md
    @@ -1 +1 @@
    -Old
    +New
  DIFF

  # Streams a tool request followed by either a final answer or an in-band error.
  class ChatFeed
    attr_reader :requests

    def initialize(fail_run)
      @fail_run = fail_run
      @requests = []
    end

    def chat(request)
      @requests << { messages: request[:messages].dup, stream: request[:stream], thinking: request[:thinking] }
      events = @requests.length == 1 ? first_turn : second_turn
      events.each
    end

    private

    def first_turn
      [
        { type: 'thinking', content: 'Use arithmetic' },
        { type: 'text', content: 'Adding' },
        { type: 'tool_use', id: 'call-1', name: 'add', input: { n: 2 } },
        { type: 'done', usage: { inputTokens: 3, outputTokens: 4 } }
      ]
    end

    def second_turn
      usage = { inputTokens: 5, outputTokens: 6 }
      return [{ type: 'usage', usage: }, { type: 'error', message: 'fixture unavailable' }] if @fail_run

      [{ type: 'text', content: 'The result is ' }, { type: 'text', content: '3.' }, { type: 'done', usage: }]
    end
  end

  # Records runtime calls and supplies fixture CLI output without executing commands.
  class SandboxFeed
    attr_reader :calls

    def initialize(cli_output, open_egress)
      @cli_output = cli_output
      @open_egress = open_egress
      @calls = []
    end

    def id = 'sandbox-fixture'

    def create(config)
      @calls << ['create', config.fetch(:projectId).start_with?('agent-run-'), config.except(:projectId)]
      self
    end

    def apply_network(hosts) = @calls << ['network', hosts]
    def write_file(path, content) = @calls << ['write', path, content]
    def destroy(sandbox_id) = @calls << ['destroy', sandbox_id]

    def exec(command, options = {})
      target = command[%r{fetch\('https://([^/]+)/}, 1]
      return probe(target) if target
      return run_cli(command, options) if command.include?(' | ')

      @calls << ['exec', command]
      { exitCode: 0, stdout: command.include?('git diff') ? "README.md | 2\n#{README_PATCH}" : '', stderr: '' }
    end

    private

    def probe(target)
      @calls << ['probe', target]
      { exitCode: target == 'example.com' && !@open_egress ? 1 : 0 }
    end

    def run_cli(command, options)
      @calls << ['cli', command, options.fetch(:env).keys.map(&:to_s).sort]
      { exitCode: 0, stdout: @cli_output, stderr: '' }
    end
  end

  def setup
    @original_env = ENV.to_h
    Molecule::Bond.reset
  end

  def teardown
    ENV.replace(@original_env)
    Molecule::Bond.reset
  end

  def test_ai_tools
    actual = tool_input_observations.merge(tool_analysis_observations, tool_execution_observations)
    check_reference('tools', actual)
  end

  def test_ai_agents_llm
    check_reference('llm', { success: agent_run(false), failure: agent_run(true) })
  end

  def test_agent_runtime_claude_code
    check_reference('claude', claude_observations)
  end

  def test_agent_runtime_pi
    check_reference('pi', pi_observations)
  end

  # Published AI tool and agent loop observations.
  module ToolAndAgentObservations
    private

    def check_reference(section, actual)
      expected = reference.fetch(section)
      observed = JSON.parse(JSON.generate(actual))
      expected.each { |key, value| assert_equal value, observed.fetch(key), "#{section}.#{key}" }
      assert_equal expected.keys.sort, observed.keys.sort
    end

    def reference
      self.class.instance_variable_get(:@reference) || load_reference
    end

    def load_reference
      stdout, stderr, status = Open3.capture3('node', File.join(__dir__, 'reference/ai_tools_agents.mjs'))
      assert status.success?, stderr
      JSON.parse(stdout).tap { |result| self.class.instance_variable_set(:@reference, result) }
    end

    def tool_input_observations
      normalizer = Tools::InputNormalizer
      schema = { name: 'read_label', parameters: { type: 'object', required: %w[file_path content],
                                                   properties: { file_path: { type: 'string' },
                                                                 content: { type: 'string' } } } }
      guarded = normalizer.guard_tool_execute(schema) { |input| [input[:file_path].strip, input[:content]] }
      {
        normalized: normalizer.normalize_tool_input(schema, { filePath: 24, content: '' }),
        guarded: guarded.call({ file_path: 'fixture.txt', content: false }),
        missing: guarded.call({ content: '' })
      }
    end

    def tool_analysis_observations
      info = ['npx vitest list', 'npx vitest run', 'npx playwright test --list']
      failure = 'curl: (7) Failed to connect to localhost port 4000'
      command_plan_observations.merge(
        diff: Tools::LineDiff.diff_line_count(%w[a b c a], %w[a c d a e]),
        failure: Tools::Analysis::FailureKind.classify_run_failure(failure),
        informational: info.map { |command| Tools::Analysis::NoTestRun.command_runs_no_tests?(command) }
      )
    end

    def command_plan_observations
      codec = Tools::CommandPlan
      plan = codec.create_command_plan([{ id: 'list', command: 'npx vitest list' },
                                        { id: 'run', command: 'npx vitest run' }])
      command = codec.command_with_plan('sh fixture.sh', plan)
      first, second = plan.fetch(:steps)
      log = [first[:startMarker], 'listed', first[:endMarker], second[:startMarker], 'running'].join("\n")
      active = codec.command_step_view(command, log)
      active[:matchesMarker] = active.delete(:stepKey) == second[:startMarker]
      { command: codec.logical_command_text(command), active: }
    end

    def agent_run(fail_run)
      chat = ChatFeed.new(fail_run)
      Molecule::Bond.bond('ai', chat)
      events = []
      result = run_llm(events)
      { result:, events:, requests: chat.requests }
    ensure
      Molecule::Bond.unbond('ai')
    end

    def run_llm(events)
      Agents::LLM.provider.run({
                                 task: 'Add one',
                                 tools: [{ name: 'add', execute: ->(input) { { sum: input.fetch(:n) + 1 } } }],
                                 thinking: { budgetTokens: 32 }, onEvent: ->(event) { events << event[:type] }
                               })
    rescue Agents::AgentRunError => e
      { typed: true, message: e.message, usage: e.usage, steps: e.steps }
    end
  end

  # Runtime observations and recorded CLI fixtures.
  module RuntimeObservations
    private

    def claude_observations
      driver = Runtime::ClaudeCode.create_provider({ defaultModel: 'fixture' })
      output = JSON.generate({ result: "Finished #{SECRET}", usage: {
                               input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 2,
                               cache_creation_input_tokens: 1
                             } })
      {
        success: observe_runtime(driver, output, CLAUDE_ENV),
        open: observe_runtime(driver, output, CLAUDE_ENV, open_egress: true),
        invalid: observe_runtime(driver, output, CLAUDE_ENV, repo_url: 'http://example.test/repo')
      }
    end

    def pi_observations
      driver = Runtime::Pi.create_provider({ defaultModel: 'openai/fixture' })
      output = pi_output
      {
        events: Runtime::Pi.summarize_pi_events(output), model: Runtime::Pi.resolve_pi_model('openai/fixture'),
        success: observe_runtime(driver, output, PI_ENV), missingKey: observe_runtime(driver, output, {})
      }
    end

    def pi_output
      records = [{ type: 'session' }, { type: 'tool_execution_start', toolName: 'read', args: { path: 'README.md' } },
                 { type: 'message_end', message: pi_message }, { type: 'agent_settled' }]
      "#{records.map { |event| JSON.generate(event) }.join("\r\n")}\r\nfixture debug\n"
    end

    def pi_message
      {
        role: 'assistant', provider: 'openai', model: 'fixture', stopReason: 'stop',
        usage: { input: 5, output: 7, cacheRead: 2, cacheWrite: 1 },
        content: [{ type: 'text', text: "Finished #{SECRET}" }]
      }
    end

    def observe_runtime(driver, output, env, open_egress: false, repo_url: 'https://github.com/demo/example')
      sandbox = SandboxFeed.new(output, open_egress)
      Molecule::Bond.bond('code-sandbox', sandbox)
      log = []
      spec = { repoUrl: repo_url, instructions: 'Update the README title', allowedHosts: ['docs.example.test'] }
      artifact = driver.run(spec, { env:, onLog: log.method(:push) }).except(:computeMs)
      { artifact:, calls: sandbox.calls, log: }
    ensure
      Molecule::Bond.unbond('code-sandbox')
    end
  end

  # Exercises the public tool factory and trace diagnostics with in-memory fixtures.
  module ToolExecutionObservations
    private

    def tool_execution_observations
      { fileTools: exercise_file_tools, trace: trace_diagnostics }
    end

    def exercise_file_tools
      tools = Tools::Tools.build_tools(file_backend, { include: %w[edit_file read_file search_files exec_command] })
      run = ->(name, input) { tools.find { |tool| tool[:name] == name }.fetch(:execute).call(input) }
      {
        edit: run.call('edit_file', { path: 'README.md', old_string: 'Old title', new_string: 'New title' }),
        file: run.call('read_file', { path: 'README.md' }),
        search: run.call('search_files', { path: '.', pattern: 'New title' }),
        exec: run.call('exec_command', { command: 'printf ok' })
      }
    end

    def file_backend
      content = "Old title\n"
      {
        projectRoot: '/workspace',
        readFile: ->(_path) { content },
        writeFile: ->(_path, replacement) { content = replacement },
        run: method(:file_backend_run)
      }
    end

    def file_backend_run(command, _options = {})
      stdout = command.start_with?('{ grep') ? "/workspace/README.md:1:New title\n" : "ok\n"
      { stdout:, stderr: '', exitCode: 0 }
    end

    def trace_diagnostics
      command = 'BASE_URL=https://demo.example.test npx playwright test --retries=0 ' \
                '--config settings/config.ts | tail -5'
      trace = Tools::Playwright::TraceArtifacts
      {
        rewritten: trace.diagnosis_trace_command({ command:, cwd: '/workspace', readFile: trace_config_reader }),
        note: trace.failure_trace_note([count_mismatch_trace], 'demo.example.test')
      }
    end

    def trace_config_reader
      files = {
        '/workspace/settings/config.ts' => "import base from './base.js'; export default { ...base };",
        '/workspace/settings/base.ts' => "export default { use: { trace: 'on-first-retry' } };"
      }
      files.method(:fetch)
    end

    def count_mismatch_trace
      { spec: 'example.spec.ts', test: 'matches one element', requests: [], console: [], actions: [], otherContexts: [],
        countMismatch: { locator: 'getByText("Title")', received: 2, expected: 1, unreadable: 'unsupported-selector' } }
    end
  end

  include ToolAndAgentObservations
  include RuntimeObservations
  include ToolExecutionObservations
end
