"""Build the stylized baseball player as one rigged mesh and export GLB.

Run:  Blender -b --python model/build_player.py -- <out_dir>
Writes <out_dir>/player.glb and <out_dir>/views/*.png (front, side, back, 3/4, face, pose test).

Modelling approach (no primitive stacking):
  * body: one continuous skin-modifier mesh grown from a joint graph, subdivided,
    then shaped with falloff deformations (pecs, deltoids, glutes, calves, flat palms, fingers)
  * head: quad sphere reshaped by functions (forehead, cheeks, jaw, chin, nose, eye sockets)
  * clothes: cut from the body surface and pushed out, with thickness, cuffs and soft fabric noise
  * cap: crown built from the head shape (fits the skull), bill is a bent, thickened plate
  * rig: humanoid armature, automatic weights on the body, weights copied to the clothes
"""
import bpy, bmesh, math, sys, os
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree

OUT = sys.argv[sys.argv.index('--') + 1] if '--' in sys.argv else '/tmp/player'
os.makedirs(os.path.join(OUT, 'views'), exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
C = bpy.context
scn = C.scene

# ---------------------------------------------------------------- helpers
def lin(h):
    h = h.lstrip('#'); out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return out

MATS = {}
def mat(name, hexcol, rough=0.75, sheen=0.0):
    if name in MATS: return MATS[name]
    m = bpy.data.materials.new(name)
    try: m.use_nodes = True
    except Exception: pass
    b = m.node_tree.nodes.get('Principled BSDF')
    b.inputs['Base Color'].default_value = (*lin(hexcol), 1)
    b.inputs['Roughness'].default_value = rough
    for k in ('Specular IOR Level', 'Specular'):
        if k in b.inputs: b.inputs[k].default_value = 0.35; break
    if sheen:
        for k, v in (('Subsurface Weight', sheen), ('Subsurface Scale', 0.02)):
            if k in b.inputs: b.inputs[k].default_value = v
    MATS[name] = m
    return m

SKIN = mat('skin', '#EDB48C', 0.5, sheen=0.25)
NAVY = mat('navy', '#1E2A56', 0.7)
YELLOW = mat('jersey', '#F7C51E', 0.7)
WHITE = mat('pants', '#F1EFEA', 0.8)
HAIR = mat('hair', '#2A1C14', 0.6)
EYEW = mat('eye_white', '#F4F1EC', 0.25)
IRIS = mat('iris', '#5A3820', 0.2)
PUPIL = mat('pupil', '#0B0806', 0.15)
DARK = mat('line', '#2B1B12', 0.6)
LIP = mat('mouth', '#8A3F33', 0.5)
SOLE = mat('sole', '#E9E7E2', 0.7)
SHINE = mat('catchlight', '#FFFFFF', 0.1)

def new_obj(name, me):
    ob = bpy.data.objects.new(name, me); scn.collection.objects.link(ob); return ob

def bake(ob):
    """apply all modifiers (via the evaluated mesh)"""
    dg = C.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
    ob.modifiers.clear(); ob.data = me
    return ob

def select_only(ob):
    for o in C.view_layer.objects: o.select_set(False)
    ob.select_set(True); C.view_layer.objects.active = ob

def smooth(ob):
    for p in ob.data.polygons: p.use_smooth = True

def g3(p, c, s):
    """gaussian falloff around c with radius s (vector or float)"""
    if not isinstance(s, (tuple, list)): s = (s, s, s)
    d = sum(((p[i] - c[i]) / s[i]) ** 2 for i in range(3))
    return math.exp(-d)

def set_mat_all(ob, m):
    ob.data.materials.clear(); ob.data.materials.append(m)

def add_mat(ob, m):
    for i, mm in enumerate(ob.data.materials):
        if mm == m: return i
    ob.data.materials.append(m); return len(ob.data.materials) - 1

def bvh_of(ob):
    bm = bmesh.new(); bm.from_mesh(ob.data); bm.transform(ob.matrix_world)
    t = BVHTree.FromBMesh(bm); bm.free(); return t

def project(bvh, p, d, off):
    """cast from p along d; return hit point pushed out by off along the hit normal"""
    hit = bvh.ray_cast(Vector(p), Vector(d).normalized())
    if hit[0] is None: return None
    return hit[0] + hit[1] * off

def tube(name, pts, r, m, cyclic=False, flat=1.0):
    pts = [p for p in pts if p is not None]
    cu = bpy.data.curves.new(name, 'CURVE'); cu.dimensions = '3D'
    sp = cu.splines.new('POLY'); sp.points.add(len(pts) - 1)
    for i, p in enumerate(pts): sp.points[i].co = (p[0], p[1], p[2], 1)
    sp.use_cyclic_u = cyclic
    cu.bevel_depth = r; cu.bevel_resolution = 1; cu.use_fill_caps = True
    ob = new_obj(name, cu)
    select_only(ob); bpy.ops.object.convert(target='MESH')
    ob = C.view_layer.objects.active
    if flat != 1.0: pass
    set_mat_all(ob, m); smooth(ob); return ob

def quad_sphere(name, level=4):
    me = bpy.data.meshes.new(name); bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=2.0)
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=2 ** level - 1, use_grid_fill=True)
    for v in bm.verts: v.co = v.co.normalized()
    bm.to_mesh(me); bm.free()
    ob = new_obj(name, me); smooth(ob); return ob

def bound_loops(ob):
    """boundary edge loops of a mesh as lists of world points"""
    bm = bmesh.new(); bm.from_mesh(ob.data)
    edges = [e for e in bm.edges if e.is_boundary]
    adj = {}
    for e in edges:
        a, b = e.verts
        adj.setdefault(a.index, []).append(b.index); adj.setdefault(b.index, []).append(a.index)
    co = {v.index: ob.matrix_world @ v.co.copy() for v in bm.verts}
    seen, loops = set(), []
    for s in adj:
        if s in seen: continue
        loop, cur, prev = [s], s, None
        seen.add(s)
        while True:
            nxt = [n for n in adj[cur] if n != prev and n not in seen]
            if not nxt: break
            prev, cur = cur, nxt[0]; seen.add(cur); loop.append(cur)
        loops.append([co[i] for i in loop])
    bm.free(); return loops

def ring_ball(name, c, R, axis, zones, NS=36):
    """sphere built in rings around axis; zones = [(max_angle, material)] so colour edges are exact circles"""
    rings = [0.0]
    for amax, _ in zones:
        last = rings[-1]; n = max(2, int((amax - last) / 0.12))
        rings += [last + (amax - last) * k / n for k in range(1, n + 1)]
    q = axis.to_track_quat('Z', 'Y')
    vs, fs, fm = [], [], []
    for a in rings[1:]:
        for k in range(NS):
            t = 2 * math.pi * k / NS
            vs.append(c + (q @ Vector((math.sin(a) * math.cos(t), math.sin(a) * math.sin(t), math.cos(a)))) * R)
    vs.append(c + axis * R); tip = len(vs) - 1
    vs.append(c - axis * R); back = len(vs) - 1
    def zone(a):
        for i, (amax, _) in enumerate(zones):
            if a <= amax + 1e-6: return i
        return len(zones) - 1
    for k in range(NS):
        fs.append((tip, k, (k + 1) % NS)); fm.append(zone(rings[1] / 2))
    nr = len(rings) - 1
    for r in range(nr - 1):
        for k in range(NS):
            k2 = (k + 1) % NS
            fs.append((r * NS + k, (r + 1) * NS + k, (r + 1) * NS + k2, r * NS + k2)); fm.append(zone((rings[r + 1] + rings[r + 2]) / 2))
    last = (nr - 1) * NS
    for k in range(NS):
        fs.append((last + k, back, last + (k + 1) % NS)); fm.append(len(zones) - 1)
    me = bpy.data.meshes.new(name); me.from_pydata(vs, [], fs)
    ob = new_obj(name, me)
    for _, m in zones: ob.data.materials.append(m)
    for f, z in zip(ob.data.polygons, fm): f.material_index = z
    smooth(ob); return ob

# ---------------------------------------------------------------- body (one skin mesh)
J = {  # name: (pos, radius)   +x is the character's left, character faces -y
    'pelvis': ((0, 0.005, 0.97), (0.135, 0.105)),
    'waist': ((0, 0.0, 1.08), (0.13, 0.104)),
    'chest': ((0, -0.01, 1.24), (0.168, 0.128)),
    'upchest': ((0, 0.0, 1.37), (0.168, 0.112)),
    'neckb': ((0, 0.012, 1.475), (0.084, 0.078)),
    'neckt': ((0, 0.02, 1.575), (0.07, 0.066)),
}
SIDE = {
    'shoulder': ((0.19, 0.006, 1.405), 0.082),
    'bicep': ((0.24, 0.004, 1.31), 0.076),
    'elbow': ((0.30, 0.008, 1.19), 0.057),
    'forearm': ((0.35, -0.004, 1.105), 0.063),
    'wrist': ((0.405, -0.016, 1.005), 0.04),
    'palm': ((0.43, -0.022, 0.95), 0.051),
    'hip': ((0.088, 0.0, 0.925), 0.092),
    'thigh': ((0.097, -0.006, 0.74), 0.094),
    'knee': ((0.104, -0.012, 0.525), 0.059),
    'calf': ((0.105, 0.012, 0.41), 0.068),
    'shin': ((0.105, 0.004, 0.23), 0.046),
    'ankle': ((0.105, 0.0, 0.095), 0.035),
    'foot': ((0.106, -0.07, 0.042), 0.034),
    'toe': ((0.106, -0.125, 0.035), 0.028),
}
FING = [(-0.058, 0.0), (-0.033, 0.006), (-0.008, 0.003), (0.016, -0.006)]  # (y, length bonus)
verts, rad, edges, idx = [], [], [], {}
def addv(name, p, r):
    idx[name] = len(verts); verts.append(p); rad.append(r if isinstance(r, tuple) else (r, r))
for k, (p, r) in J.items(): addv(k, p, r)
for s, sg in (('L', 1), ('R', -1)):
    for k, (p, r) in SIDE.items(): addv(k + s, (p[0] * sg, p[1], p[2]), r)
    for fi, (fy, fl) in enumerate(FING):
        base = (0.442 * sg, fy - 0.004, 0.905)
        mid = (0.447 * sg, fy - 0.004, 0.866 - fl)
        tip = (0.44 * sg, fy - 0.006, 0.832 - fl * 1.6)
        addv('f%d0%s' % (fi, s), base, 0.0148); addv('f%d1%s' % (fi, s), mid, 0.0142); addv('f%d2%s' % (fi, s), tip, 0.0132)
        edges += [(idx['palm' + s], idx['f%d0%s' % (fi, s)]), (idx['f%d0%s' % (fi, s)], idx['f%d1%s' % (fi, s)]), (idx['f%d1%s' % (fi, s)], idx['f%d2%s' % (fi, s)])]
    addv('t0' + s, (0.43 * sg, -0.055, 0.95), 0.0155); addv('t1' + s, (0.437 * sg, -0.078, 0.922), 0.0138); addv('t2' + s, (0.437 * sg, -0.09, 0.898), 0.0122)
    edges += [(idx['palm' + s], idx['t0' + s]), (idx['t0' + s], idx['t1' + s]), (idx['t1' + s], idx['t2' + s])]
    ch = ['upchest', 'shoulder' + s, 'bicep' + s, 'elbow' + s, 'forearm' + s, 'wrist' + s, 'palm' + s]
    edges += [(idx[ch[i]], idx[ch[i + 1]]) for i in range(len(ch) - 1)]
    lg = ['pelvis', 'hip' + s, 'thigh' + s, 'knee' + s, 'calf' + s, 'shin' + s, 'ankle' + s, 'foot' + s, 'toe' + s]
    edges += [(idx[lg[i]], idx[lg[i + 1]]) for i in range(len(lg) - 1)]
sp = ['pelvis', 'waist', 'chest', 'upchest', 'neckb', 'neckt']
edges += [(idx[sp[i]], idx[sp[i + 1]]) for i in range(len(sp) - 1)]

me = bpy.data.meshes.new('body'); me.from_pydata(verts, edges, []); body = new_obj('Body', me)
sk = body.modifiers.new('skin', 'SKIN'); sk.branch_smoothing = 0.7; sk.use_smooth_shade = True
for i, r in enumerate(rad):
    body.data.skin_vertices[0].data[i].radius = r
body.data.skin_vertices[0].data[idx['pelvis']].use_root = True
ss = body.modifiers.new('sub', 'SUBSURF'); ss.levels = 2; ss.render_levels = 2
bake(body); smooth(body)

# sculpt-like shaping with falloffs
for v in body.data.vertices:
    p = v.co; x, y, z = p
    ax = abs(x); sg = 1 if x >= 0 else -1
    q = (ax, y, z)
    # flatten the palms (palm faces the thigh) and taper the hand
    if z < 1.0 and ax > 0.39:
        w = min(1, (1.0 - z) / 0.05)
        p.x = sg * (0.437 + (ax - 0.437) * (1 - 0.42 * w))
    # pecs, upper back, deltoids, glutes, calves, shoulder blades
    p.y -= 0.022 * g3(q, (0.075, -0.11, 1.3), (0.075, 0.06, 0.065))
    p.y += 0.012 * g3(q, (0.08, 0.09, 1.33), (0.07, 0.05, 0.08))
    p.x += sg * 0.016 * g3(q, (0.2, 0.0, 1.39), (0.05, 0.08, 0.05))
    p.z += 0.012 * g3(q, (0.2, 0.0, 1.42), (0.05, 0.08, 0.04))
    p.y += 0.022 * g3(q, (0.075, 0.1, 0.9), (0.07, 0.05, 0.07))
    p.y += 0.016 * g3(q, (0.105, 0.06, 0.39), (0.05, 0.05, 0.08))
    # trapezius slope from neck to shoulder
    p.z += 0.032 * g3(q, (0.11, 0.015, 1.44), (0.06, 0.07, 0.035))
    # narrow the waist a little from the sides
    p.x -= sg * 0.012 * g3(q, (0.12, 0.0, 1.1), (0.04, 0.2, 0.06))
    v.co = p

# material zones on the body: skin, navy undersleeves and socks, yellow sock stripes
SH, EL = Vector((0.19, 0.006, 1.405)), Vector((0.30, 0.008, 1.19))
def arm_t(c):
    q = Vector((abs(c.x), c.y, c.z)); d = EL - SH
    return (q - SH).dot(d) / d.length_squared
body.data.materials.append(SKIN); iN = add_mat(body, NAVY)
for f in body.data.polygons:
    c = f.center; ax = abs(c.x)
    if ax > 0.17 and c.z > 1.05 and 0.15 < arm_t(c) < 0.7: f.material_index = iN
    if 0.06 < c.z < 0.6 and ax < 0.2:
        f.material_index = iN

bm = bmesh.new(); bm.from_mesh(body.data)
bmesh.ops.delete(bm, geom=[f for f in bm.faces if f.calc_center_median().z < 0.08], context='FACES'); bm.to_mesh(body.data); bm.free()

# ---------------------------------------------------------------- head
BEFORE_HEAD = set(o.name for o in scn.objects)
HC = Vector((0, 0.004, 1.68)); HA, HB, HCZ = 0.113, 0.126, 0.15
EZ = HC.z - 0.004                      # eye line
def head_shape(u):
    x, y, z = u
    ax = abs(x)
    front = 1.0 if y < 0 else 0.0
    if z < 0:  # short lower face, jaw tapers toward a soft, rounded chin
        z *= 0.9
        x *= 1 - 0.2 * (-z / 0.9) ** 1.6
        if y > 0: y *= 1 - 0.36 * (-z) ** 1.2
    if y > 0 and z > -0.3: y *= 1.06          # fuller back of skull
    if y < 0 and z > 0.15: y *= 0.94          # flatter forehead
    q = (ax, y, z)
    y -= 0.06 * g3(q, (0.5, -0.8, -0.3), (0.28, 0.4, 0.24))   # cheeks
    x += (1 if x >= 0 else -1) * 0.05 * g3(q, (0.6, -0.6, -0.25), 0.3)
    y += 0.07 * g3(q, (0.4, -0.9, -0.03), (0.17, 0.3, 0.13))   # eye sockets
    y -= 0.03 * g3(q, (0.38, -0.9, 0.3), (0.2, 0.3, 0.07))     # brow ridge
    y -= 0.17 * g3(q, (0.0, -1.0, -0.28), (0.14, 0.3, 0.12)) * front  # small round nose
    y -= 0.07 * g3(q, (0.0, -1.0, -0.62), (0.24, 0.3, 0.1)) * front  # firmer chin
    y -= 0.045 * g3(q, (0.0, -1.0, -0.1), (0.07, 0.3, 0.14)) * front  # soft nose bridge
    y += 0.02 * g3(q, (0.0, -1.0, -0.42), (0.25, 0.3, 0.05)) * front  # mouth line
    return Vector((x * HA, y * HB, z * HCZ)) + HC
head = quad_sphere('Head', 4)
base = [v.co.copy() for v in head.data.vertices]
for v, u in zip(head.data.vertices, base): v.co = head_shape(u)
ss = head.modifiers.new('sub', 'SUBSURF'); ss.levels = 1; bake(head); smooth(head)
FACE = bpy.data.materials.new('face')
try: FACE.use_nodes = True
except Exception: pass
_nt = FACE.node_tree; _b = _nt.nodes.get('Principled BSDF')
_vc = _nt.nodes.new('ShaderNodeVertexColor'); _vc.layer_name = 'Col'
_nt.links.new(_vc.outputs['Color'], _b.inputs['Base Color'])
_b.inputs['Roughness'].default_value = 0.5
for k, v in (('Subsurface Weight', 0.25), ('Subsurface Scale', 0.02)):
    if k in _b.inputs: _b.inputs[k].default_value = v
set_mat_all(head, FACE)
_ca = head.data.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
_base, _blush = Vector(lin('#EDB48C')), Vector(lin('#E8907A'))
for v in head.data.vertices:
    p = v.co; q = (abs(p.x - HC.x), p.y - HC.y, p.z - HC.z)
    w = 0.28 * g3(q, (0.062, -0.09, -0.045), (0.03, 0.05, 0.022))     # cheeks
    w += 0.15 * g3(q, (0.0, -0.13, -0.035), (0.016, 0.04, 0.016))     # nose tip
    w += 0.08 * g3(q, (0.0, -0.11, -0.1), (0.035, 0.05, 0.02))         # chin
    w = min(1.0, w)
    c = _base.lerp(_blush, w)
    sh = 0.18 * g3(q, (0.045, -0.12, 0.022), (0.035, 0.05, 0.01)) + 0.12 * max(0.0, (p.y - HC.y) / 0.13) * g3(q, (0.1, 0.0, -0.1), (0.05, 0.2, 0.06))
    c = c * (1 - sh)
    _ca.data[v.index].color = (c.x, c.y, c.z, 1.0)
hbvh = bvh_of(head)
def on_head(x, z, off=0.0):
    return project(hbvh, (x, -0.4, z), (0, 1, 0), off)

def udir(phi, e):
    return Vector((math.cos(e) * math.sin(phi), -math.cos(e) * math.cos(phi), math.sin(e)))

def dome(name, e_lo, place, NU=72, NV=18):
    """clean parametric shell over the head: rows from elevation e_lo(phi) up to the crown, smooth bottom edge"""
    vs, fs = [], []
    for i in range(NU):
        phi = -math.pi + 2 * math.pi * i / NU
        e0 = e_lo(phi)
        for j in range(NV):
            t = j / NV
            e = e0 + (math.pi / 2 - 0.02 - e0) * (1 - (1 - t) ** 1.3)
            vs.append(place(udir(phi, e)))
    top = len(vs); vs.append(place(Vector((0, 0, 1))))
    for i in range(NU):
        i2 = (i + 1) % NU
        for j in range(NV - 1):
            fs.append((i * NV + j, i2 * NV + j, i2 * NV + j + 1, i * NV + j + 1))
        fs.append((i * NV + NV - 1, i2 * NV + NV - 1, top))
    me = bpy.data.meshes.new(name); me.from_pydata(vs, [], fs); me.validate()
    ob = new_obj(name, me); smooth(ob); return ob

def solve_e(phi, place, cond):
    """lowest elevation where cond(point) holds (bisection, cond is monotonic in elevation)"""
    lo, hi = -1.4, 1.5
    for _ in range(30):
        m = (lo + hi) / 2
        if cond(place(udir(phi, m))): hi = m
        else: lo = m
    return hi

# ears
for sg in (1, -1):
    ear = quad_sphere('Ear', 3)
    for v in ear.data.vertices:
        u = v.co.copy()
        u.x = u.x * 0.016
        if u.x > 0.0: u.x -= 0.008 * max(0, 1 - (u.y * u.y + u.z * u.z) * 1.5)  # cupped
        v.co = Vector((sg * (0.107 + u.x * sg), 0.016 + u.y * 0.03, HC.z - 0.02 + u.z * 0.044))
    set_mat_all(ear, SKIN)

# eyes: big eyeball with iris / pupil zones, catchlight, heavy upper lid, lash line
for sg in (1, -1):
    EX = 0.046
    ec_surf = on_head(sg * EX, EZ)
    R = 0.0255
    ec = Vector((sg * EX, ec_surf.y + R - 0.008, EZ))  # set into the socket so the profile stays clean
    look = Vector((-sg * 0.015, -1, 0.02)).normalized()
    eye = ring_ball('Eye', ec, R, look, [(0.34, PUPIL), (0.38, mat('iris_rim', '#2E1C10', 0.2)), (0.52, mat('iris_in', '#4A2A16', 0.2)), (0.66, mat('iris_out', '#8A5630', 0.2)), (0.72, mat('iris_rim', '#2E1C10', 0.2)), (math.pi - 0.15, EYEW)])
    hl = quad_sphere('Catch', 2)
    hp = ec + (look + Vector((sg * 0.2 - 0.28, 0, 0.42))).normalized() * R
    for v in hl.data.vertices: v.co = hp + v.co * 0.0036
    set_mat_all(hl, SHINE)
    hl2 = quad_sphere('Catch', 2)  # small second sparkle low on the other side
    hp2 = ec + (look + Vector((-sg * 0.1 + 0.2, 0, -0.3))).normalized() * R
    for v in hl2.data.vertices: v.co = hp2 + v.co * 0.0017
    set_mat_all(hl2, SHINE)
    lid = quad_sphere('Lid', 4)
    bm = bmesh.new(); bm.from_mesh(lid.data)
    cut = 0.66
    kill = [v for v in bm.verts if (v.co.z - 0.14 * v.co.x * sg) < cut or v.co.y > 0.5]
    bmesh.ops.delete(bm, geom=kill, context='VERTS'); bm.to_mesh(lid.data); bm.free()
    for v in lid.data.vertices: v.co = ec + v.co * (R * 1.05)
    sol = lid.modifiers.new('s', 'SOLIDIFY'); sol.thickness = 0.003
    set_mat_all(lid, SKIN); bake(lid); smooth(lid)
    low = quad_sphere('Lid', 4)  # soft lower lid
    bm = bmesh.new(); bm.from_mesh(low.data)
    kill = [v for v in bm.verts if v.co.z > -0.7 or v.co.y > 0.5]
    bmesh.ops.delete(bm, geom=kill, context='VERTS'); bm.to_mesh(low.data); bm.free()
    for v in low.data.vertices: v.co = ec + v.co * (R * 1.04)
    sol = low.modifiers.new('s', 'SOLIDIFY'); sol.thickness = 0.0025
    set_mat_all(low, SKIN); bake(low); smooth(low)
    pts = []
    for i in range(25):
        t = -1.35 + 2.7 * i / 24
        lx = math.sin(t); ly = -math.cos(t)
        lz = cut + 0.14 * lx * sg - 0.0 * lx * lx
        rr = math.sqrt(max(0, 1 - lz * lz))
        pts.append(ec + Vector((lx * rr, ly * rr, lz)).normalized() * (R * 1.085))
    tube('Lash', pts, 0.0013, DARK)
    bp = []
    for i in range(9):
        t = i / 8
        bx = sg * (0.018 + 0.058 * t)
        bz = EZ + 0.036 + 0.008 * math.sin(math.pi * (0.15 + 0.85 * t)) - 0.003 * t
        bp.append(on_head(bx, bz, 0.003))
    tube('Brow', bp, 0.0068, HAIR)

mp = []
for i in range(11):
    t = -1 + 2 * i / 10
    mp.append(on_head(0.036 * t, HC.z - 0.064 + 0.006 * t * t + 0.009 * t ** 4, 0.0008))
tube('Mouth', mp, 0.0017, LIP)

def band_z(y):  # cap band: above the brows at the front, above the ears, low at the back
    return HC.z + 0.042 - 0.25 * y

# hair: clean shell above a natural hairline (temples, sideburns, nape)
TBL = [(0, 0.5), (0.55, 0.45), (0.95, 0.28), (1.2, -0.04), (1.38, -0.06), (1.52, 0.18), (1.9, 0.16), (2.4, -0.42), (math.pi, -0.62)]
def hairline(th):
    for (a0, z0), (a1, z1) in zip(TBL, TBL[1:]):
        if a0 <= th <= a1:
            t = (th - a0) / (a1 - a0); t = t * t * (3 - 2 * t); return z0 + (z1 - z0) * t
    return TBL[-1][1]
def hair_place(u):
    p = head_shape(u); n = p - HC; n.z *= 0.6
    below = max(0.0, min(1.0, (band_z(p.y) - p.z) / 0.025))
    return p + n.normalized() * (0.003 + 0.009 * below)
hair = dome('Hair', lambda phi: math.asin(max(-0.99, min(0.99, hairline(abs(phi)) - 0.035 * abs(math.sin(phi * 13))))), hair_place, NU=104, NV=14)
sol = hair.modifiers.new('s', 'SOLIDIFY'); sol.thickness = 0.004; sol.offset = 1
bake(hair); smooth(hair); set_mat_all(hair, HAIR)

# ---------------------------------------------------------------- cap
def cap_place(u):
    p = head_shape(u); d = p - HC
    fy = max(0.0, -u.y); uz = max(0.0, min(1.0, u.z))
    k = 1.1 + 0.12 * fy * math.sin(math.pi * uz) ** 0.8   # stiff front panels
    # squarer crown silhouette: superellipse in elevation (full shoulders, flatter top), band untouched
    e = math.asin(uz); ce, se = abs(math.cos(e)), abs(math.sin(e)); P = 2.7
    box_ = 1.0 / (ce ** P + se ** P) ** (1.0 / P)
    w = max(0.0, min(1.0, (uz - 0.15) / 0.25))
    k *= 1.0 + (box_ - 1.0) * w
    return HC + Vector((d.x * k, d.y * k, d.z * (1.0 + 0.04 * uz + 0.05 * fy * uz) * (1.0 + (box_ - 1.0) * w * 0.6) + 0.007))
cap_lo = lambda phi: solve_e(phi, cap_place, lambda p: p.z >= band_z(p.y))
crown = dome('Crown', cap_lo, cap_place, NU=96, NV=16)
sol = crown.modifiers.new('s', 'SOLIDIFY'); sol.thickness = 0.004; sol.offset = 1
bake(crown); smooth(crown); set_mat_all(crown, NAVY)
cbvh = bvh_of(crown)
top = cap_place(Vector((0, 0, 1))) + Vector((0, 0, 0.004))
for k in range(6):  # six panel seams from the band to the button
    phi = math.radians(60 * k)
    e0 = cap_lo(phi)
    pts = [cap_place(udir(phi, e0 + (math.pi / 2 - 0.05 - e0) * j / 14)) for j in range(1, 15)]
    pts = [project(cbvh, p + (p - HC).normalized() * 0.05, -(p - HC), 0.0005) for p in pts]
    tube('Seam', pts, 0.0009, mat('seam', '#161E3B', 0.9))
btn = quad_sphere('Button', 2)
for v in btn.data.vertices: v.co = top + Vector((v.co.x * 0.008, v.co.y * 0.008, v.co.z * 0.004))
set_mat_all(btn, NAVY)
# bill: rooted exactly on the band edge, curved across, pitched and drooping
NU, NV = 30, 8
bpts = []
for i in range(NU + 1):
    a = math.radians(-66 + 132 * i / NU)
    root = cap_place(udir(a, cap_lo(a))) + Vector((0, 0, 0.002))
    d = Vector((root.x - HC.x, root.y - HC.y, 0)).normalized()
    L = 0.105 * max(0.0, math.cos(a * 1.3)) ** 0.6
    row = []
    for j in range(NV + 1):
        t = j / NV
        p = root + d * (L * t)
        p.z -= 0.008 * t + 0.008 * t * t + 0.03 * (math.sin(a) ** 2) * t
        row.append(p)
    bpts.append(row)
bv = [p for row in bpts for p in row]
bf = [(i * (NV + 1) + j, (i + 1) * (NV + 1) + j, (i + 1) * (NV + 1) + j + 1, i * (NV + 1) + j + 1) for i in range(NU) for j in range(NV)]
me = bpy.data.meshes.new('bill'); me.from_pydata(bv, [], bf); bill = new_obj('Bill', me)
sol = bill.modifiers.new('s', 'SOLIDIFY'); sol.thickness = 0.0055; sol.offset = 0
ss = bill.modifiers.new('sub', 'SUBSURF'); ss.levels = 1
bake(bill); smooth(bill); set_mat_all(bill, NAVY)
edge = [row[-1] for row in bpts]
tube('BillPiping', edge, 0.0024, YELLOW)

def text_mesh(name, s, size, font, m, depth=0.0012):
    cu = bpy.data.curves.new(name, 'FONT'); cu.body = s; cu.size = size; cu.extrude = depth
    cu.align_x = 'CENTER'; cu.align_y = 'CENTER'
    try: cu.font = bpy.data.fonts.load(font)
    except Exception: pass
    ob = new_obj(name, cu); select_only(ob); bpy.ops.object.convert(target='MESH')
    ob = C.view_layer.objects.active
    # glyph n-gons go wrong once wrapped onto a curved shirt: triangulate and split them so they bend with it
    bm = bmesh.new(); bm.from_mesh(ob.data)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bmesh.ops.subdivide_edges(bm, edges=[e for e in bm.edges if e.calc_length() > size * 0.12], cuts=1)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.to_mesh(ob.data); bm.free()
    set_mat_all(ob, m); return ob

FONT = '/System/Library/Fonts/Supplemental/Arial Black.ttf'
def stick(ob, target_bvh, centre, normal_dir, off):
    """place a flat text mesh at centre facing -normal_dir, then wrap each vertex onto the target surface"""
    ob.rotation_euler = (math.pi / 2, 0, 0 if normal_dir[1] > 0 else math.pi)
    ob.location = centre; bpy.context.view_layer.update(); bake_xform(ob)
    for v in ob.data.vertices:
        p = v.co
        hit = project(target_bvh, p - Vector(normal_dir) * 0.08, normal_dir, off)
        dz = (p - centre).dot(Vector(normal_dir))  # keep the extrude depth
        v.co = hit + Vector(normal_dir) * dz

def bake_xform(ob):
    ob.data.transform(ob.matrix_world); ob.matrix_world = Matrix.Identity(4)

logo = text_mesh('CapB', 'B', 0.074, FONT, mat('cream', '#F3EFE4', 0.7))
stick(logo, cbvh, Vector((0, -0.17, HC.z + 0.1)), (0, 1, 0), 0.002)

# scale the whole head assembly about the chin: youth proportions (about 5.5 heads tall)
HEAD_S = 1.02
PIV = Vector((0, 0.01, 1.585))
for o in scn.objects:
    if o.type == 'MESH' and o.name not in BEFORE_HEAD:
        for v in o.data.vertices: v.co = PIV + (v.co - PIV) * HEAD_S + Vector((0, 0, -0.032))

# ---------------------------------------------------------------- clothes cut from the body
def cut_shell(name, keep, offset_fn, m, thick):
    ob = body.copy(); ob.data = body.data.copy(); ob.name = name; scn.collection.objects.link(ob)
    bm = bmesh.new(); bm.from_mesh(ob.data)
    kill = [f for f in bm.faces if not keep(f.calc_center_median())]
    bmesh.ops.delete(bm, geom=kill, context='FACES')
    for _ in range(3):  # trim stray teeth: faces whose corners all sit on the cut edge
        teeth = [f for f in bm.faces if all(v.is_boundary for v in f.verts)]
        if not teeth: break
        bmesh.ops.delete(bm, geom=teeth, context='FACES')
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context='VERTS')
    bm.normal_update()
    for v in bm.verts:
        v.co = v.co + v.normal * offset_fn(v.co)
    bm.to_mesh(ob.data); bm.free()
    ob.data.materials.clear(); ob.data.materials.append(m)
    for f in ob.data.polygons: f.material_index = 0
    return ob

def jersey_keep(c):
    if c.z < 1.046 or c.z > 1.505: return False   # tucked in: the hem stops just above the belt
    if c.y < 0 and c.z > 1.41 and abs(c.x) < (c.z - 1.41) * 0.6: return False   # V-neck
    if abs(c.x) < 0.17: return True
    return arm_t(c) < 0.5
jersey = cut_shell('Jersey', jersey_keep, lambda p: 0.013 + 0.007 * max(0.0, math.sin(7 * math.atan2(p.x, -p.y))) ** 2 * max(0, min(1, (1.14 - p.z) / 0.08)) * (abs(p.x) < 0.17) + (0.008 * max(0, min(1, (1.33 - p.z) / 0.2)) + 0.012 * max(0, min(1, (1.13 - p.z) / 0.05))) * (abs(p.x) < 0.17) + 0.016 * max(0, min(1, arm_t(p) * 2)) * (abs(p.x) > 0.16), YELLOW, 0.004)
def pants_keep(c):
    return 0.455 < c.z < 1.07 and abs(c.x) < 0.24
pants = cut_shell('Pants', pants_keep, lambda p: 0.016 + 0.024 * g3((abs(p.x), p.y, p.z), (0.1, 0, 0.72), (0.08, 0.2, 0.18)) + 0.026 * g3((abs(p.x), p.y, p.z), (0.104, -0.01, 0.53), (0.1, 0.1, 0.05)) - 0.01 * max(0, min(1, (0.49 - p.z) / 0.03)) + 0.009 * max(0.0, math.sin(8 * math.atan2(abs(p.x) - 0.104, -p.y))) ** 2 * g3((0, 0, p.z), (0, 0, 0.53), (1, 1, 0.06)) + 0.008 * (p.z > 0.97), WHITE, 0.004)

# soft fabric folds: low-frequency noise pushed along the normals
def fabric(ob, strength, scale):
    tex = bpy.data.textures.new(ob.name + '_n', 'CLOUDS'); tex.noise_scale = scale
    try: tex.noise_basis = 'ORIGINAL_PERLIN'
    except Exception: pass
    d = ob.modifiers.new('fold', 'DISPLACE'); d.texture = tex; d.strength = strength; d.mid_level = 0.5
    d.texture_coords = 'OBJECT' if False else 'LOCAL'
fabric(jersey, 0.009, 0.05); fabric(pants, 0.01, 0.055)
def smooth_boundary(ob, iters=12):
    """relax open edges along themselves so face-cut hems become clean curves"""
    bm = bmesh.new(); bm.from_mesh(ob.data)
    bverts = [v for v in bm.verts if v.is_boundary]
    nb = {v: [e.other_vert(v) for e in v.link_edges if e.is_boundary] for v in bverts}
    for it in range(iters * 2):  # Taubin smoothing: removes the staircase without shrinking the loop
        lam = 0.5 if it % 2 == 0 else -0.53
        new = {}
        for v in bverts:
            if len(nb[v]) < 2: continue
            avg = sum((n.co for n in nb[v]), Vector()) / len(nb[v])
            new[v] = v.co + (avg - v.co) * lam
        for v, c in new.items(): v.co = c
    bm.to_mesh(ob.data); bm.free()
LOOPS = {}
# navy compression undersleeve as its own thin shell, so its hem is a clean curve above the elbow
under = cut_shell('Under', lambda c: abs(c.x) > 0.17 and c.z > 1.05 and 0.42 < arm_t(c) < 0.95, lambda p: 0.0035, NAVY, 0.003)
iY, iW = add_mat(body, YELLOW), add_mat(body, WHITE)
for f in body.data.polygons:
    c = f.center
    if f.material_index == 0 and jersey_keep(c) and abs(c.x) < 0.17: f.material_index = iY
    elif pants_keep(c) and c.z > 0.5: f.material_index = iW
for ob in (jersey, pants, under):
    bake(ob); smooth_boundary(ob, 20 if ob is under else 12); LOOPS[ob.name] = bound_loops(ob)
    s = ob.modifiers.new('s', 'SOLIDIFY'); s.thickness = 0.003 if ob is under else 0.004; s.offset = -1
    bake(ob); smooth(ob)

# sleeve cuffs, collar, pant cuffs, placket, belt, piping
neck_pts = []
for lp in LOOPS['Jersey']:
    c = sum(lp, Vector()) / len(lp)
    if c.z > 1.38 and abs(c.x) < 0.15: neck_pts += lp
    elif abs(c.x) > 0.17: tube('Cuff', lp + lp[:1], 0.0045, NAVY)
# neckline: the hem can come back in several pieces, so order every hem point by angle round the neck, then iron it smooth
neck_pts.sort(key=lambda p: math.atan2(p.x, -(p.y - 0.01)))
lp = neck_pts
for it in range(120):
    lam = 0.5 if it % 2 == 0 else -0.53
    lp = [p + ((lp[i - 1] + lp[(i + 1) % len(lp)]) / 2 - p) * lam for i, p in enumerate(lp)]
tube('Collar', lp + lp[:1], 0.0062, NAVY)
for lp in LOOPS['Pants']:
    c = sum(lp, Vector()) / len(lp)
    if c.z < 0.6: tube('PantCuff', lp + lp[:1], 0.006, WHITE)
for lp in LOOPS['Under']:
    c = sum(lp, Vector()) / len(lp)
    if arm_t(c) > 0.7: tube('SleeveEdge', lp + lp[:1], 0.003, NAVY)
jb = bvh_of(jersey); pb = bvh_of(pants)
plk = [project(jb, (0.012, -0.5, z), (0, 1, 0), 0.002) for z in [1.37 - 0.02 * i for i in range(20)]]
tube('Placket', plk, 0.0022, NAVY)
SEAMY = mat('jersey_seam', '#D8A414', 0.8)
for sg in (1, -1):  # raglan seams from the collar down to the underarm, front and back
    for dy in (1, -1):
        rp = []
        for i in range(16):
            t = i / 15
            x = sg * (0.07 + 0.11 * t ** 0.9); z = 1.47 - 0.15 * t ** 1.2
            rp.append(project(jb, (x, -0.5 * dy, z), (0, dy, 0), 0.0012))
        tube('Raglan', rp, 0.0013, SEAMY)
for i in range(4):
    z = 1.33 - 0.085 * i
    b = quad_sphere('Btn', 2); c0 = project(jb, (0.0, -0.5, z), (0, 1, 0), 0.0025)
    for v in b.data.vertices: v.co = c0 + Vector((v.co.x * 0.0055, v.co.y * 0.002, v.co.z * 0.0055))
    set_mat_all(b, WHITE)
def arm_band(name, bvh, c0, axis, length, off, m, n=40):
    """short tube hugging a limb: rings cast inward around axis at three stations"""
    q = axis.to_track_quat('Z', 'Y')
    rows = []
    for s_ in (-0.5, 0.0, 0.5):
        c = c0 + axis * (length * s_)
        row = []
        for i in range(n):
            a = 2 * math.pi * i / n
            d = q @ Vector((math.cos(a), math.sin(a), 0))
            row.append(project(bvh, c + d * 0.15, -d, off) or c)
        rows.append(row)
    vs = [p for r in rows for p in r]
    fs = [(r * n + i, r * n + (i + 1) % n, (r + 1) * n + (i + 1) % n, (r + 1) * n + i) for r in range(2) for i in range(n)]
    me = bpy.data.meshes.new(name); me.from_pydata(vs, [], fs); ob = new_obj(name, me)
    so = ob.modifiers.new('s', 'SOLIDIFY'); so.thickness = 0.003; so.offset = 1
    ss = ob.modifiers.new('sub', 'SUBSURF'); ss.levels = 1
    bake(ob); smooth(ob); set_mat_all(ob, m); return ob

def ribbon(name, bvh, centre, z0, z1, off, m, n=56, thick=0.004, rad=0.4):
    """band wrapped around a limb/torso: rows at z0 and z1 projected onto the surface"""
    rows = []
    for z in (z0, (z0 + z1) / 2, z1):
        row = []
        for i in range(n):
            a = 2 * math.pi * i / n
            d = Vector((math.sin(a), -math.cos(a), 0))
            row.append(project(bvh, Vector((centre[0], centre[1], z)) + d * rad, -d, off))
        rows.append(row)
    vs, fs = [], []
    for r in rows: vs += [p if p is not None else Vector(centre[:2] + (z0,)) for p in r]
    for r in range(len(rows) - 1):
        for i in range(n):
            i2 = (i + 1) % n
            fs.append((r * n + i, r * n + i2, (r + 1) * n + i2, (r + 1) * n + i))
    me = bpy.data.meshes.new(name); me.from_pydata(vs, [], fs); ob = new_obj(name, me)
    so = ob.modifiers.new('s', 'SOLIDIFY'); so.thickness = thick; so.offset = 1
    bake(ob); smooth(ob); set_mat_all(ob, m); return ob
ribbon('Belt', pb, (0, 0), 1.012, 1.042, 0.001, NAVY, thick=0.005)
bb = bvh_of(body)
for sg in (1, -1):
    for z0, z1 in ((0.414, 0.425), (0.397, 0.408), (0.38, 0.391)):
        ribbon('Stripe', bb, (sg * 0.105, 0.008), z0, z1, 0.0008, YELLOW, n=32, thick=0.0015, rad=0.09)
    # undersleeve edge above the elbow, wristband at the wrist
    def P(k): v = Vector(SIDE[k][0]); v.x *= sg; return v
    arm_band('Wristband', bb, P('wrist').lerp(P('forearm'), 0.22), (P('forearm') - P('wrist')).normalized(), 0.032, 0.006, NAVY)
for sg in (1, -1):  # yellow piping down the outside of each leg
    pp = [project(pb, (sg * 0.5, 0.0, z), (-sg, 0, 0), 0.0015) for z in [1.0 - 0.025 * i for i in range(22)]]
    tube('LegPiping', pp, 0.0028, YELLOW)

chestB = text_mesh('ChestB', 'B', 0.15, FONT, NAVY)
stick(chestB, jb, Vector((0.085, -0.25, 1.285)), (0, 1, 0), 0.002)
num2 = text_mesh('Number', '23', 0.065, FONT, NAVY)
stick(num2, jb, Vector((-0.085, -0.2, 1.2)), (0, 1, 0), 0.002)
# belt buckle and loops
def box(name, c, size, m):
    me = bpy.data.meshes.new(name); bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts: v.co = Vector((v.co.x * size[0], v.co.y * size[1], v.co.z * size[2]))
    bm.to_mesh(me); bm.free(); ob = new_obj(name, me)
    bv = ob.modifiers.new('b', 'BEVEL'); bv.width = min(size) * 0.3; bv.segments = 2
    bake(ob); ob.data.transform(Matrix.Translation(c)); set_mat_all(ob, m); return ob
BELTB = bvh_of(bpy.data.objects['Belt'])
bk = project(BELTB, (0, -0.5, 1.027), (0, 1, 0), 0.003)
box('Buckle', bk, (0.042, 0.006, 0.03), mat('metal', '#B9BEC6', 0.3))
box('BuckleIn', bk + Vector((0, -0.003, 0)), (0.03, 0.004, 0.018), NAVY)
for ang in (-150, -110, -60, 60, 110, 150, 180):
    a = math.radians(ang); d = Vector((math.sin(a), -math.cos(a), 0))
    c = project(pb, Vector((0, 0, 1.027)) + d * 0.4, -d, 0.007)
    if c is None: continue
    lp = box('BeltLoop', Vector((0, 0, 0)), (0.009, 0.004, 0.042), WHITE)
    lp.data.transform(Matrix.Rotation(-a, 4, 'Z')); lp.data.transform(Matrix.Translation(c))
num = text_mesh('Number', '23', 0.17, FONT, NAVY)
stick(num, jb, Vector((0, 0.2, 1.24)), (0, -1, 0), 0.002)

# ---------------------------------------------------------------- shoes
SHS, SHL, SHY, SHZ = 1.26, 0.19, -0.056, 0.084   # chunky youth sneakers
for sg in (1, -1):
    sh = quad_sphere('Shoe', 3)
    for v in sh.data.vertices:
        u = v.co.copy()
        w = 0.062 * (1 - 0.16 * max(0, -u.y))                  # toe taper
        h = 0.064 * (1 - 0.42 * max(0, -u.y) ** 1.5) + 0.014 * max(0, u.y) * max(0, u.z)  # low rounded toe, higher heel collar
        zz = SHZ + u.z * h * 1.42 if u.z > 0 else SHZ + (0.046 - SHZ) * min(1.0, (-u.z / 0.55)) ** 0.6  # flat bottom resting on the sole
        v.co = Vector((sg * 0.108 + u.x * w * SHS, SHY + u.y * SHL, zz))
    set_mat_all(sh, NAVY)
    so = quad_sphere('Sole', 3)
    for v in so.data.vertices:
        u = v.co.copy()
        w = 0.066 * (1 - 0.16 * max(0, -u.y))
        if u.z < -0.3: u.z = -0.3 - (u.z + 0.3) * 0.2
        v.co = Vector((sg * 0.108 + u.x * w * SHS, SHY + u.y * (SHL + 0.008), 0.03 + u.z * 0.031))
    set_mat_all(so, SOLE)
    shb = bvh_of(sh)
    # tongue rising out of the throat of the shoe
    tg = quad_sphere('Shoe', 2)
    for v in tg.data.vertices:
        u = v.co.copy(); t = (u.z + 1) / 2
        v.co = Vector((sg * 0.107 + u.x * 0.032, -0.03 + u.y * 0.012 + 0.022 * t, 0.165 + u.z * 0.034))
    set_mat_all(tg, NAVY)
    # laces across the instep, projected onto the upper
    for i in range(4):
        yy = -0.125 + 0.021 * i
        lp = [project(shb, (sg * 0.107 + (-1 + 2 * k / 6) * 0.027, yy, 0.4), (0, 0, -1), 0.002) for k in range(7)]
        tube('Lace', lp, 0.0024, WHITE)
    for side in (1, -1):  # white side swoosh from the toe to the heel
        sp_ = []
        for k in range(11):
            t = k / 10
            yy = -0.13 + 0.18 * t; zz = 0.055 + 0.05 * math.sin(math.pi * t * 0.85) - 0.015 * t
            sp_.append(project(shb, (sg * 0.106 + side * 0.25, yy, zz), (-side, 0, 0), 0.0015))
        tube('ShoeStripe', sp_, 0.0095, WHITE)
    # toe-cap stitching and a white heel tab
    tc = []
    for k in range(13):
        a = math.pi * (k / 12)
        tc.append(project(shb, (sg * 0.108 + math.cos(a) * 0.3, SHY - 0.115 - 0.02 * math.sin(a), 0.11 + 0.02 * math.sin(a)), (-math.cos(a), 0.15, -0.3), 0.001))
    tube('Lace', tc, 0.0013, mat('stitch', '#3A4A7A', 0.8))
    ht = project(shb, (sg * 0.108, 0.3, 0.14), (0, -1, 0), 0.002)
    if ht: box('ShoeStripe', ht, (0.016, 0.006, 0.026), WHITE)

# ---------------------------------------------------------------- uniform parts as separate materials (the game recolours them per team)
# Same colours as before, so the Brothers look is unchanged; other teams get their own colours and their own
# jersey / pants artwork through the UVs below (same layout as the game's procedural uniform textures).
def twin(name, src):
    b = src.node_tree.nodes.get('Principled BSDF')
    c = b.inputs['Base Color'].default_value
    m = mat(name, '#000000', b.inputs['Roughness'].default_value)
    m.node_tree.nodes.get('Principled BSDF').inputs['Base Color'].default_value = tuple(c)
    return m
REMAP = {  # object name prefix: {old material: new material name}
    'Crown': {NAVY: 'cap'}, 'Bill': {NAVY: 'cap'}, 'Button': {NAVY: 'cap'}, 'CapB': {MATS['cream']: 'cap_logo'},
    'BillPiping': {YELLOW: 'bill_piping'},
    'Under': {NAVY: 'accent'}, 'SleeveEdge': {NAVY: 'accent'}, 'Cuff': {NAVY: 'accent'}, 'Collar': {NAVY: 'accent'}, 'Wristband': {NAVY: 'accent'},
    'Placket': {NAVY: 'placket'}, 'Btn': {WHITE: 'button'},
    'Belt': {NAVY: 'belt'}, 'BuckleIn': {NAVY: 'belt'}, 'BeltLoop': {WHITE: 'belt_loop'},
    'ChestB': {NAVY: 'letter'}, 'Number': {NAVY: 'letter'},
    'Stripe': {YELLOW: 'sock_stripe'}, 'LegPiping': {YELLOW: 'leg_piping'}, 'PantCuff': {WHITE: 'pants_cuff'},
    'Shoe': {NAVY: 'shoe'}, 'Lace': {WHITE: 'lace'}, 'ShoeStripe': {WHITE: 'shoe_stripe'},
}
for o in [o for o in scn.objects if o.type == 'MESH']:
    key = next((k for k in sorted(REMAP, key=len, reverse=True) if o.name.startswith(k)), None)
    if not key: continue
    for i, m in enumerate(o.data.materials):
        if m in REMAP[key]: o.data.materials[i] = twin(REMAP[key][m], m)
# jersey: sleeves become their own material; body skin under the clothes, socks and arm undersleeves split too
iSl = add_mat(jersey, twin('sleeve', YELLOW))
for f in jersey.data.polygons:
    if abs(f.center.x) > 0.17: f.material_index = iSl
bm_ = {i: m for i, m in enumerate(body.data.materials)}
iAcc, iSock = add_mat(body, twin('accent', NAVY)), add_mat(body, twin('sock', NAVY))
iJU, iPU = add_mat(body, twin('jersey_under', YELLOW)), add_mat(body, twin('pants_under', WHITE))
for f in body.data.polygons:
    m = bm_.get(f.material_index)
    if m is NAVY: f.material_index = iSock if f.center.z < 0.7 else iAcc
    elif m is YELLOW: f.material_index = iJU
    elif m is WHITE: f.material_index = iPU
iN = iAcc       # later passes that fix stray undersleeve faces work on the accent slot now
# UVs in the game's procedural layout: jersey u = angle round the torso (0 = chest centre), v = height on the torso lathe;
# pants u = angle round each leg (0.25 / 0.75 = the sides, where the piping is painted), v = height
LATHE_Y = [-0.03, -0.03, 0.03, 0.12, 0.22, 0.33, 0.43, 0.5, 0.56, 0.605, 0.628, 0.636]
def lathe_v(y):
    y = max(-0.03, min(0.636, y))
    for j in range(1, len(LATHE_Y) - 1):
        a_, b_ = LATHE_Y[j], LATHE_Y[j + 1]
        if y <= b_: return (j + (y - a_) / max(1e-6, b_ - a_)) / (len(LATHE_Y) - 1)
    return 1.0
def set_uvs(ob, fn):
    me_ = ob.data
    uv = me_.uv_layers[0] if me_.uv_layers else me_.uv_layers.new(name='UVMap')
    for poly in me_.polygons:
        pts = [fn(me_.vertices[me_.loops[li].vertex_index].co) for li in poly.loop_indices]
        lo = min(p_[0] for p_ in pts)
        for li, (u_, v_) in zip(poly.loop_indices, pts):
            if u_ - lo > 0.5: u_ -= 1.0          # faces across the u seam stay continuous (the textures repeat in u)
            uv.data[li].uv = (u_, 1.0 - v_)      # the glTF export flips v; the game's canvas textures use flipY, so pre-flip here
def jersey_uv(c):
    u_ = (math.atan2(c.x, -c.y) / (2 * math.pi)) % 1.0
    return (u_, lathe_v((c.z - 1.046) / (1.47 - 1.046) * 0.6))
def pants_uv(c):
    cx = 0.1 if c.x >= 0 else -0.1
    u_ = (math.atan2(c.x - cx, -c.y) / (2 * math.pi)) % 1.0
    return (u_, (c.z - 0.45) / (1.07 - 0.45))
set_uvs(jersey, jersey_uv); set_uvs(pants, pants_uv)

# ---------------------------------------------------------------- scene, lights, renders
def setup_render():
    scn.render.engine = 'BLENDER_EEVEE'
    scn.render.resolution_x, scn.render.resolution_y = 700, 1000
    scn.render.film_transparent = False
    w = bpy.data.worlds.new('w'); scn.world = w
    try:
        w.use_nodes = True
    except Exception: pass
    bg = w.node_tree.nodes.get('Background')
    bg.inputs[0].default_value = (*lin('#80848A'), 1); bg.inputs[1].default_value = 0.9
    for name, rot, e in (('key', (0.9, 0.1, -0.6), 3.2), ('fill', (1.1, 0, 2.4), 1.2), ('rim', (1.2, 0, 3.4), 2.0)):
        L = bpy.data.lights.new(name, 'SUN'); L.energy = e; o = new_obj(name, L); o.rotation_euler = rot
    for vt in ('Khronos PBR Neutral', 'Standard'):
        try: scn.view_settings.view_transform = vt; break
        except Exception: pass

def render(name, yaw, ortho=2.3, target=(0, 0, 1.07), dist=6, lens_ortho=True):
    cam = bpy.data.objects.get('Cam')
    if not cam:
        cam = new_obj('Cam', bpy.data.cameras.new('Cam')); scn.camera = cam
    cam.data.type = 'ORTHO' if lens_ortho else 'PERSP'; cam.data.ortho_scale = ortho
    t = Vector(target)
    d = Vector((math.sin(yaw), -math.cos(yaw), 0.0))
    cam.location = t + d * dist
    cam.rotation_euler = (math.pi / 2, 0, yaw)
    scn.render.filepath = os.path.join(OUT, 'views', name + '.png')
    bpy.ops.render.render(write_still=True)

setup_render()
for o in list(scn.objects):
    if o.type == 'MESH': smooth(o) if o.name.startswith(('Body', 'Head')) else None

STAGE = os.environ.get('STAGE', 'all')
render('1_front', 0); render('2_three_quarter', math.radians(-40)); render('3_side', math.radians(-90)); render('4_back', math.pi)
render('5_face', math.radians(-30), ortho=0.5, target=(0, 0, 1.7))
render('6_face_front', 0, ortho=0.5, target=(0, 0, 1.7))

# ---------------------------------------------------------------- optimise, rig, weights, pose test, export
def tri_count(o):
    o.data.calc_loop_triangles(); return len(o.data.loop_triangles)
TC = sorted(((tri_count(o), o.name) for o in scn.objects if o.type == 'MESH'), reverse=True)
print('TOP', TC[:12])
for o in [o for o in scn.objects if o.type == 'MESH']:
    n = tri_count(o)
    RATIO = {'Body': 0.36, 'Head': 0.36, 'Crown': 0.4, 'Bill': 0.4, 'Hair': 0.45, 'Number': 0.4, 'Belt': 0.45, 'Pants': 0.7, 'Jersey': 0.7, 'Shoe': 0.5, 'Sole': 0.5}
    key = o.name.split('.')[0]
    if key in RATIO and n > 1000:
        d = o.modifiers.new('dec', 'DECIMATE'); d.ratio = RATIO[key]
        bake(o); smooth(o)

# decimation can drag a navy undersleeve triangle past the sleeve hem: give those faces back to the skin
for f in body.data.polygons:
    c = f.center
    if f.material_index == iN and abs(c.x) > 0.17 and c.z > 0.9 and arm_t(c) > 0.72: f.material_index = 0
# taller build: stretch legs and torso, the head keeps its size and just moves up
Z1, Z2, KL, KT = 0.97, 1.585, 1.1, 1.06
def tallz(z):
    if z <= Z1: return z * KL
    if z <= Z2: return Z1 * KL + (z - Z1) * KT
    return Z1 * KL + (Z2 - Z1) * KT + (z - Z2)
for o in scn.objects:
    if o.type == 'MESH':
        for v in o.data.vertices: v.co.z = tallz(v.co.z)
arm_data = bpy.data.armatures.new('Rig'); rig = new_obj('Rig', arm_data)
select_only(rig); bpy.ops.object.mode_set(mode='EDIT')
EB = arm_data.edit_bones
def bone(name, h, t, parent=None, connect=False):
    b = EB.new(name); b.head = (h[0], h[1], tallz(h[2])); b.tail = (t[0], t[1], tallz(t[2]))
    if parent: b.parent = EB[parent]; b.use_connect = connect
    return b
bone('Hips', (0, 0.0, 0.95), (0, 0.0, 1.08))
bone('Spine', (0, 0.0, 1.08), (0, 0.0, 1.24), 'Hips', True)
bone('Chest', (0, 0.0, 1.24), (0, 0.0, 1.43), 'Spine', True)
bone('Neck', (0, 0.008, 1.45), (0, 0.014, 1.55), 'Chest')
bone('Head', (0, 0.014, 1.55), (0, 0.014, 1.9), 'Neck', True)
for s_, sg in (('Left', 1), ('Right', -1)):
    P = lambda k: Vector((SIDE[k][0][0] * sg, SIDE[k][0][1], SIDE[k][0][2]))
    bone(s_ + 'Shoulder', (0.03 * sg, 0.0, 1.405), P('shoulder'), 'Chest')
    bone(s_ + 'Arm', P('shoulder'), P('elbow'), s_ + 'Shoulder', True)
    bone(s_ + 'ForeArm', P('elbow'), P('wrist'), s_ + 'Arm', True)
    bone(s_ + 'Hand', P('wrist'), (0.44 * sg, -0.024, 0.912), s_ + 'ForeArm', True)
    bone(s_ + 'Fingers', (0.44 * sg, -0.024, 0.912), (0.446 * sg, -0.024, 0.868), s_ + 'Hand', True)   # two finger joints: they wrap the bat in the game
    bone(s_ + 'FingersTip', (0.446 * sg, -0.024, 0.868), (0.441 * sg, -0.025, 0.826), s_ + 'Fingers', True)
    bone(s_ + 'Thumb', (0.428 * sg, -0.045, 0.958), (0.437 * sg, -0.094, 0.894), s_ + 'Hand')
    bone(s_ + 'UpLeg', P('hip'), P('knee'), 'Hips')
    bone(s_ + 'Leg', P('knee'), P('ankle'), s_ + 'UpLeg', True)
    bone(s_ + 'Foot', P('ankle'), (0.106 * sg, -0.1, 0.03), s_ + 'Leg', True)
bpy.ops.object.mode_set(mode='OBJECT')

HEADPARTS = ('Head', 'Ear', 'Eye', 'Catch', 'Lid', 'Lash', 'Brow', 'Mouth', 'Hair', 'Crown', 'Seam', 'Button', 'Bill', 'CapB')
FEET_EXTRA = ('ShoeStripe',)
FEET = ('Shoe', 'Sole', 'Lace', 'ShoeStripe')
meshes = [o for o in scn.objects if o.type == 'MESH']
# body: automatic (bone heat) weights
select_only(body); rig.select_set(True); C.view_layer.objects.active = rig
bpy.ops.object.parent_set(type='ARMATURE_AUTO')
body.parent = None
for o in meshes:
    if o == body: continue
    if o.name.startswith(HEADPARTS):
        g = o.vertex_groups.new(name='Head'); g.add(range(len(o.data.vertices)), 1.0, 'REPLACE')
    elif o.name.startswith(FEET):
        cx = sum(v.co.x for v in o.data.vertices) / len(o.data.vertices)
        g = o.vertex_groups.new(name='LeftFoot' if cx > 0 else 'RightFoot'); g.add(range(len(o.data.vertices)), 1.0, 'REPLACE')
    else:  # clothes and trims follow the body under them
        m = o.modifiers.new('dt', 'DATA_TRANSFER'); m.object = body
        m.use_vert_data = True; m.data_types_verts = {'VGROUP_WEIGHTS'}; m.vert_mapping = 'POLYINTERP_NEAREST'
        select_only(o); bpy.ops.object.datalayout_transfer(modifier='dt'); bpy.ops.object.modifier_apply(modifier='dt')
        if o.name.startswith(('Under', 'SleeveEdge', 'Cuff', 'Wristband')):  # sleeve parts ride the arm only, never the chest
            for g in list(o.vertex_groups):
                if not any(k in g.name for k in ('Arm', 'Hand')): o.vertex_groups.remove(g)
            for v in o.data.vertices:
                if not v.groups:  # fall back to the upper arm on its side
                    side = 'Left' if v.co.x > 0 else 'Right'
                    g = o.vertex_groups.get(side + 'Arm') or o.vertex_groups.new(name=side + 'Arm'); g.add([v.index], 1.0, 'REPLACE')
# the jersey sleeve hands over from the chest to the arm on the way down, so the undersleeve under it moves with it
def untall(z):
    if z <= Z1 * KL: return z / KL
    if z <= Z1 * KL + (Z2 - Z1) * KT: return Z1 + (z - Z1 * KL) / KT
    return z - (Z1 * KL + (Z2 - Z1) * KT) + Z2
ARMG = ('Arm', 'Hand', 'Fingers', 'Thumb')
gname = {g.index: g.name for g in jersey.vertex_groups}
for v in jersey.data.vertices:
    c = Vector((v.co.x, v.co.y, untall(v.co.z)))
    if abs(c.x) < 0.15: continue
    t = max(0.0, min(1.0, (arm_t(c) - 0.12) / 0.2))
    if t <= 0: continue
    side = 'Left' if c.x > 0 else 'Right'
    ws = {gname[g.group]: g.weight for g in v.groups if g.weight > 0}
    arm = {k: w for k, w in ws.items() if any(a in k for a in ARMG)}
    rest = {k: w for k, w in ws.items() if k not in arm}
    sa, sr = sum(arm.values()), sum(rest.values())
    if sa + sr <= 0: continue
    if sa <= 0: arm = {side + 'Arm': 1.0}; sa = 1.0
    share = sr / (sa + sr) * (1 - t)              # what is left on the chest / shoulder
    new = {k: w / sa * (1 - share) for k, w in arm.items()}
    new.update({k: w / sr * share for k, w in rest.items()} if sr > 0 else {})
    for k, w in new.items():
        g = jersey.vertex_groups.get(k) or jersey.vertex_groups.new(name=k); gname[g.index] = k
        g.add([v.index], w, 'REPLACE')
for o in meshes:
    for m in list(o.modifiers):
        if m.type == 'ARMATURE': o.modifiers.remove(m)
    if 'Col' not in o.data.color_attributes:  # neutral white vertex colour everywhere but the painted face, so glTF viewers multiply by 1
        ca = o.data.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
        for d in ca.data: d.color = (1.0, 1.0, 1.0, 1.0)
    g = o.vertex_groups.new(name='keep_shape')
    if o.name.startswith(('Under', 'SleeveEdge', 'Cuff', 'Collar', 'Wristband')): g.add(range(len(o.data.vertices)), 1.0, 'REPLACE')
# skin hidden under the undersleeve bends differently from the shell over it and pokes through in a sharp elbow bend:
# the shell covers it anyway, so cut it away (after the weights are made, which need the closed body)
bm = bmesh.new(); bm.from_mesh(body.data)
def hidden(f):
    c = f.calc_center_median(); c = Vector((c.x, c.y, untall(c.z)))
    return abs(c.x) > 0.17 and c.z > 1.05 and 0.3 < arm_t(c) < 0.88
bmesh.ops.delete(bm, geom=[f for f in bm.faces if hidden(f)], context='FACES'); bm.to_mesh(body.data); bm.free()
for o in C.view_layer.objects: o.select_set(False)
for o in meshes: o.select_set(True)
C.view_layer.objects.active = body
bpy.ops.object.join()
player = C.view_layer.objects.active; player.name = 'Player'
dec = player.modifiers.new('dec', 'DECIMATE'); dec.ratio = 0.62
dec.vertex_group = 'keep_shape'; dec.invert_vertex_group = True; dec.vertex_group_factor = 1.0
select_only(player); bpy.ops.object.modifier_apply(modifier='dec')
am = player.modifiers.new('Armature', 'ARMATURE'); am.object = rig
player.parent = rig
print('TRIS_FINAL', tri_count(player))
render('a_front_final', 0); render('b_34_final', math.radians(-40)); render('c_face_final', math.radians(-25), ortho=0.5, target=(0, 0, 1.7))

# relaxed stance for comparison with the reference: arms hang close to the body
select_only(rig); bpy.ops.object.mode_set(mode='POSE')
def swing(name, ang, axis='Y'):
    pb = rig.pose.bones[name]; h = pb.head.copy()
    pb.matrix = Matrix.Translation(h) @ Matrix.Rotation(ang, 4, axis) @ Matrix.Translation(-h) @ pb.matrix
    C.view_layer.update()
swing('LeftArm', math.radians(19)); swing('RightArm', math.radians(-19))
swing('LeftForeArm', math.radians(-6)); swing('RightForeArm', math.radians(6))
bpy.ops.object.mode_set(mode='OBJECT')
render('r1_front', 0); render('r2_three_quarter', math.radians(-40)); render('r3_side', math.radians(-90)); render('r4_back', math.pi)
select_only(rig); bpy.ops.object.mode_set(mode='POSE')
for b in rig.pose.bones: b.matrix_basis = Matrix.Identity(4)
bpy.ops.object.mode_set(mode='OBJECT')

# pose test: arms swung, elbow and knee bent, torso twisted
select_only(rig); bpy.ops.object.mode_set(mode='POSE')
PB = rig.pose.bones
def rot(name, x=0, y=0, z=0):
    b = PB[name]; b.rotation_mode = 'XYZ'; b.rotation_euler = (math.radians(x), math.radians(y), math.radians(z))
rot('RightArm', 50, 0, 0); rot('RightForeArm', 70, 0, 0); rot('LeftArm', -30, 0, 0); rot('LeftForeArm', 40, 0, 0)
rot('LeftUpLeg', 40, 0, 0); rot('LeftLeg', -60, 0, 0); rot('RightUpLeg', -15, 0, 0)
rot('Spine', 0, 15, 0); rot('Head', 10, 0, 0); rot('Neck', 0, 10, 0)
bpy.ops.object.mode_set(mode='OBJECT')
render('7_pose_front', math.radians(-20)); render('8_pose_side', math.radians(-90))
render('9_pose_close', math.radians(-35), ortho=0.9, target=(0, 0, 1.15))
# batting-stance test: upper arms raised forward, elbows bent hard, hands up by the shoulder
for b in PB: b.matrix_basis = Matrix.Identity(4)
C.view_layer.update()
swing('LeftArm', math.radians(-65), 'X'); swing('RightArm', math.radians(-80), 'X')
swing('LeftArm', math.radians(-25)); swing('RightArm', math.radians(30))
swing('LeftForeArm', math.radians(-115), 'X'); swing('RightForeArm', math.radians(-110), 'X')
render('10_bat_front', math.radians(-20), ortho=0.9, target=(0, 0, 1.4)); render('11_bat_back', math.radians(160), ortho=0.9, target=(0, 0, 1.4))
render('12_bat_side', math.radians(-90), ortho=0.9, target=(0, 0, 1.4))
select_only(rig); bpy.ops.object.mode_set(mode='POSE')
for b in PB: b.matrix_basis = Matrix.Identity(4)
bpy.ops.object.mode_set(mode='OBJECT')
for o in [o for o in scn.objects if o.type == 'LIGHT' or o.type == 'CAMERA']: pass
for o in C.view_layer.objects: o.select_set(False)
player.select_set(True); rig.select_set(True)
bpy.ops.export_scene.gltf(filepath=os.path.join(OUT, 'player.glb'), export_format='GLB', use_selection=True)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, 'player_model.blend'))
tris = 0
for o in scn.objects:
    if o.type == 'MESH': o.data.calc_loop_triangles(); tris += len(o.data.loop_triangles)
print('TRIS', tris)
