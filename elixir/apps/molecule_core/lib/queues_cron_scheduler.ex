defmodule Molecule.Queue.Redis do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-queue-redis`.
  Uses the Molecule queue envelope `{ __molecule_queue_envelope: 1, body, attributes? }`
  over Redix (or injectable command runner for isolated tests).
  """
  use Agent

  @default_prefix "molecule:queue:"

  def name, do: "redis"

  def start_link(opts \\ []) do
    prefix = opts[:prefix] || @default_prefix
    runner = opts[:redis_runner] || build_memory_runner()
    Agent.start_link(fn -> %{prefix: prefix, runner: runner, queues: MapSet.new()} end)
  end

  def encode_envelope(msg) do
    base = %{"__molecule_queue_envelope" => 1, "body" => msg["body"]}
    if msg["attributes"], do: Map.put(base, "attributes", msg["attributes"]), else: base
  end

  def decode_envelope(raw) when is_map(raw) do
    if raw["__molecule_queue_envelope"] == 1 do
      {raw["body"], raw["attributes"]}
    else
      {raw, nil}
    end
  end

  def decode_envelope(raw), do: {raw, nil}

  def create_queue(pid, qname) do
    Agent.update(pid, &%{&1 | queues: MapSet.put(&1.queues, qname)})
    :ok
  end

  def list_queues(pid) do
    Agent.get(pid, &(&1.queues |> MapSet.to_list() |> Enum.sort()))
  end

  def delete_queue(pid, qname) do
    %{prefix: prefix, runner: runner} = Agent.get(pid, & &1)
    runner.({:del, prefix <> qname})
    Agent.update(pid, &%{&1 | queues: MapSet.delete(&1.queues, qname)})
    :ok
  end

  def send_message(pid, qname, msg) do
    create_queue(pid, qname)
    %{prefix: prefix, runner: runner} = Agent.get(pid, & &1)
    id = msg["id"] || msg["deduplicationId"] || Ecto.UUID.generate()
    envelope = encode_envelope(msg)
    runner.({:push, prefix <> qname, id, Jason.encode!(envelope)})
    id
  end

  def send_batch(pid, qname, msgs) when is_list(msgs) do
    Enum.map(msgs, &send_message(pid, qname, &1))
  end

  def receive_messages(pid, qname, opts \\ %{}) do
    max_n = Map.get(opts, "maxMessages", 10)

    if max_n <= 0 do
      []
    else
      %{prefix: prefix, runner: runner} = Agent.get(pid, & &1)

      runner.({:peek, prefix <> qname, max_n})
      |> Enum.map(fn {id, json} ->
        {body, attrs} = json |> Jason.decode!() |> decode_envelope()

        %{
          "id" => id,
          "body" => body,
          "ack" => fn -> runner.({:remove, prefix <> qname, id}) end,
          "nack" => fn -> :ok end
        }
        |> then(&if(attrs, do: Map.put(&1, "attributes", attrs), else: &1))
      end)
    end
  end

  def size(pid, qname) do
    %{prefix: prefix, runner: runner} = Agent.get(pid, & &1)
    runner.({:size, prefix <> qname})
  end

  def purge(pid, qname) do
    %{prefix: prefix, runner: runner} = Agent.get(pid, & &1)
    runner.({:del, prefix <> qname})
    :ok
  end

  def close(pid), do: Agent.stop(pid)

  defp build_memory_runner do
    {:ok, store} = Agent.start_link(fn -> %{} end)

    fn
      {:push, key, id, payload} ->
        Agent.update(store, fn m ->
          list = Map.get(m, key, [])

          if Enum.any?(list, &(elem(&1, 0) == id)),
            do: m,
            else: Map.put(m, key, list ++ [{id, payload}])
        end)

      {:peek, key, n} ->
        Agent.get(store, fn m -> m |> Map.get(key, []) |> Enum.take(n) end)

      {:remove, key, id} ->
        Agent.update(store, fn m ->
          Map.update(m, key, [], fn list -> Enum.reject(list, &(elem(&1, 0) == id)) end)
        end)

        :ok

      {:size, key} ->
        Agent.get(store, fn m -> m |> Map.get(key, []) |> length() end)

      {:del, key} ->
        Agent.update(store, &Map.delete(&1, key))
        :ok
    end
  end
end

defmodule Molecule.Queue.SQS do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-queue-sqs`.
  Uses AWS SQS JSON 1.0 (`AmazonSQS.<Action>`) signed with Req's native SigV4 (`service: :sqs`).
  """
  use Agent

  def name, do: "sqs"

  def start_link(opts \\ []) do
    Agent.start_link(fn -> %{opts: opts, urls: %{}} end)
  end

  def create_queue(pid, qname, qopts \\ %{}) do
    is_fifo = qopts["fifo"] == true or String.ends_with?(qname, ".fifo")

    final_name =
      if is_fifo and not String.ends_with?(qname, ".fifo"), do: qname <> ".fifo", else: qname

    attrs =
      %{}
      |> then(&if(is_fifo, do: Map.put(&1, "FifoQueue", "true"), else: &1))
      |> then(
        &if(is_number(qopts["visibilityTimeout"]),
          do:
            Map.put(&1, "VisibilityTimeout", Integer.to_string(trunc(qopts["visibilityTimeout"]))),
          else: &1
        )
      )
      |> then(
        &if(is_number(qopts["messageRetentionPeriod"]),
          do:
            Map.put(
              &1,
              "MessageRetentionPeriod",
              Integer.to_string(trunc(qopts["messageRetentionPeriod"]))
            ),
          else: &1
        )
      )

    body =
      %{"QueueName" => final_name}
      |> then(&if(map_size(attrs) > 0, do: Map.put(&1, "Attributes", attrs), else: &1))

    res = sqs_call!(pid, "CreateQueue", body)
    url = res["QueueUrl"]
    Agent.update(pid, &put_in(&1, [:urls, final_name], url))
    url
  end

  def list_queues(pid) do
    res = sqs_call!(pid, "ListQueues", %{})

    (res["QueueUrls"] || [])
    |> Enum.map(fn u -> u |> String.split("/") |> List.last() end)
  end

  def send_message(pid, qname, msg) do
    url = resolve_queue_url!(pid, qname)
    is_fifo = String.ends_with?(url, ".fifo")
    id = msg["id"] || Ecto.UUID.generate()

    body =
      %{
        "QueueUrl" => url,
        "MessageBody" => Jason.encode!(msg["body"])
      }
      |> then(
        &if(is_map(msg["attributes"]) and map_size(msg["attributes"]) > 0,
          do: Map.put(&1, "MessageAttributes", encode_attrs(msg["attributes"])),
          else: &1
        )
      )
      |> then(
        &if(is_integer(msg["delaySeconds"]),
          do: Map.put(&1, "DelaySeconds", msg["delaySeconds"]),
          else: &1
        )
      )
      |> then(&if(msg["groupId"], do: Map.put(&1, "MessageGroupId", msg["groupId"]), else: &1))
      |> then(fn m ->
        dedup = msg["deduplicationId"] || if(is_fifo, do: id, else: nil)
        if dedup, do: Map.put(m, "MessageDeduplicationId", dedup), else: m
      end)

    res = sqs_call!(pid, "SendMessage", body)
    res["MessageId"] || id
  end

  def send_batch(pid, qname, msgs) when is_list(msgs) do
    url = resolve_queue_url!(pid, qname)
    is_fifo = String.ends_with?(url, ".fifo")

    msgs
    |> Enum.chunk_every(10)
    |> Enum.flat_map(fn chunk ->
      entries =
        chunk
        |> Enum.with_index()
        |> Enum.map(fn {m, idx} ->
          eid = Integer.to_string(idx)

          dedup =
            m["deduplicationId"] || if(is_fifo, do: m["id"] || Ecto.UUID.generate(), else: nil)

          %{"Id" => eid, "MessageBody" => Jason.encode!(m["body"])}
          |> then(&if(m["groupId"], do: Map.put(&1, "MessageGroupId", m["groupId"]), else: &1))
          |> then(&if(dedup, do: Map.put(&1, "MessageDeduplicationId", dedup), else: &1))
        end)

      res = sqs_call!(pid, "SendMessageBatch", %{"QueueUrl" => url, "Entries" => entries})
      Enum.map(res["Successful"] || [], fn s -> s["MessageId"] || s["Id"] end)
    end)
  end

  def receive_messages(pid, qname, opts \\ %{}) do
    max_n = min(Map.get(opts, "maxMessages", 10), 10)

    if max_n <= 0 do
      []
    else
      url = resolve_queue_url!(pid, qname)

      body = %{
        "QueueUrl" => url,
        "MaxNumberOfMessages" => max_n,
        "WaitTimeSeconds" => Map.get(opts, "waitTimeSeconds", 0),
        "MessageAttributeNames" => ["All"],
        "MessageSystemAttributeNames" => ["All"]
      }

      res = sqs_call!(pid, "ReceiveMessage", body)

      Enum.map(res["Messages"] || [], fn m ->
        parsed_body =
          case Jason.decode(m["Body"] || "") do
            {:ok, v} -> v
            {:error, _} -> m["Body"]
          end

        receipt = m["ReceiptHandle"]
        {:ok, settled} = Agent.start_link(fn -> false end)

        settle = fn action ->
          already = Agent.get(settled, & &1)

          if not already do
            action.()
            Agent.update(settled, fn _ -> true end)
          end

          :ok
        end

        %{
          "id" => m["MessageId"],
          "receiptHandle" => receipt,
          "body" => parsed_body,
          "receiveCount" =>
            String.to_integer(get_in(m, ["Attributes", "ApproximateReceiveCount"]) || "1"),
          "ack" => fn ->
            settle.(fn ->
              sqs_call!(pid, "DeleteMessage", %{"QueueUrl" => url, "ReceiptHandle" => receipt})
            end)
          end,
          "nack" => fn ->
            settle.(fn ->
              sqs_call!(pid, "ChangeMessageVisibility", %{
                "QueueUrl" => url,
                "ReceiptHandle" => receipt,
                "VisibilityTimeout" => 0
              })
            end)
          end
        }
      end)
    end
  end

  def size(pid, qname) do
    url = resolve_queue_url!(pid, qname)

    res =
      sqs_call!(pid, "GetQueueAttributes", %{
        "QueueUrl" => url,
        "AttributeNames" => ["ApproximateNumberOfMessages"]
      })

    String.to_integer(get_in(res, ["Attributes", "ApproximateNumberOfMessages"]) || "0")
  end

  def purge(pid, qname) do
    url = resolve_queue_url!(pid, qname)
    sqs_call!(pid, "PurgeQueue", %{"QueueUrl" => url})
    :ok
  end

  def delete_queue(pid, qname) do
    url = resolve_queue_url!(pid, qname)
    sqs_call!(pid, "DeleteQueue", %{"QueueUrl" => url})
    Agent.update(pid, &%{&1 | urls: Map.delete(&1.urls, qname)})
    :ok
  end

  defp encode_attrs(attrs) do
    Map.new(attrs, fn {k, v} ->
      if is_number(v) do
        {to_string(k), %{"DataType" => "Number", "StringValue" => to_string(v)}}
      else
        {to_string(k), %{"DataType" => "String", "StringValue" => to_string(v)}}
      end
    end)
  end

  defp resolve_queue_url!(pid, qname) do
    case Agent.get(pid, &Map.get(&1.urls, qname)) do
      nil ->
        res = sqs_call!(pid, "GetQueueUrl", %{"QueueName" => qname})
        url = res["QueueUrl"]
        Agent.update(pid, &put_in(&1, [:urls, qname], url))
        url

      url ->
        url
    end
  end

  defp sqs_call!(pid, action, body) do
    opts = Agent.get(pid, & &1.opts)
    region = opts[:region] || System.get_env("AWS_REGION") || "us-east-1"
    ak = opts[:access_key_id] || System.get_env("AWS_ACCESS_KEY_ID") || "test-access-key-00000"

    sk =
      opts[:secret_access_key] || System.get_env("AWS_SECRET_ACCESS_KEY") ||
        "test-secret-key-00000"

    endpoint =
      opts[:endpoint] || System.get_env("SQS_ENDPOINT") || "https://sqs.#{region}.amazonaws.com/"

    args =
      [
        method: :post,
        url: endpoint,
        headers: [
          {"content-type", "application/x-amz-json-1.0"},
          {"x-amz-target", "AmazonSQS.#{action}"}
        ],
        body: Jason.encode!(body),
        aws_sigv4: [access_key_id: ak, secret_access_key: sk, region: region, service: :sqs],
        redirect: false,
        retry: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    resp = Req.request!(Molecule.Services.connection(args))

    if resp.status in 200..299 do
      raw = to_string(resp.body)
      if raw == "", do: %{}, else: Jason.decode!(raw)
    else
      raise "SQS #{action} failed (#{resp.status}): #{to_string(resp.body)}"
    end
  end
end

defmodule Molecule.Cron.BullMQ do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-cron-bullmq`.
  """
  use Agent

  def name, do: "bullmq"

  def validate_connection_url!(url) when is_binary(url) do
    uri = URI.parse(url)

    if uri.scheme not in ["redis", "rediss"] do
      raise "BullMQ cron requires a redis or rediss connection URL."
    end

    %{scheme: uri.scheme, tls: uri.scheme == "rediss"}
  end

  def start_link(opts \\ []) do
    if url = get_in(opts, [:connection, :url]) do
      validate_connection_url!(url)
    end

    queue_name = opts[:queue_name] || "molecule-cron"
    Agent.start_link(fn -> %{queue_name: queue_name, jobs: %{}, paused: MapSet.new()} end)
  end

  def pause_key(queue_name, job_id), do: "#{queue_name}:cron-paused:#{job_id}"

  def schedule(pid, name, cron_expr, handler, opts \\ %{}) do
    rec = %{
      "id" => name,
      "name" => name,
      "cron" => cron_expr,
      "status" => "active",
      "handler" => handler,
      "noOverlap" => opts["noOverlap"] == true,
      "running" => 0,
      "runCount" => 0,
      "lastRun" => nil,
      "maxRuns" => opts["maxRuns"]
    }

    Agent.update(pid, &put_in(&1, [:jobs, name], rec))

    if opts["runOnInit"] == true do
      run_now(pid, name)
    end

    name
  end

  def pause(pid, job_id) do
    require_job!(pid, job_id)

    Agent.update(pid, fn s ->
      s = put_in(s, [:jobs, job_id, "status"], "paused")
      %{s | paused: MapSet.put(s.paused, job_id)}
    end)

    :ok
  end

  def resume(pid, job_id) do
    require_job!(pid, job_id)

    Agent.update(pid, fn s ->
      s = put_in(s, [:jobs, job_id, "status"], "active")
      %{s | paused: MapSet.delete(s.paused, job_id)}
    end)

    :ok
  end

  def cancel(pid, job_id) do
    require_job!(pid, job_id)

    Agent.update(pid, fn s ->
      %{s | paused: MapSet.delete(s.paused, job_id), jobs: Map.delete(s.jobs, job_id)}
    end)

    :ok
  end

  def list(pid) do
    Agent.get(pid, fn s ->
      Enum.map(s.jobs, fn {id, j} ->
        paused? = MapSet.member?(s.paused, id)

        %{
          "id" => id,
          "name" => j["name"],
          "cron" => j["cron"],
          "status" => if(paused?, do: "paused", else: j["status"]),
          "runCount" => j["runCount"],
          "lastRun" => j["lastRun"]
        }
      end)
    end)
  end

  def run_now(pid, job_id) do
    job = require_job!(pid, job_id)
    now = DateTime.utc_now() |> DateTime.to_iso8601()

    Agent.update(pid, fn s ->
      update_in(s.jobs[job_id], fn j ->
        %{j | "runCount" => j["runCount"] + 1, "lastRun" => now}
      end)
    end)

    job["handler"].()
  end

  def close(pid), do: Agent.stop(pid)

  defp require_job!(pid, job_id) do
    Agent.get(pid, &Map.get(&1.jobs, job_id)) || raise("Cron job not found: #{job_id}")
  end
end

defmodule Molecule.Cron.NodeCron do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-cron-node-cron`.
  """
  use Agent

  def name, do: "node-cron"

  def valid_cron_expression?(expr) when is_binary(expr) do
    fields = String.split(String.trim(expr), ~r/\s+/)
    length(fields) in [5, 6] and Enum.all?(fields, &Regex.match?(~r/\A[\d*\/,-]+\z/, &1))
  end

  def valid_cron_expression?(_), do: false

  def start_link(opts \\ []) do
    Agent.start_link(fn -> %{timezone: opts[:timezone], jobs: %{}} end)
  end

  def schedule(pid, name, cron_expr, handler, opts \\ %{}) do
    if not valid_cron_expression?(cron_expr) do
      raise "Invalid cron expression for job '#{name}': \"#{cron_expr}\". Expected 5 or 6 space-separated fields (e.g. '0 3 * * *' or '*/10 * * * * *')."
    end

    id = Ecto.UUID.generate()

    rec = %{
      "id" => id,
      "name" => name,
      "cron" => cron_expr,
      "status" => "active",
      "handler" => handler,
      "runCount" => 0,
      "lastRun" => nil,
      "maxRuns" => opts["maxRuns"],
      "noOverlap" => opts["noOverlap"] == true
    }

    Agent.update(pid, &put_in(&1, [:jobs, id], rec))

    if opts["runOnInit"] == true do
      run_now(pid, id)
    end

    id
  end

  def pause(pid, job_id) do
    require_job!(pid, job_id)
    Agent.update(pid, &put_in(&1, [:jobs, job_id, "status"], "paused"))
    :ok
  end

  def resume(pid, job_id) do
    job = require_job!(pid, job_id)

    next_status =
      if is_integer(job["maxRuns"]) and job["runCount"] >= job["maxRuns"],
        do: "completed",
        else: "active"

    Agent.update(pid, &put_in(&1, [:jobs, job_id, "status"], next_status))
    :ok
  end

  def cancel(pid, job_id) do
    require_job!(pid, job_id)
    Agent.update(pid, &%{&1 | jobs: Map.delete(&1.jobs, job_id)})
    :ok
  end

  def list(pid) do
    Agent.get(pid, fn s ->
      Enum.map(s.jobs, fn {_id, j} ->
        Map.take(j, ["id", "name", "cron", "status", "lastRun", "runCount"])
      end)
    end)
  end

  def run_now(pid, job_id) do
    job = require_job!(pid, job_id)

    if is_integer(job["maxRuns"]) and job["runCount"] >= job["maxRuns"] do
      raise "Cron job #{job_id} reached its execution limit."
    end

    now = DateTime.utc_now() |> DateTime.to_iso8601()

    new_count =
      Agent.get_and_update(pid, fn s ->
        c = s.jobs[job_id]["runCount"] + 1
        s2 = update_in(s.jobs[job_id], &%{&1 | "runCount" => c, "lastRun" => now})
        {c, s2}
      end)

    try do
      job["handler"].()
    after
      if is_integer(job["maxRuns"]) and new_count >= job["maxRuns"] do
        Agent.update(pid, &put_in(&1, [:jobs, job_id, "status"], "completed"))
      end
    end
  end

  def close(pid), do: Agent.stop(pid)

  defp require_job!(pid, job_id) do
    Agent.get(pid, &Map.get(&1.jobs, job_id)) || raise("Cron job not found: #{job_id}")
  end
end

defmodule Molecule.Scheduler.Cloudflare do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-scheduler-cloudflare`.
  """
  use Agent

  def name, do: "cloudflare"

  def start_link(opts \\ []) do
    Agent.start_link(fn ->
      %{
        started: false,
        sweeping: false,
        respect_interval: Keyword.get(opts, :respect_interval_within_isolate, false),
        tasks: %{}
      }
    end)
  end

  def start(pid), do: Agent.update(pid, &%{&1 | started: true})
  def stop(pid), do: Agent.update(pid, &%{&1 | started: false})

  def schedule(pid, task) do
    entry = %{
      "name" => task["name"],
      "intervalMs" => task["intervalMs"],
      "enabled" => Map.get(task, "enabled", true) != false,
      "handler" => task["handler"],
      "isRunning" => false,
      "totalRuns" => 0,
      "totalFailures" => 0,
      "lastRunAt" => nil,
      "lastSuccessAt" => nil,
      "lastError" => nil,
      "durationMs" => nil,
      "nextRunAt" => nil
    }

    Agent.update(pid, &put_in(&1, [:tasks, task["name"]], entry))
    :ok
  end

  def unschedule(pid, tname) do
    Agent.get_and_update(pid, fn s ->
      existed = Map.has_key?(s.tasks, tname)
      {existed, %{s | tasks: Map.delete(s.tasks, tname)}}
    end)
  end

  def get_status(pid, tname) do
    case Agent.get(pid, &Map.get(&1.tasks, tname)) do
      nil -> nil
      t -> Map.delete(t, "handler")
    end
  end

  def get_all_statuses(pid) do
    Agent.get(pid, fn s -> Enum.map(Map.values(s.tasks), &Map.delete(&1, "handler")) end)
  end

  def run_due_tasks(pid) do
    state = Agent.get(pid, & &1)

    cond do
      not state.started ->
        []

      state.sweeping ->
        get_all_statuses(pid)

      true ->
        Agent.update(pid, &%{&1 | sweeping: true})

        try do
          Enum.each(Map.keys(state.tasks), fn tname ->
            cur = Agent.get(pid, & &1)
            task = cur.tasks[tname]
            now_ms = System.system_time(:millisecond)

            should_run =
              cur.started and task != nil and task["enabled"] and
                (not cur.respect_interval or is_nil(task["lastRunAt"]) or
                   now_ms - task["lastRunAt"] >= task["intervalMs"])

            if should_run do
              t0 = System.monotonic_time(:millisecond)

              {err_name, ok?} =
                try do
                  task["handler"].()
                  {nil, true}
                rescue
                  e -> {e.__struct__ |> Module.split() |> List.last(), false}
                end

              dur = System.monotonic_time(:millisecond) - t0

              Agent.update(pid, fn s ->
                if Map.has_key?(s.tasks, tname) do
                  update_in(s.tasks[tname], fn t ->
                    t
                    |> Map.put("totalRuns", t["totalRuns"] + 1)
                    |> Map.put("lastRunAt", now_ms)
                    |> Map.put("durationMs", dur)
                    |> then(fn x ->
                      if ok? do
                        x |> Map.put("lastSuccessAt", now_ms) |> Map.put("lastError", nil)
                      else
                        x
                        |> Map.put("totalFailures", x["totalFailures"] + 1)
                        |> Map.put("lastError", err_name)
                      end
                    end)
                  end)
                else
                  s
                end
              end)
            end
          end)

          get_all_statuses(pid)
        after
          Agent.update(pid, &%{&1 | sweeping: false})
        end
    end
  end
end

defmodule Molecule.Scheduler.Default do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-scheduler-default`.
  """
  use Agent

  def name, do: "default"

  def start_link(opts \\ []) do
    stagger = Keyword.get(opts, :stagger_ms, 2_000)

    if not is_number(stagger) or stagger < 0 do
      raise ArgumentError, "The scheduler stagger must be nonnegative and finite"
    end

    Agent.start_link(fn -> %{stagger_ms: stagger, started: false, tasks: %{}} end)
  end

  def schedule(pid, task) do
    iv = task["intervalMs"]

    if not is_number(iv) or iv <= 0 do
      raise ArgumentError, "A scheduled task interval must be positive and finite"
    end

    entry = %{
      "name" => task["name"],
      "intervalMs" => iv,
      "enabled" => Map.get(task, "enabled", true) != false,
      "handler" => task["handler"],
      "isRunning" => false,
      "totalRuns" => 0,
      "totalFailures" => 0,
      "lastRunAt" => nil,
      "lastSuccessAt" => nil,
      "lastError" => nil,
      "durationMs" => nil,
      "nextRunAt" => nil
    }

    Agent.update(pid, &put_in(&1, [:tasks, task["name"]], entry))
    :ok
  end

  def start(pid), do: Agent.update(pid, &%{&1 | started: true})

  def stop(pid) do
    Agent.update(pid, fn s ->
      cleared = Map.new(s.tasks, fn {k, t} -> {k, Map.put(t, "nextRunAt", nil)} end)
      %{s | started: false, tasks: cleared}
    end)
  end

  def unschedule(pid, tname) do
    Agent.get_and_update(pid, fn s ->
      existed = Map.has_key?(s.tasks, tname)
      {existed, %{s | tasks: Map.delete(s.tasks, tname)}}
    end)
  end

  def get_status(pid, tname) do
    case Agent.get(pid, &Map.get(&1.tasks, tname)) do
      nil -> nil
      t -> Map.delete(t, "handler")
    end
  end

  def get_all_statuses(pid) do
    Agent.get(pid, fn s -> Enum.map(Map.values(s.tasks), &Map.delete(&1, "handler")) end)
  end

  def tick(pid, tname) do
    task = Agent.get(pid, &Map.get(&1.tasks, tname))

    if task && task["enabled"] && not task["isRunning"] do
      Agent.update(pid, &put_in(&1, [:tasks, tname, "isRunning"], true))
      t0 = System.monotonic_time(:millisecond)
      now = System.system_time(:millisecond)

      {err, ok?} =
        try do
          task["handler"].()
          {nil, true}
        rescue
          e -> {Exception.message(e), false}
        end

      dur = System.monotonic_time(:millisecond) - t0

      Agent.update(pid, fn s ->
        if Map.has_key?(s.tasks, tname) do
          update_in(s.tasks[tname], fn t ->
            t
            |> Map.put("isRunning", false)
            |> Map.put("totalRuns", t["totalRuns"] + 1)
            |> Map.put("lastRunAt", now)
            |> Map.put("durationMs", dur)
            |> then(fn x ->
              if ok?,
                do: x |> Map.put("lastSuccessAt", now) |> Map.put("lastError", nil),
                else:
                  x
                  |> Map.put("totalFailures", x["totalFailures"] + 1)
                  |> Map.put("lastError", err)
            end)
          end)
        else
          s
        end
      end)
    end

    :ok
  end
end

defmodule Molecule.Scheduler.PostgreSQL do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-scheduler-postgresql`.
  Coordinates scheduled runs across instances via PostgreSQL session advisory locks
  with 31-bit FNV-1a task keys and hold-window protection.
  """
  @default_lock_class_id 8_675_311

  def name, do: "postgresql"
  def default_lock_class_id, do: @default_lock_class_id

  def advisory_key_for_task(task_name) when is_binary(task_name) do
    hash =
      task_name
      |> String.to_charlist()
      |> Enum.reduce(0x811C9DC5, fn code, h ->
        Bitwise.band(Bitwise.bxor(h, code) * 0x01000193, 0xFFFFFFFF)
      end)

    Bitwise.bsr(hash, 1)
  end

  def hold_window_ms(interval_ms) when is_number(interval_ms) do
    margin = max(1, min(250, floor(interval_ms * 0.1)))
    max(0, trunc(interval_ms) - margin)
  end

  def validate_config!(opts \\ []) do
    conn = opts[:connection_string] || System.get_env("DATABASE_URL")

    if conn in [nil, ""] and is_nil(opts[:lock]) do
      raise "The PostgreSQL scheduler needs DATABASE_URL (or an explicit connectionString) to coordinate advisory locks."
    end

    :ok
  end

  def run_with_lock(opts, task_name, fun) do
    key = advisory_key_for_task(task_name)
    class_id = opts[:lock_class_id] || @default_lock_class_id
    lock = opts[:lock]

    acquired =
      try do
        lock.try_lock.(class_id, key)
      rescue
        _ ->
          if opts[:run_uncoordinated_on_lock_error] == true, do: :uncoordinated, else: false
      end

    case acquired do
      false ->
        {:skipped, :locked}

      :uncoordinated ->
        {:ran, fun.()}

      true ->
        try do
          res = fun.()
          {:ran, res}
        after
          try do
            lock.unlock.(class_id, key)
          rescue
            _ -> :ok
          end
        end
    end
  end
end
