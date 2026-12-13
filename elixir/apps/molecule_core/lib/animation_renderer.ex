defmodule Molecule.AnimationRenderer do
  @moduledoc "Keyframe interpolation, frame snapshots, Lottie 5.x serialization and render job queue."

  @default_fps 30
  @lottie_version "5.7.6"
  @valid_kinds ~w(rect ellipse line path text image group)
  @valid_easings ~w(linear step ease-in ease-out ease-in-out)

  def apply_easing(u, _easing) when u <= 0, do: 0.0
  def apply_easing(u, _easing) when u >= 1, do: 1.0
  def apply_easing(u, nil), do: u * 1.0
  def apply_easing(u, "linear"), do: u * 1.0
  def apply_easing(_u, "step"), do: 0.0
  def apply_easing(u, "ease-in"), do: u * u * 1.0
  def apply_easing(u, "ease-out"), do: 1.0 - (1.0 - u) * (1.0 - u)

  def apply_easing(u, "ease-in-out") do
    if u < 0.5, do: 2.0 * u * u, else: 1.0 - :math.pow(-2.0 * u + 2.0, 2) / 2.0
  end

  def apply_easing(_u, easing), do: raise(ArgumentError, "Unknown easing: #{easing}")

  def lerp(a, b, u), do: a + (b - a) * u

  def lerp_color(a, b, u) do
    case {parse_hex(a), parse_hex(b)} do
      {{ar, ag, ab, aa, a_alpha}, {br, bg, bb, ba, b_alpha}} ->
        r = js_round(lerp(ar, br, u))
        g = js_round(lerp(ag, bg, u))
        bl = js_round(lerp(ab, bb, u))
        al = js_round(lerp(aa, ba, u))

        if a_alpha or b_alpha do
          "#" <> hex(r) <> hex(g) <> hex(bl) <> hex(al)
        else
          "#" <> hex(r) <> hex(g) <> hex(bl)
        end

      _ ->
        if u < 0.5, do: a, else: b
    end
  end

  def value_at_time([], _t), do: nil
  def value_at_time([only], _t), do: field(only, :value)

  def value_at_time([first | _] = track, t) do
    last = List.last(track)

    cond do
      t <= field(first, :time) ->
        field(first, :value)

      t >= field(last, :time) ->
        field(last, :value)

      true ->
        find_segment(track, t, field(last, :value))
    end
  end

  defp find_segment([a, b | rest], t, fallback) do
    ta = field(a, :time)
    tb = field(b, :time)

    if t >= ta and t <= tb do
      span = tb - ta
      u = if span <= 0, do: 1.0, else: apply_easing((t - ta) / span, field(a, :easing))
      va = field(a, :value)
      vb = field(b, :value)

      cond do
        is_number(va) and is_number(vb) ->
          val = lerp(va, vb, u)
          if val == trunc(val), do: trunc(val), else: val

        is_binary(va) and is_binary(vb) ->
          lerp_color(va, vb, u)

        true ->
          if u < 1, do: va, else: vb
      end
    else
      find_segment([b | rest], t, fallback)
    end
  end

  defp find_segment(_, _t, fallback), do: fallback

  def snapshot_at_time(doc, t) do
    base = %{
      "width" => field(doc, :width),
      "height" => field(doc, :height),
      "layers" => Enum.map(field(doc, :layers) || [], &snapshot_layer(&1, t))
    }

    bg = field(doc, :background)
    if bg in [nil, ""], do: base, else: Map.put(base, "background", bg)
  end

  defp snapshot_layer(layer, t) do
    shape = string_keys(field(layer, :shape) || %{})
    kind = field(layer, :kind)
    out = Map.put(shape, "kind", kind)

    out =
      case field(layer, :transform) do
        tr when is_map(tr) ->
          Enum.reduce(~w(x y rotation scaleX scaleY opacity), out, fn k, acc ->
            case map_get(tr, k) do
              nil -> acc
              v -> Map.put(acc, k, v)
            end
          end)

        _ ->
          out
      end

    out =
      case field(layer, :tracks) do
        tracks when is_map(tracks) ->
          Enum.reduce(tracks, out, fn {k, track}, acc ->
            key = to_string(k)

            case value_at_time(track || [], t) do
              nil ->
                acc

              v ->
                case key do
                  "transform." <> prop -> Map.put(acc, prop, v)
                  _ -> Map.put(acc, key, v)
                end
            end
          end)

        _ ->
          out
      end

    if kind == "group" and is_list(field(layer, :children)) do
      Map.put(out, "children", Enum.map(field(layer, :children), &snapshot_layer(&1, t)))
    else
      out
    end
  end

  def to_lottie(doc, opts) do
    fps = field(opts, :fps)
    width = field(opts, :width)
    height = field(opts, :height)
    total_frames = max(1, floor(field(doc, :duration) * fps))

    %{
      "v" => @lottie_version,
      "fr" => fps,
      "ip" => 0,
      "op" => total_frames,
      "w" => width,
      "h" => height,
      "nm" => "molecule-animation",
      "ddd" => 0,
      "assets" => [],
      "layers" =>
        doc
        |> field(:layers)
        |> Enum.with_index()
        |> Enum.map(fn {layer, idx} -> to_lottie_layer(layer, idx, total_frames, fps) end)
    }
  end

  defp to_lottie_layer(layer, index, total_frames, fps) do
    id = field(layer, :id)
    kind = field(layer, :kind)

    %{
      "nm" => id,
      "ty" => 4,
      "ind" => index,
      "sr" => 1,
      "ip" => 0,
      "op" => total_frames,
      "st" => 0,
      "bm" => 0,
      "ks" => to_lottie_transform(layer, fps),
      "shapes" => [
        %{
          "ty" => shape_type(kind),
          "nm" => "#{id}-shape",
          "kind" => kind,
          "payload" => string_keys(field(layer, :shape) || %{})
        }
      ]
    }
  end

  defp to_lottie_transform(layer, fps) do
    tracks = string_keys(field(layer, :tracks) || %{})
    tr = string_keys(field(layer, :transform) || %{})
    x_track = tracks["transform.x"]
    y_track = tracks["transform.y"]
    tx = tr["x"] || 0
    ty = tr["y"] || 0

    position =
      if x_track || y_track do
        times = merge_keyframe_times(x_track, y_track)

        keyframes =
          times
          |> Enum.with_index()
          |> Enum.map(fn {time, i} ->
            x_val = track_num_at(x_track, i, tx)
            y_val = track_num_at(y_track, i, ty)
            kf = at_or_nil(x_track, i) || at_or_nil(y_track, i)
            easing = if kf, do: field(kf, :easing), else: nil

            Map.merge(
              %{"t" => js_round(time * fps), "s" => [x_val, y_val, 0]},
              easing_to_lottie(easing)
            )
          end)

        %{"a" => 1, "k" => keyframes}
      else
        %{"a" => 0, "k" => [tx, ty, 0]}
      end

    %{
      "a" => %{"a" => 0, "k" => [0, 0, 0]},
      "p" => position,
      "s" => scalar_track(tracks["transform.scaleX"], (tr["scaleX"] || 1) * 100, fps, true),
      "r" => scalar_track(tracks["transform.rotation"], tr["rotation"] || 0, fps, false),
      "o" => scalar_track(tracks["transform.opacity"], (tr["opacity"] || 1) * 100, fps, true)
    }
  end

  defp track_num_at(nil, _i, fallback), do: fallback
  defp track_num_at([], _i, fallback), do: fallback

  defp track_num_at(track, i, fallback) do
    kf = Enum.at(track, min(i, length(track) - 1))
    v = if kf, do: field(kf, :value), else: nil
    if is_number(v), do: v, else: fallback
  end

  defp at_or_nil(nil, _i), do: nil
  defp at_or_nil(list, i), do: Enum.at(list, i)

  defp scalar_track(nil, static_val, _fps, _scale100), do: %{"a" => 0, "k" => static_val}
  defp scalar_track([], static_val, _fps, _scale100), do: %{"a" => 0, "k" => static_val}

  defp scalar_track([only], static_val, _fps, scale100) do
    v =
      case field(only, :value) do
        n when is_number(n) -> n
        _ -> static_val
      end

    %{"a" => 0, "k" => if(scale100, do: v * 100, else: v)}
  end

  defp scalar_track(track, _static_val, fps, scale100) do
    keyframes =
      Enum.map(track, fn kf ->
        raw =
          case field(kf, :value) do
            n when is_number(n) -> n
            _ -> 0
          end

        val = if scale100, do: raw * 100, else: raw

        Map.merge(
          %{"t" => js_round(field(kf, :time) * fps), "s" => [val]},
          easing_to_lottie(field(kf, :easing))
        )
      end)

    %{"a" => 1, "k" => keyframes}
  end

  defp easing_to_lottie(nil),
    do: %{"i" => %{"x" => [1], "y" => [1]}, "o" => %{"x" => [0], "y" => [0]}}

  defp easing_to_lottie("linear"),
    do: %{"i" => %{"x" => [1], "y" => [1]}, "o" => %{"x" => [0], "y" => [0]}}

  defp easing_to_lottie("step"), do: %{"h" => 1}

  defp easing_to_lottie("ease-in"),
    do: %{"i" => %{"x" => [1], "y" => [1]}, "o" => %{"x" => [0.42], "y" => [0]}}

  defp easing_to_lottie("ease-out"),
    do: %{"i" => %{"x" => [0.58], "y" => [1]}, "o" => %{"x" => [0], "y" => [0]}}

  defp easing_to_lottie("ease-in-out"),
    do: %{"i" => %{"x" => [0.58], "y" => [1]}, "o" => %{"x" => [0.42], "y" => [0]}}

  defp easing_to_lottie(other), do: raise(ArgumentError, "Unknown easing: #{other}")

  defp shape_type("rect"), do: "rc"
  defp shape_type("ellipse"), do: "el"
  defp shape_type("line"), do: "sh"
  defp shape_type("path"), do: "sh"
  defp shape_type("text"), do: "tx"
  defp shape_type("image"), do: "im"
  defp shape_type("group"), do: "gr"
  defp shape_type(other), do: raise(ArgumentError, "Unknown shape kind: #{other}")

  defp merge_keyframe_times(a, b) do
    ((a || []) ++ (b || []))
    |> Enum.map(&field(&1, :time))
    |> Enum.uniq()
    |> Enum.sort()
  end

  def resolve_options(doc, opts \\ %{}) do
    width_doc = field(doc, :width)
    height_doc = field(doc, :height)
    duration = field(doc, :duration)

    unless is_number(width_doc) and is_number(height_doc) do
      raise ArgumentError, "renderAnimation: doc.width and doc.height must be numbers"
    end

    unless is_number(duration) and duration > 0 do
      raise ArgumentError, "renderAnimation: doc.duration must be a positive number"
    end

    format = field(opts, :format) || "lottie"
    fps = field(opts, :fps) || field(doc, :fps) || @default_fps

    unless is_number(fps) and fps > 0 do
      raise ArgumentError, "renderAnimation: fps must be > 0"
    end

    res = field(opts, :resolution)
    width = (res && field(res, :width)) || width_doc
    height = (res && field(res, :height)) || height_doc

    unless Enum.all?([fps, width, height, duration], &(is_number(&1) and &1 > 0)) do
      raise ArgumentError,
            "Animation duration, dimensions and fps must be positive finite numbers"
    end

    unless format in ["lottie", "mp4", "gif"] do
      raise ArgumentError, "Animation format must be lottie, mp4 or gif"
    end

    total_frames = max(1, floor(duration * fps))

    if format != "lottie" and
         (not is_integer(width) or not is_integer(height) or total_frames > 10_000) do
      raise ArgumentError,
            "Raster animation requires integral dimensions and at most 10,000 frames"
    end

    %{
      format: format,
      fps: fps,
      width: width,
      height: height,
      totalFrames: total_frames,
      jobId: field(opts, :jobId)
    }
  end

  def render_sync(doc, opts \\ %{}, adapters \\ %{}) do
    resolved = resolve_options(doc, opts)

    case resolved.format do
      "lottie" ->
        json =
          to_lottie(doc, %{fps: resolved.fps, width: resolved.width, height: resolved.height})

        %{
          buffer: Jason.encode!(json),
          contentType: "application/json",
          extension: "json",
          frameCount: resolved.totalFrames
        }

      fmt when fmt in ["mp4", "gif"] ->
        canvas = field(adapters, :canvas)
        ffmpeg = field(adapters, :ffmpeg)

        unless canvas, do: raise(RuntimeError, "Canvas adapter required for mp4/gif formats")
        unless ffmpeg, do: raise(RuntimeError, "Ffmpeg adapter required for mp4/gif formats")

        frames =
          for i <- 0..(resolved.totalFrames - 1)//1 do
            snap = snapshot_at_time(doc, i / resolved.fps)
            res = canvas.(snap, %{format: "png", width: resolved.width, height: resolved.height})
            field(res, :buffer)
          end

        encode_opts = %{fps: resolved.fps, width: resolved.width, height: resolved.height}
        encoded = ffmpeg.(fmt, frames, encode_opts)

        %{
          buffer: encoded,
          contentType: if(fmt == "mp4", do: "video/mp4", else: "image/gif"),
          extension: fmt,
          frameCount: resolved.totalFrames
        }
    end
  end

  def validate_request_body(body) when not is_map(body),
    do: {:error, "Request body must be a JSON object"}

  def validate_request_body(body) do
    doc = field(body, :doc) || field(body, :document)

    cond do
      not is_map(doc) ->
        {:error, "Request body must contain `doc` (the animation document)"}

      not is_list(field(doc, :layers)) ->
        {:error, "doc.layers must be an array"}

      not is_number(field(doc, :width)) or not is_number(field(doc, :height)) ->
        {:error, "doc.width and doc.height must be numbers"}

      not is_number(field(doc, :duration)) or field(doc, :duration) <= 0 ->
        {:error, "doc.duration must be a positive number"}

      true ->
        opts = if is_map(field(body, :options)), do: field(body, :options), else: %{}
        fmt = field(opts, :format)
        res = field(opts, :resolution)
        out_fps = field(opts, :fps)
        job_id = field(opts, :jobId)
        doc_fps = field(doc, :fps)
        bg = field(doc, :background)
        layers = field(doc, :layers)

        cond do
          not is_nil(fmt) and fmt not in ["lottie", "mp4", "gif"] ->
            {:error, "options.format must be one of: lottie, mp4, gif"}

          not optional_number?(doc_fps) or not optional_string?(bg) ->
            {:error, "doc has invalid dimensions, duration, fps or background"}

          not Enum.all?(layers, &valid_layer?(&1, 0)) ->
            {:error, "doc.layers contains a malformed animation layer"}

          not optional_number?(out_fps) or not optional_string?(job_id) or
              (not is_nil(res) and not valid_resolution?(res)) ->
            {:error, "options has an invalid resolution, fps or jobId"}

          true ->
            {:ok, %{doc: doc, options: opts}}
        end
    end
  end

  defp valid_resolution?(v) when is_map(v),
    do: is_number(field(v, :width)) and is_number(field(v, :height))

  defp valid_resolution?(_), do: false
  defp optional_number?(nil), do: true
  defp optional_number?(v), do: is_number(v)
  defp optional_string?(nil), do: true
  defp optional_string?(v), do: is_binary(v)

  defp valid_layer?(_v, depth) when depth >= 64, do: false

  defp valid_layer?(v, depth) when is_map(v) do
    is_binary(field(v, :id)) and
      is_map(field(v, :shape)) and
      field(v, :kind) in @valid_kinds and
      valid_children?(field(v, :children), depth) and
      valid_transform?(field(v, :transform)) and
      valid_tracks?(field(v, :tracks))
  end

  defp valid_layer?(_, _), do: false
  defp valid_children?(nil, _depth), do: true

  defp valid_children?(list, depth) when is_list(list),
    do: Enum.all?(list, &valid_layer?(&1, depth + 1))

  defp valid_children?(_, _), do: false
  defp valid_transform?(nil), do: true

  defp valid_transform?(tr) when is_map(tr) do
    Enum.all?(~w(x y rotation scaleX scaleY opacity), fn k -> optional_number?(map_get(tr, k)) end)
  end

  defp valid_transform?(_), do: false
  defp valid_tracks?(nil), do: true

  defp valid_tracks?(tracks) when is_map(tracks) do
    Enum.all?(Map.values(tracks), fn
      track when is_list(track) ->
        Enum.all?(track, fn
          f when is_map(f) ->
            is_number(field(f, :time)) and
              (is_number(field(f, :value)) or is_binary(field(f, :value))) and
              (is_nil(field(f, :easing)) or field(f, :easing) in @valid_easings)

          _ ->
            false
        end)

      _ ->
        false
    end)
  end

  defp valid_tracks?(_), do: false

  defp parse_hex("#" <> body) when byte_size(body) == 3 do
    <<a, b, c>> = body
    parse_rgb(<<a, a>>, <<b, b>>, <<c, c>>, "ff", false)
  end

  defp parse_hex("#" <> <<r::binary-size(2), g::binary-size(2), b::binary-size(2)>>) do
    parse_rgb(r, g, b, "ff", false)
  end

  defp parse_hex(
         "#" <>
           <<r::binary-size(2), g::binary-size(2), b::binary-size(2), a::binary-size(2)>>
       ) do
    parse_rgb(r, g, b, a, true)
  end

  defp parse_hex(_), do: nil

  defp parse_rgb(r, g, b, a, has_alpha) do
    with {ri, ""} <- Integer.parse(r, 16),
         {gi, ""} <- Integer.parse(g, 16),
         {bi, ""} <- Integer.parse(b, 16),
         {ai, ""} <- Integer.parse(a, 16) do
      {ri, gi, bi, ai, has_alpha}
    else
      _ -> nil
    end
  end

  defp hex(n) do
    clamped = max(0, min(255, n))
    clamped |> Integer.to_string(16) |> String.downcase() |> String.pad_leading(2, "0")
  end

  defp js_round(n) when is_integer(n), do: n
  defp js_round(n) when is_float(n), do: floor(n + 0.5)

  defp string_keys(map) when is_map(map), do: Map.new(map, fn {k, v} -> {to_string(k), v} end)

  defp field(map, atom) when is_map(map) do
    case Map.fetch(map, atom) do
      {:ok, v} -> v
      :error -> Map.get(map, Atom.to_string(atom))
    end
  end

  defp map_get(map, key) when is_map(map) do
    case Map.fetch(map, key) do
      {:ok, v} -> v
      :error -> Enum.find_value(map, fn {k, v} -> if to_string(k) == key, do: v end)
    end
  end
end

defmodule Molecule.AnimationRenderer.Queue do
  @moduledoc "Supervised in-process animation render queue with concurrency and cancellation."
  use GenServer
  alias Molecule.AnimationRenderer

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, Keyword.take(opts, [:name]))
  end

  def submit(queue, doc, opts \\ %{}), do: GenServer.call(queue, {:submit, doc, opts})
  def snapshot(queue, id), do: GenServer.call(queue, {:snapshot, id})
  def result(queue, id), do: GenServer.call(queue, {:result, id})
  def cancel(queue, id), do: GenServer.call(queue, {:cancel, id})
  def await(queue, id, timeout \\ 10_000), do: GenServer.call(queue, {:await, id}, timeout)

  @impl true
  def init(opts) do
    concurrency = Keyword.get(opts, :concurrency, 1)

    unless is_integer(concurrency) and concurrency >= 1 do
      raise ArgumentError, "Animation renderer concurrency must be positive"
    end

    {:ok,
     %{
       concurrency: concurrency,
       adapters: Keyword.get(opts, :adapters, %{}),
       runner: Keyword.get(opts, :runner),
       jobs: %{},
       waiting: :queue.new(),
       running: 0,
       waiters: %{},
       counter: 0
     }}
  end

  @impl true
  def handle_call({:submit, doc, opts}, _from, state) do
    try do
      resolved = AnimationRenderer.resolve_options(doc, opts)
      counter = rem(state.counter + 1, 1_000_000)
      id = resolved.jobId || "anim-#{System.system_time(:millisecond)}-#{counter}"

      if Map.has_key?(state.jobs, id) do
        {:reply, {:error, "An animation job already uses that id"}, state}
      else
        job = %{
          id: id,
          status: "queued",
          format: resolved.format,
          totalFrames: resolved.totalFrames,
          framesRendered: 0,
          doc: doc,
          resolved: resolved,
          result: nil,
          error: nil,
          task_pid: nil
        }

        state =
          %{state | counter: counter}
          |> put_in([:jobs, id], job)
          |> Map.update!(:waiting, &:queue.in(id, &1))
          |> dispatch()

        {:reply, {:ok, job_snapshot(state.jobs[id])}, state}
      end
    rescue
      e -> {:reply, {:error, Exception.message(e)}, state}
    end
  end

  def handle_call({:snapshot, id}, _from, state) do
    case Map.get(state.jobs, id) do
      nil -> {:reply, nil, state}
      job -> {:reply, job_snapshot(job), state}
    end
  end

  def handle_call({:result, id}, _from, state) do
    case Map.get(state.jobs, id) do
      %{result: res} when not is_nil(res) -> {:reply, res, state}
      _ -> {:reply, nil, state}
    end
  end

  def handle_call({:cancel, id}, _from, state) do
    case Map.get(state.jobs, id) do
      nil ->
        {:reply, false, state}

      %{status: s} when s in ["complete", "cancelled", "failed"] ->
        {:reply, false, state}

      job ->
        if is_pid(job.task_pid) and Process.alive?(job.task_pid),
          do: Process.exit(job.task_pid, :kill)

        updated = %{job | status: "cancelled", error: "cancelled", task_pid: nil}
        state = put_in(state, [:jobs, id], updated)
        state = notify_waiters(state, id, {:error, "cancelled"})
        {:reply, true, state}
    end
  end

  def handle_call({:await, id}, from, state) do
    case Map.get(state.jobs, id) do
      nil -> {:reply, {:error, "Job not found"}, state}
      %{status: "complete", result: res} -> {:reply, {:ok, res}, state}
      %{status: "cancelled"} -> {:reply, {:error, "cancelled"}, state}
      %{status: "failed", error: err} -> {:reply, {:error, err}, state}
      _ -> {:noreply, update_in(state, [:waiters, id], &[from | &1 || []])}
    end
  end

  @impl true
  def handle_info({:job_done, id, outcome}, state) do
    state = %{state | running: max(0, state.running - 1)}

    state =
      case Map.get(state.jobs, id) do
        %{status: "cancelled"} ->
          state

        job when not is_nil(job) ->
          case outcome do
            {:ok, res} ->
              updated = %{
                job
                | status: "complete",
                  result: res,
                  framesRendered: job.totalFrames,
                  task_pid: nil
              }

              state
              |> put_in([:jobs, id], updated)
              |> notify_waiters(id, {:ok, res})

            {:error, msg} ->
              updated = %{job | status: "failed", error: msg, task_pid: nil}

              state
              |> put_in([:jobs, id], updated)
              |> notify_waiters(id, {:error, msg})
          end

        _ ->
          state
      end

    {:noreply, dispatch(state)}
  end

  def handle_info(_, state), do: {:noreply, state}

  defp dispatch(%{running: r, concurrency: c} = state) when r >= c, do: state

  defp dispatch(state) do
    case :queue.out(state.waiting) do
      {:empty, _} ->
        state

      {{:value, id}, rest} ->
        state = %{state | waiting: rest}

        case Map.get(state.jobs, id) do
          %{status: "queued"} = job ->
            parent = self()
            adapters = state.adapters
            runner = state.runner

            pid =
              spawn(fn ->
                outcome =
                  try do
                    res =
                      if is_function(runner, 2),
                        do: runner.(job.doc, job.resolved),
                        else: AnimationRenderer.render_sync(job.doc, job.resolved, adapters)

                    {:ok, res}
                  rescue
                    e -> {:error, Exception.message(e)}
                  end

                send(parent, {:job_done, id, outcome})
              end)

            updated = %{job | status: "rendering", task_pid: pid}

            state
            |> Map.put(:running, state.running + 1)
            |> put_in([:jobs, id], updated)
            |> dispatch()

          _ ->
            dispatch(state)
        end
    end
  end

  defp notify_waiters(state, id, reply) do
    {waiters, rest} = Map.pop(state.waiters, id, [])
    Enum.each(waiters, &GenServer.reply(&1, reply))
    %{state | waiters: rest}
  end

  defp job_snapshot(job) do
    base = %{
      "id" => job.id,
      "status" => job.status,
      "format" => job.format,
      "totalFrames" => job.totalFrames,
      "framesRendered" => job.framesRendered
    }

    base =
      if job.result do
        Map.merge(base, %{
          "contentType" => job.result.contentType,
          "extension" => job.result.extension
        })
      else
        base
      end

    if job.error, do: Map.put(base, "error", job.error), else: base
  end
end
