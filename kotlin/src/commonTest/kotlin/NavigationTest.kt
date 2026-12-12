package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NavigationTest {
  @Test
  fun stepperContract() {
    val registry = Registry()
    assertNull(registry.get(stepperKey))
    assertFailsWith<IllegalStateException> { registry.getProvider(stepperKey) }
    registry.setProvider(stepperKey, DefaultStepper)
    assertTrue(registry.isBonded(stepperKey))
    val provider = registry.getProvider(stepperKey)
    assertEquals("default", provider.name)
    val changes = mutableListOf<Int>()
    val steps = listOf(Step("A", completed = true), Step("B", optional = true), Step("C", error = "missing"), Step("D"))
    val options = StepperOptions(steps, linear = true, onStepChange = { changes.add(it) })
    val wizard = provider.createStepper(options)
    assertEquals(0, wizard.activeStep)
    assertTrue(wizard.validate())
    wizard.previous()
    wizard.goTo(-1)
    wizard.goTo(4)
    wizard.goTo(3)
    assertTrue(changes.isEmpty())
    wizard.next()
    wizard.next()
    wizard.next()
    assertEquals(2, wizard.activeStep)
    assertFalse(wizard.validate())
    assertFalse(wizard.isComplete())
    wizard.previous()
    wizard.goTo(2)
    assertEquals(listOf(1, 2, 1, 2), changes)
    wizard.destroy()
    val free = provider.createStepper(options.copy(linear = false, activeStep = 2))
    assertEquals(2, free.activeStep)
    free.next()
    free.next()
    assertEquals(3, free.activeStep)
    free.goTo(0)
    free.goTo(3)
    assertEquals(listOf(1, 2, 1, 2, 3, 0, 3), changes)
    assertTrue(provider.createStepper(options.copy(steps = steps.take(2))).isComplete())
    registry.setProvider(stepperKey, null)
    assertFalse(registry.isBonded(stepperKey))
  }

  private fun node(id: String) = TreeNode(id, id, data = id.length)

  private val roots = listOf(node("a").copy(children = listOf(node("nested"))), node("b"), node("c").copy(disabled = true))

  @Test
  fun treeContract() {
    val registry = Registry()
    assertNull(registry.get(treeViewKey))
    assertFailsWith<IllegalStateException> { registry.getProvider(treeViewKey) }
    registry.setProvider(treeViewKey, DefaultTreeView(true))
    assertTrue(registry.isBonded(treeViewKey))
    val provider = registry.getProvider(treeViewKey)
    assertEquals("default", provider.name)
    val events = mutableListOf<String>()
    val options = TreeOptions(roots, onSelect = { events.add(it.id) }, onExpand = { events.add(it.id + it.expanded) })
    val tree = provider.createTree(options)
    assertTrue(
      tree.data
        .first()
        .children
        .single()
        .expanded,
    )
    tree.collapseAll()
    assertEquals(roots, tree.data)
    tree.expandNode("nested")
    assertTrue(
      tree.data
        .first()
        .children
        .single()
        .expanded,
    )
    tree.collapseNode("nested")
    tree.expandAll()
    assertTrue(tree.data.all { it.expanded })
    assertFalse(roots.first().expanded)
    tree.selectNode("nested")
    assertEquals(6, tree.selectedNodes.single().data)
    tree.selectNode("b")
    assertEquals("b", tree.selectedNodes.single().id)
    tree.selectNode("c")
    assertTrue(tree.selectedNodes.isEmpty())
    tree.toggleChecked("a")
    assertTrue(tree.checkedNodes.isEmpty())
    assertEquals(listOf("nestedtrue", "nestedfalse", "nested", "b"), events)
    tree.data = roots.drop(1)
    assertEquals(roots.drop(1), tree.data)
    tree.destroy()
    assertTrue(tree.data.isEmpty())
    val multi = DefaultTreeView().createTree(options.copy(multiSelect = true, showCheckboxes = true))
    assertEquals(roots, multi.data)
    for (id in listOf("nested", "b", "c")) {
      multi.selectNode(id)
      multi.toggleChecked(id)
    }
    assertTrue(
      multi.data
        .first()
        .children
        .single()
        .checked,
    )
    assertEquals(listOf("nested", "b"), multi.checkedNodes.map { it.id })
    multi.toggleChecked("nested")
    assertEquals("b", multi.checkedNodes.single().id)
    assertEquals(listOf("nested", "b"), multi.selectedNodes.map { it.id })
    registry.setProvider(treeViewKey, null)
    assertFalse(registry.isBonded(treeViewKey))
  }

  @Test
  fun treeMoveContract() {
    val events = mutableListOf<String>()
    val options = TreeOptions(roots, onDrop = { s, t, p -> events.add(s.id + t.id + p.name) })
    val provider = DefaultTreeView()
    assertFalse(provider.createTree(options).moveNode("a", "b", DropPosition.After))
    val tree = provider.createTree(options.copy(draggable = true))
    for (target in listOf("a", "nested", "absent")) assertFalse(tree.moveNode("a", target, DropPosition.Inside))
    assertFalse(tree.moveNode("missing", "b", DropPosition.Before))
    assertTrue(events.isEmpty())
    assertEquals(roots, tree.data)
    assertTrue(tree.moveNode("a", "b", DropPosition.After))
    assertEquals(listOf("b", "a", "c"), tree.data.map { it.id })
    assertTrue(tree.moveNode("a", "b", DropPosition.Inside))
    assertEquals(
      roots.first(),
      tree.data
        .first()
        .children
        .single(),
    )
    assertTrue(tree.moveNode("nested", "b", DropPosition.Before))
    assertEquals(listOf("nested", "b", "c"), tree.data.map { it.id })
    assertTrue(
      tree.data[1]
        .children
        .single()
        .children
        .isEmpty(),
    )
    assertEquals(listOf("abAfter", "abInside", "nestedbBefore"), events)
  }
}
