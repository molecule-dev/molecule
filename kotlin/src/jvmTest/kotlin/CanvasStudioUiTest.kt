package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class CanvasStudioUiTest {
  @get:Rule
  val compose = createComposeRule()

  private fun screen(content: @androidx.compose.runtime.Composable () -> Unit) {
    val theme = runBlocking { Res.readBytes("files/themes.json").decodeToString() }
    val tokens =
      Tokens(
        Json
          .parseToJsonElement(theme)
          .jsonArray
          .first()
          .jsonObject,
      )
    val strings = runBlocking { loadStrings("en") }
    compose.setContent {
      CompositionLocalProvider(LocalTokens provides tokens, LocalStrings provides strings) {
        MaterialTheme(content = content)
      }
    }
  }

  @Test
  fun canvasEngineViewRendersLayersAndExecutesAlignGroupUndoRedo() {
    val controller =
      CanvasEngineController(
        CanvasDocument(
          layers =
            listOf(
              VectorElement.VectorRect("r1", 10.0, 10.0, 30.0, 30.0),
              VectorElement.VectorRect("r2", 80.0, 40.0, 30.0, 30.0),
              VectorElement.VectorRect("r3", 140.0, 20.0, 30.0, 30.0),
            ),
        ),
      )
    screen {
      MoleculeCanvasEngineView(controller = controller)
    }
    compose.onNodeWithTag("canvas-engine-surface").assertIsDisplayed()
    compose.onNodeWithText("r1").performClick()
    compose.onNodeWithText("r2").performClick()
    assertEquals(setOf("r1", "r2"), controller.selection)

    compose.onNodeWithText("Align Left").performClick()
    val alignedR2 = controller.document.layers.first { it.id == "r2" } as VectorElement.VectorRect
    assertEquals(10.0, alignedR2.x, 1e-6)

    compose.onNodeWithText("Group").performClick()
    assertEquals(2, controller.document.layers.size)

    compose.onNodeWithText("Undo").performClick()
    assertEquals(3, controller.document.layers.size)

    compose.onNodeWithText("Redo").performClick()
    assertEquals(2, controller.document.layers.size)
  }

  @Test
  fun featureCanvasSwitchesToolsAddsShapeAndUpdatesStrokeInspector() {
    val controller = FeatureCanvasController()
    screen {
      MoleculeFeatureCanvas(controller = controller)
    }
    compose.onNodeWithTag("feature-canvas-surface").assertIsDisplayed()
    compose.onNodeWithText("Rect").performClick()
    assertEquals(FeatureCanvasTool.Rect, controller.activeTool)

    compose.onNodeWithTag("stroke-swatch-#ef4444").performClick()
    assertEquals("#ef4444", controller.strokeColor)

    compose.onNodeWithText("Add Shape").performClick()
    assertEquals(1, controller.sceneState.items.size)
    compose.onNodeWithText("Items: 1").assertIsDisplayed()
  }

  @Test
  fun animationCanvasTogglesPlaybackLoopOnionSkinAndSwitchesFps() {
    val controller =
      AnimationCanvasController(
        initialKeyframes =
          listOf(
            AnimationKeyframe(0.0, listOf(AnimationShapeState("sq", x = 30.0, y = 60.0))),
            AnimationKeyframe(2.0, listOf(AnimationShapeState("sq", x = 180.0, y = 60.0, rotation = 90.0))),
          ),
      )
    screen {
      MoleculeAnimationCanvas(controller = controller)
    }
    compose.onNodeWithTag("animation-canvas-stage").assertIsDisplayed()
    compose.onNodeWithText("Play").performClick()
    assertTrue(controller.playing)
    compose.onNodeWithText("Pause").assertIsDisplayed()

    compose.onNodeWithText("Onion Skin").performClick()
    assertTrue(controller.onionSkin)

    compose.onNodeWithText("60 fps").performClick()
    assertEquals(60.0, controller.fps, 1e-6)
  }

  @Test
  fun imageCanvasSwitchesToolsBlendModeAndResetsFilters() {
    val controller =
      ImageCanvasController(
        initialFilters = ImageCanvasFilters(brightness = 1.5),
      )
    screen {
      MoleculeImageCanvas(controller = controller)
    }
    compose.onNodeWithTag("image-canvas-viewport").assertIsDisplayed()
    compose.onNodeWithText("Filter: brightness(1.5)").assertIsDisplayed()

    compose.onNodeWithText("Brush").performClick()
    assertEquals(ImageCanvasTool.Brush, controller.activeTool)

    compose.onNodeWithText("Multiply").performClick()
    assertEquals(ImageLayerBlendMode.Multiply, controller.activeLayer()?.blendMode)

    compose.onNodeWithText("Reset Filters").performClick()
    compose.onNodeWithText("Filter: none").assertIsDisplayed()
  }

  @Test
  fun flowCanvasAutoLayoutsTogglesMinimapAndDeletesSelectedNode() {
    val controller =
      FlowCanvasController(
        initialNodes =
          listOf(
            FlowNodeData("n1", label = "Ingest", position = CanvasPoint(0.0, 0.0)),
            FlowNodeData("n2", label = "Process", position = CanvasPoint(0.0, 0.0)),
            FlowNodeData("n3", label = "Publish", position = CanvasPoint(0.0, 0.0)),
          ),
        initialEdges =
          listOf(
            FlowEdgeData("e1", source = "n1", target = "n2"),
          ),
      )
    screen {
      MoleculeFlowCanvas(controller = controller)
    }
    compose.onNodeWithTag("flow-canvas-stage").assertIsDisplayed()
    compose.onNodeWithText("Auto Layout").performClick()
    val byId = controller.graph.nodes.associateBy { it.id }
    assertTrue(byId.getValue("n1").position.x < byId.getValue("n2").position.x)

    compose.onNodeWithText("Minimap").performClick()
    assertFalse(controller.showMinimap)

    compose.onNodeWithText("Process").performClick()
    compose.onNodeWithText("Delete Selected").performClick()
    compose.onNodeWithText("Nodes: 2 · Edges: 0").assertIsDisplayed()
  }

  @Test
  fun mindMapCanvasAddsChildSwitchesLayoutAndTogglesCollapse() {
    val controller =
      MindMapCanvasController(
        initialRoot =
          MindMapNodeData(
            id = "root",
            text = "Product",
            children = listOf(MindMapNodeData("c1", "Roadmap")),
          ),
      )
    screen {
      MoleculeMindMapCanvas(controller = controller)
    }
    compose.onNodeWithTag("mind-map-canvas-stage").assertIsDisplayed()
    compose.onNodeWithText("Add Child").performClick()
    compose.onNodeWithText("New idea").assertIsDisplayed()

    compose.onNodeWithText("Horizontal").performClick()
    assertEquals(MindMapLayoutMode.Horizontal, controller.layoutMode)

    compose.onNodeWithText("Collapse").performClick()
    assertTrue(controller.root.collapsed)
    compose.onNodeWithText("Expand").assertIsDisplayed()
    compose.onNodeWithText("Roadmap").assertDoesNotExist()
  }

  @Test
  fun whiteboardCanvasSwitchesToolAddsStickyAndClearsBoard() {
    val controller =
      WhiteboardCanvasController(
        initialCollaborators = listOf(WhiteboardCollaboratorCursor("u1", "Maya", CanvasPoint(40.0, 40.0))),
      )
    screen {
      MoleculeWhiteboardCanvas(controller = controller)
    }
    compose.onNodeWithTag("whiteboard-canvas-stage").assertIsDisplayed()
    compose.onNodeWithText("Collaborators: Maya").assertIsDisplayed()

    compose.onNodeWithText("Laser").performClick()
    assertEquals(WhiteboardTool.Laser, controller.tool)

    compose.onNodeWithText("Add Sticky").performClick()
    compose.onNodeWithText("Stickies: 1").assertIsDisplayed()

    compose.onNodeWithText("Clear").performClick()
    compose.onNodeWithText("Stickies: 0").assertIsDisplayed()
  }

  @Test
  fun threeViewerSwitchesLightingTogglesWireframeAndSelectsMesh() {
    val controller = ThreeViewerController(src = "hero.glb")
    screen {
      MoleculeThreeViewer(controller = controller)
    }
    compose.onNodeWithTag("three-viewer-stage").assertIsDisplayed()
    compose.onNodeWithText("Format: GLB").assertIsDisplayed()

    compose.onNodeWithText("Sunset").performClick()
    assertEquals(ThreeViewerLighting.Sunset, controller.lighting)

    compose.onNodeWithText("Wireframe").performClick()
    assertFalse(controller.wireframe)

    compose.onNodeWithText("Pyramid").performClick()
    assertEquals("pyramid-1", controller.selectedMeshId)
  }

  @Test
  fun nodeEditorPanelEvaluatesSocketsTogglesInspectorAndCloses() {
    val numOut = NodeSocketSpec("out", "Out", NodeSocketType.Number, isOutput = true)
    val numInA = NodeSocketSpec("a", "A", NodeSocketType.Number, isOutput = false)
    val numInB = NodeSocketSpec("b", "B", NodeSocketType.Number, isOutput = false)
    val graph =
      NodeGraphController(
        initialNodes =
          listOf(
            NodeGraphNode("n1", "Const A", "constant", outputs = listOf(numOut), parameters = mapOf("value" to 5.0)),
            NodeGraphNode("n2", "Const B", "constant", outputs = listOf(numOut), parameters = mapOf("value" to 3.0)),
            NodeGraphNode("n3", "Sum", "add", inputs = listOf(numInA, numInB), outputs = listOf(numOut)),
          ),
      )
    assertTrue(graph.connect("n1", "out", "n3", "a"))
    assertTrue(graph.connect("n2", "out", "n3", "b"))

    var mode by mutableStateOf("smooth")
    var clampEnabled by mutableStateOf(false)
    var closed = false
    screen {
      MoleculeNodeEditorPanel(
        title = "Shader Inspector",
        controller = graph,
        onClose = { closed = true },
        footer = { Text("Ready") },
      ) {
        MoleculeNodeEditorRadioGroup(
          options = listOf("smooth" to "Smooth", "sharp" to "Sharp"),
          value = mode,
          onChange = { mode = it },
        )
        MoleculeNodeEditorToggle(
          title = "Clamp Output",
          checked = clampEnabled,
          onChange = { clampEnabled = it },
        )
      }
    }
    compose.onNodeWithText("Shader Inspector").assertIsDisplayed()
    compose.onNodeWithText("Sum (8.00)").assertIsDisplayed()
    compose.onNodeWithText("Ready").assertIsDisplayed()

    compose.onNodeWithText("Sharp").performClick()
    assertEquals("sharp", mode)

    compose.onNodeWithText("Close").performClick()
    assertTrue(closed)
  }
}
