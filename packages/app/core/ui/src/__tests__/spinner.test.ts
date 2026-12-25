import { describe, expect, it } from 'vitest'

import { moleculeSpinnerMarkSvg } from '../spinner.js'

describe('moleculeSpinnerMarkSvg', () => {
  it('emits the shipped design with GPU-composited CSS animations (no SMIL repaints)', () => {
    const svg = moleculeSpinnerMarkSvg()
    expect(svg).toContain('2.5s linear infinite')
    expect(svg).toContain('5s linear infinite')
    expect(svg).toContain('3s ease-in-out infinite')
    // Compositor-only CSS transform + opacity: zero SMIL animate/gradientTransform tags.
    expect(svg).not.toContain('<animate')
    expect(svg).not.toContain('gradientTransform')
    // One glint opacity keyframe per atom, keyed to that atom's swap windows.
    expect(svg).toContain(
      '0%{opacity:0}3.3%{opacity:0;animation-timing-function:cubic-bezier(0.42,0,0.58,1)}10%{opacity:1',
    )
    expect(svg).toContain('43.4%{opacity:1')
    expect(svg).toContain('76.7%{opacity:1')
    // Reduced-motion stops rotational/swap motion and keeps a gentle opacity pulse so active loading never looks frozen.
    expect(svg).toContain('@media (prefers-reduced-motion:reduce)')
    expect(svg).toContain('-pulse 2.4s ease-in-out infinite !important')
  })

  it('references the given gradient id from every gradient consumer', () => {
    const svg = moleculeSpinnerMarkSvg({ gradientId: 'unique-1' })
    expect(svg).toContain('id="unique-1"')
    expect(svg).toContain('id="unique-1-f"')
    for (let i = 0; i < 4; i++) {
      expect(svg).toContain(`id="unique-1-a${i}"`)
      expect(svg).toContain(`stroke="url(#unique-1-a${i})"`)
    }
    expect(svg.match(/url\(#unique-1\)/g)?.length).toBe(1)
    expect(svg.match(/url\(#unique-1-f\)/g)?.length).toBe(1)
  })

  it('mono paint drops defs and url() references for currentColor', () => {
    const svg = moleculeSpinnerMarkSvg({ paint: 'mono' })
    expect(svg).not.toContain('<defs')
    expect(svg).not.toContain('url(#')
    expect(svg).toContain('stroke="currentColor"')
    // atoms inherit the group stroke instead of carrying their own
    expect(svg).not.toMatch(/<circle[^>]*stroke=/)
  })

  it('bakes size into width/height, or omits both for CSS-sized uses', () => {
    expect(moleculeSpinnerMarkSvg({ size: 16 })).toMatch(/<svg[^>]* width="16" height="16"/)
    const css = moleculeSpinnerMarkSvg()
    expect(css).not.toMatch(/<svg[^>]* (width|height)=/)
  })

  it('switches a11y shape on ariaLabel and never emits both', () => {
    const labeled = moleculeSpinnerMarkSvg({ ariaLabel: 'Loading' })
    expect(labeled).toContain('role="status" aria-label="Loading"')
    expect(labeled).not.toContain('aria-hidden')
    const hidden = moleculeSpinnerMarkSvg()
    expect(hidden).toContain('aria-hidden="true"')
    expect(hidden).not.toContain('role=')
  })

  it('escapes free text in ariaLabel', () => {
    const svg = moleculeSpinnerMarkSvg({ ariaLabel: 'Loading "stuff" & <things>' })
    expect(svg).toContain('aria-label="Loading &quot;stuff&quot; &amp; &lt;things&gt;"')
  })

  it('passes colors through verbatim (vars for in-app, hexes for third-party pages)', () => {
    const hexes = moleculeSpinnerMarkSvg({
      colors: { blue: '#185eff', light: '#487dfb', peach: '#dc9152' },
    })
    expect(hexes).toContain('stop-color="#185eff"')
    expect(hexes).toContain('stop-color="#dc9152"')
    expect(moleculeSpinnerMarkSvg()).toContain('var(--mol-spin-blue, #4f86f0)')
  })

  it('never animates stop-color or uses SMIL animate tags (GPU-composited CSS only)', () => {
    const svg = moleculeSpinnerMarkSvg()
    expect(svg).not.toContain('<animate')
    expect(svg).not.toContain('stop-color:')
    // Every atom moves via CSS translate() and glints via element opacity.
    expect(svg).toContain('transform:translate(-13.883px,0px)')
    expect(svg).toContain('transform:rotate(360deg)')
    expect(svg).toContain('opacity:1')
  })

  it('keeps every BASE gradient stop fully opaque — no edge shows the background through (the 1.3.1 transparent-rim bug)', () => {
    const svg = moleculeSpinnerMarkSvg()
    // base gradients (-a*) carry no stop-opacity at all; only the overlay
    // tail (-g*) has one, and it sits on a second circle stacked over an
    // opaque base, never alone.
    for (const m of svg.matchAll(
      /<linearGradient id="[^"]*-a\d+"[^>]*>([\s\S]*?)<\/linearGradient>/g,
    )) {
      expect(m[1]).not.toContain('stop-opacity')
    }
    const circles = svg.match(/<circle [^>]*>/g) ?? []
    expect(circles).toHaveLength(8) // base + glint overlay per atom
    const overlayStrokes = circles.filter((c) => /-g\d+\)"/.test(c))
    expect(overlayStrokes).toHaveLength(4)
    // the overlay carries the glint opacity class with the swap keyframe
    expect(svg).toContain('class="mol-spinner-gradient-g0"')
    expect(svg).toContain('@keyframes mol-spinner-gradient-g0{')
  })

  it('carries className, style and the hub-centering glyph matrix', () => {
    const svg = moleculeSpinnerMarkSvg({ className: 'mol-badge-mark', style: 'color:red' })
    expect(svg).toContain('class="mol-badge-mark"')
    expect(svg).toContain('style="color:red"')
    // x-translate -.78879 puts the hub on (16,16); the favicon uses .81594
    expect(svg).toContain('matrix(.86229 0 0 .86229 -.78879 2.2034)')
  })

  it('honors timing overrides', () => {
    const svg = moleculeSpinnerMarkSvg({ timings: { dur: '1.5s', spin: '3s', flow: '2s' } })
    expect(svg).toContain(' 1.5s linear infinite')
    expect(svg).toContain(' 3s linear infinite')
    expect(svg).toContain(' 2s ease-in-out infinite')
    expect(svg).not.toContain(' 2.5s linear infinite')
    expect(svg).not.toContain(' 5s linear infinite')
  })

  it('emits no single quotes for badge-shaped uses (the badge embeds it in a single-quoted JS string)', () => {
    const svg = moleculeSpinnerMarkSvg({
      gradientId: 'mol-badge-grad',
      className: 'mol-badge-mark',
      colors: { blue: '#4f86f0', light: '#6e9bf5', peach: '#e0975a' },
    })
    expect(svg).not.toContain("'")
  })
})
