"""Small rotation mesh in the coordinate system of the *sliced* plate.

Sample physical heights, rasterize perimeters, then use surface nets to join
them. No source model, full G-code or full segment array needs to be loaded.
"""
from bisect import bisect_left
import math
import struct

from . import gcode

RESOLUTION = 64
MAX_TRIANGLES = 24576
_WALLS = (gcode.TYPE_OUTER_WALL, gcode.TYPE_OVERHANG_WALL)
_OMIT = (gcode.TYPE_SUPPORT, gcode.TYPE_SUPPORT_IFACE, gcode.TYPE_BRIM, gcode.TYPE_CUSTOM)


def _contours(layer):
    ranges = {int(k): v for k, v in (layer.get("ranges") or {}).items()}
    if not ranges:
        return [(0, layer["count"])] if layer["count"] else []
    walls = [ranges[k] for k in _WALLS if k in ranges]
    if walls:
        return walls
    if gcode.TYPE_INNER_WALL in ranges:
        return [ranges[gcode.TYPE_INNER_WALL]]
    return [v for k, v in ranges.items() if k not in _OMIT]


def _raster(src, layer, stride, x0, y0, sx, sy, nx, ny):
    rows = [0] * ny
    # Toggle crossing parity per column instead of collecting an unbounded
    # list of intersections for pathological, very dense layers.
    hits = [0] * ny
    # Read only geometry ranges. Old, columnar layouts have a contiguous
    # 16-byte coordinate block at the start of each layer.
    for start, count in _contours(layer):
        src.seek(layer["offset"] + start * stride)
        while count:
            n = min(count, 4096)
            chunk = src.read(n * stride)
            count -= n
            for i in range(0, len(chunk), stride):
                a, b, c, d = struct.unpack_from("<4f", chunk, i)
                x, y = (a-x0)*sx, (b-y0)*sy
                u, v = (c-x0)*sx, (d-y0)*sy
                # Preserve thin walls and open paths as well as solid interiors.
                ix, iy = min(nx-1, max(0, int(x))), min(ny-1, max(0, int(y)))
                jx, jy = min(nx-1, max(0, int(u))), min(ny-1, max(0, int(v)))
                steps = max(abs(jx-ix), abs(jy-iy))
                rows[iy] |= 1 << ix
                for j in range(1, steps+1):
                    rows[iy+round((jy-iy)*j/steps)] |= 1 << (ix+round((jx-ix)*j/steps))
                if y > v:
                    x, y, u, v = u, v, x, y
                for j in range(max(0, math.ceil(y-.5)), min(ny, math.ceil(v-.5))):
                    hit = min(nx, max(0, round(x + (j+.5-y)*(u-x)/(v-y))))
                    hits[j] ^= 1 << hit
    # Even/odd fill keeps holes and gaps between separately placed parts.
    # Don't bridge an unmatched open contour across the rest of the plate.
    for j, crossings in enumerate(hits):
        if crossings.bit_count() % 2:
            continue
        while crossings:
            a = crossings & -crossings
            crossings -= a
            b = crossings & -crossings
            crossings -= b
            rows[j] |= b - a
    return rows


def _faces(volume, ny):
    """Yield each boundary quad once, keyed by its four shared corners."""
    empty = [0] * ny
    for z in range(len(volume)+1):
        now = volume[z] if z < len(volume) else empty
        below = volume[z-1] if z else empty
        for y in range(ny+1):
            row = now[y] if y < ny else 0
            changes = (row ^ (row << 1), row ^ (now[y-1] if y else 0),
                       row ^ (below[y] if y < ny else 0))
            for axis, bits in enumerate(changes):
                while bits:
                    bit = bits & -bits
                    bits -= bit
                    x = bit.bit_length()-1
                    a = (x, y, z)
                    if axis == 0:
                        b, c, d = (x,y+1,z), (x,y+1,z+1), (x,y,z+1)
                    elif axis == 1:
                        b, c, d = (x,y,z+1), (x+1,y,z+1), (x+1,y,z)
                    else:
                        b, c, d = (x+1,y,z), (x+1,y+1,z), (x,y+1,z)
                    yield (a,d,c,b) if row & bit else (a,b,c,d)


def _mesh(volume, dims):
    # A vertex is the average of all the edge crossings of its dual cell.
    nx, ny, nz = dims
    points, faces = {}, []
    for quad in _faces(volume, ny):
        if len(faces) >= MAX_TRIANGLES // 2:
            return None
        faces.append(quad)
        a, _, c, _ = quad
        x, y, z = a[0]+c[0], a[1]+c[1], a[2]+c[2]
        for key in quad:
            acc = points.setdefault(key, [0, 0, 0, 0])
            acc[0] += x
            acc[1] += y
            acc[2] += z
            acc[3] += 2
    packed = {key: struct.pack("<3H", round(65535*x/(n*nx)), round(65535*y/(n*ny)),
                                round(65535*z/(n*nz))) for key, (x,y,z,n) in points.items()}
    return b"".join(packed[k] for a,b,c,d in faces for k in (a,b,c,a,c,d))


def build(path, index):
    """Binary header: origin + span (6 float32), then normalized uint16 xyz triangles."""
    layers = sorted((l for l in index["layers"] if l["count"] and _contours(l)),
                    key=lambda l: l["z"])
    if not layers or not index.get("bbox"):
        return b""
    heights = [l["z"] for l in layers]
    x0, y0, _, x1, y1, _ = index["bbox"]
    h = heights[1]-heights[0] if len(layers) > 1 else .2
    z0 = heights[0] - (h if .01 <= h <= 1.5 else .2)
    if 0 < heights[0] <= 1.5:
        z0 = 0
    span = (max(x1-x0, .1), max(y1-y0, .1), max(heights[-1]-z0, .05))
    version = index.get("version", 0)
    stride = 24 if version >= 7 else 20 if version >= 6 else 16
    # Bound the output even for many tiny islands or a lattice print.
    with path.open("rb") as src:
        for resolution in (RESOLUTION, 40, 24, 12):
            nx, ny, nz = [max(1, round(resolution*s/max(span))) for s in span]
            nz = min(nz, len(layers))
            volume = []
            last = None
            for z in range(nz):
                mid = z0 + span[2]*(z+.5)/nz
                i = min(len(layers)-1, bisect_left(heights, mid))
                if i != last:
                    rows = _raster(src, layers[i], stride, x0, y0, nx/span[0], ny/span[1], nx, ny)
                    last = i
                volume.append(rows)
            data = _mesh(volume, (nx, ny, nz))
            if data:
                return struct.pack("<6f", x0, y0, z0, *span) + data
    return b""
