import { argumentError } from '../errors.ts'
import { isNumber, mkFloat, toDouble } from './int.ts'

const CRS: Record<number, { name: string; dims: 2 | 3; geographic: boolean }> = {
  4326: { name: 'wgs-84', dims: 2, geographic: true },
  4979: { name: 'wgs-84-3d', dims: 3, geographic: true },
  7203: { name: 'cartesian', dims: 2, geographic: false },
  9157: { name: 'cartesian-3d', dims: 3, geographic: false },
}
const SRID_BY_NAME: Record<string, number> = { 'wgs-84': 4326, 'wgs-84-3d': 4979, cartesian: 7203, 'cartesian-3d': 9157 }
const EARTH_RADIUS_METERS = 6378140

/** A location in one of the four coordinate systems Neo4j has. */
export class Point {
  readonly srid: number
  readonly x: number
  readonly y: number
  readonly z: number | undefined
  constructor(srid: number, x: number, y: number, z?: number) {
    this.srid = srid
    this.x = x
    this.y = y
    this.z = z
  }
  get crs(): string {
    return CRS[this.srid]?.name ?? String(this.srid)
  }
  toString(): string {
    const parts = [`x: ${mkFloat(this.x)}`, `y: ${mkFloat(this.y)}`]
    if (this.z !== undefined) parts.push(`z: ${mkFloat(this.z)}`)
    return `point({${parts.join(', ')}, crs: '${this.crs}'})`
  }
}

export function isKnownSrid(srid: number): boolean {
  return CRS[srid] !== undefined
}

/** `point({...})`. Returns `null` when a coordinate is null. */
export function pointFromMap(m: ReadonlyMap<string, unknown>): Point | null {
  for (const v of m.values()) if (v === null) return null
  const num = (name: string): number | undefined => {
    const v = m.get(name)
    if (v === undefined) return undefined
    if (!isNumber(v)) throw argumentError(`Cannot assign ${name} of a point to a non-number value`)
    return toDouble(v)
  }
  const lon = num('longitude'), lat = num('latitude'), height = num('height')
  let x = num('x'), y = num('y'), z = num('z') ?? height
  let geographic = false
  if (x === undefined && y === undefined && lon !== undefined && lat !== undefined) {
    x = lon
    y = lat
    geographic = true
  }
  if (x === undefined || y === undefined) {
    throw argumentError(`A ${lon !== undefined || lat !== undefined ? 'wgs-84' : 'cartesian'} point must contain ${lon !== undefined || lat !== undefined ? "'latitude' and 'longitude'" : "'x' and 'y'"}`)
  }
  let srid: number
  const crs = m.get('crs')
  const given = m.get('srid')
  if (crs !== undefined) {
    srid = SRID_BY_NAME[String(crs).toLowerCase()] ?? 0
    if (!srid) throw argumentError(`Unknown coordinate reference system: ${String(crs)}`)
  } else if (given !== undefined) {
    srid = Number(given as number)
    if (!CRS[srid]) throw argumentError(`Unknown coordinate reference system code: ${srid}`)
  } else srid = geographic ? (z === undefined ? 4326 : 4979) : z === undefined ? 7203 : 9157
  const info = CRS[srid]!
  if (geographic && !info.geographic) throw argumentError(`Geographic points does not support coordinate reference system: ${info.name}`)
  if (info.dims === 3 && z === undefined) throw argumentError(`Cannot create point with ${info.dims}D coordinate reference system and 2 coordinates. Please consider using equivalent 2D coordinate reference system`)
  if (info.dims === 2 && z !== undefined) throw argumentError(`Cannot create point with ${info.dims}D coordinate reference system and 3 coordinates. Please consider using equivalent 3D coordinate reference system`)
  if (![x, y, z ?? 0].every(Number.isFinite)) throw argumentError('Cannot create a point with non-finite coordinate values')
  if (info.geographic) {
    if (y > 90 || y < -90) throw argumentError(`Cannot create WGS84 point with invalid coordinate: [${x}, ${y}]. Valid range for Y coordinate is [-90, 90].`)
    if (x > 180 || x < -180) x = ((((x + 180) % 360) + 360) % 360) - 180
  }
  return new Point(srid, x, y, z)
}

export function pointField(p: Point, name: string): unknown {
  const { geographic } = CRS[p.srid]!
  switch (name) {
    case 'x': return mkFloat(p.x)
    case 'y': return mkFloat(p.y)
    case 'z': return p.z === undefined ? null : mkFloat(p.z)
    case 'crs': return p.crs
    case 'srid': return p.srid
    case 'longitude': return geographic ? mkFloat(p.x) : undefined
    case 'latitude': return geographic ? mkFloat(p.y) : undefined
    case 'height': return geographic ? (p.z === undefined ? null : mkFloat(p.z)) : undefined
  }
  return undefined
}

export function pointDistance(a: Point, b: Point): number | null {
  if (a.srid !== b.srid) return null
  if (!CRS[a.srid]!.geographic) {
    const dx = a.x - b.x, dy = a.y - b.y
    if (a.z !== undefined || b.z !== undefined) return Math.hypot(dx, dy, (a.z ?? 0) - (b.z ?? 0))
    const squared = dx * dx + dy * dy
    // Use scaled arithmetic if squaring overflows or loses precision near zero.
    return squared >= 2.2250738585072014e-308 && squared < Infinity ? Math.sqrt(squared) : Math.hypot(dx, dy)
  }
  const rad = Math.PI / 180
  const dLat = (b.y - a.y) * rad
  const dLon = (b.x - a.x) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.y * rad) * Math.cos(b.y * rad) * Math.sin(dLon / 2) ** 2
  // Rounding can put h just above one at antipodes.
  const c = h >= 1 ? Math.PI : 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
  if (a.z === undefined || b.z === undefined) return EARTH_RADIUS_METERS * c
  return Math.hypot((EARTH_RADIUS_METERS + (a.z + b.z) / 2) * c, a.z - b.z)
}

export function pointWithinBox(p: Point, lo: Point, hi: Point): boolean | null {
  if (p.srid !== lo.srid || p.srid !== hi.srid) return null
  // A geographic box whose left edge lies east of its right edge crosses the 180th meridian.
  const wraps = CRS[p.srid]!.geographic && lo.x > hi.x
  const inX = wraps ? p.x >= lo.x || p.x <= hi.x : p.x >= lo.x && p.x <= hi.x
  return inX && p.y >= lo.y && p.y <= hi.y && (p.z === undefined || (p.z >= lo.z! && p.z <= hi.z!))
}
