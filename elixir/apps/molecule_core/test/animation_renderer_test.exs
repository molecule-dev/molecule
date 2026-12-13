defmodule Molecule.AnimationRendererTest do
  use ExUnit.Case, async: true
  alias Molecule.AnimationRenderer
  alias Molecule.AnimationRenderer.Queue

  test "published animation interpolation, snapshots, Lottie output, queue and request validation" do
    contract =
      File.read!(Application.app_dir(:molecule_core, "priv/contract.json")) |> Jason.decode!()

    assert length(contract["animation"]) >= 9

    for %{"track" => track, "samples" => samples} <- contract["animation"] do
      for [t, expected] <- samples do
        actual = AnimationRenderer.value_at_time(track, t)

        if is_number(expected) and is_number(actual) do
          assert_in_delta actual, expected, 1.0e-12
        else
          assert actual == expected
        end
      end
    end

    {raw, 0} =
      System.cmd("node", [Path.expand("../../../reference/animation_renderer.mjs", __DIR__)])

    ref = Jason.decode!(raw)

    doc = %{
      "width" => 640,
      "height" => 360,
      "duration" => 2,
      "fps" => 10,
      "background" => "#112233",
      "layers" => [
        %{
          "id" => "bg",
          "kind" => "rect",
          "shape" => %{"x" => 0, "y" => 0, "width" => 640, "height" => 360, "fill" => "#000000"},
          "transform" => %{"x" => 10, "y" => 20, "scaleX" => 1, "opacity" => 0.5},
          "tracks" => %{
            "transform.x" => [
              %{"time" => 0, "value" => 0, "easing" => "ease-in"},
              %{"time" => 2, "value" => 100}
            ],
            "transform.opacity" => [
              %{"time" => 0, "value" => 0, "easing" => "ease-out"},
              %{"time" => 1, "value" => 1, "easing" => "step"},
              %{"time" => 2, "value" => 0.5}
            ],
            "fill" => [
              %{"time" => 0, "value" => "#000000"},
              %{"time" => 2, "value" => "#ffffff"}
            ]
          }
        },
        %{
          "id" => "grp",
          "kind" => "group",
          "shape" => %{},
          "children" => [
            %{
              "id" => "dot",
              "kind" => "ellipse",
              "shape" => %{"cx" => 50, "cy" => 50, "rx" => 10, "ry" => 10},
              "tracks" => %{"transform.rotation" => [%{"time" => 0, "value" => 45}]}
            }
          ]
        }
      ]
    }

    for %{"t" => t, "snap" => expected} <- ref["snapshots"] do
      assert AnimationRenderer.snapshot_at_time(doc, t) == expected
    end

    lottie = AnimationRenderer.to_lottie(doc, %{fps: 10, width: 640, height: 360})
    assert lottie == ref["lottie"]
    assert Jason.decode!(ref["lottieJson"]) == lottie

    queue = start_supervised!(Queue)
    {:ok, _} = Queue.submit(queue, doc, %{format: "lottie", jobId: "job-1"})
    {:ok, res} = Queue.await(queue, "job-1")
    assert Jason.decode!(res.buffer) == lottie
    assert Queue.snapshot(queue, "job-1") == ref["statusAfter"]
    assert Queue.result(queue, "job-1") == res
    refute Queue.cancel(queue, "job-1")
    assert Queue.snapshot(queue, "nope") == nil

    # Raster path via injected adapters
    raster_queue =
      start_supervised!(
        {Queue,
         name: nil,
         adapters: %{
           canvas: fn snap, opts ->
             %{buffer: "PNG:#{opts.width}x#{opts.height}:#{length(snap["layers"])}"}
           end,
           ffmpeg: fn fmt, frames, opts -> "#{fmt}:#{length(frames)}@#{opts.fps}" end
         }},
        id: :raster_queue
      )

    {:ok, _} = Queue.submit(raster_queue, doc, %{format: "mp4", fps: 2, jobId: "mp4-1"})
    {:ok, mp4} = Queue.await(raster_queue, "mp4-1")
    assert mp4.contentType == "video/mp4"
    assert mp4.extension == "mp4"
    assert mp4.frameCount == 4
    assert mp4.buffer == "mp4:4@2"

    # Validation parity
    bad_bodies = [
      nil,
      %{},
      %{"doc" => %{"width" => 10, "height" => 10, "duration" => 1}},
      %{"doc" => %{"width" => "x", "height" => 10, "duration" => 1, "layers" => []}},
      %{"doc" => %{"width" => 10, "height" => 10, "duration" => 0, "layers" => []}},
      %{
        "doc" => %{"width" => 10, "height" => 10, "duration" => 1, "layers" => []},
        "options" => %{"format" => "avi"}
      },
      %{
        "doc" => %{
          "width" => 10,
          "height" => 10,
          "duration" => 1,
          "layers" => [%{"id" => "a", "kind" => "bogus", "shape" => %{}}]
        }
      }
    ]

    for {body, expected} <- Enum.zip(bad_bodies, ref["validations"]) do
      assert {:error, msg} = AnimationRenderer.validate_request_body(body)
      assert msg == expected["json"]["error"]
    end
  end
end
