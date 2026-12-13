package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CanvasLogicTest {
  @Test
  fun viewportTransformsPanZoomFitAndFlowWheelMatchContract() {
    val vp = CanvasViewport(x = 10.0, y = 20.0, zoom = 2.0)
    val world = screenToWorld(CanvasPoint(100.0, 60.0), vp)
    assertEquals(60.0, world.x, 1e-9)
    assertEquals(50.0, world.y, 1e-9)
    val back = worldToScreen(world, vp)
    assertEquals(100.0, back.x, 1e-9)
    assertEquals(60.0, back.y, 1e-9)

    val fitted = fitCanvasToBounds(CanvasBounds(0.0, 0.0, 200.0, 100.0), CanvasSize(400.0, 400.0))
    assertEquals(2.0, fitted.zoom, 1e-9)
    assertEquals(0.0, fitted.x, 1e-9)
    assertEquals(-50.0, fitted.y, 1e-9)

    val zoomed = zoomCanvasViewport(CanvasViewport(0.0, 0.0, 1.0), 2.0, CanvasPoint(50.0, 40.0))
    assertEquals(2.0, zoomed.zoom, 1e-9)
    val anchored = worldToScreen(CanvasPoint(50.0, 40.0), zoomed)
    assertEquals(50.0, anchored.x, 1e-9)
    assertEquals(40.0, anchored.y, 1e-9)

    val panned = panCanvasViewport(CanvasViewport(0.0, 0.0, 2.0), CanvasPoint(40.0, -20.0))
    assertEquals(-20.0, panned.x, 1e-9)
    assertEquals(10.0, panned.y, 1e-9)

    val flowZoomed = zoomFlowViewport(CanvasScreenTranslation(0.0, 0.0, 1.0), CanvasZoomSample.Wheel(CanvasPoint(100.0, 100.0), -500.0))
    assertTrue(flowZoomed.zoom > 1.0 && flowZoomed.zoom <= 4.0)
  }

  @Test
  fun spatialHitTestingHandlesShapesAffineRotationBezierAndControlPriority() {
    val rot90 = CanvasAffineTransform.rotationAround(90.0, 50.0, 25.0)
    val rectRegion =
      CanvasHitRegion(
        key = "r1",
        kind = CanvasHitKind.Node,
        value = "rect",
        shape = CanvasHitShape.Rect(CanvasBounds(0.0, 0.0, 100.0, 50.0)),
        transform = rot90,
      )
    assertEquals("rect", hitTestCanvas(CanvasPoint(50.0, 60.0), listOf(rectRegion)))
    assertNull(hitTestCanvas(CanvasPoint(50.0, 90.0), listOf(rectRegion)))

    val bezier = horizontalBezierPath(CanvasPoint(0.0, 0.0), CanvasPoint(100.0, 0.0), 20.0)
    val edgeRegion =
      CanvasHitRegion(
        key = "e1",
        kind = CanvasHitKind.Edge,
        value = "edge",
        shape = CanvasHitShape.StrokePath(bezier, 10.0),
      )
    assertEquals("edge", hitTestCanvas(CanvasPoint(50.0, 3.0), listOf(edgeRegion)))
    assertNull(hitTestCanvas(CanvasPoint(50.0, 20.0), listOf(edgeRegion)))
    assertTrue(buildCanvasEdgePath(CanvasPoint(0.0, 0.0), CanvasPoint(50.0, 25.0), CanvasEdgeKind.Orthogonal).contains("L 50.0 0.0"))

    val node =
      CanvasHitRegion(
        key = "node-1",
        kind = CanvasHitKind.Node,
        value = "node-body",
        shape = CanvasHitShape.Rect(CanvasBounds(0.0, 0.0, 100.0, 100.0)),
        paintOrder = 10,
      )
    val grip =
      CanvasHitRegion(
        key = "grip-1",
        kind = CanvasHitKind.Resize,
        ownerKey = "node-1",
        value = "node-grip",
        shape = CanvasHitShape.Rect(CanvasBounds(88.0, 88.0, 12.0, 12.0)),
        paintOrder = 2,
      )
    assertEquals("node-grip", hitTestCanvas(CanvasPoint(94.0, 94.0), listOf(node, grip)))
    assertEquals("node-body", hitTestCanvas(CanvasPoint(20.0, 20.0), listOf(node, grip)))
  }

  @Test
  fun sceneEngineHandlesMarqueeTransformSnapZOrderCopyPasteUndoRedoAndJson() {
    val engine = CanvasSceneEngine()
    engine.addItem(CanvasSceneItem("a", CanvasItemKind.Rect, 0.0, 0.0, 40.0, 40.0, zIndex = 0))
    engine.addItem(CanvasSceneItem("b", CanvasItemKind.Rect, 100.0, 0.0, 40.0, 40.0, zIndex = 1))

    val marquee = engine.selectInMarquee(CanvasBounds(-5.0, -5.0, 60.0, 60.0))
    assertEquals(setOf("a"), marquee)

    // Move "a" close to x=100 (within guide threshold 6) to trigger vertical alignment guide snap.
    val snap = engine.moveSelected(98.0, 20.0, snapToGuides = true, guideThreshold = 6.0)
    assertEquals(2.0, snap.dx, 1e-6)
    assertTrue(snap.guides.any { it.axis == CanvasGuideAxis.Vertical && it.position == 100.0 })
    assertEquals(
      100.0,
      engine.state.items
        .first { it.id == "a" }
        .x,
      1e-6,
    )

    assertTrue(engine.resizeSelected(1.5, 2.0))
    assertEquals(
      60.0,
      engine.state.items
        .first { it.id == "a" }
        .width,
      1e-6,
    )
    assertEquals(
      80.0,
      engine.state.items
        .first { it.id == "a" }
        .height,
      1e-6,
    )

    assertTrue(engine.rotateSelected(45.0))
    assertEquals(
      45.0,
      engine.state.items
        .first { it.id == "a" }
        .rotation,
      1e-6,
    )

    assertTrue(engine.reorderZ("a", CanvasZOrderAction.BringToFront))
    assertTrue(
      engine.state.items
        .first { it.id == "a" }
        .zIndex >
        engine.state.items
          .first { it.id == "b" }
          .zIndex,
    )

    val copied = engine.copySelected()
    assertEquals(1, copied.size)
    val pasted = engine.paste(CanvasPoint(10.0, 10.0))
    assertEquals(1, pasted.size)
    assertEquals(3, engine.state.items.size)

    val dup = engine.duplicateSelected()
    assertEquals(1, dup.size)
    assertEquals(4, engine.state.items.size)

    assertTrue(engine.canUndo)
    assertTrue(engine.undo())
    assertEquals(3, engine.state.items.size)
    assertTrue(engine.canRedo)
    assertTrue(engine.redo())
    assertEquals(4, engine.state.items.size)

    val json = engine.toJson()
    val restored = CanvasSceneEngine()
    restored.fromJson(json)
    assertEquals(engine.state.items.size, restored.state.items.size)
    assertEquals(
      engine.state.items
        .first { it.id == "a" }
        .rotation,
      restored.state.items
        .first { it.id == "a" }
        .rotation,
      1e-6,
    )
  }

  @Test
  fun canvasEngineAlignsDistributesGroupsUngroupsAndTracksHistory() {
    val doc =
      CanvasDocument(
        layers =
          listOf(
            VectorElement.VectorRect("r1", 10.0, 10.0, 20.0, 20.0),
            VectorElement.VectorRect("r2", 35.0, 40.0, 20.0, 20.0),
            VectorElement.VectorRect("r3", 110.0, 25.0, 20.0, 20.0),
          ),
      )
    val ctrl = CanvasEngineController(doc)
    ctrl.select(setOf("r1", "r2", "r3"))
    assertTrue(ctrl.distribute(CanvasDistributeAxis.Horizontal))
    val middle = ctrl.document.layers.first { it.id == "r2" } as VectorElement.VectorRect
    assertEquals(60.0, middle.x, 1e-6)

    assertTrue(ctrl.align(CanvasAlignMode.Top))
    assertTrue(ctrl.document.layers.all { vectorElementBounds(it).y == 10.0 })

    val groupId = ctrl.group()
    assertNotNull(groupId)
    assertEquals(1, ctrl.document.layers.size)
    assertTrue(ctrl.ungroup())
    assertEquals(3, ctrl.document.layers.size)
    assertTrue(ctrl.undo())
    assertEquals(1, ctrl.document.layers.size)
    assertTrue(ctrl.redo())
    assertEquals(3, ctrl.document.layers.size)
  }

  @Test
  fun featureCanvasCreatesVectorShapesAndSnapsSelection() {
    val ctrl = FeatureCanvasController()
    ctrl.selectTool(FeatureCanvasTool.Rect)
    val rect = ctrl.createShapeAt(CanvasPoint(10.0, 20.0), CanvasPoint(90.0, 80.0))
    assertNotNull(rect)
    assertEquals(CanvasItemKind.Rect, rect.kind)
    ctrl.selectTool(FeatureCanvasTool.Pen)
    val pen =
      ctrl.createShapeAt(
        CanvasPoint(0.0, 0.0),
        CanvasPoint(50.0, 50.0),
        listOf(CanvasPoint(0.0, 0.0), CanvasPoint(25.0, 10.0), CanvasPoint(50.0, 50.0)),
      )
    assertNotNull(pen)
    assertEquals(CanvasItemKind.Path, pen.kind)
    assertEquals(2, ctrl.sceneState.items.size)
  }

  @Test
  fun animationEasingBracketingInterpolationAndOnionSkinMatchContract() {
    assertEquals(0.0, sampleAnimationEasing(AnimationEasing.Preset(AnimationEasingPreset.EaseInOut), 0.0), 1e-6)
    assertEquals(1.0, sampleAnimationEasing(AnimationEasing.Preset(AnimationEasingPreset.EaseInOut), 1.0), 1e-6)
    assertEquals(0.5, sampleAnimationEasing(AnimationEasing.Preset(AnimationEasingPreset.Linear), 0.5), 1e-6)
    assertTrue(sampleAnimationEasing(AnimationEasing.Preset(AnimationEasingPreset.EaseIn), 0.5) < 0.5)
    assertTrue(sampleAnimationEasing(AnimationEasing.Preset(AnimationEasingPreset.EaseOut), 0.5) > 0.5)

    val kfs =
      listOf(
        AnimationKeyframe(
          0.0,
          listOf(
            AnimationShapeState("box", x = 0.0, y = 0.0, rotation = 0.0, scale = 1.0, opacity = 1.0),
            AnimationShapeState("vanish", x = 10.0, y = 10.0, opacity = 1.0),
          ),
        ),
        AnimationKeyframe(
          2.0,
          listOf(
            AnimationShapeState("box", x = 100.0, y = 50.0, rotation = 90.0, scale = 2.0, opacity = 0.5),
            AnimationShapeState("appear", x = 20.0, y = 20.0, opacity = 1.0),
          ),
        ),
      )
    val mid = interpolateAnimationState(kfs, 1.0).associateBy { it.id }
    assertEquals(50.0, mid.getValue("box").x, 1e-6)
    assertEquals(25.0, mid.getValue("box").y, 1e-6)
    assertEquals(45.0, mid.getValue("box").rotation, 1e-6)
    assertEquals(0.5, mid.getValue("vanish").opacity, 1e-6)
    assertEquals(0.5, mid.getValue("appear").opacity, 1e-6)

    val ctrl = AnimationCanvasController(kfs, initialFps = 24.0, initialLoop = true, initialOnionSkin = true)
    ctrl.seek(1.0)
    assertEquals(2, ctrl.onionSkinFrames().size)
    ctrl.advance(1.5)
    assertEquals(0.5, ctrl.currentTime, 1e-6)
  }

  @Test
  fun imageCanvasFilterStringCoordinateProjectionPanClampAndLayersWork() {
    assertEquals("none", composeImageFilterString(ImageCanvasFilters()))
    val css = composeImageFilterString(ImageCanvasFilters(brightness = 1.2, contrast = 0.8, blur = 4.0, hue = -30.0, sharpen = 0.5))
    assertTrue(css.contains("brightness(1.2)"))
    assertTrue(css.contains("contrast(0.8)"))
    assertTrue(css.contains("hue-rotate(330deg)"))
    assertTrue(css.contains("blur(4px)"))
    assertTrue(css.contains("contrast(1.25)"))

    val imgPt =
      imageScreenToCanvas(CanvasPoint(256.0, 256.0), CanvasSize(512.0, 512.0), CanvasSize(100.0, 100.0), 2.0, ImagePanOffset(0.0, 0.0))
    assertEquals(50.0, imgPt.x, 1e-6)
    assertEquals(50.0, imgPt.y, 1e-6)

    val clamped = clampImagePan(ImagePanOffset(5000.0, -5000.0), CanvasSize(400.0, 400.0), CanvasSize(200.0, 200.0), 1.0)
    assertEquals(250.0, clamped.x, 1e-6)
    assertEquals(-250.0, clamped.y, 1e-6)

    val ctrl = ImageCanvasController()
    ctrl.setLayerOpacity("layer-1", 0.65)
    ctrl.setLayerBlendMode("layer-1", ImageLayerBlendMode.Multiply)
    assertEquals(0.65, ctrl.activeLayer()?.opacity ?: 0.0, 1e-6)
    assertEquals(ImageLayerBlendMode.Multiply, ctrl.activeLayer()?.blendMode)
  }

  @Test
  fun flowDagValidatesCyclesSelfLoopsDuplicatesAndAutoLayouts() {
    val nodes =
      listOf(
        FlowNodeData("a", label = "Start", position = CanvasPoint(0.0, 0.0)),
        FlowNodeData("b", label = "Transform", position = CanvasPoint(0.0, 0.0)),
        FlowNodeData("c", label = "Sink", position = CanvasPoint(0.0, 0.0)),
      )
    val ctrl = FlowCanvasController(nodes, allowCycles = false)
    assertFalse(ctrl.connect("a", "a"))
    assertTrue(ctrl.connect("a", "b"))
    assertFalse(ctrl.connect("a", "b"))
    assertTrue(ctrl.connect("b", "c"))
    assertFalse(ctrl.connect("c", "a"))
    assertNotNull(ctrl.lastValidationError)

    ctrl.autoLayout()
    val byId = ctrl.graph.nodes.associateBy { it.id }
    assertTrue(byId.getValue("a").position.x < byId.getValue("b").position.x)
    assertTrue(byId.getValue("b").position.x < byId.getValue("c").position.x)

    ctrl.selectNode("b")
    ctrl.deleteSelection()
    assertEquals(2, ctrl.graph.nodes.size)
    assertTrue(ctrl.graph.edges.isEmpty())
  }

  @Test
  fun mindMapTreeOpsReparentingAndRadialHorizontalVerticalLayoutsWork() {
    val root =
      MindMapNodeData(
        id = "root",
        text = "Root",
        children =
          listOf(
            MindMapNodeData("c1", "Branch 1", children = listOf(MindMapNodeData("g1", "Leaf 1"))),
            MindMapNodeData("c2", "Branch 2"),
          ),
      )
    val ctrl = MindMapCanvasController(root)
    ctrl.selectNode("c1")
    val sibling = ctrl.addSiblingToSelected("Branch 1.5")
    assertNotNull(sibling)
    assertEquals(3, ctrl.root.children.size)

    // Reparent g1 under c2; rejecting reparenting c1 under its own descendant g1.
    assertFalse(ctrl.reparent("c1", "g1"))
    assertTrue(ctrl.reparent("g1", "c2"))
    assertNotNull(mindMapFindNode(ctrl.root, "c2")?.children?.firstOrNull { it.id == "g1" })

    ctrl.selectNode("c2")
    ctrl.toggleCollapseSelected()
    val radial = ctrl.computeLayout()
    assertTrue(radial.visibleNodes.none { it.id == "g1" })

    ctrl.setLayout(MindMapLayoutMode.Horizontal)
    val horiz = ctrl.computeLayout()
    assertTrue(horiz.positions.getValue("c2").x > horiz.positions.getValue("root").x)

    ctrl.setLayout(MindMapLayoutMode.Vertical)
    val vert = ctrl.computeLayout()
    assertTrue(vert.positions.getValue("c2").y > vert.positions.getValue("root").y)
  }

  @Test
  fun whiteboardStrokesArrowPathsAndEraserDiffingWork() {
    val strokePath = whiteboardBuildStrokePath(listOf(CanvasPoint(0.0, 0.0), CanvasPoint(10.0, 10.0), CanvasPoint(20.0, 0.0)))
    assertTrue(strokePath.startsWith("M 0.0 0.0"))
    assertTrue(strokePath.contains(" Q "))

    val arrow = WhiteboardShapeData("arr", WhiteboardShapeKind.Arrow, CanvasPoint(0.0, 0.0), CanvasPoint(100.0, 0.0))
    assertTrue(whiteboardBuildShapePath(arrow).contains("L 100.0 0.0"))

    val ctrl = WhiteboardCanvasController()
    ctrl.addStroke(WhiteboardStrokeKind.Pen, listOf(CanvasPoint(0.0, 50.0), CanvasPoint(100.0, 50.0)))
    ctrl.addStroke(WhiteboardStrokeKind.Pen, listOf(CanvasPoint(0.0, 10.0), CanvasPoint(100.0, 10.0)))
    assertEquals(2, ctrl.strokes.size)
    // Eraser crossing y=50 line removes only the first stroke.
    ctrl.addStroke(WhiteboardStrokeKind.Eraser, listOf(CanvasPoint(50.0, 30.0), CanvasPoint(50.0, 80.0)))
    assertEquals(1, ctrl.strokes.size)
    assertEquals(
      10.0,
      ctrl.strokes
        .first()
        .points
        .first()
        .y,
      1e-6,
    )
  }

  @Test
  fun threeViewerFormatResolutionAutoFitCameraAndPerspectiveProjectionWork() {
    assertEquals(ThreeViewerFormat.Glb, resolveThreeViewerFormat("https://cdn.example/chair.glb?v=2#mesh"))
    assertEquals(ThreeViewerFormat.Obj, resolveThreeViewerFormat("scene.OBJ"))
    assertEquals(ThreeViewerFormat.Stl, resolveThreeViewerFormat("part.stl"))
    assertEquals(ThreeViewerFormat.Gltf, resolveThreeViewerFormat("unknown.bin"))

    val fitted = autoFitThreeCamera(listOf(defaultUnitCubeMesh()), fovDegrees = 45.0)
    assertTrue(fitted.distance > 3.5)

    val frontCam = ThreeCamera3D(yaw = 0.0, pitch = 0.0, distance = 5.0, target = Vector3D(0.0, 0.0, 0.0), fovDegrees = 90.0)
    val center = projectPoint3D(Vector3D(0.0, 0.0, 0.0), frontCam, 400.0, 300.0)
    assertTrue(center.visible)
    assertEquals(200.0, center.x, 1e-6)
    assertEquals(150.0, center.y, 1e-6)
    assertEquals(5.0, center.depth, 1e-6)

    val rightPt = projectPoint3D(Vector3D(1.0, 0.0, 0.0), frontCam, 400.0, 300.0)
    assertTrue(rightPt.x > center.x)
    val behindPt = projectPoint3D(Vector3D(0.0, 0.0, 6.0), frontCam, 400.0, 300.0)
    assertFalse(behindPt.visible)
  }

  @Test
  fun nodeEditorSocketCompatibilityCycleGuardAndLiveEvaluationWork() {
    val numOut = NodeSocketSpec("out", "Out", NodeSocketType.Number, isOutput = true)
    val numInA = NodeSocketSpec("a", "A", NodeSocketType.Number, isOutput = false)
    val numInB = NodeSocketSpec("b", "B", NodeSocketType.Number, isOutput = false)
    val strIn = NodeSocketSpec("label", "Label", NodeSocketType.String, isOutput = false)
    assertTrue(areNodeSocketsCompatible(numOut, numInA))
    assertFalse(areNodeSocketsCompatible(numOut, strIn))
    assertFalse(areNodeSocketsCompatible(numInA, numOut))

    val ctrl =
      NodeGraphController(
        initialNodes =
          listOf(
            NodeGraphNode("c1", "Const 1", "constant", outputs = listOf(numOut), parameters = mapOf("value" to 4.0)),
            NodeGraphNode("c2", "Const 2", "constant", outputs = listOf(numOut), parameters = mapOf("value" to 6.0)),
            NodeGraphNode("add", "Add", "add", inputs = listOf(numInA, numInB), outputs = listOf(numOut)),
            NodeGraphNode(
              "mul",
              "Multiply",
              "multiply",
              inputs = listOf(numInA, numInB),
              outputs = listOf(numOut),
              parameters =
                mapOf("b" to 3.0),
            ),
            NodeGraphNode("str", "Text", "constant", inputs = listOf(strIn), outputs = emptyList()),
          ),
      )
    assertTrue(ctrl.connect("c1", "out", "add", "a"))
    assertTrue(ctrl.connect("c2", "out", "add", "b"))
    assertTrue(ctrl.connect("add", "out", "mul", "a"))
    assertFalse(ctrl.connect("c1", "out", "str", "label"))
    assertFalse(ctrl.connect("mul", "out", "add", "a"))

    val eval = ctrl.evaluate()
    assertEquals(10.0, eval.getValue("add").getValue("out"), 1e-6)
    assertEquals(30.0, eval.getValue("mul").getValue("out"), 1e-6)

    ctrl.setParameter("c1", "value", 10.0)
    assertEquals(48.0, ctrl.evaluate().getValue("mul").getValue("out"), 1e-6)
  }

  @Test
  fun audioEffectsRackSchemasClampingReorderBypassWetDryAndPresetsWork() {
    assertEquals(10, AUDIO_EFFECT_PARAM_SCHEMAS.size)
    val ctrl = AudioEffectsRackController()
    val eq = ctrl.addEffect(AudioEffectKind.Eq)
    val comp = ctrl.addEffect(AudioEffectKind.Compressor)
    val reverb = ctrl.addEffect(AudioEffectKind.Reverb)
    assertEquals(3, ctrl.effects.size)

    ctrl.setParam(eq.id, "low", 99.0)
    assertEquals(
      24.0,
      resolveAudioEffectParam(
        ctrl.effects.first {
          it.id == eq.id
        },
        AUDIO_EFFECT_PARAM_SCHEMAS.getValue(AudioEffectKind.Eq).first(),
      ),
      1e-6,
    )
    ctrl.setWetDryMix(reverb.id, 0.45)
    assertEquals(0.45, ctrl.effects.first { it.id == reverb.id }.wetDryMix, 1e-6)

    ctrl.toggleBypass(comp.id)
    assertEquals(2, ctrl.activeChain().size)

    ctrl.savePreset("Warm Vocal")
    ctrl.reorder(0, 2)
    assertEquals(eq.id, ctrl.effects.last().id)
    assertTrue(ctrl.loadPreset("Warm Vocal"))
    assertEquals(eq.id, ctrl.effects.first().id)
  }

  @Test
  fun audioMixerDbGainConversionAndExclusiveSoloLogicWork() {
    assertEquals(1.0, dbToLinearGain(0.0), 1e-6)
    assertEquals(0.501187, dbToLinearGain(-6.0), 1e-3)
    assertEquals(0.0, dbToLinearGain(-60.0), 1e-9)
    assertEquals(0.0, linearGainToDb(1.0), 1e-6)
    assertEquals(-6.0206, linearGainToDb(0.5), 1e-2)

    val ctrl =
      AudioMixerController(
        initialChannels =
          listOf(
            AudioMixerChannel("ch1", "Drums", level = 0.8),
            AudioMixerChannel("ch2", "Bass", level = 0.8),
            AudioMixerChannel("ch3", "Keys", level = 0.8),
          ),
        exclusiveSolo = true,
      )
    assertTrue(ctrl.effectiveGain("ch1") > 0.0)
    ctrl.toggleSolo("ch1")
    assertTrue(ctrl.effectiveGain("ch1") > 0.0)
    assertEquals(0.0, ctrl.effectiveGain("ch2"), 1e-9)
    assertEquals(0.0, ctrl.effectiveGain("ch3"), 1e-9)

    // Exclusive solo switches from ch1 to ch2.
    ctrl.toggleSolo("ch2")
    assertEquals(0.0, ctrl.effectiveGain("ch1"), 1e-9)
    assertTrue(ctrl.effectiveGain("ch2") > 0.0)

    ctrl.toggleMasterMute()
    assertEquals(0.0, ctrl.effectiveGain("ch2"), 1e-9)
  }

  @Test
  fun pianoRollSnappingScaleClampQuantizeAndTransposeWork() {
    assertEquals("C4", midiPitchLabel(60))
    assertEquals("C#4", midiPitchLabel(61))
    assertFalse(isPianoBlackKey(60))
    assertTrue(isPianoBlackKey(61))
    assertEquals(60, snapPitchToScale(61, rootPitchClass = 0, MusicalScale.Major))
    assertEquals(0.0, pianoSnapBeatFloor(0.49, PianoRollSnap.Quarter), 1e-6)
    assertEquals(1.0, pianoSnapBeatRound(0.6, PianoRollSnap.Quarter), 1e-6)

    val ctrl =
      PianoRollController(
        initialNotes = listOf(MidiNoteItem("n1", pitch = 60, startBeat = 0.37, durationBeats = 0.88)),
        initialSnap = PianoRollSnap.Eighth,
      )
    ctrl.quantizeAll()
    assertEquals(0.5, ctrl.notes.first().startBeat, 1e-6)
    assertEquals(1.0, ctrl.notes.first().durationBeats, 1e-6)

    ctrl.transposeAll(5)
    assertEquals(65, ctrl.notes.first().pitch)
  }

  @Test
  fun trackLanePixelConversionTrimSplitAndAutomationInterpolationWork() {
    val clip = TrackClip("c1", startTime = 2.0, duration = 4.0)
    val px = trackClipToPixels(clip, 20.0)
    assertEquals(40.0, px.left, 1e-6)
    assertEquals(80.0, px.width, 1e-6)
    assertEquals(2.0, trackPixelsToTime(40.0, 20.0), 1e-6)

    val split = splitTrackClip(clip, splitTime = 3.5, secondClipId = "c2")
    assertNotNull(split)
    assertEquals(1.5, split.first.duration, 1e-6)
    assertEquals(3.5, split.second.startTime, 1e-6)
    assertEquals(2.5, split.second.duration, 1e-6)
    assertEquals(1.5, split.second.offset, 1e-6)

    val auto =
      evaluateTrackAutomation(
        listOf(TrackAutomationPoint(0.0, 0.2), TrackAutomationPoint(4.0, 1.0)),
        time = 2.0,
      )
    assertEquals(0.6, auto, 1e-6)
  }

  @Test
  fun videoTimelineRulerTicksSmpteTimecodeRippleMoveAndRippleDeleteWork() {
    assertEquals("01:01:01:12", formatSmpteTimecode(3661.5, fps = 24.0))
    val ticks = computeTimelineRulerTicks(duration = 20.0, pixelsPerSecond = 20.0)
    assertTrue(ticks.size >= 4)
    assertEquals(0.0, ticks.first().time, 1e-9)

    val clips =
      listOf(
        TrackClip("a", startTime = 0.0, duration = 3.0),
        TrackClip("b", startTime = 4.0, duration = 2.0),
        TrackClip("c", startTime = 8.0, duration = 2.0),
      )
    val rippleUpdates = computeTimelineRippleUpdates(clips, "a", 2.0).associate { it.id to it.startTime }
    assertEquals(2.0, rippleUpdates.getValue("a"), 1e-6)
    assertEquals(6.0, rippleUpdates.getValue("b"), 1e-6)
    assertEquals(10.0, rippleUpdates.getValue("c"), 1e-6)

    val afterDelete = rippleDeleteTrackClip(clips, "a")
    assertEquals(2, afterDelete.size)
    assertEquals(1.0, afterDelete.first { it.id == "b" }.startTime, 1e-6)
    assertEquals(5.0, afterDelete.first { it.id == "c" }.startTime, 1e-6)
  }

  @Test
  fun barcodeScannerChecksumsFormatFilterDedupeCooldownAndSingleShotWork() {
    assertTrue(isValidEan13("4006381333931"))
    assertFalse(isValidEan13("4006381333932"))
    assertTrue(isValidUpcA("036000291452"))
    assertFalse(isValidUpcA("036000291459"))
    assertTrue(isValidEan8("96385074"))

    val continuous = BarcodeScannerController(continuous = true, dedupeMs = 1500L)
    assertTrue(continuous.submitDetection(BarcodeSymbology.Ean13, "4006381333931", nowMs = 1000L))
    // Same value within cooldown is suppressed.
    assertFalse(continuous.submitDetection(BarcodeSymbology.Ean13, "4006381333931", nowMs = 2000L))
    // Different value emits immediately.
    assertTrue(continuous.submitDetection(BarcodeSymbology.UpcA, "036000291452", nowMs = 2100L))
    // Same value after cooldown re-emits.
    assertTrue(continuous.submitDetection(BarcodeSymbology.UpcA, "036000291452", nowMs = 4000L))
    assertEquals(3, continuous.history.size)

    val single = BarcodeScannerController(continuous = false)
    assertTrue(single.submitDetection(BarcodeSymbology.QrCode, "https://molecule.dev", nowMs = 100L))
    assertEquals(BarcodeScannerStatus.Stopped, single.status)
    assertFalse(single.submitDetection(BarcodeSymbology.QrCode, "https://other.dev", nowMs = 200L))
  }

  @Test
  fun graphViewLayoutsForceStepConvergenceAndBfsShortestPathWork() {
    val rng1 = graphMulberry32(42L)
    val rng2 = graphMulberry32(42L)
    assertEquals(rng1(), rng2(), 1e-12)

    val nodes =
      listOf(
        GraphViewNode("a", "Alpha"),
        GraphViewNode("b", "Beta"),
        GraphViewNode("c", "Gamma"),
        GraphViewNode("d", "Delta"),
        GraphViewNode("z", "Isolated"),
      )
    val edges =
      listOf(
        GraphViewEdge("e1", "a", "b"),
        GraphViewEdge("e2", "b", "c"),
        GraphViewEdge("e3", "c", "d"),
        GraphViewEdge("e4", "a", "d"),
      )
    val force = graphForceLayout(nodes, edges)
    assertEquals(5, force.size)
    assertNotNull(graphBoundingBox(force))

    val shortest = graphShortestPathBfs(nodes, edges, "a", "c")
    assertEquals(3, shortest.size)
    assertEquals("a", shortest.first())
    assertEquals("c", shortest.last())
    assertTrue(graphShortestPathBfs(nodes, edges, "a", "z").isEmpty())
  }

  @Test
  fun threadTreeInitialCollapseDescendantCountDepthClampSortAndRepliesWork() {
    val deep =
      ThreadComment(
        id = "c0",
        author = "Alice",
        body = "Root",
        createdAtEpochMs = 1000L,
        score = 5,
        children =
          listOf(
            ThreadComment(
              id = "c1",
              author = "Bob",
              body = "Depth 1",
              createdAtEpochMs = 2000L,
              score = 12,
              children =
                listOf(
                  ThreadComment(id = "c2", author = "Cara", body = "Depth 2", createdAtEpochMs = 3000L, score = 1),
                ),
            ),
          ),
      )
    val secondRoot = ThreadComment(id = "r2", author = "Dan", body = "Newer & higher", createdAtEpochMs = 5000L, score = 20)
    val collapsed = computeThreadInitialCollapsed(listOf(deep), threshold = 1)
    assertEquals(setOf("c1"), collapsed)
    assertEquals(2, countThreadDescendants(deep.children))
    assertEquals(8, clampThreadDepth(14))

    val ctrl = ThreadTreeController(listOf(deep, secondRoot), defaultCollapsedDepth = 1, initialSort = ThreadSortOrder.Top)
    assertEquals("r2", ctrl.sortedComments().first().id)
    val reply = ctrl.submitReply("c1", "Eve", "Great point!", nowMs = 6000L)
    assertNotNull(reply)
    assertFalse(ctrl.isCollapsed("c1"))
    ctrl.upvote("r2")
    assertEquals(21, ctrl.comments.first { it.id == "r2" }.score)
  }
}
