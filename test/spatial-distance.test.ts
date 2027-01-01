import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Point, pointDistance } from '../src/values/spatial.ts'

test('opposite WGS84 points have a finite half-circumference distance', () => {
  for (const lat of [0, 8, 12, 58, 90]) {
    const d = pointDistance(new Point(4326, 0, lat), new Point(4326, 180, -lat))
    assert.ok(d !== null && Math.abs(d - Math.PI * 6378140) < 0.25)
  }
  const d = pointDistance(new Point(4979, 0, 8, 100), new Point(4979, 180, -8, 200))
  assert.equal(d, Math.hypot(Math.PI * (6378140 + 150), 100))
})

test('Cartesian distances retain scale and dimensionality', () => {
  const origin = new Point(7203, 0, 0)
  for (const x of [0, 1, 1e-160, 1e-250, 1e250]) {
    assert.equal(pointDistance(origin, new Point(7203, 3 * x, 4 * x)), Math.hypot(3 * x, 4 * x))
  }
  const p = new Point(9157, 3, 4, 12)
  assert.equal(pointDistance(origin, p), null)
  assert.equal(pointDistance(new Point(9157, 0, 0, 0), p), 13)
})
