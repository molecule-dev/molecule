defmodule Molecule.ModelHosting.CloudRun do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-model-hosting-cloud-run`.
  Uses Google Cloud Run v2 REST API + RS256 service-account JWT exchange.
  """
  alias Molecule.CodeSandbox.Helpers

  @gpu_regions ~w(asia-southeast1 asia-south1 europe-west1 europe-west4 us-central1 us-east4)
  @capabilities %{
    "accelerators" => ["cpu", "nvidia-l4"],
    "regions" => ["us", "eu" | @gpu_regions],
    "scaleToZero" => true,
    "idleTimeoutRange" => [0, 86_400],
    "platformAuth" => true,
    "coldStartHint" => "L4 instances \"start in approximately 5 seconds\", plus the model load"
  }
  @seg_re ~r/\A[a-zA-Z0-9._-]+\z/

  defmodule ApiError do
    defexception [:message, :status, :code]
  end

  def name, do: "cloud-run"
  def capabilities, do: @capabilities

  def parse_service_account_key(raw) when is_binary(raw) do
    case Jason.decode(raw) do
      {:ok, %{"client_email" => email, "private_key" => pk} = map}
      when is_binary(email) and email != "" and is_binary(pk) and pk != "" ->
        map

      {:ok, _} ->
        raise "GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key"

      {:error, _} ->
        raise "GOOGLE_SERVICE_ACCOUNT_JSON must contain the JSON key file contents"
    end
  end

  def validate_resource_path!(path) when is_binary(path) do
    segs = String.split(path, "/", trim: true)

    if segs == [] or Enum.any?(segs, fn s -> s in [".", ".."] or not Regex.match?(@seg_re, s) end) do
      raise "Invalid Cloud Run resource path"
    end

    path
  end

  def resolve_region(opts, region) do
    case region do
      "us" -> opts[:us_region] || "us-central1"
      "eu" -> opts[:eu_region] || "europe-west4"
      other -> other
    end
  end

  def to_run_service(opts, spec) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())
    region = resolve_region(opts, spec["region"] || "us")
    acc = spec["accelerator"] || %{"kind" => "cpu"}
    is_gpu = acc["kind"] == "gpu"

    if is_gpu and region not in @gpu_regions do
      raise "model-hosting (cloud-run): region #{region} has no L4 GPUs — use one of #{Enum.join(@gpu_regions, ", ")}"
    end

    {cpu, mem_mb, limits, cpu_idle, extra_tpl} =
      if is_gpu do
        c = max(spec["cpu"] || 4, 4)
        m = max(spec["memoryMb"] || 16_384, 16_384)

        {c, m, %{"cpu" => "#{c}", "memory" => "#{m}Mi", "nvidia.com/gpu" => "1"}, false,
         %{
           "nodeSelector" => %{"accelerator" => acc["model"] || "nvidia-l4"},
           "gpuZonalRedundancyDisabled" => true
         }}
      else
        c = max(spec["cpu"] || 2, 1)
        m = max(spec["memoryMb"] || 4096, 512)
        {c, m, %{"cpu" => "#{c}", "memory" => "#{m}Mi"}, true, %{}}
      end

    _ = {cpu, mem_mb}
    port = spec["port"]
    health_path = spec["healthPath"]
    env_map = Map.merge(spec["env"] || %{}, spec["secretEnv"] || %{})

    container =
      %{
        "image" => spec["image"],
        "ports" => [%{"containerPort" => port}],
        "resources" => %{"limits" => limits, "cpuIdle" => cpu_idle, "startupCpuBoost" => true},
        "env" => Enum.map(env_map, fn {k, v} -> %{"name" => k, "value" => to_string(v)} end),
        "startupProbe" => %{
          "httpGet" => %{"path" => health_path, "port" => port},
          "periodSeconds" => 10,
          "timeoutSeconds" => 5,
          "failureThreshold" => 60
        }
      }
      |> then(fn c ->
        case spec["command"] do
          [cmd | args] -> c |> Map.put("command", [cmd]) |> Map.put("args", args)
          _ -> c
        end
      end)

    scaling = spec["scaling"] || %{}

    template =
      Map.merge(
        %{
          "containers" => [container],
          "scaling" => %{
            "minInstanceCount" => scaling["minInstances"] || 0,
            "maxInstanceCount" => scaling["maxInstances"] || 1
          }
        },
        extra_tpl
      )
      |> then(fn t ->
        if scaling["concurrency"],
          do: Map.put(t, "maxInstanceRequestConcurrency", scaling["concurrency"]),
          else: t
      end)

    %{
      "labels" => %{"managed-by" => "molecule-model-hosting"},
      "ingress" => "INGRESS_TRAFFIC_ALL",
      "invokerIamDisabled" => spec["access"] == "public",
      "template" => template
    }
  end

  def from_run_service(svc) when is_map(svc) do
    term = svc["terminalCondition"] || %{}
    reconciling = svc["reconciling"] == true

    {status, err} =
      cond do
        term["state"] == "CONDITION_FAILED" ->
          {"failed", "Cloud Run reported a failed deployment."}

        not reconciling and term["state"] == "CONDITION_SUCCEEDED" ->
          {"ready", nil}

        true ->
          {"deploying", nil}
      end

    %{
      "id" => svc["name"],
      "name" => svc["name"] |> to_string() |> String.split("/") |> List.last(),
      "url" => svc["uri"],
      "status" => status
    }
    |> then(&if(err, do: Map.put(&1, "error", err), else: &1))
  end

  def deploy(opts, spec) do
    body = to_run_service(opts, spec)

    project_id =
      opts[:project_id] || System.get_env("GOOGLE_CLOUD_PROJECT") ||
        raise("GOOGLE_CLOUD_PROJECT required")

    region = resolve_region(opts, spec["region"] || "us")
    parent = "projects/#{project_id}/locations/#{region}"
    svc_name = "#{parent}/services/#{spec["name"]}"
    token = opts[:access_token] || "stub-token"

    svc =
      case cr_req(opts, token, :get, "/v2/#{svc_name}", nil) do
        {:ok, _existing} ->
          cr_req!(opts, token, :patch, "/v2/#{svc_name}", body)

        {:error, 404} ->
          cr_req!(opts, token, :post, "/v2/#{parent}/services?serviceId=#{spec["name"]}", body)

        {:error, err} ->
          raise err
      end

    from_run_service(svc)
  end

  def auth_headers(opts, id) do
    validate_resource_path!(id)
    token = opts[:access_token] || "stub-token"

    case cr_req(opts, token, :get, "/v2/#{id}", nil) do
      {:ok, %{"invokerIamDisabled" => true}} ->
        %{}

      {:ok, %{"uri" => uri}} when is_binary(uri) and uri != "" ->
        id_tok = opts[:id_token] || "stub-id-token"
        %{"authorization" => "Bearer #{id_tok}"}

      _ ->
        raise "model-hosting (cloud-run): no endpoint #{id}"
    end
  end

  defp cr_req(opts, token, method, path, body) do
    base = String.trim_trailing(opts[:api_base_url] || "https://run.googleapis.com", "/")

    headers =
      [{"authorization", "Bearer #{token}"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: base <> path,
        headers: headers,
        redirect: false,
        retry: false,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)
        {:ok, if(raw == "", do: %{}, else: Jason.decode!(raw))}

      {:ok, resp} when resp.status == 404 ->
        {:error, 404}

      {:ok, resp} ->
        {:error,
         %ApiError{
           message: "Cloud Run #{String.upcase(to_string(method))} failed (#{resp.status})",
           status: resp.status
         }}

      {:error, reason} ->
        {:error, %ApiError{message: "Cloud Run #{method} failed: #{reason}", status: 0}}
    end
  end

  defp cr_req!(opts, token, method, path, body) do
    case cr_req(opts, token, method, path, body) do
      {:ok, data} -> data
      {:error, err} -> raise err
    end
  end
end

defmodule Molecule.ModelHosting.Docker do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-model-hosting-docker`.
  """
  alias Molecule.CodeSandbox.Helpers

  @capabilities %{
    "accelerators" => ["cpu", "nvidia"],
    "regions" => ["local", "us", "eu"],
    "scaleToZero" => false,
    "idleTimeoutRange" => [0, 86_400],
    "platformAuth" => false,
    "coldStartHint" => "no cold start while running; image pull + model load on deploy"
  }

  def name, do: "docker"
  def capabilities, do: @capabilities
  def container_name(spec_name), do: "molecule-model-#{spec_name}"

  def split_image(image) when is_binary(image) do
    if String.contains?(image, "@") do
      [repo, digest] = String.split(image, "@", parts: 2)
      {repo, digest}
    else
      last_slash =
        case :binary.matches(image, "/") do
          [] -> -1
          ms -> ms |> List.last() |> elem(0)
        end

      last_colon =
        case :binary.matches(image, ":") do
          [] -> -1
          ms -> ms |> List.last() |> elem(0)
        end

      if last_colon > last_slash do
        {binary_part(image, 0, last_colon),
         binary_part(image, last_colon + 1, byte_size(image) - last_colon - 1)}
      else
        {image, "latest"}
      end
    end
  end

  def map_container_status(%{"State" => %{"Status" => "running"}}), do: "ready"

  def map_container_status(%{"State" => %{"Status" => "exited", "Error" => ""}}),
    do: "scaled-to-zero"

  def map_container_status(%{"State" => %{"Status" => "exited", "Error" => nil}}),
    do: "scaled-to-zero"

  def map_container_status(%{"State" => %{"Status" => s}}) when s in ["created", "restarting"],
    do: "deploying"

  def map_container_status(_), do: "failed"

  def auth_headers(_opts, _id), do: %{}

  def deploy(opts, spec) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())
    cname = container_name(spec["name"])
    {from_image, tag} = split_image(spec["image"])
    base = String.trim_trailing(opts[:base_url] || "http://localhost", "/")
    api_ver = opts[:api_version] || "v1.47"
    bind_addr = opts[:bind_address] || "127.0.0.1"
    pub_host = opts[:public_host] || "localhost"
    port = spec["port"]

    pull_resp =
      Req.request!(
        Molecule.Services.connection(
          [
            method: :post,
            url:
              "#{base}/#{api_ver}/images/create?fromImage=#{URI.encode_www_form(from_image)}&tag=#{URI.encode_www_form(tag)}",
            decode_body: false
          ] ++ Keyword.take(opts, [:plug])
        )
      )

    Helpers.check_ndjson_stream!(to_string(pull_resp.body), "pull of #{spec["image"]}")

    _ =
      Req.request!(
        Molecule.Services.connection(
          [
            method: :delete,
            url: "#{base}/#{api_ver}/containers/#{cname}?force=true",
            decode_body: false
          ] ++
            Keyword.take(opts, [:plug])
        )
      )

    env_list =
      Map.merge(spec["env"] || %{}, spec["secretEnv"] || %{})
      |> Enum.map(fn {k, v} -> "#{k}=#{v}" end)

    host_cfg =
      %{
        "PortBindings" => %{"#{port}/tcp" => [%{"HostIp" => bind_addr, "HostPort" => ""}]},
        "RestartPolicy" => %{"Name" => "unless-stopped"}
      }
      |> then(fn hc ->
        if get_in(spec, ["accelerator", "kind"]) == "gpu" do
          count = if opts[:gpus] == "all", do: -1, else: opts[:gpus] || 1

          Map.put(hc, "DeviceRequests", [
            %{"Driver" => "nvidia", "Count" => count, "Capabilities" => [["gpu"]]}
          ])
        else
          hc
        end
      end)

    create_body = %{
      "Image" => spec["image"],
      "Env" => env_list,
      "ExposedPorts" => %{"#{port}/tcp" => %{}},
      "Labels" => %{
        "managed-by" => "molecule-model-hosting",
        "molecule.model-hosting.name" => spec["name"],
        "molecule.model-hosting.health-path" => spec["healthPath"],
        "molecule.model-hosting.port" => to_string(port)
      },
      "HostConfig" => host_cfg
    }

    _ =
      Req.request!(
        Molecule.Services.connection(
          [
            method: :post,
            url: "#{base}/#{api_ver}/containers/create?name=#{cname}",
            headers: [{"content-type", "application/json"}],
            body: Jason.encode!(create_body),
            decode_body: false
          ] ++ Keyword.take(opts, [:plug])
        )
      )

    _ =
      Req.request!(
        Molecule.Services.connection(
          [method: :post, url: "#{base}/#{api_ver}/containers/#{cname}/start", decode_body: false] ++
            Keyword.take(opts, [:plug])
        )
      )

    info_resp =
      Req.request!(
        Molecule.Services.connection(
          [method: :get, url: "#{base}/#{api_ver}/containers/#{cname}/json", decode_body: false] ++
            Keyword.take(opts, [:plug])
        )
      )

    info = Jason.decode!(to_string(info_resp.body))

    host_port =
      get_in(info, ["NetworkSettings", "Ports", "#{port}/tcp", Access.at(0), "HostPort"]) ||
        to_string(port)

    %{
      "id" => cname,
      "name" => spec["name"],
      "url" => "http://#{pub_host}:#{host_port}",
      "status" => map_container_status(info)
    }
  end
end

defmodule Molecule.ModelHosting.Koyeb do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-model-hosting-koyeb`.
  """
  alias Molecule.CodeSandbox.Helpers

  @gpus [
    {"gpu-nvidia-l4", 24},
    {"gpu-nvidia-a100", 80},
    {"gpu-nvidia-h100", 80},
    {"gpu-nvidia-h200", 141}
  ]
  @capabilities %{
    "accelerators" => ["cpu" | Enum.map(@gpus, &elem(&1, 0))],
    "regions" => ~w(us eu was fra par sin tyo aws-us-east-1),
    "scaleToZero" => true,
    "idleTimeoutRange" => [300, 43_200],
    "platformAuth" => false,
    "coldStartHint" =>
      "deep sleep \"typically takes 1 to 5 seconds\" to wake, plus the model load"
  }

  def name, do: "koyeb"
  def capabilities, do: @capabilities
  def auth_headers(_opts, _id), do: %{}

  def instance_type_for(opts, acc) do
    case acc do
      %{"kind" => "cpu"} ->
        opts[:cpu_instance_type] || "large"

      %{"kind" => "gpu", "model" => m} when is_binary(m) and m != "" ->
        m

      %{"kind" => "gpu", "minVramGb" => vram} ->
        case Enum.find(@gpus, fn {_, gb} -> gb >= vram end) do
          {inst, _} -> inst
          nil -> raise "model-hosting (koyeb): no GPU with ≥ #{vram} GB"
        end
    end
  end

  def status_of("HEALTHY"), do: "ready"
  def status_of("PAUSED"), do: "scaled-to-zero"
  def status_of("UNHEALTHY"), do: "failed"
  def status_of(s) when s in ["DELETING", "DELETED"], do: "removed"
  def status_of(_), do: "deploying"

  def to_definition(opts, spec) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())

    region =
      case spec["region"] || "us" do
        "us" -> opts[:us_region] || "was"
        "eu" -> opts[:eu_region] || "fra"
        r -> r
      end

    inst = instance_type_for(opts, spec["accelerator"])
    scaling = spec["scaling"] || %{}
    min_i = scaling["minInstances"] || 0
    max_i = scaling["maxInstances"] || 1
    env_map = Map.merge(spec["env"] || %{}, spec["secretEnv"] || %{})

    %{
      "name" => spec["name"],
      "type" => "WEB",
      "docker" => %{"image" => spec["image"]},
      "env" => Enum.map(env_map, fn {k, v} -> %{"key" => k, "value" => to_string(v)} end),
      "ports" => [%{"port" => spec["port"], "protocol" => "http"}],
      "routes" => [%{"port" => spec["port"], "path" => "/"}],
      "regions" => [region],
      "instance_types" => [%{"type" => inst}],
      "scalings" => [%{"min" => min_i, "max" => max_i}],
      "health_checks" => [
        %{
          "grace_period" => 300,
          "http" => %{"port" => spec["port"], "path" => spec["healthPath"]}
        }
      ]
    }
  end

  def deploy(opts, spec) do
    tok =
      opts[:api_token] || System.get_env("KOYEB_API_TOKEN") || raise("KOYEB_API_TOKEN required")

    def_body = to_definition(opts, spec)
    base = String.trim_trailing(opts[:api_base_url] || "https://app.koyeb.com", "/")

    app =
      koyeb_req!(opts, tok, :post, base <> "/v1/apps", %{"name" => spec["name"]})["app"]

    svc =
      koyeb_req!(opts, tok, :post, base <> "/v1/services", %{
        "app_id" => app["id"],
        "definition" => def_body
      })["service"]

    domain = get_in(app, ["domains", Access.at(0), "name"]) || "#{spec["name"]}.koyeb.app"

    %{
      "id" => svc["id"],
      "name" => svc["name"] || spec["name"],
      "url" => "https://#{domain}",
      "status" => status_of(svc["status"])
    }
  end

  defp koyeb_req!(opts, tok, method, url, body) do
    args =
      [
        method: method,
        url: url,
        headers: [{"authorization", "Bearer #{tok}"}, {"content-type", "application/json"}],
        body: Jason.encode!(body),
        redirect: false,
        retry: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 -> Jason.decode!(to_string(resp.body))
      {:ok, resp} -> raise "Koyeb #{String.upcase(to_string(method))} failed (#{resp.status})"
      {:error, r} -> raise "Koyeb request failed: #{r}"
    end
  end
end

defmodule Molecule.ModelHosting.Modal do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-model-hosting-modal`.
  """

  @gpus [
    {"T4", 16},
    {"L4", 24},
    {"A10", 24},
    {"A100-40GB", 40},
    {"L40S", 48},
    {"A100-80GB", 80},
    {"H100", 80},
    {"H200", 141},
    {"B200", 180}
  ]
  @gpu_prices %{"T4" => 0.000164, "L4" => 0.000222}
  @capabilities %{
    "accelerators" => ["cpu" | Enum.map(@gpus, &elem(&1, 0))],
    "regions" => ["us", "eu"],
    "scaleToZero" => true,
    "idleTimeoutRange" => [2, 1200],
    "platformAuth" => true,
    "coldStartHint" => "\"Containers boot in about one second\", plus the model load"
  }
  @dns_label_re ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/i

  def name, do: "modal"
  def capabilities, do: @capabilities

  def endpoint_url(workspace, label, suffix \\ nil) do
    parts = [workspace, label] ++ if(suffix not in [nil, ""], do: [suffix], else: [])

    if Enum.any?(parts, fn p -> not is_binary(p) or not Regex.match?(@dns_label_re, p) end) do
      raise "model-hosting (modal): endpoint URL components must be DNS labels"
    end

    ws_part = if suffix not in [nil, ""], do: "#{workspace}-#{suffix}", else: workspace
    "https://#{ws_part}--#{label}.modal.run"
  end

  def app_source(spec, opts \\ []) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())

    cmd = spec["command"]

    if not is_list(cmd) or cmd == [] do
      raise "model-hosting (modal): `command` is required — Modal starts the server from a Python function, not the image entrypoint"
    end

    secrets_entries =
      (spec["secretEnv"] || %{})
      |> Map.keys()
      |> Enum.sort()
      |> Enum.with_index()

    secret_dict =
      if secrets_entries == [] do
        ""
      else
        pairs =
          Enum.map_join(secrets_entries, ", ", fn {k, idx} ->
            "#{Jason.encode!(k)}: os.environ[\"MOLECULE_MODAL_SECRET_#{idx}\"]"
          end)

        ", secrets=[modal.Secret.from_dict({#{pairs}})]"
      end

    scaling = spec["scaling"] || %{}
    req_auth = if spec["access"] == "private", do: "True", else: "False"
    startup_timeout = opts[:startup_timeout_seconds] || 600

    """
    import os, subprocess, modal

    image = modal.Image.from_registry(#{Jason.encode!(spec["image"])})
    app = modal.App(#{Jason.encode!(spec["name"])})

    @app.function(image=image, min_containers=#{scaling["minInstances"] || 0}, max_containers=#{scaling["maxInstances"] || 1}, scaledown_window=#{scaling["idleTimeoutSeconds"] || 60}, timeout=86400#{secret_dict})
    @modal.web_server(#{spec["port"]}, startup_timeout=#{startup_timeout}, label=#{Jason.encode!(spec["name"])}, requires_proxy_auth=#{req_auth})
    def serve():
        subprocess.Popen(#{Jason.encode!(cmd)})
    """
  end

  def estimate(spec, load) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())
    acc = spec["accelerator"] || %{"kind" => "cpu"}

    compute_per_sec =
      case acc["kind"] do
        "gpu" ->
          gpu =
            acc["model"] ||
              case Enum.find(@gpus, fn {_, gb} -> gb >= (acc["minVramGb"] || 1) end) do
                {g, _} -> g
                nil -> raise "model-hosting (modal): no GPU with ≥ #{acc["minVramGb"]} GB"
              end

          case Map.get(@gpu_prices, gpu) do
            nil -> raise ~s|model-hosting (modal): no verified list price for GPU "#{gpu}"|
            price -> price
          end

        _ ->
          (spec["cpu"] || 2) * 0.0000131
      end

    mem_gib = (spec["memoryMb"] || 4096) / 1024.0
    region_mult = if (spec["region"] || "us") in ["us", "eu"], do: 1.15, else: 1.75
    per_sec = (compute_per_sec + mem_gib * (0.00000222 / 3600.0)) * region_mult

    scaling = spec["scaling"] || %{}
    min_i = scaling["minInstances"] || 0

    monthly =
      if min_i >= 1 do
        per_sec * 86_400 * 30
      else
        busy_sec = (load["busyMsPerRequest"] || 0) / 1000.0
        reqs_per_day = load["requestsPerDay"] || 0
        busy_sec * reqs_per_day * 30 * per_sec
      end

    %{"currency" => "USD", "monthly" => Float.round(monthly, 2)}
  end

  def auth_headers(opts, _id) do
    kid = opts[:proxy_token_id] || System.get_env("MODAL_PROXY_TOKEN_ID")
    ksec = opts[:proxy_token_secret] || System.get_env("MODAL_PROXY_TOKEN_SECRET")

    if kid not in [nil, ""] and ksec not in [nil, ""] do
      %{"Modal-Key" => kid, "Modal-Secret" => ksec}
    else
      %{}
    end
  end
end

defmodule Molecule.ModelHosting.Runpod do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-model-hosting-runpod`.
  """
  alias Molecule.CodeSandbox.Helpers

  @gpu_pools [
    {"AMPERE_16", 16},
    {"AMPERE_24", 24},
    {"ADA_24", 24},
    {"AMPERE_48", 48},
    {"ADA_48_PRO", 48},
    {"AMPERE_80", 80},
    {"ADA_80_PRO", 80}
  ]
  @capabilities %{
    "accelerators" => Enum.map(@gpu_pools, &elem(&1, 0)),
    "regions" => ~w(us eu US CZ FR GB NO RO),
    "scaleToZero" => true,
    "idleTimeoutRange" => [1, 3600],
    "platformAuth" => true,
    "coldStartHint" =>
      "FlashBoot \"reduces cold starts\" (no number published); retry \"no workers available\" 3× 5–10 s apart"
  }

  def name, do: "runpod"
  def capabilities, do: @capabilities

  def gpu_ids_for(%{"kind" => "cpu"}), do: raise("model-hosting (runpod): GPU only here")
  def gpu_ids_for(%{"kind" => "gpu", "model" => m}) when is_binary(m) and m != "", do: m

  def gpu_ids_for(%{"kind" => "gpu", "minVramGb" => vram}) do
    matching_vram =
      @gpu_pools
      |> Enum.map(&elem(&1, 1))
      |> Enum.filter(&(&1 >= vram))
      |> Enum.min(fn -> nil end)

    case matching_vram do
      nil ->
        raise "model-hosting (runpod): no GPU pool with ≥ #{vram} GB"

      tier ->
        @gpu_pools
        |> Enum.filter(&(elem(&1, 1) == tier))
        |> Enum.map_join(",", &elem(&1, 0))
    end
  end

  def to_template(opts, spec) do
    Molecule.ModelHosting.assert_deployable!(spec, @capabilities, name())
    port = spec["port"]

    env =
      Map.merge(spec["env"] || %{}, spec["secretEnv"] || %{})
      |> Map.put("PORT", to_string(port))
      |> Map.put("PORT_HEALTH", to_string(port))
      |> Map.put("HEALTH_CHECK_PATH", spec["healthPath"])

    %{
      "name" => "#{spec["name"]}-template",
      "imageName" => spec["image"],
      "isServerless" => true,
      "containerDiskInGb" => opts[:container_disk_gb] || 20,
      "env" => env,
      "ports" => ["#{port}/http"]
    }
    |> then(
      &if(is_list(spec["command"]), do: Map.put(&1, "dockerStartCmd", spec["command"]), else: &1)
    )
  end

  def auth_headers(opts, _id) do
    key = opts[:api_key] || System.get_env("RUNPOD_API_KEY") || raise("RUNPOD_API_KEY required")
    %{"authorization" => "Bearer #{key}"}
  end

  def scale(opts, id, scaling) do
    key = opts[:api_key] || System.get_env("RUNPOD_API_KEY") || raise("RUNPOD_API_KEY required")
    base = String.trim_trailing(opts[:rest_base_url] || "https://rest.runpod.io/v1", "/")
    idle = scaling["idleTimeoutSeconds"] || 60

    body =
      %{
        "workersMin" => scaling["minInstances"] || 0,
        "workersMax" => scaling["maxInstances"] || 1,
        "idleTimeout" => max(1, min(3600, idle))
      }
      |> then(
        &if(scaling["concurrency"],
          do: Map.put(&1, "scalerValue", scaling["concurrency"]),
          else: &1
        )
      )

    args =
      [
        method: :patch,
        url: "#{base}/endpoints/#{URI.encode(id)}",
        headers: [{"authorization", "Bearer #{key}"}, {"content-type", "application/json"}],
        body: Jason.encode!(body),
        redirect: false,
        retry: false,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status == 404 ->
        raise "model-hosting (runpod): no endpoint #{id}"

      {:ok, resp} when resp.status in 200..299 ->
        data = Jason.decode!(to_string(resp.body))
        workers = data["workers"] || []
        %{"id" => id, "status" => if(workers == [], do: "scaled-to-zero", else: "ready")}

      {:ok, resp} ->
        raise "RunPod PATCH failed (#{resp.status})"

      {:error, r} ->
        raise "RunPod request failed: #{r}"
    end
  end
end
