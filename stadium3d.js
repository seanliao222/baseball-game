/* stadium3d.js — procedural Three.js broadcast-style stadium for the baseball game.
 *
 * Renders a lit night-game ballpark with articulated players, a TV-style camera rig
 * and real ball flight. Everything is generated in code (no external assets).
 *
 * The 2D game logic still works in an 800x600 "game px" space. The batter camera is
 * built so the 3D plate plane lines up with the 2D strike-zone overlay: pxToPlane()
 * maps a game-px point to a world point on the plate plane, which is how pitched
 * balls land exactly where the 2D aiming UI says they will.
 *
 * Exposes global `Stadium3D`. If THREE is missing, `Stadium3D.ok` stays false and the
 * game falls back to its legacy 2D renderer.
 */
const Stadium3D = (function () {
    'use strict';
    const api = { ok: false, visible: false };
    if (typeof THREE === 'undefined') return api;

    // ───────────────────────── constants ─────────────────────────
    let GW = 800, GH = 600;      // logical game size (matches W/H in index.html; W is narrower in portrait)
    const SZX = 400, SZY = 400;    // strike-zone centre in game px
    const K = 180;                 // game px per metre on the plate plane
    const ZONE_Y = 0.80;           // zone centre height (m)
    const ZHW = 55 / K, ZHH = 55 / K;   // half-size of the (game) strike zone on the plate plane, metres
    const MOUND_Z = -18.44;
    const BASE = 19.4;             // 1B/3B offset along each axis (27.43 m / sqrt 2)
    const HIP_Y = 0.995;
    const BASES = [[0, 0], [BASE, -BASE], [0, -2 * BASE], [-BASE, -BASE]]; // home,1B,2B,3B (x,z)

    const rnd = (a, b) => Math.random() * (b - a) + a;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const lerp = (a, b, t) => a + (b - a) * t;
    const ease = t => t * t * (3 - 2 * t);
    const easeOut = t => 1 - (1 - t) * (1 - t);
    const damp = (cur, tgt, k, dt) => lerp(cur, tgt, 1 - Math.exp(-k * dt));
    function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (s.charCodeAt(i) + ((h << 5) - h)) | 0; return Math.abs(h); }
    function seeded(seed) { let s = seed | 0; return () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 0) % 100000) / 100000; }; }
    function lum(hex) { const c = new THREE.Color(hex); return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b; }

    // ── the current ballpark (parks.js) ──
    // wallR: distance from home plate to the wall at angle th (rad, 0 = dead centre); wallH: wall height there; bowlR: outer radius of the stands (they curve in beyond the foul poles)
    const DEG = Math.PI / 180;
    let PARK = null, FENCE = [];
    function setProfile(p) {
        PARK = p; FENCE = p.fence.concat(p.fenceExtra || []).map(([d, r]) => [d * DEG, r, 0]).sort((a, b) => a[0] - b[0]);
        for (let i = 1; i < FENCE.length - 1; i++) FENCE[i][2] = (FENCE[i + 1][1] - FENCE[i - 1][1]) / (FENCE[i + 1][0] - FENCE[i - 1][0]);      // cubic Hermite tangents, flat at the foul lines
    }
    const wallR = th => {
        const n = FENCE.length; if (th <= FENCE[0][0]) return FENCE[0][1]; if (th >= FENCE[n - 1][0]) return FENCE[n - 1][1];
        let i = 0; while (th > FENCE[i + 1][0]) i++;
        const a = FENCE[i], b = FENCE[i + 1], h = b[0] - a[0], t = (th - a[0]) / h, t2 = t * t, t3 = t2 * t;
        return (2 * t3 - 3 * t2 + 1) * a[1] + (t3 - 2 * t2 + t) * a[2] * h + (3 * t2 - 2 * t3) * b[1] + (t3 - t2) * b[2] * h;
    };
    const wallH = th => { let h = PARK.wh; const d = th / DEG; for (const s of (PARK.whSeg || [])) if (d >= s[0] && d <= s[1]) h = s[2]; return h; };
    const lineR = th => FENCE[th < 0 ? 0 : FENCE.length - 1][1];
    const bowlR = th => { const a = Math.abs(th); return a <= Math.PI / 4 ? wallR(th) : lerp(lineR(th), 58, clamp((a - Math.PI / 4) / (Math.PI * 0.36), 0, 1)); };
    setProfile(PARKS.get(PARKS.DEFAULT));

    // ───────────────────────── renderer / scene ─────────────────────────
    let renderer, scene, camera, zoneCam, pitchZoneCam, canvas3d, maxAniso = 4;
    let cw = 800, ch = 600;                       // canvas px (CSS px; DPR handled by setPixelRatio)
    let rect = { x: 0, y: 0, w: 800, h: 600 };    // game rect inside the canvas

    const sun = new THREE.DirectionalLight(0xfff2dc, 1.15);
    let scoreboardCtx = null, scoreboardTex = null, scoreboardKey = '';
    // stadium flags show the HOME team's flag (team colours + cap logo); neutral until a game starts
    let flagCv = null, flagTexRef = null, flagKey = '';
    function setFlagTeam(team) {
        const key = team ? [team.abbr, team.c1, team.c2, team.hatLogo].join('|') : '-'; if (key === flagKey || !flagCv) return; flagKey = key;
        const g = flagCv.getContext('2d'), w = 256, h = 140;
        const c1 = team ? team.c1 : '#1d3b78', c2 = team && team.c2 && team.c2.toLowerCase() !== '#ffffff' ? team.c2 : (team ? '#ffffff' : '#e8eef9');
        const base = team && lum(c1) < 0.06 ? c2 : c1;                       // very dark base colour -> use the second colour as the field
        const stripe = base === c1 ? c2 : '#ffffff';
        g.fillStyle = base; g.fillRect(0, 0, w, h);
        g.fillStyle = stripe; g.fillRect(0, 0, w, 16); g.fillRect(0, h - 16, w, 16);
        g.fillStyle = 'rgba(0,0,0,0.12)'; for (let x = 0; x < w; x += 32) g.fillRect(x, 16, 16, h - 32);
        const fg = lum(base) > 0.55 ? '#111111' : '#ffffff', logo = team ? (team.hatLogo || team.abbr) : '⚾';
        g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = fg;
        g.font = 'bold ' + (logo.length > 1 ? 66 : 84) + 'px "PingFang TC","Microsoft JhengHei",Arial'; g.fillText(logo, w / 2, h / 2 - 6);
        if (team) { g.font = 'bold 22px "PingFang TC","Microsoft JhengHei",Arial'; g.fillText(team.abbr, w / 2, h - 30, w - 24); }
        if (flagTexRef) flagTexRef.needsUpdate = true;
    }
    let flashPts = null, vidRT = null, vidCam = null, videoPlane = null, vidTick = 0;
    const flags = [];
    function waveFlags(t) {
        flags.forEach((f, i) => {
            const pos = f.geometry.attributes.position, base = f.userData.base;
            for (let k = 0; k < pos.count; k++) { const x = base[k * 3]; pos.array[k * 3 + 2] = Math.sin(x * 0.9 - t * 3 + i) * 0.45 * (x / 11); pos.array[k * 3 + 1] = base[k * 3 + 1] + Math.sin(x * 0.6 - t * 2.4 + i) * 0.12 * (x / 11); }
            pos.needsUpdate = true;
        });
    }

    function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
    function texOf(c, o = {}) {
        const t = new THREE.CanvasTexture(c);
        if (o.wrap) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(o.rx || 1, o.ry || 1); }
        t.anisotropy = maxAniso;
        return t;
    }
    const std = (color, o = {}) => new THREE.MeshStandardMaterial(Object.assign({ color, roughness: 0.85, metalness: 0, envMapIntensity: 0.55 }, o));

    // ───────────────────────── field textures ─────────────────────────
    function buildFieldTexture() {
        const S = 2048, X0 = -130, Z0 = -200, SPAN = 260, m = S / SPAN, P = PARK, turf = P.turf === 'turf', black = P.dirt === 'black';
        const c = canvasOf(S, S), g = c.getContext('2d');
        const X = x => (x - X0) * m, Z = z => (z - Z0) * m;
        const R = seeded(11);
        const dirtA = black ? '#4e4036' : '#a47248', dirtB = black ? '#46392f' : '#996a42', dirtC = black ? '#4a3c32' : '#a77649', warn = black ? '#6b5a48' : '#8b6a45';
        const g1 = turf ? '#2c7a35' : '#26702f', gA = turf ? '#2b7733' : '#256c2d', gB = turf ? '#2e7d38' : '#2d7c37';
        g.fillStyle = g1; g.fillRect(0, 0, S, S);

        const stripes = () => {
            for (let i = 0, z = Z0; z < 60; z += 5.2, i++) {
                g.fillStyle = i % 2 ? gA : gB;
                g.fillRect(0, Z(z), S, 5.2 * m + 1);
            }
        };
        const grain = (n, cols, sz) => {
            for (let i = 0; i < n; i++) {
                g.fillStyle = cols[(R() * cols.length) | 0];
                g.fillRect(R() * S, R() * S, sz, sz);
            }
        };
        stripes();
        grain(90000, ['rgba(20,70,25,0.16)', 'rgba(120,190,100,0.10)', 'rgba(10,40,15,0.12)'], 2);
        if (turf) {                                                       // artificial turf: seams and a lighter nap instead of mown stripes
            g.strokeStyle = 'rgba(10,50,15,0.10)'; g.lineWidth = 1;
            for (let z = Z0; z < 60; z += 1.8) { g.beginPath(); g.moveTo(0, Z(z)); g.lineTo(S, Z(z)); g.stroke(); }
        }

        // warning track along the wall
        g.save();
        g.lineWidth = 5.2 * m; g.strokeStyle = warn; g.lineCap = 'butt';
        g.beginPath();
        for (let i = 0, N = 160; i <= N; i++) {
            const th = lerp(-Math.PI * 0.5, Math.PI * 0.5, i / N), r = (th > -Math.PI / 4 - 1e-6 && th < Math.PI / 4 + 1e-6 ? wallR(th) : lineR(th)) - 2.6;
            const x = r * Math.sin(th), z = -r * Math.cos(th);
            i ? g.lineTo(X(x), Z(z)) : g.moveTo(X(x), Z(z));
        }
        g.stroke(); g.restore();

        // infield skin
        const skin = g.createRadialGradient(X(0), Z(MOUND_Z), 3 * m, X(0), Z(MOUND_Z), 29 * m);
        skin.addColorStop(0, dirtA); skin.addColorStop(1, dirtB);
        g.fillStyle = skin; g.beginPath(); g.arc(X(0), Z(MOUND_Z), 28.6 * m, 0, Math.PI * 2); g.fill();

        // infield grass (diamond, scaled in around its centre); Koshien's infield is nearly all dirt
        const cz = -BASE, sc = P.ifGrass === false ? 0.5 : 0.82;
        const gp = [[0, 0], [BASE, -BASE], [0, -2 * BASE], [-BASE, -BASE]].map(([x, z]) => [x * sc, cz + (z - cz) * sc]);
        g.save();
        g.beginPath(); gp.forEach(([x, z], i) => i ? g.lineTo(X(x), Z(z)) : g.moveTo(X(x), Z(z))); g.closePath(); g.clip();
        stripes();
        grain(30000, ['rgba(20,70,25,0.16)', 'rgba(120,190,100,0.10)'], 2);
        g.restore();
        // mound + base cut-outs
        g.fillStyle = dirtC;
        g.beginPath(); g.arc(X(0), Z(MOUND_Z), 3.1 * m, 0, Math.PI * 2); g.fill();
        BASES.slice(1).forEach(([x, z]) => { g.beginPath(); g.arc(X(x), Z(z), 2.5 * m, 0, Math.PI * 2); g.fill(); });
        g.beginPath(); g.arc(X(0), Z(0), 4.4 * m, 0, Math.PI * 2); g.fill();

        // dirt grain (clipped to the skin circle)
        g.save(); g.beginPath(); g.arc(X(0), Z(MOUND_Z), 28.6 * m, 0, Math.PI * 2); g.clip();
        for (let i = 0; i < 60000; i++) {
            g.fillStyle = R() < 0.5 ? (black ? 'rgba(20,14,10,0.16)' : 'rgba(90,55,25,0.14)') : (black ? 'rgba(130,110,90,0.10)' : 'rgba(225,185,130,0.12)');
            g.fillRect(R() * S, R() * S, 2, 2);
        }
        g.restore();
        // raked arcs near the grass line
        g.strokeStyle = black ? 'rgba(20,12,8,0.14)' : 'rgba(70,40,15,0.10)'; g.lineWidth = 1.2;
        for (let k = 0; k < 14; k++) { g.beginPath(); g.arc(X(0), Z(MOUND_Z), (26 - k * 0.6) * m, Math.PI * 0.05, Math.PI * 0.95, true); g.stroke(); }
        return c;
    }

    function buildPlateDirtTexture() {
        const S = 1536, c = canvasOf(S, S), g = c.getContext('2d'), R = seeded(5), m = S / 14, black = PARK.dirt === 'black';
        const X = x => (x + 7) * m, Z = z => (z + 7) * m;
        g.fillStyle = black ? '#4c3e34' : '#a2704a'; g.fillRect(0, 0, S, S);
        for (let i = 0; i < 150000; i++) {
            g.fillStyle = R() < 0.5 ? (black ? 'rgba(20,14,10,0.2)' : 'rgba(90,55,25,0.18)') : (black ? 'rgba(130,110,90,0.12)' : 'rgba(230,190,135,0.16)');
            g.fillRect(R() * S, R() * S, 2.5, 2.5);
        }
        // trampled batter's boxes + catcher's area
        g.fillStyle = 'rgba(80,48,22,0.28)';
        [[-1, 0], [1, 0]].forEach(([s]) => { g.beginPath(); g.ellipse(X(s * 0.95), Z(0), 0.7 * m, 0.95 * m, 0, 0, Math.PI * 2); g.fill(); });
        g.fillStyle = 'rgba(80,48,22,0.22)'; g.beginPath(); g.ellipse(X(0), Z(1.0), 1.1 * m, 0.7 * m, 0, 0, Math.PI * 2); g.fill();
        // cleat marks
        g.fillStyle = 'rgba(60,35,15,0.35)';
        for (let i = 0; i < 160; i++) { const a = R() * Math.PI * 2, r = R() * 2.6; g.fillRect(X(Math.cos(a) * r * 1.1), Z(Math.sin(a) * r * 0.9), 3, 6); }
        // soft edge so it melts into the big field texture
        g.globalCompositeOperation = 'destination-in';
        const fade = g.createRadialGradient(S / 2, S / 2, S * 0.28, S / 2, S / 2, S * 0.5);
        fade.addColorStop(0, 'rgba(0,0,0,1)'); fade.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = fade; g.fillRect(0, 0, S, S);
        return c;
    }

    function buildWallTexture(style, col) {
        style = style || PARK.wall; col = col || PARK.wallCol;
        const c = canvasOf(1024, 128), g = c.getContext('2d'), R = seeded(31);
        g.fillStyle = col; g.fillRect(0, 0, 1024, 128);
        if (style === 'ads') {
            const brands = ['SLUGGER', 'FASTBALL', 'HOME RUN', 'PLAY BALL', 'CLASSIC', 'ACE', 'GRAND SLAM', 'LEAGUE'];
            const cols = [['#c8102e', '#fff'], ['#0b3d91', '#fff'], ['#f2c500', '#111'], ['#ffffff', '#0b3d91'], ['#111', '#f2c500'], ['#00843d', '#fff']];
            for (let i = 0; i < 8; i++) {
                const [bg, fg] = cols[i % cols.length];
                g.fillStyle = bg; g.fillRect(i * 128 + 4, 30, 120, 74);
                g.fillStyle = fg; g.font = 'bold 20px Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
                g.fillText(brands[i], i * 128 + 64, 67);
            }
            g.fillStyle = '#f5d000'; g.fillRect(0, 0, 1024, 16);      // top-of-wall line
            g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, 108, 1024, 20);
        } else if (style === 'ivy') {                                  // brick with a thick mat of leaves
            g.fillStyle = '#7a3b2a'; g.fillRect(0, 0, 1024, 128);
            for (let i = 0; i < 9000; i++) { g.fillStyle = ['#2f6a2a', '#3f8a35', '#1f5222', '#58a040'][(R() * 4) | 0]; g.beginPath(); g.ellipse(R() * 1024, R() * 128, 3 + R() * 4, 2 + R() * 3, R() * 3, 0, Math.PI * 2); g.fill(); }
            g.fillStyle = 'rgba(0,0,0,0.22)'; g.fillRect(0, 112, 1024, 16);
        } else if (style === 'monster') {                              // tall dark-green panel wall with seams and a hand-posted scoreboard strip
            g.fillStyle = 'rgba(255,255,255,0.10)'; for (let x = 0; x < 1024; x += 64) g.fillRect(x, 0, 2, 128);
            g.fillStyle = 'rgba(0,0,0,0.18)'; for (let y = 0; y < 128; y += 32) g.fillRect(0, y, 1024, 2);
            g.fillStyle = 'rgba(255,255,255,0.8)'; g.fillRect(0, 0, 1024, 6);
            g.fillStyle = '#10241a'; g.fillRect(380, 40, 190, 52); g.fillStyle = '#e8e2c8'; g.font = 'bold 22px Arial'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('0 0 0 0 0 0 0 0 0', 475, 66);
        } else if (style === 'brick') {
            g.fillStyle = '#7a3b2a'; g.fillRect(0, 0, 1024, 128);
            g.fillStyle = 'rgba(0,0,0,0.18)'; for (let y = 0; y < 128; y += 8) { g.fillRect(0, y, 1024, 1); for (let x = (y / 8 % 2) * 12; x < 1024; x += 24) g.fillRect(x, y, 1, 8); }
        } else {                                                       // plain padded wall
            g.fillStyle = 'rgba(255,255,255,0.08)'; for (let x = 0; x < 1024; x += 96) g.fillRect(x, 0, 2, 128);
            g.fillStyle = 'rgba(255,255,255,0.85)'; g.fillRect(0, 0, 1024, 8);
            g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, 108, 1024, 20);
        }
        return c;
    }

    function buildCrowdTexture(seed, tint) {
        const W_ = 512, H_ = 256, c = canvasOf(W_, H_), g = c.getContext('2d'), R = seeded(seed);
        g.fillStyle = '#12141c'; g.fillRect(0, 0, W_, H_);
        const shirts = tint.concat(['#d8d8d8', '#1a1a22', '#2a4a8a', '#a82a2a', '#e9e2cf', '#35507a', '#7a2a2a']);
        const skins = ['#f1c9a3', '#d8a37a', '#b87a52', '#8a5a3a', '#e8b890'];
        for (let row = 0, y = 4; y < H_ - 6; row++, y += 11) {
            g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(0, y + 9, W_, 1);
            for (let x = (row % 2) * 4; x < W_; x += 8.5) {
                if (R() < 0.12) continue; // empty seat
                g.fillStyle = shirts[(R() * shirts.length) | 0]; g.fillRect(x, y + 3, 7, 7);
                g.fillStyle = skins[(R() * skins.length) | 0]; g.beginPath(); g.arc(x + 3.5, y + 2, 2.6, 0, Math.PI * 2); g.fill();
            }
        }
        return c;
    }

    function buildSkyTexture(kind) {
        const c = canvasOf(1024, 512), g = c.getContext('2d'), R = seeded(21);
        const gr = g.createLinearGradient(0, 0, 0, 512);
        const stops = {
            day: [[0, '#2f78d2'], [0.45, '#5a9fe6'], [0.8, '#a6d0f3'], [1, '#d9ecfa']],
            dusk: [[0, '#1d2f66'], [0.4, '#6a5a9a'], [0.72, '#e07a4a'], [1, '#f6c07a']],
            night: [[0, '#04070f'], [0.55, '#0a1328'], [1, '#18264a']],
            indoor: [[0, '#1d222c'], [0.6, '#2a303c'], [1, '#3a414f']]
        }[kind] || [];
        stops.forEach(([t, col]) => gr.addColorStop(t, col));
        g.fillStyle = gr; g.fillRect(0, 0, 1024, 512);
        if (kind === 'night') { for (let i = 0; i < 260; i++) { g.fillStyle = 'rgba(255,255,255,' + (0.25 + R() * 0.6) + ')'; g.fillRect(R() * 1024, R() * 380, 1.4, 1.4); } return c; }
        if (kind === 'indoor') return c;
        const puff = kind === 'dusk' ? 'rgba(255,200,170,0.4)' : 'rgba(255,255,255,0.55)';
        for (let i = 0; i < 26; i++) {           // soft cumulus puffs
            const cx = R() * 1024, cy = 90 + R() * 300, n = 6 + (R() * 8 | 0);
            for (let k = 0; k < n; k++) {
                const x = cx + (R() - 0.5) * 150, y = cy + (R() - 0.5) * 26, r = 26 + R() * 44;
                const rg = g.createRadialGradient(x, y, 0, x, y, r);
                rg.addColorStop(0, puff); rg.addColorStop(1, 'rgba(255,255,255,0)');
                g.fillStyle = rg; g.fillRect(x - r, y - r, r * 2, r * 2);
            }
        }
        return c;
    }

    // far-off scenery ring behind the stands: a skyline, hills, mountains... drawn bottom-up on a 2048x256 strip (1 px ~ 1 m round, 1.6 px per metre up)
    function buildBackdropTexture(kind, time, seed) {
        const W_ = 2048, H_ = 256, c = canvasOf(W_, H_), g = c.getContext('2d'), R = seeded(seed * 7 + 3), night = time === 'night', dusk = time === 'dusk';
        const far = night ? '#0c1426' : dusk ? '#6b5a78' : '#9fb4cb', near = night ? '#070b16' : dusk ? '#4a3d5a' : '#7e93ad', snow = night ? '#8896b8' : '#f2f6fb', hill = night ? '#08120d' : dusk ? '#3a4a3a' : '#5f8a62', hillFar = night ? '#0a1624' : dusk ? '#5a5a6a' : '#86a9b8';
        const wrapRect = (x, y, w, h) => { g.fillRect(x, y, w, h); if (x + w > W_) g.fillRect(x - W_, y, w, h); };
        const windows = (x, y, w, h) => { if (!night) return; g.fillStyle = 'rgba(255,214,120,0.8)'; for (let yy = y + 6; yy < y + h - 4; yy += 7) for (let xx = x + 3; xx < x + w - 3; xx += 6) if (R() < 0.45) wrapRect(xx, yy, 2.5, 3.5); };
        const city = (col, hMin, hMax, wMin, wMax, win) => { g.fillStyle = col; for (let x = 0; x < W_;) { const w = wMin + R() * (wMax - wMin), h = hMin + R() * (hMax - hMin); wrapRect(x, H_ - h, w, h); if (win) windows(x, H_ - h, w, h); if (R() < 0.12) { g.fillStyle = col; wrapRect(x + w * 0.4, H_ - h - 18, w * 0.2, 18); } x += w + R() * 6; } };
        const ridge = (col, base, amp, f1, f2, ph) => { g.fillStyle = col; g.beginPath(); g.moveTo(0, H_); for (let x = 0; x <= W_; x += 8) { const t = x / W_ * Math.PI * 2; g.lineTo(x, H_ - base - amp * (0.55 * Math.sin(t * f1 + ph) + 0.3 * Math.sin(t * f2 + ph * 2) + 0.15 * Math.sin(t * 17 + ph))); } g.lineTo(W_, H_); g.closePath(); g.fill(); };
        if (kind === 'city' || kind === 'bay') { const low = kind === 'bay'; city(far, low ? 40 : 70, low ? 80 : 190, 22, 50, true); city(near, low ? 22 : 40, low ? 50 : 120, 26, 60, true); }
        else if (kind === 'hills') { ridge(hillFar, 70, 55, 3, 7, 1); ridge(hill, 40, 40, 5, 11, 2); }
        else if (kind === 'palms') { ridge(hillFar, 80, 60, 2, 5, 0.5); ridge(hill, 45, 45, 4, 9, 1.7); }
        else if (kind === 'mountains') {
            g.fillStyle = hillFar; g.beginPath(); g.moveTo(0, H_); for (let x = 0; x <= W_; x += 16) g.lineTo(x, H_ - 80 - 110 * Math.abs(Math.sin(x / W_ * Math.PI * 7 + 0.3)) * (0.7 + 0.3 * Math.sin(x / 90))); g.lineTo(W_, H_); g.fill();
            g.fillStyle = snow; g.beginPath(); for (let x = 0; x <= W_; x += 16) { const y = H_ - 80 - 110 * Math.abs(Math.sin(x / W_ * Math.PI * 7 + 0.3)) * (0.7 + 0.3 * Math.sin(x / 90)); if (y < H_ - 150) { g.moveTo(x - 14, y + 26); g.lineTo(x, y); g.lineTo(x + 14, y + 26); } } g.fill();
            ridge(near, 40, 40, 4, 9, 2.2);
        }
        if (kind !== 'none') { const hz = g.createLinearGradient(0, H_ - 120, 0, H_); hz.addColorStop(0, 'rgba(0,0,0,0)'); hz.addColorStop(1, night ? 'rgba(10,18,36,0.9)' : dusk ? 'rgba(240,170,120,0.75)' : 'rgba(205,225,240,0.85)'); g.fillStyle = hz; g.fillRect(0, H_ - 120, W_, 120); }
        return c;
    }

    function glowTexture() {
        const c = canvasOf(128, 128), g = c.getContext('2d');
        const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
        gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.25, 'rgba(255,244,210,0.55)'); gr.addColorStop(1, 'rgba(255,240,200,0)');
        g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
        return new THREE.CanvasTexture(c);
    }

    // ───────────────────────── stadium build ─────────────────────────
    function stripMesh(rows, uvScaleU, uvScaleV, material) {
        // rows: array of [vertexA(x,y,z), vertexB(x,y,z)] pairs along an arc
        const pos = [], uv = [], idx = [];
        let u = 0;
        rows.forEach((r, i) => {
            if (i) { const p = rows[i - 1]; u += Math.hypot(r[0][0] - p[0][0], r[0][2] - p[0][2]); }
            pos.push(...r[0], ...r[1]);
            const vlen = Math.hypot(r[1][0] - r[0][0], r[1][1] - r[0][1], r[1][2] - r[0][2]);
            uv.push(u * uvScaleU, 0, u * uvScaleU, vlen * uvScaleV);
            if (i) { const a = (i - 1) * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
        });
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        g.setIndex(idx); g.computeVertexNormals();
        const mesh = new THREE.Mesh(g, material);
        mesh.receiveShadow = false;
        return mesh;
    }

    // sky, light and fog for each time of day (a dome is always "indoor")
    const TIMES = {
        day: { fog: 0xb9d6ee, fogD: 0.0017, hemi: [0xcfe2ff, 0x6f7f4c, 0.4], sun: [0xfff2dc, 1.15], pos: [-38, 72, 40], shade: 1, glow: 0 },
        dusk: { fog: 0xd9a37a, fogD: 0.0019, hemi: [0xf2c8a0, 0x5a4c3a, 0.36], sun: [0xffc58a, 1.0], pos: [-70, 38, 30], shade: 0.8, glow: 0.45 },
        night: { fog: 0x0b1226, fogD: 0.0021, hemi: [0x6f86c0, 0x1c2a22, 0.34], sun: [0xe8efff, 1.05], pos: [-30, 80, 30], shade: 0.58, glow: 1 },
        indoor: { fog: 0x2a2f3a, fogD: 0.0008, hemi: [0xdfe6f2, 0x56604a, 0.55], sun: [0xfff6e6, 0.95], pos: [-20, 80, 24], shade: 0.8, glow: 0 }
    };
    let stadiumGroup = null, CUR = { id: '', team: '', time: '' };

    function buildStadium(team) {
        const P = PARK, kind = P.roof === 'dome' ? 'indoor' : (CUR.time || 'day'), L = TIMES[kind], dome = P.roof === 'dome';
        flags.length = 0; flagKey = ''; scoreboardKey = '';
        stadiumGroup = new THREE.Group(); scene.add(stadiumGroup);
        const add = o => { stadiumGroup.add(o); return o; };
        const shade = new THREE.Color(L.shade, L.shade, L.shade);
        const bmat = (color, o) => new THREE.MeshBasicMaterial(Object.assign({ color: new THREE.Color(color).multiply(shade), side: THREE.DoubleSide }, o || {}));
        const skyCanvas = buildSkyTexture(kind);
        scene.background = texOf(skyCanvas);
        try {
            const eq = new THREE.CanvasTexture(skyCanvas); eq.mapping = THREE.EquirectangularReflectionMapping;
            const pm = new THREE.PMREMGenerator(renderer); scene.environment = pm.fromEquirectangular(eq).texture; pm.dispose(); eq.dispose();
        } catch (e) { console.warn('env map skipped', e); }
        scene.fog = new THREE.FogExp2(L.fog, L.fogD);

        add(new THREE.HemisphereLight(L.hemi[0], L.hemi[1], L.hemi[2]));
        sun.color.set(L.sun[0]); sun.intensity = L.sun[1]; sun.position.set(...L.pos);
        sun.castShadow = true;
        sun.shadow.mapSize.set(sun.shadow.mapSize.x, sun.shadow.mapSize.y);
        const sc = sun.shadow.camera; sc.left = -34; sc.right = 34; sc.top = 34; sc.bottom = -34; sc.near = 10; sc.far = 140;
        sun.shadow.bias = -0.0006;
        sun.target.position.set(0, 0, -16);
        add(sun); add(sun.target);

        // ground
        const fieldTex = texOf(buildFieldTexture());
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(260, 260), new THREE.MeshStandardMaterial({ map: fieldTex, roughness: 1 }));
        ground.rotation.x = -Math.PI / 2; ground.position.set(0, 0, -70); ground.receiveShadow = true; ground.material.envMapIntensity = 0.08;
        add(ground);

        const skirt = new THREE.Mesh(new THREE.PlaneGeometry(700, 700), new THREE.MeshStandardMaterial({ color: 0x1f5a28, roughness: 1 }));
        skirt.rotation.x = -Math.PI / 2; skirt.position.set(0, -0.04, 0); add(skirt);
        const plate = new THREE.Mesh(new THREE.PlaneGeometry(14, 14), new THREE.MeshStandardMaterial({ map: texOf(buildPlateDirtTexture()), transparent: true, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
        plate.rotation.x = -Math.PI / 2; plate.position.set(0, 0.004, 0); plate.receiveShadow = true; plate.material.envMapIntensity = 0.08;
        add(plate);

        // chalk
        const chalk = new THREE.MeshStandardMaterial({ color: 0xf4f4f0, roughness: 0.9, emissive: 0x555550, emissiveIntensity: 0.6 });
        const line = (w, l, x, z, ry) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.012, l), chalk); m.position.set(x, 0.012, z); m.rotation.y = ry || 0; m.receiveShadow = true; add(m); return m; };
        [-1, 1].forEach(s => { const FL = lineR(s); line(0.12, FL, s * FL / 2 * Math.SQRT1_2, -FL / 2 * Math.SQRT1_2, s * Math.PI / 4); });      // foul lines run out to the wall
        [-1, 1].forEach(s => {                         // batter's boxes
            const x0 = s * 0.366, x1 = s * (0.366 + 1.22);
            line(0.06, 1.83, x0, 0, 0); line(0.06, 1.83, x1, 0, 0);
            line(1.22, 0.06, (x0 + x1) / 2, -0.915, 0); line(1.22, 0.06, (x0 + x1) / 2, 0.915, 0);
        });

        // home plate
        const sh = new THREE.Shape(); sh.moveTo(-0.216, 0.216); sh.lineTo(0.216, 0.216); sh.lineTo(0.216, 0); sh.lineTo(0, -0.216); sh.lineTo(-0.216, 0);
        const pg = new THREE.ShapeGeometry(sh); pg.rotateX(-Math.PI / 2);
        const hp = new THREE.Mesh(pg, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, emissive: 0x666666, emissiveIntensity: 0.6 }));
        hp.position.y = 0.02; hp.receiveShadow = true; add(hp);

        // bases
        BASES.slice(1).forEach(([x, z]) => {
            const b = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.1, 0.38), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, emissive: 0x555555, emissiveIntensity: 0.5 }));
            b.position.set(x * 0.97, 0.05, z * 0.97); b.rotation.y = Math.PI / 4; b.castShadow = true; b.receiveShadow = true; add(b);
        });

        // mound + rubber
        const mound = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 4.2, 0.26, 40), new THREE.MeshStandardMaterial({ color: P.dirt === 'black' ? 0x57483c : 0xa6764a, roughness: 1 }));
        mound.position.set(0, 0.13, MOUND_Z); mound.receiveShadow = true; mound.material.envMapIntensity = 0.08; mound.castShadow = false; add(mound);
        const rubber = new THREE.Mesh(new THREE.BoxGeometry(0.61, 0.04, 0.15), chalk);
        rubber.position.set(0, 0.28, MOUND_Z); add(rubber);

        // outfield wall (height and look follow the park: the Green Monster, Wrigley's ivy, Oracle's tall right-field wall ...)
        const wallTex = texOf(buildWallTexture(), { wrap: true });
        const wallRows = [], N = 360;
        for (let i = 0; i <= N; i++) {
            const th = lerp(-Math.PI, Math.PI, i / N), r = bowlR(th);
            const x = r * Math.sin(th), z = -r * Math.cos(th);
            wallRows.push([[x, 0, z], [x, wallH(th), z]]);
        }
        const wall = stripMesh(wallRows.filter((r, i) => Math.abs(lerp(-Math.PI, Math.PI, i / N)) < Math.PI * 0.64), 1 / 64, 1 / 3.0, new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.7, side: THREE.DoubleSide, emissive: 0x112211, emissiveIntensity: 0.15 }));
        add(wall);

        // batter's eye (near-black panel behind CF; was dark green, which read as a big green slab under the scoreboard)
        const eye = new THREE.Mesh(new THREE.PlaneGeometry(34, 7), new THREE.MeshStandardMaterial({ color: 0x0d1015, roughness: 1 }));
        eye.position.set(0, Math.max(6.5, wallH(0) + 3.5), -wallR(0) - 1.0); add(eye);

        // foul poles
        [-1, 1].forEach(s => {
            const th = s * Math.PI / 4, r = lineR(th);
            const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 22, 8), new THREE.MeshStandardMaterial({ color: 0xffd800, emissive: 0x806c00, emissiveIntensity: 0.7 }));
            pole.position.set(r * Math.sin(th), 11, -r * Math.cos(th)); add(pole);
        });

        // stands: lower deck, concourse wall, upper deck, roof lip (small parks have one deck, mid-size ones a short upper deck)
        const tier = P.cap >= 34000 ? 'big' : P.cap >= 22000 ? 'mid' : 'small';
        const c1 = team && team.c1 ? team.c1 : '#c8102e', c2raw = team && team.c2 ? team.c2 : '#0b3d91', c2 = c2raw.toLowerCase() === '#ffffff' ? '#0b3d91' : c2raw;
        const crowdA = texOf(buildCrowdTexture(3, [c1, '#e0e0e0']), { wrap: true });
        const crowdB = texOf(buildCrowdTexture(9, [c2, '#d8d8d8']), { wrap: true });
        const mkCrowdMat = t => new THREE.MeshBasicMaterial({ map: t, side: THREE.DoubleSide, color: new THREE.Color(0xe4e8f2).multiply(shade) });
        const arc = (fnIn, yIn, fnOut, yOut, th0, th1, mat, su, sv) => {
            const rows = [], n = 360;
            for (let i = 0; i <= n; i++) {
                const th = lerp(th0, th1, i / n), s = Math.sin(th), c = -Math.cos(th);
                const ri = fnIn(th), ro = fnOut(th);
                rows.push([[ri * s, yIn, ri * c], [ro * s, yOut, ro * c]]);
            }
            const m = stripMesh(rows, su, sv, mat); add(m); return m;
        };
        const T0 = -Math.PI, T1 = Math.PI, grey = c => bmat(c);
        const layout = {
            big: { parts: [[3, 3.2, 26, 10.5, 'A'], [26, 10.5, 29, 10.5, 0x8a93a6], [29, 10.5, 31, 15, 0x9aa3b6], [31, 15, 58, 28, 'B'], [58, 28, 58, 32, 0x6c7488], [58, 32, 24, 32, 0x5a6174], [3, 3.2, 3, 0, 0x7b869c]], rim: 32, depth: 58, boardY: 18.4, boardR: 14 },
            mid: { parts: [[3, 3.2, 24, 9, 'A'], [24, 9, 27, 9, 0x8a93a6], [27, 9, 29, 12.5, 0x9aa3b6], [29, 12.5, 48, 22, 'B'], [48, 22, 48, 25, 0x6c7488], [48, 25, 24, 25, 0x5a6174], [3, 3.2, 3, 0, 0x7b869c]], rim: 25, depth: 48, boardY: 14, boardR: 12 },
            small: { parts: [[3, 3.2, 22, 8.5, 'A'], [22, 8.5, 22, 11, 0x6c7488], [3, 3.2, 3, 0, 0x7b869c]], rim: 11, depth: 22, boardY: 10, boardR: 8 }
        }[tier];
        layout.parts.forEach(([ri, yi, ro, yo, k]) => arc(th => bowlR(th) + ri, yi, th => bowlR(th) + ro, yo, T0, T1, k === 'A' ? mkCrowdMat(crowdA) : k === 'B' ? mkCrowdMat(crowdB) : grey(k), k === 'A' || k === 'B' ? 1 / 40 : 1, k === 'A' ? 1 / 20 : k === 'B' ? 1 / 26 : 1));
        const rimY = layout.rim, depth = layout.depth;

        // roofs
        const roofMat = bmat(P.roofCol || '#d7dadf');
        if (dome) {
            let rx = 0; for (let i = 0; i <= 90; i++) { const th = lerp(0, Math.PI, i / 90); rx = Math.max(rx, (bowlR(th) + depth + 4) * Math.abs(Math.sin(th))); }
            const front = wallR(0) + depth + 4, back = 58 + depth + 4, rz = (front + back) / 2, z0 = (back - front) / 2, hgt = rimY * 0.9 + 14;
            const rc = canvasOf(1024, 512), rg = rc.getContext('2d'); rg.fillStyle = P.roofCol || '#d7dadf'; rg.fillRect(0, 0, 1024, 512);
            rg.strokeStyle = 'rgba(0,0,0,0.18)'; rg.lineWidth = 2; for (let x = 0; x < 1024; x += 32) { rg.beginPath(); rg.moveTo(x, 0); rg.lineTo(x, 512); rg.stroke(); } for (let y = 0; y < 512; y += 64) { rg.beginPath(); rg.moveTo(0, y); rg.lineTo(1024, y); rg.stroke(); }
            rg.fillStyle = 'rgba(255,250,225,0.95)'; for (let y = 150; y < 512; y += 64) for (let x = 16; x < 1024; x += 32) { rg.beginPath(); rg.arc(x, y + 3, 4, 0, Math.PI * 2); rg.fill(); }
            const rt = texOf(rc, { wrap: true, rx: 1, ry: 1 });
            const roof = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 20, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshBasicMaterial({ map: rt, side: THREE.BackSide, color: new THREE.Color(1, 1, 1).multiply(shade) }));
            roof.scale.set(rx, hgt, rz); roof.position.set(0, rimY - 2, z0); add(roof);
        } else if (P.roof === 'canopy') {          // Koshien's "silver umbrella" over the infield stands; Belluna's roof over the whole bowl
            const sil = bmat(P.roofCol || '#c9ced6'), spans = P.roofFull ? [[T0, T1]] : [[T0, -Math.PI * 0.62], [Math.PI * 0.62, T1]];
            spans.forEach(([a0, a1]) => { arc(th => bowlR(th) + 10, rimY + 1, th => bowlR(th) + depth + 2, rimY + 9, a0, a1, sil, 1, 1); arc(th => bowlR(th) + 10, rimY + 1, th => bowlR(th) + 10, rimY - 1.2, a0, a1, bmat(0x9aa0aa), 1, 1); });
        } else if (P.roof === 'retract') {         // the roof parked open: two big panels folded above the outfield stands
            [-1, 1].forEach(s => { const pn = new THREE.Mesh(new THREE.BoxGeometry(62, 2.6, 96), roofMat); pn.position.set(s * (wallR(s * 0.7) * 0.72 + 38), rimY + 12, -52); pn.rotation.z = -s * 0.05; add(pn); });
        }

        // far-off scenery (open parks): skyline, hills, mountains ...
        if (!dome && P.back && P.back !== 'none') {
            const bt = new THREE.CanvasTexture(buildBackdropTexture(P.back, kind === 'night' ? 'night' : kind === 'dusk' ? 'dusk' : 'day', hash(P.id) % 97)); bt.wrapS = THREE.RepeatWrapping; bt.anisotropy = maxAniso;
            const ring = new THREE.Mesh(new THREE.CylinderGeometry(310, 310, 160, 72, 1, true), new THREE.MeshBasicMaterial({ map: bt, side: THREE.BackSide, transparent: true, fog: false, depthWrite: false }));
            ring.position.y = 80; ring.renderOrder = -1; add(ring);
            if (P.back === 'palms') {                 // palms along the rim of the outfield stands
                const frond = new THREE.MeshStandardMaterial({ color: 0x2f6b2c, side: THREE.DoubleSide, roughness: 0.9 }), trunk = new THREE.MeshStandardMaterial({ color: 0x6b5a46, roughness: 1 });
                for (let i = 0; i < 22; i++) {
                    const th = lerp(-1.1, 1.1, i / 21) + ((i * 37) % 5) * 0.012, r = bowlR(th) + depth + 3, g = new THREE.Group(), hh = 12 + (i * 53 % 7);
                    const tr = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.55, hh, 6), trunk); tr.position.y = hh / 2; g.add(tr);
                    for (let k = 0; k < 8; k++) { const f = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 7.5), frond); f.position.set(Math.cos(k * 0.785) * 2.6, hh + 0.4, Math.sin(k * 0.785) * 2.6); f.rotation.set(1.2, -k * 0.785 + Math.PI / 2, 0); g.add(f); }
                    g.position.set(r * Math.sin(th), rimY, -r * Math.cos(th)); add(g);
                }
            }
        }
        if (P.deco.includes('warehouse')) {          // Camden Yards: the old brick warehouse behind right field
            const wc = canvasOf(512, 256), wg = wc.getContext('2d'); wg.fillStyle = '#8a4a36'; wg.fillRect(0, 0, 512, 256); wg.fillStyle = 'rgba(25,15,10,0.65)'; for (let y = 16; y < 240; y += 34) for (let x = 10; x < 500; x += 20) wg.fillRect(x, y, 10, 22);
            const wh = new THREE.Mesh(new THREE.BoxGeometry(72, 21, 14), bmat(0xffffff, { map: new THREE.CanvasTexture(wc), side: THREE.FrontSide }));
            const th = 0.42, r = wallR(th) + 14; wh.position.set(r * Math.sin(th), 10.5, -r * Math.cos(th)); wh.rotation.y = -th; add(wh);
        }

        // close-in ad boards + front-row crowd behind home plate: this is what the long-lens pitcher camera sees
        {
            const adT = texOf(buildWallTexture('ads', P.wallCol), { wrap: true, rx: 1.3, ry: 1 });
            const ad = new THREE.Mesh(new THREE.PlaneGeometry(84, 3.4), new THREE.MeshStandardMaterial({ map: adT, roughness: 0.7, emissive: 0x161616, emissiveIntensity: 0.6 }));
            ad.position.set(0, 1.7, 30); ad.rotation.y = Math.PI; add(ad);
            const cT = texOf(buildCrowdTexture(17, [c1, c2, '#e0e0e0']), { wrap: true, rx: 4, ry: 0.9 });
            const crowd = new THREE.Mesh(new THREE.PlaneGeometry(84, 9), new THREE.MeshBasicMaterial({ map: cT, color: new THREE.Color(0xd4d8e6).multiply(shade) }));
            crowd.position.set(0, 7.9, 31.5); crowd.rotation.set(-0.25, Math.PI, 0); add(crowd);
            const rail = new THREE.Mesh(new THREE.BoxGeometry(84, 0.35, 0.5), new THREE.MeshStandardMaterial({ color: 0x16203a }));
            rail.position.set(0, 3.5, 30.1); add(rail);
        }

        // scoreboard
        const sb = canvasOf(1024, 400); scoreboardCtx = sb.getContext('2d'); scoreboardTex = texOf(sb);
        const board = new THREE.Mesh(new THREE.PlaneGeometry(36, 14), new THREE.MeshBasicMaterial({ map: scoreboardTex, color: new THREE.Color(1, 1, 1).lerp(shade, 0.4) }));
        board.position.set(0, layout.boardY, -bowlR(0) - layout.boardR); add(board);
        drawScoreboard(null);
        if (tier === 'small') [-15, 15].forEach(x => { const post = new THREE.Mesh(new THREE.BoxGeometry(0.8, layout.boardY, 0.8), bmat(0x444a58)); post.position.set(x, layout.boardY / 2 - 3, board.position.z); add(post); });
        // live "pitcher's-eye view of the batter" shown on the video board (rendered to a texture every other frame)
        if (vidRT) vidRT.dispose();
        vidRT = new THREE.WebGLRenderTarget(384, 288, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
        vidCam = new THREE.PerspectiveCamera(6.8, 384 / 288, 0.5, 90);
        videoPlane = new THREE.Mesh(new THREE.PlaneGeometry(14.5, 10.9), new THREE.MeshBasicMaterial({ map: vidRT.texture }));
        videoPlane.position.set(board.position.x + 10.17, board.position.y + 1.5, board.position.z + 0.06); add(videoPlane);

        // light towers (a dome has its lamps in the roof)
        if (!dome) {
            const glow = glowTexture();
            const panelC = canvasOf(128, 96), pg2 = panelC.getContext('2d');
            pg2.fillStyle = '#222'; pg2.fillRect(0, 0, 128, 96);
            for (let y = 6; y < 96; y += 14) for (let x = 6; x < 128; x += 14) { pg2.fillStyle = '#fffbe8'; pg2.beginPath(); pg2.arc(x + 4, y + 4, 5, 0, Math.PI * 2); pg2.fill(); }
            const panelTex = new THREE.CanvasTexture(panelC);
            [[-70, -70], [70, -70], [-118, -10], [118, -10], [-40, -148], [40, -148]].forEach(([x, z]) => {
                const gr = new THREE.Group();
                const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 1.1, 62, 8), new THREE.MeshBasicMaterial({ color: 0x181c26 }));
                pole.position.y = 31; gr.add(pole);
                const panel = new THREE.Mesh(new THREE.PlaneGeometry(14, 10), new THREE.MeshBasicMaterial({ map: panelTex, side: THREE.DoubleSide }));
                panel.position.y = 66; panel.lookAt(0, 66, 0); gr.add(panel);
                const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, opacity: 0.2 + 0.7 * L.glow }));
                sp.scale.set(46 + 26 * L.glow, 46 + 26 * L.glow, 1); sp.position.y = 66;
                gr.position.set(x, 0, z); add(gr);
                panel.rotation.set(0, Math.atan2(-x, -z) + Math.PI, 0);
            });
        }

        // flags along the top of the upper deck
        const fc = canvasOf(256, 140), flagTex = texOf(fc);
        flagCv = fc; flagTexRef = flagTex; setFlagTeam(null);
        if (!dome) [[-42, 0.9], [0, 1.1], [42, 0.9]].forEach(([fx, sc2]) => {
            const th = Math.atan2(fx, 150), r = bowlR(th) + depth - 2;
            const x = r * Math.sin(th), z = -r * Math.cos(th);
            const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 26, 8), new THREE.MeshStandardMaterial({ color: 0xe8e8ee, roughness: 0.4 }));
            pole.position.set(x, rimY + 13, z); add(pole);
            const g2 = new THREE.PlaneGeometry(11 * sc2, 6.2 * sc2, 12, 4); g2.translate(5.5 * sc2, 0, 0);
            const flag = new THREE.Mesh(g2, new THREE.MeshBasicMaterial({ map: flagTex, side: THREE.DoubleSide, color: new THREE.Color(1, 1, 1).multiply(shade) }));
            flag.position.set(x, rimY + 22, z); flag.userData.base = g2.attributes.position.array.slice(); flags.push(flag); add(flag);
        });

        // camera-flash sparkles in the crowd
        const n = 260, p = new Float32Array(n * 3), ph = new Float32Array(n), sz = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const th = rnd(-Math.PI * 0.55, Math.PI * 0.55), u = Math.random();
            const r = bowlR(th) + lerp(6, depth - 32, u) , y = lerp(4, rimY * 0.34, u);
            p[i * 3] = r * Math.sin(th); p[i * 3 + 1] = y; p[i * 3 + 2] = -r * Math.cos(th);
            ph[i] = rnd(0, 100); sz[i] = rnd(1.5, 3.5);
        }
        const fg = new THREE.BufferGeometry();
        fg.setAttribute('position', new THREE.BufferAttribute(p, 3));
        fg.setAttribute('phase', new THREE.BufferAttribute(ph, 1));
        fg.setAttribute('size', new THREE.BufferAttribute(sz, 1));
        flashPts = new THREE.Points(fg, new THREE.ShaderMaterial({
            uniforms: { time: { value: 0 }, scale: { value: 600 } },
            vertexShader: 'attribute float phase; attribute float size; uniform float time; uniform float scale; varying float vA; void main(){ vec4 mv = modelViewMatrix*vec4(position,1.0); float s = sin(time*(1.3+fract(phase)*2.0)+phase*7.0); vA = pow(max(0.0,s),40.0); gl_PointSize = size*scale/-mv.z*3.0; gl_Position = projectionMatrix*mv; }',
            fragmentShader: 'varying float vA; void main(){ float d = length(gl_PointCoord-0.5); float a = smoothstep(0.5,0.0,d)*vA; if(a<0.01) discard; gl_FragColor = vec4(1.0,0.97,0.85,a); }',
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
        }));
        add(flashPts);
    }

    // throw the old ballpark away (geometry, materials, textures) before another one is built
    function teardownStadium() {
        if (!stadiumGroup) return;
        stadiumGroup.remove(sun); stadiumGroup.remove(sun.target);
        stadiumGroup.traverse(o => {
            if (o.geometry) o.geometry.dispose();
            const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
            ms.forEach(m => { ['map', 'emissiveMap', 'alphaMap'].forEach(k => { if (m[k] && m[k] !== (vidRT && vidRT.texture)) m[k].dispose(); }); m.dispose(); });
        });
        scene.remove(stadiumGroup); stadiumGroup = null;
        if (scene.background && scene.background.dispose) scene.background.dispose();
        if (scene.environment && scene.environment.dispose) scene.environment.dispose();
    }

    function drawScoreboard(G, info) {
        if (!scoreboardCtx) return;
        const key = G ? [G.inning, G.half, G.score[0], G.score[1], G.balls, G.strikes, G.outs, info.awayAbbr, info.homeAbbr, info.batter.name, info.batter.avg].join('|') : 'idle';
        if (key === scoreboardKey) return;
        scoreboardKey = key;
        const g = scoreboardCtx, W_ = 1024, H_ = 400;
        g.fillStyle = '#050608'; g.fillRect(0, 0, W_, H_);
        g.strokeStyle = '#2a3042'; g.lineWidth = 8; g.strokeRect(4, 4, W_ - 8, H_ - 8);
        g.textBaseline = 'middle';
        // right panel frame (the live "pitcher-view" video plane sits over x 596..1008, y 6..314)
        g.fillStyle = '#0b0e16'; g.fillRect(590, 0, 434, H_);
        g.strokeStyle = '#3a4560'; g.lineWidth = 4; g.strokeRect(594, 4, 416, 312);
        if (!G) { g.fillStyle = '#ffcc33'; g.font = 'bold 100px Arial'; g.textAlign = 'center'; g.fillText('PLAY BALL', 300, H_ / 2); scoreboardTex.needsUpdate = true; return; }
        // caption under the video: batter name + average
        g.fillStyle = '#ffffff'; g.textAlign = 'left'; g.font = 'bold 40px "PingFang TC","Microsoft JhengHei",Arial'; g.fillText(info.batter.name, 612, 346);
        g.fillStyle = '#9fb0cc'; g.font = 'bold 28px Arial'; g.fillText('AVG ' + info.batter.avg + '   HR ' + info.batter.hr, 612, 380);
        g.fillStyle = '#ff3b30'; g.beginPath(); g.arc(990, 346, 9, 0, Math.PI * 2); g.fill(); g.fillStyle = '#ffb3ae'; g.font = 'bold 20px Arial'; g.textAlign = 'right'; g.fillText('LIVE', 972, 347);
        // score rows
        const row = (y, abbr, score, col, act) => {
            g.fillStyle = col; g.fillRect(34, y - 40, 14, 80);
            g.fillStyle = act ? '#ffffff' : '#9aa3b8'; g.textAlign = 'left'; g.font = 'bold 76px "PingFang TC","Microsoft JhengHei",Arial'; g.fillText(abbr, 66, y, 170);
            g.fillStyle = '#ffcc33'; g.textAlign = 'right'; g.font = 'bold 110px Arial'; g.fillText(String(score), 370, y);
        };
        row(100, info.awayAbbr, G.score[0], info.awayCol, G.half === 0);
        row(240, info.homeAbbr, G.score[1], info.homeCol, G.half === 1);
        g.fillStyle = '#33ff88'; g.font = 'bold 78px Arial'; g.textAlign = 'center';
        g.fillText((G.half === 0 ? '▲ ' : '▼ ') + G.inning, 480, 100);
        const dots = (label, y, n, max, col) => {
            g.fillStyle = '#aab'; g.font = 'bold 40px Arial'; g.textAlign = 'left'; g.fillText(label, 412, y);
            for (let i = 0; i < max; i++) { g.beginPath(); g.arc(462 + i * 40, y, 14, 0, Math.PI * 2); g.fillStyle = i < n ? col : '#1c2130'; g.fill(); }
        };
        dots('B', 190, G.balls, 3, '#35e07a'); dots('S', 245, G.strikes, 2, '#ffd23a'); dots('O', 300, G.outs, 2, '#ff4d3a');
        scoreboardTex.needsUpdate = true;
    }

    // ───────────────────────── people ─────────────────────────
    const geo = {};
    // capsule (hemisphere-capped tapered cylinder) whose cap centres sit at y = 0 and y = -len
    function capsuleGeo(len, rTop, rBot, seg = 12) {
        const pts = [];
        for (let i = 0; i <= 6; i++) { const t = (i / 6) * Math.PI / 2; pts.push(new THREE.Vector2(rBot * Math.cos(t), -len - rBot * Math.sin(t))); }
        for (let i = 0; i <= 6; i++) { const t = (i / 6) * Math.PI / 2; pts.push(new THREE.Vector2(rTop * Math.sin(t), rTop * Math.cos(t))); }
        pts.sort((p1, p2) => p1.y - p2.y);
        return new THREE.LatheGeometry(pts, seg);
    }
    // lathe limb from [radius, y] key points (top first); rounded caps at both ends
    function limbGeo(keys, seg = 12) {
        const pts = [], first = keys[0], last = keys[keys.length - 1];
        for (let i = 0; i <= 5; i++) { const t = (i / 5) * Math.PI / 2; pts.push([first[0] * Math.sin(t), first[1] + first[0] * Math.cos(t)]); }
        keys.forEach(k => pts.push(k));
        for (let i = 1; i <= 5; i++) { const t = (i / 5) * Math.PI / 2; pts.push([last[0] * Math.cos(t), last[1] - last[0] * Math.sin(t)]); }
        // smooth the key radii with a Catmull-Rom style resample
        const v = pts.map(q => new THREE.Vector2(q[0], q[1])).sort((p1, p2) => p1.y - p2.y);
        return new THREE.LatheGeometry(v, seg);
    }
    function buildGeos() {
        const pr = [[0, -0.03], [0.148, -0.03], [0.158, 0.03], [0.146, 0.12], [0.16, 0.22], [0.192, 0.33], [0.214, 0.43], [0.218, 0.5], [0.2, 0.56], [0.15, 0.605], [0.09, 0.628], [0, 0.636]].map(([r, y]) => new THREE.Vector2(r, y));
        geo.torso = new THREE.LatheGeometry(pr, 24);
        geo.upperArm = limbGeo([[0.062, 0], [0.068, -0.06], [0.071, -0.13], [0.064, -0.2], [0.051, -0.26], [0.046, -0.29]], 14);
        geo.sleeve = limbGeo([[0.062, 0], [0.068, -0.06], [0.068, -0.12], [0.064, -0.185]], 14);
        geo.foreArm = limbGeo([[0.046, 0], [0.053, -0.04], [0.051, -0.09], [0.041, -0.17], [0.032, -0.24], [0.031, -0.27]], 14);
        geo.thigh = limbGeo([[0.104, 0], [0.11, -0.07], [0.106, -0.18], [0.092, -0.3], [0.077, -0.42], [0.071, -0.46]], 16);
        geo.shin = limbGeo([[0.071, 0], [0.08, -0.08], [0.082, -0.15], [0.07, -0.25], [0.055, -0.36], [0.049, -0.44]], 16);
        geo.sock = new THREE.CylinderGeometry(0.084, 0.064, 0.2, 14).translate(0, -0.33, 0);
        geo.ball = new THREE.SphereGeometry(1, 14, 10);
        geo.head = new THREE.SphereGeometry(0.108, 20, 16);
        geo.cap = new THREE.SphereGeometry(0.122, 36, 16, 0, Math.PI * 2, 0, Math.PI * 0.5);
        geo.brim = new THREE.CylinderGeometry(0.135, 0.135, 0.012, 18, 1, false, -Math.PI * 0.5, Math.PI);
        geo.neck = new THREE.CylinderGeometry(0.052, 0.058, 0.12, 10).translate(0, 0.65, 0);
        // wooden bat (lathe profile, knob at origin, barrel along +y)
        const prof = [[0.0, 0], [0.024, 0], [0.026, 0.012], [0.013, 0.03], [0.012, 0.2], [0.02, 0.45], [0.032, 0.68], [0.036, 0.8], [0.032, 0.86], [0, 0.86]].map(([r, y]) => new THREE.Vector2(r, y));
        geo.bat = new THREE.LatheGeometry(prof, 12);
    }

    // grayscale bump texture: fine weave + soft wrinkle streaks (cached per kind, shared between people)
    const bumpCache = {};
    function fabricBump(w, h, kind) {
        if (bumpCache[kind]) return bumpCache[kind];
        const c = canvasOf(w, h), g = c.getContext('2d'), R = seeded(hash(kind));
        g.fillStyle = '#808080'; g.fillRect(0, 0, w, h);
        const n = kind === 'jersey' ? 7 : 4;
        for (let i = 0; i < n; i++) {   // wrinkles: soft light/dark pairs of streaks
            const x = R() * w, y = R() * h, len = (kind === 'pants' ? 0.35 : 0.22) * h, ang = kind === 'pants' ? Math.PI / 2 + (R() - 0.5) * 0.6 : (R() - 0.5) * 1.2;
            const gr = g.createLinearGradient(x, y, x + Math.cos(ang + Math.PI / 2) * 6, y + Math.sin(ang + Math.PI / 2) * 6);
            gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(0.35, 'rgba(0,0,0,0.22)'); gr.addColorStop(0.65, 'rgba(255,255,255,0.22)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
            g.strokeStyle = gr; g.lineWidth = 9; g.lineCap = 'round'; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); g.stroke();
        }
        const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = maxAniso; bumpCache[kind] = t; return t;
    }

    // soft contact shadow disc: grounds every player
    let aoTex = null;
    function contactAO() {
        if (!aoTex) { const c = canvasOf(64, 64), g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 2, 32, 32, 32); gr.addColorStop(0, 'rgba(0,0,0,0.6)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.28)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = gr; g.fillRect(0, 0, 64, 64); aoTex = new THREE.CanvasTexture(c); }
        const m = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 0.8), new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        m.rotation.x = -Math.PI / 2; m.position.y = 0.016; m.renderOrder = 1; return m;
    }

    // painted almond eye (gradient iris, two catchlights, lash line, faint lid shadow); one shared material per iris colour
    // eye look, tunable live (F2 panel in the game): w/h = patch size, sq = squareness (lower = squarer), ir = iris radius, off = iris shift toward the nose, hl = catchlight size, lash = lash thickness
    const EYE = { w: 0.3, h: 0.19, sq: 0.6, ir: 28, off: 3, hl: 6.5, lash: 5.5, sp: 0.043, ey: -0.002, browT: 27, browGap: 0.026, noseS: 1.25, noseY: -0.026, mouthW: 0.021, mouthY: -0.064, mouthT: 0.002, jawW: 0.9, headW: 0.96, headH: 1.08, skin: 2.0, vary: 0.5 };      // vary = how much each person differs (0 = everyone identical)
    const eyeMats = {};
    function eyeMat(irisHex, mirror) {
        const ek = irisHex + (mirror ? 'm' : '');
        if (eyeMats[ek]) return eyeMats[ek];
        const c = canvasOf(160, 100), g = c.getContext('2d');
        const toNose = mirror ? 1 : -1, out = -toNose;
        const k = x => Math.pow(Math.sin(Math.PI * Math.min(1, Math.max(0, (x - 10) / 140))), EYE.sq);
        const top = x => 56 - 36 * k(x) * (1 + 0.1 * ((x - 80) / 70) * out), bot = x => 56 + 24 * Math.pow(k(x), 0.9);
        g.beginPath(); g.moveTo(10, 56);
        for (let x = 10; x <= 150; x += 4) g.lineTo(x, top(x) + 1);
        for (let x = 150; x >= 10; x -= 4) g.lineTo(x, bot(x));
        g.closePath(); g.save(); g.clip();
        const wg = g.createLinearGradient(0, 18, 0, 84); wg.addColorStop(0, '#d9d2cc'); wg.addColorStop(0.4, '#f6f3ee'); wg.addColorStop(1, '#ece6df');
        g.fillStyle = wg; g.fillRect(0, 0, 160, 100);                                                               // white of the eye, shaded under the lid
        const icx = 80 + toNose * EYE.off, icy = 57, ir = EYE.ir;
        const ig = g.createRadialGradient(icx, icy + 4, ir * 0.15, icx, icy, ir); ig.addColorStop(0, '#9a6236'); ig.addColorStop(0.55, irisHex); ig.addColorStop(1, '#1a0d07');
        g.fillStyle = ig; g.beginPath(); g.arc(icx, icy, ir, 0, Math.PI * 2); g.fill();                              // warm brown iris, dark rim
        g.fillStyle = '#0b0604'; g.beginPath(); g.arc(icx, icy, ir * 0.46, 0, Math.PI * 2); g.fill();               // pupil
        const lid = g.createLinearGradient(0, 18, 0, 50); lid.addColorStop(0, 'rgba(25,12,8,0.5)'); lid.addColorStop(1, 'rgba(25,12,8,0)');
        g.fillStyle = lid; g.fillRect(0, 0, 160, 100);                                                              // lid shadow over the top of the eye
        g.fillStyle = 'rgba(255,255,255,0.95)'; g.beginPath(); g.arc(icx + out * ir * 0.32, icy - ir * 0.38, EYE.hl, 0, Math.PI * 2); g.fill();     // main catchlight
        g.fillStyle = 'rgba(255,255,255,0.7)'; g.beginPath(); g.arc(icx - out * ir * 0.3, icy + ir * 0.4, EYE.hl * 0.4, 0, Math.PI * 2); g.fill();   // small bounce light
        g.restore();
        g.strokeStyle = '#140a06'; g.lineCap = 'round'; g.lineJoin = 'round';
        g.lineWidth = EYE.lash; g.beginPath(); for (let x = 12; x <= 148; x += 4) { const y = top(x) + 1; if (x === 12) g.moveTo(x, y); else g.lineTo(x, y); } g.stroke();       // upper lash line
        const ox = out > 0 ? 148 : 12; g.lineWidth = EYE.lash * 1.25; g.beginPath(); g.moveTo(80 + out * 40, top(80 + out * 40) + 1); g.lineTo(ox, top(ox) + 1); g.lineTo(ox + out * 6, top(ox) - 4); g.stroke();   // heavier toward the outer corner, a small flick
        g.strokeStyle = 'rgba(90,50,35,0.45)'; g.lineWidth = 1.8; g.beginPath(); for (let x = 30; x <= 130; x += 4) { const y = bot(x) + 1.5; if (x === 30) g.moveTo(x, y); else g.lineTo(x, y); } g.stroke();   // soft lower lid
        const t = new THREE.CanvasTexture(c); t.anisotropy = maxAniso; 
        return eyeMats[ek] = new THREE.MeshBasicMaterial({ map: t, transparent: true, toneMapped: false, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });      // unlit, so the painted colours show exactly
    }

    // painted eyebrow on a curved patch: thick at the inner end, tapering outward with a slight arch
    const browMats = {};
    function browMat(hex, thick, mirror) {
        const bk = hex + '|' + thick + '|' + (mirror ? 1 : 0);
        if (browMats[bk]) return browMats[bk];
        const c = canvasOf(160, 48), g = c.getContext('2d');
        const ix = mirror ? 146 : 14, ox = mirror ? 14 : 146, dir = ox > ix ? 1 : -1;
        const pts = n => { const a = []; for (let i = 0; i <= n; i++) { const t = i / n; a.push([ix + (ox - ix) * t, 30 - 3 * t - 7 * Math.sin(Math.PI * Math.min(1, t * 1.15)), thick * (t < 0.1 ? 0.8 + t * 2 : 1 - 0.45 * Math.pow((t - 0.1) / 0.9, 1.6))]); } return a; };
        const P = pts(24);
        g.fillStyle = '#' + hex; g.beginPath();
        P.forEach(([x, y, w], i) => { if (i === 0) g.moveTo(x, y - w / 2); else g.lineTo(x, y - w / 2); });
        for (let i = P.length - 1; i >= 0; i--) g.lineTo(P[i][0], P[i][1] + P[i][2] / 2);
        g.closePath(); g.fill(); g.lineJoin = 'round'; g.strokeStyle = '#' + hex; g.lineWidth = 3; g.stroke();
        const t = new THREE.CanvasTexture(c); t.anisotropy = maxAniso;
        return browMats[bk] = new THREE.MeshBasicMaterial({ map: t, transparent: true, toneMapped: false, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    }

    function makePerson(kind) {
        const m = {
            jersey: std(0xffffff), accent: std(0xcccccc), pants: std(0xeeeeee), sock: std(0xcccccc), skin: std(0xe0ac84, { roughness: 0.7 }),
            cap: std(0x222222, { roughness: 0.6 }), shoe: std(0x15151a, { roughness: 0.5 }), glove: std(0x6b3b1a, { roughness: 0.45, envMapIntensity: 0.9 }),
            dark: std(0x101014), gear: std(0x1a2238, { roughness: 0.6 }), bat: std(0xffffff, { roughness: 0.32, envMapIntensity: 1.0 }),
            hips: std(0xeeeeee), hand: std(0xe0ac84, { roughness: 0.7 }), forearm: std(0xe0ac84, { roughness: 0.65 }), sleeve: std(0xffffff), band: std(0xffffff, { roughness: 0.6 }), hair: std(0x17120e, { roughness: 0.9 }), white: std(0xeee8e0, { roughness: 0.35 }), iris: std(0x3a2418, { roughness: 0.3 }), lip: std(0x8f5648, { roughness: 0.7 }), sole: std(0xe6e6ea, { roughness: 0.6 })
        };
        const jerseyC = canvasOf(256, 256), jerseyT = new THREE.CanvasTexture(jerseyC);
        jerseyT.wrapS = THREE.RepeatWrapping; jerseyT.offset.x = 0.5; jerseyT.anisotropy = maxAniso; m.jersey.map = jerseyT;
        const pantsC = canvasOf(64, 128), pantsT = new THREE.CanvasTexture(pantsC); pantsT.anisotropy = maxAniso; m.pants.map = pantsT;
        m.jersey.bumpMap = fabricBump(256, 256, 'jersey'); m.jersey.bumpMap.wrapS = THREE.RepeatWrapping; m.jersey.bumpMap.offset.x = 0.5; m.jersey.bumpScale = 0.6;

        const root = new THREE.Group(); root.rotation.order = 'YXZ'; root.add(contactAO());
        const part = (g, mat, parent, shadow = true) => { const me = new THREE.Mesh(g, mat); me.castShadow = shadow; parent.add(me); return me; };
        const blob = (mat, parent, sx, sy, sz, x = 0, y = 0, z = 0) => { const me = new THREE.Mesh(geo.ball, mat); me.scale.set(sx, sy, sz); me.position.set(x, y, z); me.castShadow = true; parent.add(me); return me; };
        const hips = new THREE.Group(); hips.position.y = HIP_Y; root.add(hips);
        blob(m.hips, hips, 0.19, 0.14, 0.14, 0, -0.04, 0);
        const torso = new THREE.Group(); torso.position.y = 0.03; hips.add(torso);
        const torsoMesh = part(geo.torso, m.jersey, torso); torsoMesh.scale.set(1.1, 1, 0.8);
        const belt = part(new THREE.CylinderGeometry(0.157, 0.157, 0.04, 18).translate(0, -0.02, 0), m.dark, torso, false); belt.scale.set(1.1, 1, 0.8);
        const collar = part(new THREE.TorusGeometry(0.075, 0.016, 8, 16), m.accent, torso, false); collar.rotation.x = Math.PI / 2; collar.position.y = 0.625; collar.scale.y = 0.8;
        part(geo.neck, m.skin, torso, false);
        const head = new THREE.Group(); head.position.set(0, 0.74, 0.01); torso.add(head);
        const skull = part(geo.head, m.skin, head); skull.scale.set(0.95, 1.1, 1.02);
        const F = {};
        F.nose = blob(m.skin, head, 0.0085, 0.0095, 0.009, 0, -0.02, 0.104);               // nose
        F.earL = blob(m.skin, head, 0.017, 0.029, 0.014, 0.1, -0.006, -0.006); F.earR = blob(m.skin, head, 0.017, 0.029, 0.014, -0.1, -0.006, -0.006); // ears
        F.jaw = blob(m.skin, head, 0.044, 0.03, 0.04, 0, -0.082, 0.03);                  // jaw
        F.scL = blob(m.white, head, 0.0155, 0.0078, 0.008, 0.04, 0.018, 0.097); F.scR = blob(m.white, head, 0.0155, 0.0078, 0.008, -0.04, 0.018, 0.097);   // eye whites (flattened)
        F.irL = blob(m.iris, head, 0.0105, 0.0088, 0.006, 0.04, 0.0165, 0.103); F.irR = blob(m.iris, head, 0.0105, 0.0088, 0.006, -0.04, 0.0165, 0.103);   // iris, half hidden by the lid
        F.hiL = blob(m.white, head, 0.003, 0.003, 0.003, 0.0425, 0.0185, 0.109); F.hiR = blob(m.white, head, 0.003, 0.003, 0.003, -0.0375, 0.0185, 0.109);   // catchlight
        F.skL = blob(m.skin, head, 0.0185, 0.0064, 0.009, 0.04, 0.0255, 0.1035); F.skR = blob(m.skin, head, 0.0185, 0.0064, 0.009, -0.04, 0.0255, 0.1035);   // upper eyelid covering the top of the eye
        F.lidL = blob(m.dark, head, 0.0165, 0.0013, 0.008, 0.04, 0.0195, 0.1105); F.lidR = blob(m.dark, head, 0.0165, 0.0013, 0.008, -0.04, 0.0195, 0.1105);   // soft lid edge
        F.eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.1095, 2, 2), eyeMat('#1e0f1c', false)); F.eyeR = new THREE.Mesh(new THREE.SphereGeometry(0.1095, 2, 2), eyeMat('#1e0f1c', true));
        F.eyeL.scale.set(0.95, 1.1, 1.02); F.eyeR.scale.set(0.95, 1.1, 1.02); head.add(F.eyeL); head.add(F.eyeR);
        F.browPL = new THREE.Mesh(new THREE.SphereGeometry(0.1095, 2, 2), browMat('17120e', 16, false)); F.browPR = new THREE.Mesh(new THREE.SphereGeometry(0.1095, 2, 2), browMat('17120e', 16, true));
        F.browPL.scale.set(0.95, 1.1, 1.02); F.browPR.scale.set(0.95, 1.1, 1.02); head.add(F.browPL); head.add(F.browPR);
        [F.scL, F.scR, F.irL, F.irR, F.hiL, F.hiR, F.skL, F.skR, F.lidL, F.lidR].forEach(o => { o.visible = false; });   // the painted eyes replace the blob eyes
        F.bL = blob(m.hair, head, 0.027, 0.0065, 0.01, 0.04, 0.047, 0.097); F.bR = blob(m.hair, head, 0.027, 0.0065, 0.01, -0.04, 0.047, 0.097);          // brows
        F.lip = blob(m.lip, head, 0.017, 0.0022, 0.008, 0, -0.058, 0.1);               // lips
        F.burnL = blob(m.hair, head, 0.011, 0.028, 0.024, 0.097, 0.012, 0.03); F.burnR = blob(m.hair, head, 0.011, 0.028, 0.024, -0.097, 0.012, 0.03);    // sideburns
        F.hair = blob(m.hair, head, 0.094, 0.07, 0.08, 0, 0.0, -0.04);                // hair under the cap
        // cap / helmet
        const capG = new THREE.Group(); head.add(capG);
        const dome = part(geo.cap, m.cap, capG); dome.position.y = 0.034; dome.scale.set(1, 1.0, 1.05);
        const brim = part(geo.brim, m.cap, capG, false); brim.position.set(0, 0.05, 0.06); brim.rotation.x = -0.14; brim.scale.set(0.95, 1, 1.25);
        const flap = part(new THREE.BoxGeometry(0.03, 0.1, 0.11), m.cap, head, false); flap.position.set(0.115, 0.0, 0.0); flap.visible = false;
        // logo on cap front
        const logoC = canvasOf(64, 64), logoT = new THREE.CanvasTexture(logoC);
        const logo = new THREE.Mesh(new THREE.PlaneGeometry(0.07, 0.07), new THREE.MeshBasicMaterial({ map: logoT, transparent: true }));
        logo.position.set(0, 0.088, 0.113); logo.rotation.x = -0.42; head.add(logo);      // sits on the lower, closer-fitting crown
        // face mask for catcher / umpire
        const mask = part(new THREE.TorusGeometry(0.1, 0.012, 6, 16), m.dark, head, false); mask.position.set(0, -0.005, 0.105); mask.visible = false;

        const guards = [];
        const mkArm = side => {
            const s = side === 'L' ? 1 : -1;
            const sh = new THREE.Group(); sh.position.set(0.235 * s, 0.5, 0); torso.add(sh);
            part(geo.upperArm, m.forearm, sh).scale.set(1.15, 1, 1.15);                  // bare upper arm
            part(geo.sleeve, m.sleeve, sh).scale.set(1.2, 1, 1.2);                          // short sleeve
            const cuff = part(new THREE.TorusGeometry(0.078, 0.01, 8, 18), m.accent, sh, false); cuff.rotation.x = Math.PI / 2; cuff.position.y = -0.18;
            blob(m.sleeve, sh, 0.085, 0.08, 0.085, 0, 0.0, 0);                              // deltoid
            const el = new THREE.Group(); el.position.y = -0.29; sh.add(el);
            const guard = blob(m.dark, el, 0.062, 0.07, 0.062, 0, 0.0, 0); guard.visible = false; guards.push(guard);
            part(geo.foreArm, m.hand === undefined ? m.skin : m.forearm, el).scale.set(1.2, 1, 1.2);
            const hand = new THREE.Group(); hand.position.y = -0.285; el.add(hand);
            blob(m.hand, hand, 0.046, 0.058, 0.042, 0, -0.012, 0);
            const wb = part(new THREE.CylinderGeometry(0.041, 0.039, 0.05, 12).translate(0, -0.235, 0), m.band, el, false);
            return { sh, el, hand };
        };
        const armL = mkArm('L'), armR = mkArm('R');
        const mkLeg = side => {
            const s = side === 'L' ? 1 : -1;
            const hp = new THREE.Group(); hp.position.set(0.105 * s, -0.03, 0); hips.add(hp);
            part(geo.thigh, m.pants, hp).scale.set(1.15, 1, 1.15);
            const kn = new THREE.Group(); kn.position.y = -0.46; hp.add(kn);
            part(geo.shin, m.pants, kn).scale.set(1.12, 1, 1.12);
            part(geo.sock, m.sock, kn, false).scale.set(1.12, 1, 1.12);
            const an = new THREE.Group(); an.position.y = -0.44; kn.add(an);
            blob(m.shoe, an, 0.056, 0.05, 0.15, 0, -0.035, 0.06);
            blob(m.sole, an, 0.058, 0.012, 0.152, 0, -0.078, 0.06);
            return { hp, kn, an };
        };
        const legL = mkLeg('L'), legR = mkLeg('R');

        // glove (left hand) + bat holder + catcher gear
        const gloveG = new THREE.Group(); armL.hand.add(gloveG);
        const gm = part(geo.ball, m.glove, gloveG); gm.scale.set(0.115, 0.14, 0.075); gm.position.set(0, -0.035, 0.05);
        const gm2 = part(geo.ball, m.glove, gloveG); gm2.scale.set(0.075, 0.12, 0.055); gm2.position.set(0.035, 0.05, 0.05);
        const gm3 = part(geo.ball, m.glove, gloveG); gm3.scale.set(0.05, 0.09, 0.045); gm3.position.set(-0.04, 0.045, 0.05);
        gloveG.visible = false;
        const holder = new THREE.Group(); torso.add(holder);
        const batC = canvasOf(64, 256), bg = batC.getContext('2d'), br = seeded(5);
        const wood = bg.createLinearGradient(0, 0, 64, 0); wood.addColorStop(0, '#b8844a'); wood.addColorStop(0.5, '#d4a468'); wood.addColorStop(1, '#b17b43'); bg.fillStyle = wood; bg.fillRect(0, 0, 64, 256);
        for (let i = 0; i < 90; i++) { bg.strokeStyle = 'rgba(90,50,15,' + (0.08 + br() * 0.14) + ')'; bg.lineWidth = 0.6 + br(); bg.beginPath(); const x = br() * 64; bg.moveTo(x, 0); bg.bezierCurveTo(x + 5 * (br() - 0.5), 80, x - 5 * (br() - 0.5), 170, x + 4 * (br() - 0.5), 256); bg.stroke(); }
        bg.fillStyle = '#16161a'; bg.fillRect(0, 196, 64, 60);                      // tape (handle end = bottom of the canvas)
        for (let y = 198; y < 256; y += 5) { bg.fillStyle = 'rgba(255,255,255,0.07)'; bg.fillRect(0, y, 64, 1.5); }
        bg.fillStyle = '#6b1d1d'; bg.fillRect(0, 150, 64, 8);                        // brand band
        m.bat.map = new THREE.CanvasTexture(batC);
        const bat = part(geo.bat, m.bat, holder); holder.visible = false;
        const chest = part(capsuleGeo(0.28, 0.2, 0.17, 18), m.gear, torso); chest.scale.set(1.12, 1, 0.72); chest.position.set(0, 0.43, 0.035); chest.visible = false;      // rounded protector following the chest
        const shinGuardL = part(capsuleGeo(0.26, 0.06, 0.05, 12), m.gear, legL.kn, false); shinGuardL.scale.set(1.2, 1, 0.8); shinGuardL.position.set(0, -0.06, 0.045); shinGuardL.visible = false;
        const shinGuardR = shinGuardL.clone(); legR.kn.add(shinGuardR);
        // jersey number plate on the back
        const numC = canvasOf(128, 128), numT = new THREE.CanvasTexture(numC);
        const num = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.3), new THREE.MeshBasicMaterial({ map: numT, transparent: true }));
        num.position.set(0, 0.33, -0.178); num.rotation.y = Math.PI; torso.add(num); num.visible = false;

        const p = { F, kind, root, hips, torso, head, armL, armR, guards, legL, legR, mats: m, jerseyC, jerseyT, pantsC, pantsT, capG, flap, mask, logoC, logoT, numC, numT, num, gloveG, holder, bat, chest, shinGuardL, shinGuardR, brim, belt, fade: 1, teamKey: '' };
        p.allMats = Object.values(m);
        root.traverse(o => { if (o.isMesh) o.frustumCulled = true; });
        scene.add(root);
        return p;
    }

    // ───────── sculpted player (model/player.glb, built by model/build_player.py) ─────────
    // One rigged mesh for every team's players. The procedural joint groups stay the animation source: every frame their
    // rotations are copied onto the GLB bones, the old body meshes are hidden, and glove / bat move to the new hands.
    // Brothers wear the model's own sculpted uniform; every other team gets its colours, and its jersey / pants artwork
    // through the model's UVs (same layout as the procedural uniform textures), plus cap-logo and back-number decals.
    const GLB = { tpl: null, info: null, order: null, enabled: true, decal: {} };
    const GLB_NATIVE = { Brothers: true };
    const GLB_KINDS = { field: true, pitcher: true, batter: true, runner: true, catcher: true, ump: true };
    const GLB_SKIN = new THREE.Color('#EDB48C');
    function glbPeople() { return actors.fielders ? [...actors.fielders, actors.pitcher, actors.catcher, actors.umpire, actors.batter, ...actors.extras].filter(Boolean) : []; }
    function loadPlayerGLB() {
        if (!THREE.GLTFLoader || !THREE.SkeletonUtils) { console.warn('GLTFLoader / SkeletonUtils missing: keeping the procedural players'); return; }
        new THREE.GLTFLoader().load('model/player.glb?v=20261125q', g => {
            const tpl = g.scene; tpl.updateMatrixWorld(true);
            let sk = null; tpl.traverse(o => { if (o.isSkinnedMesh && !sk) sk = o; });
            if (!sk) return;
            const by = {}; sk.skeleton.bones.forEach(b => { by[b.name] = b; });
            const wq = o => o.getWorldQuaternion(new THREE.Quaternion());     // the template sits at the origin, so world = model space
            const order = [], visit = b => { order.push(b.name); b.children.forEach(c => { if (c.isBone) visit(c); }); };
            sk.skeleton.bones.filter(b => !(b.parent && b.parent.isBone)).forEach(visit);
            const DOWN = new THREE.Vector3(0, -1, 0), info = {};
            order.forEach(n => {
                const b = by[n], q0 = wq(b), par = b.parent && b.parent.isBone ? b.parent.name : null;
                const it = { rest: b.quaternion.clone(), par, parQ: par ? null : wq(b.parent), adj: q0.clone(), pos: b.position.clone() };
                if (/(Arm|Hand|Leg)$/.test(n)) {      // the procedural rest pose has the limbs hanging straight down; the model is in an A-pose
                    const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(q0).normalize();
                    it.adj = new THREE.Quaternion().setFromUnitVectors(dir, DOWN).multiply(q0);
                }
                if (/Hand$/.test(n)) {      // the hand's own frame at rest: finger direction (bone +y) and palm normal (toward the body)
                    const d0 = new THREE.Vector3(0, 1, 0).applyQuaternion(q0).normalize();
                    const n0 = new THREE.Vector3(n.startsWith('Left') ? -1 : 1, 0, 0); n0.addScaledVector(d0, -n0.dot(d0)).normalize();
                    const iq = q0.clone().invert(), dL = d0.clone().applyQuaternion(iq), nL = n0.clone().applyQuaternion(iq);
                    it.handL = new THREE.Matrix4().makeBasis(dL, nL, dL.clone().cross(nL));
                }
                if (/(Fingers|FingersTip|Thumb)$/.test(n)) {      // fingers curl toward the palm: about the model's front-back axis, in the bone's own frame
                    it.curlAx = new THREE.Vector3(0, 0, 1).applyQuaternion(q0.clone().invert()).normalize();
                    it.curlS = n.startsWith('Left') ? -1 : 1;
                    it.curlA = n.endsWith('Thumb') ? [0.2, 0.85] : n.endsWith('Tip') ? [0.3, 1.5] : [0.25, 1.25];      // [relaxed, round the handle]
                }
                info[n] = it;
            });
            // decal anchors for other teams: the cap logo spot and the back-number spot, stored in their bones' space
            const anchor = (matName, bone, keep, size, facing) => {
                const c = new THREE.Vector3(), nrm = new THREE.Vector3(); let k = 0;
                tpl.traverse(o => {
                    if (!o.isMesh || o.material.name !== matName) return;
                    const P = o.geometry.attributes.position, N = o.geometry.attributes.normal;
                    for (let i = 0; i < P.count; i++) { if (!keep(P.getX(i), P.getY(i), P.getZ(i))) continue; c.x += P.getX(i); c.y += P.getY(i); c.z += P.getZ(i); nrm.x += N.getX(i); nrm.y += N.getY(i); nrm.z += N.getZ(i); k++; }
                });
                if (!k) return null;
                c.divideScalar(k); nrm.copy(facing).normalize();      // extruded lettering has normals every way, so the facing is given
                const o = new THREE.Object3D(); o.position.copy(c).addScaledVector(nrm, 0.006); o.lookAt(o.position.clone().add(nrm)); o.updateMatrix();
                return { m: new THREE.Matrix4().copy(by[bone].matrixWorld).invert().multiply(o.matrix), bone, size };
            };
            GLB.decal.cap = anchor('cap_logo', 'Head', () => true, 0.1, new THREE.Vector3(0, 0.45, 1));
            GLB.decal.back = anchor('letter', 'Chest', (x, y, z) => z < -0.05, 0.26, new THREE.Vector3(0, 0, -1));
            GLB.tpl = tpl; GLB.info = info; GLB.order = order;
            glbPeople().forEach(p => { if (p.wantGLB) { p.wantGLB = false; p.teamKey = ''; } });      // re-dress on the next frame with the model
        }, undefined, e => console.warn('player.glb failed to load, keeping the procedural players', e));
    }
    function buildGLB(p) {
        const group = THREE.SkeletonUtils.clone(GLB.tpl), bones = {}, mats = {}, meshes = {};
        const OFFS = { sleeve: -4, jersey_seam: -3, accent: -3, jersey_under: -2 };      // the sleeve, its trim and the under-layer sit on the jersey's surface: without this they z-fight at the shoulder and look like tears in the shirt
        const cl = m => { if (mats[m.name]) return mats[m.name]; const c = m.clone(); if (OFFS[m.name]) { c.polygonOffset = true; c.polygonOffsetFactor = OFFS[m.name]; c.polygonOffsetUnits = OFFS[m.name]; } return mats[m.name] = c; };
        group.traverse(o => {
            if (o.isMesh) { o.castShadow = true; o.frustumCulled = false; o.material = cl(o.material); (meshes[o.material.name] = meshes[o.material.name] || []).push(o); }
            if (o.isBone) bones[o.name] = o;
        });
        group.visible = false; p.root.add(group);
        const orig = {}; Object.values(mats).forEach(m => { orig[m.name] = { color: m.color.clone(), map: m.map, rough: m.roughness, metal: m.metalness }; p.allMats.push(m); });
        const decals = {};
        [['cap', p.logoT], ['back', p.numT]].forEach(([k, tex]) => {
            const d = GLB.decal[k]; if (!d) return;
            const dm = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
            const me = new THREE.Mesh(new THREE.PlaneGeometry(d.size, d.size), dm);
            d.m.decompose(me.position, me.quaternion, me.scale); me.visible = false; bones[d.bone].add(me); decals[k] = me; p.allMats.push(dm);
        });
        const map = { Hips: p.hips, Spine: p.torso, Head: p.head,
            LeftArm: p.armL.sh, LeftForeArm: p.armL.el, LeftHand: p.armL.hand, RightArm: p.armR.sh, RightForeArm: p.armR.el, RightHand: p.armR.hand,
            LeftUpLeg: p.legL.hp, LeftLeg: p.legL.kn, LeftFoot: p.legL.an, RightUpLeg: p.legR.hp, RightLeg: p.legR.kn, RightFoot: p.legR.an };
        const mq = {}; GLB.order.forEach(n => { mq[n] = new THREE.Quaternion(); });
        p.glb = { group, bones, mats, meshes, orig, decals, map, mq, on: false, hidden: new Set() };
        if (p.kind === 'catcher' || p.kind === 'ump') glbGear(p);
    }
    // catcher's gear (helmet, cage mask, chest protector, shin guards) and the umpire's mask / padded chest, on the model's bones
    function glbGear(p) {
        const g = p.glb, B = g.bones, cat = p.kind === 'catcher';
        const gear = std(cat ? 0x1a2238 : 0x15181f, { roughness: cat ? 0.32 : 0.8, metalness: cat ? 0.12 : 0, envMapIntensity: cat ? 1.2 : 0.4 });
        const pad = std(0x3a2a20, { roughness: 0.75 }), iron = std(0x111114, { roughness: 0.35, metalness: 0.6, envMapIntensity: 1.1 });
        p.allMats.push(gear, pad, iron); g.gearMat = gear;
        const add = (geo, mat, bone, x, y, z) => { const me = new THREE.Mesh(geo, mat); me.position.set(x, y, z); me.castShadow = true; me.frustumCulled = false; B[bone].add(me); return me; };
        // cage mask: bars bent round the face, a padded rim, vertical bars down the middle and sides (Head bone: y up, z forward)
        const arc = (r, y, a0, a1) => new THREE.CatmullRomCurve3(Array.from({ length: 9 }, (_, i) => { const a = a0 + (a1 - a0) * i / 8; return new THREE.Vector3(r * Math.sin(a), y, r * Math.cos(a) * 0.95); }));
        const bar = (curve, rad) => new THREE.TubeGeometry(curve, 24, rad, 6, false);
        [[0.17, 0.16, 1.25], [0.178, 0.1, 1.1], [0.176, 0.045, 1.05], [0.165, -0.01, 0.95], [0.14, -0.06, 0.75]].forEach(([r, y, a], i) => add(bar(arc(r, y, -a, a), i === 0 ? 0.011 : 0.0065), i === 0 ? pad : iron, 'Head', 0, 0, -0.005));
        [-0.42, 0, 0.42].forEach(a => add(bar(new THREE.CatmullRomCurve3([[0.175, 0.16], [0.18, 0.1], [0.176, 0.045], [0.165, -0.01], [0.14, -0.06]].map(([r, y]) => new THREE.Vector3(r * Math.sin(a) * (a ? 1 : 1), y, r * Math.cos(a) * 0.95))), 0.006), iron, 'Head', 0, 0, -0.005));
        [-1, 1].forEach(s => { const sp = add(new THREE.SphereGeometry(0.03, 10, 8), pad, 'Head', s * 0.15, 0.06, 0.05); sp.scale.set(0.6, 1.6, 1); });      // side pads by the ears
        const chin = add(new THREE.SphereGeometry(0.04, 12, 8), pad, 'Head', 0, -0.045, 0.1); chin.scale.set(1.3, 0.6, 0.9);
        // skull-cap helmet (team colour for the catcher, black for the umpire): a cap's bill would poke through the mask
        const helm = add(new THREE.SphereGeometry(0.152, 24, 14, 0, Math.PI * 2, 0, Math.PI * 0.52), cat ? gear : iron, 'Head', 0, 0.13, -0.012); helm.scale.set(1, 0.92, 1.06);
        if (cat) {
            // chest protector: a padded shell round the front of the chest with quilted channels, shoulder flaps
            const qc = canvasOf(128, 128), q = qc.getContext('2d'); q.fillStyle = '#fff'; q.fillRect(0, 0, 128, 128);
            q.fillStyle = 'rgba(0,0,0,0.28)'; for (let x = 10; x < 128; x += 18) q.fillRect(x, 0, 2, 128); q.fillRect(0, 60, 128, 2);
            const qt = new THREE.CanvasTexture(qc); qt.anisotropy = maxAniso;
            const vest = std(0xffffff, { roughness: 0.55, map: qt, side: THREE.DoubleSide }); p.allMats.push(vest); g.vestMat = vest;
            const shell = add(new THREE.CylinderGeometry(0.205, 0.215, 0.46, 28, 1, true, -1.35, 2.7), vest, 'Chest', 0, -0.01, -0.005); shell.scale.set(1.05, 1, 0.72);
            const neck = add(new THREE.TorusGeometry(0.17, 0.022, 8, 24, Math.PI * 0.9), gear, 'Chest', 0, 0.22, 0.0); neck.rotation.set(Math.PI / 2, 0, Math.PI * 0.05); neck.scale.set(1.05, 0.62, 1);
            [-1, 1].forEach(s => { const sh = add(new THREE.SphereGeometry(0.085, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2), vest, 'Chest', s * 0.2, 0.17, 0.0); sh.scale.set(1, 0.55, 1.15); });
            // shin guards with knee caps (Leg bone: +y runs down the shin, -z is the front)
            ['LeftLeg', 'RightLeg'].forEach(n => {
                const sg = add(new THREE.CylinderGeometry(0.085, 0.07, 0.42, 18, 1, true, Math.PI - 1.45, 2.9), gear, n, 0, 0.24, -0.008); sg.material = gear; sg.scale.set(1, 1, 1.05);
                gear.side = THREE.DoubleSide;
                const kc = add(new THREE.SphereGeometry(0.07, 14, 10), gear, n, 0, 0.01, -0.05); kc.scale.set(1, 1.1, 0.7);
                const ft = add(new THREE.SphereGeometry(0.06, 12, 8), gear, n, 0, 0.44, -0.07); ft.scale.set(0.9, 0.5, 0.8);
            });
        } else {
            // umpire: padded chest under the shirt, so the shirt front puffs out
            const shell = add(new THREE.CylinderGeometry(0.2, 0.21, 0.4, 28, 1, true, -1.2, 2.4), gear, 'Chest', 0, 0.02, 0.012); shell.scale.set(1.04, 1, 0.78);
            gear.side = THREE.DoubleSide;
        }
    }
    // uniform colours / artwork for this team (Brothers keep the model's own sculpted uniform)
    function glbDress(p, team, opts) {
        const g = p.glb, M = g.mats, P = p.mats;
        Object.values(M).forEach(m => { const o = g.orig[m.name]; m.color.copy(o.color); if (m.map !== o.map) { m.map = o.map; m.needsUpdate = true; } m.roughness = o.rough; m.metalness = o.metal; });
        Object.values(g.meshes).forEach(list => list.forEach(me => { me.visible = true; }));
        Object.values(g.decals).forEach(d => { d.visible = false; });
        const show = (name, on) => (g.meshes[name] || []).forEach(me => { me.visible = on; });
        const col = (name, c) => { if (M[name]) M[name].color.copy(c); };
        const tex = (name, t) => { if (M[name]) { M[name].color.set(0xffffff); if (M[name].map !== t) { M[name].map = t; M[name].needsUpdate = true; } } };
        if (!GLB_NATIVE[team.name]) {
            p.pantsT.wrapS = THREE.RepeatWrapping; p.pantsT.needsUpdate = true;
            tex('jersey', p.jerseyT); tex('pants', p.pantsT);
            const jc = P.sleeve.color, pc = new THREE.Color(p._pantsHex || '#f3f3f6'), pipe = new THREE.Color(p._pipe || '#ffffff');
            ['sleeve', 'jersey_under'].forEach(n => col(n, jc)); col('jersey_seam', jc.clone().multiplyScalar(0.88));
            ['pants_under', 'pants_cuff', 'belt_loop'].forEach(n => col(n, pc));
            ['accent', 'placket'].forEach(n => col(n, P.accent.color));
            col('cap', P.cap.color); col('seam', P.cap.color.clone().multiplyScalar(0.6));
            col('bill_piping', P.pipe ? P.pipe.color : pipe); col('sock', P.sock.color); col('sock_stripe', pipe);
            col('belt', P.dark.color); col('shoe', P.shoe.color);
            show('leg_piping', false); show('letter', false); show('cap_logo', false);      // the team artwork draws its own piping; logo and number come as decals
            if (g.decals.cap) g.decals.cap.visible = true;
            if (g.decals.back) g.decals.back.visible = p.num.visible;
        }
        if (M.cap) { M.cap.roughness = P.cap.roughness; M.cap.metalness = P.cap.metalness; }      // batting helmet: glossy shell
        if (p.kind === 'catcher' || p.kind === 'ump') { ['cap', 'seam', 'bill_piping', 'cap_logo'].forEach(n => show(n, false)); if (g.decals.cap) g.decals.cap.visible = false; }      // helmet + mask instead of the cap
        if (p.kind === 'catcher') {
            const c1 = new THREE.Color(team.c1 || '#1a2238'), dark = new THREE.Color(team.c2 && lum(team.c2) < 0.35 ? team.c2 : '#1b1f2a');
            g.gearMat.color.copy(lum(team.c1 || '#000') > 0.75 ? dark : c1);
            if (g.vestMat) g.vestMat.color.copy(lum(team.c1 || '#000') > 0.75 ? dark : c1).lerp(new THREE.Color('#15171d'), 0.35);
        }
        const tone = new THREE.Color(p.skinColor || 0xe0ac84), r = [tone.r / GLB_SKIN.r, tone.g / GLB_SKIN.g, tone.b / GLB_SKIN.b];      // this player's skin tone relative to the model's own
        ['skin', 'face'].forEach(k => { const m = M[k], b = g.orig[k] && g.orig[k].color; if (m && b) m.color.setRGB(b.r * r[0], b.g * r[1], b.b * r[2]); });
    }
    function glbKeep(p, o) {      // meshes that stay visible over the sculpted body: the model itself, glove, bat, contact shadow
        for (let x = o; x && x !== p.root; x = x.parent) if (x === p.glb.group || x === p.gloveG || x === p.holder) return true;
        return o.parent === p.root && o !== p.glb.group;
    }
    function glbHide(p) { p.root.traverse(o => { if (o.isMesh && o.visible && !glbKeep(p, o)) { o.visible = false; p.glb.hidden.add(o); } }); }      // also run every frame: game code turns some parts back on (the batter's elbow guard)
    function setGLB(p, on, team, opts) {
        if (on && !GLB.tpl) { p.wantGLB = true; return; }       // applied once the file arrives
        if (!on) p.wantGLB = false;
        if (on && !p.glb) buildGLB(p);
        if (!p.glb) return;
        if (on) {
            if (!p.glb.on) { p.glb.on = true; p.glb.group.visible = true; }
            glbHide(p); glbDress(p, team, opts || {});
        } else if (p.glb.on) {
            p.glb.on = false; p.glb.group.visible = false;
            p.glb.hidden.forEach(o => { o.visible = true; }); p.glb.hidden.clear();
            p.armL.hand.position.set(0, -0.285, 0); p.armR.hand.position.set(0, -0.285, 0);
        }
    }
    const _gq = new THREE.Quaternion(), _gw = new THREE.Vector3(), _gp = new THREE.Vector3(), _gd = new THREE.Vector3();
    function rootQ(o, root, out) { out.identity(); for (let x = o; x && x !== root; x = x.parent) out.premultiply(x.quaternion); return out; }
    function syncGLB(p) {
        const g = p.glb, I = GLB.info;
        glbHide(p);
        for (const n of GLB.order) {
            const it = I[n], b = g.bones[n], parQ = it.par ? g.mq[it.par] : it.parQ, src = g.map[n];
            if (src) { rootQ(src, p.root, g.mq[n]).multiply(it.adj); b.quaternion.copy(_gq.copy(parQ).invert().multiply(g.mq[n])); }
            else g.mq[n].copy(parQ).multiply(it.rest);
        }
        // the old rig folds the elbow further than the model's thicker arm can, so the forearm sinks into the sleeve: open it up
        ['Left', 'Right'].forEach(s => {
            const ab = g.bones[s + 'Arm'], fb = g.bones[s + 'ForeArm']; if (!ab || !fb) return;
            ab.updateWorldMatrix(true, false);
            const aq = ab.getWorldQuaternion(new THREE.Quaternion()), fq = aq.clone().multiply(fb.quaternion);
            const ad = new THREE.Vector3(0, 1, 0).applyQuaternion(aq), fd = new THREE.Vector3(0, 1, 0).applyQuaternion(fq);
            const flex = ad.angleTo(fd), MAXF = 2.06;      // about 118 degrees
            if (flex <= MAXF) return;
            const ax = ad.clone().cross(fd); if (ax.lengthSq() < 1e-8) return; ax.normalize();
            fq.premultiply(_gq.setFromAxisAngle(ax, MAXF - flex));
            fb.quaternion.copy(aq.invert().multiply(fq));
        });
        const grip = p.holder && p.holder.visible ? 1 : 0;      // wrapped round the bat handle (two joints), or loosely curled
        for (const n of GLB.order) { const it = I[n]; if (it.curlAx) g.bones[n].quaternion.copy(it.rest).multiply(_gq.setFromAxisAngle(it.curlAx, it.curlS * it.curlA[grip])); }
        const bd = p.build || BUILD0, wide = bd.w * (p.hips.scale.x || 1);      // this player's height and build (+ a heavy pitcher's girth)
        g.group.scale.setScalar(bd.h);
        if (g.bones.Spine) g.bones.Spine.scale.set(wide, 1, wide * bd.d);
        if (g.bones.Chest) g.bones.Chest.scale.set(bd.sh, 1, 1);
        if (g.bones.Head) g.bones.Head.scale.set((bd.hx || 1) / (wide * bd.sh), bd.hy || 1, (bd.hx || 1) / (wide * bd.d));      // keep the head its own size (and shape)
        if (g.mats.hair && g.hairHex !== bd.hair) { g.hairHex = bd.hair; g.mats.hair.color.set(bd.hair); }
        if (g.mats.iris_out && g.irisHex !== bd.iris) { g.irisHex = bd.iris; if (bd.iris) g.mats.iris_out.color.set(bd.iris); else g.mats.iris_out.color.copy(g.orig.iris_out.color); }
        const hb = g.bones.Hips; hb.position.copy(I.Hips.pos); hb.position.y += (p.hips.position.y - HIP_Y) * 1.0;      // crouch (the model legs are about as long as the old rig)
        p.root.updateWorldMatrix(true, true);
        // glove and bat follow the model's hands: move each procedural hand onto the sculpted wrist
        _gd.set(0, 0, 0);
        [[p.armL, 'LeftHand'], [p.armR, 'RightHand']].forEach(([arm, bn]) => {
            g.bones[bn].getWorldPosition(_gw); arm.el.localToWorld(_gp.set(0, -0.285, 0));
            _gd.add(_gp.sub(_gw).negate().multiplyScalar(0.5));
            arm.hand.position.copy(arm.el.worldToLocal(_gp.copy(_gw)));
        });
        if (p.holder.visible) { p.holder.getWorldPosition(_gw).add(_gd); p.holder.position.copy(p.holder.parent.worldToLocal(_gw)); glbGrip(p); }
    }
    // two-bone reach: shoulder -> elbow -> wrist onto the old rig's hand point, elbow kept on its current side and never folded past ~118 degrees
    const _rS = new THREE.Vector3(), _rE = new THREE.Vector3(), _rW = new THREE.Vector3(), _rT = new THREE.Vector3(), _rU = new THREE.Vector3(), _rV = new THREE.Vector3();
    function aimBone(bone, from, to) {      // turn bone (world) so its +y runs from 'from' to 'to'
        bone.parent.updateWorldMatrix(true, false);
        const wq = bone.getWorldQuaternion(new THREE.Quaternion());
        const cur = new THREE.Vector3(0, 1, 0).applyQuaternion(wq), want = to.clone().sub(from).normalize();
        wq.premultiply(new THREE.Quaternion().setFromUnitVectors(cur, want));
        bone.quaternion.copy(bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(wq));
        bone.updateWorldMatrix(false, false);
    }
    // turn both palms onto the bat handle (thumbs toward the barrel), then slide the bat so the handle sits in the palms
    const _ga = new THREE.Vector3(), _gf = new THREE.Vector3(), _gn = new THREE.Vector3(), _gm = new THREE.Vector3(), _gt = new THREE.Vector3();
    const _gQ = new THREE.Quaternion(), _gM = new THREE.Matrix4(), _gW = new THREE.Matrix4();
    // batter's grip: both palms stacked on the handle just above the knob, fingers round it, the bat keeps the animation's direction.
    // Each pass turns the hands square-ish across the handle, works out exactly where each wrist must be for its palm to sit on
    // the handle, and swings the arm there (two-bone, elbow on its own side, never folded past ~118 degrees).
    function armTo(r, T, bat, body) {
        const U = T.clone().sub(r.S); let D = U.length(); if (D < 1e-4) return; U.divideScalar(D);
        D = Math.min(D, r.L1 + r.L2 - 1e-3);
        const along = (r.L1 * r.L1 - r.L2 * r.L2 + D * D) / (2 * D), up = Math.sqrt(Math.max(0, r.L1 * r.L1 - along * along));
        const W = r.S.clone().addScaledVector(U, D), C = r.S.clone().addScaledVector(U, along);
        const cur = r.fb.getWorldPosition(new THREE.Vector3()).sub(r.S); cur.addScaledVector(U, -cur.dot(U));
        const e1 = cur.lengthSq() > 1e-8 ? cur.normalize() : new THREE.Vector3(0, -1, 0).addScaledVector(U, U.y).normalize(), e2 = U.clone().cross(e1);
        // elbow on the circle round the shoulder-wrist line: forearm as square to the bat as it will go, elbow not up past the shoulder,
        // not buried in the chest, and not far from where it already is (so it doesn't jump between frames)
        let best = null, bs = 1e9; const E = new THREE.Vector3(), side = new THREE.Vector3(), fd = new THREE.Vector3();
        for (let k = 0; k < 36; k++) {
            const t = k / 36 * Math.PI * 2;
            side.copy(e1).multiplyScalar(Math.cos(t)).addScaledVector(e2, Math.sin(t));
            E.copy(C).addScaledVector(side, up);
            let sc = 0.3 * (1 - Math.cos(t));
            if (bat) { fd.copy(W).sub(E).normalize(); sc += 1.4 * Math.abs(fd.dot(bat)); }
            sc += 4 * Math.max(0, E.y - r.S.y + 0.02);
            if (body) { const hx = E.x - body.x, hz = E.z - body.z; sc += 6 * Math.max(0, 0.2 - Math.sqrt(hx * hx + hz * hz)); }
            if (sc < bs) { bs = sc; best = E.clone(); }
        }
        aimBone(r.ab, r.S, best);
        aimBone(r.fb, r.fb.getWorldPosition(new THREE.Vector3()), W);
    }
    const PALM_D = 0.07, PALM_N = 0.028;      // palm centre from the wrist: along the hand, and out of the palm to the handle's axis
    function glbGrip(p) {
        const g = p.glb, I = GLB.info, sides = ['Left', 'Right'];
        p.holder.updateWorldMatrix(true, false);
        const o = p.holder.getWorldPosition(new THREE.Vector3());
        const a = new THREE.Vector3(0, 1, 0).applyQuaternion(p.holder.getWorldQuaternion(new THREE.Quaternion())).normalize();
        const pl = p.armL.el.localToWorld(new THREE.Vector3(0, -0.285, 0)).sub(o).dot(a), pr = p.armR.el.localToWorld(new THREE.Vector3(0, -0.285, 0)).sub(o).dot(a);
        const body = p.root.getWorldPosition(new THREE.Vector3());
        const H = {};
        for (const s of sides) {
            const ab = g.bones[s + 'Arm'], fb = g.bones[s + 'ForeArm'], hb = g.bones[s + 'Hand'], it = I[s + 'Hand'];
            if (!ab || !fb || !hb || !it.handL) return;
            const S = ab.getWorldPosition(new THREE.Vector3()), E = fb.getWorldPosition(new THREE.Vector3()), W = hb.getWorldPosition(new THREE.Vector3());
            const bottom = (s === 'Left') === (pl < pr);
            H[s] = { ab, fb, hb, it, S, L1: S.distanceTo(E), L2: E.distanceTo(W), P: o.clone().addScaledVector(a, bottom ? 0.05 : 0.135), d: new THREE.Vector3(), n: new THREE.Vector3(), f: new THREE.Vector3() };
        }
        const frame = h => {      // hand frame from the forearm direction h.f (settled below): fingers across the handle, a little along the forearm
            h.d.copy(h.f).addScaledVector(a, -h.f.dot(a)); if (h.d.lengthSq() < 1e-6) h.d.copy(h.f); h.d.normalize();
            h.d.multiplyScalar(0.7).addScaledVector(h.f, 0.3).normalize();      // diagonal across the fingers, wrist only gently cocked
            if (h === H.Left) h.n.copy(h.d).cross(a); else h.n.copy(a).cross(h.d);      // palm toward the handle, thumbs toward the barrel
            h.n.normalize();
        };
        const wristFor = h => h.P.clone().addScaledVector(h.d, -PALM_D).addScaledVector(h.n, -PALM_N);
        // too close to the shoulder for the arm to fold that far: carry the whole grip straight out
        const v = new THREE.Vector3();
        for (const s of sides) {
            const h = H[s]; h.f.copy(h.P).sub(h.S).normalize(); frame(h);
            const Dmin = Math.sqrt(h.L1 * h.L1 + h.L2 * h.L2 - 2 * h.L1 * h.L2 * Math.cos(Math.PI - 2.06)) + 0.01;
            const d = wristFor(h).sub(h.S), need = Dmin - d.length();
            if (need > 0 && need * need > v.lengthSq()) v.copy(d.normalize()).multiplyScalar(need);
        }
        sides.forEach(s => H[s].P.add(v));
        // the hand follows the forearm and the forearm follows where the hand must go: settle the two together (damped, converges in a few passes)
        const fa = new THREE.Vector3();
        for (const s of sides) H[s].f.copy(H[s].P).sub(H[s].S).normalize();
        for (let pass = 0; pass < 10; pass++) for (const s of sides) {
            const h = H[s]; frame(h); armTo(h, wristFor(h), a, body);
            fa.set(0, 1, 0).applyQuaternion(h.fb.getWorldQuaternion(_gQ));
            if (pass < 9) h.f.multiplyScalar(0.5).addScaledVector(fa, 0.5).normalize();
        }
        const pc = {};
        for (const s of sides) {      // turn each hand onto its frame, and note where its palm actually ended up
            const h = H[s]; frame(h);
            _gW.makeBasis(h.d, h.n, _gt.copy(h.d).cross(h.n));
            _gM.copy(h.it.handL).transpose(); _gW.multiply(_gM);
            _gQ.setFromRotationMatrix(_gW);
            h.hb.quaternion.copy(h.fb.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(_gQ));
            pc[s] = h.hb.getWorldPosition(new THREE.Vector3()).addScaledVector(h.d, PALM_D).addScaledVector(h.n, PALM_N);
        }
        // bat: the animation's direction, through the middle of the two palms, knob just under the bottom hand
        const low = (pl < pr) ? 'Left' : 'Right';
        _gm.copy(pc.Left).add(pc.Right).multiplyScalar(0.5);
        _gm.addScaledVector(a, pc[low].clone().sub(_gm).dot(a) - 0.045);
        p.holder.position.copy(p.holder.parent.worldToLocal(_gm));
    }

    function setFade(p, a) {
        if (Math.abs(p.fade - a) < 0.005) return;
        p.fade = a;
        const t = a < 0.995;
        p.allMats.forEach(mt => { mt.transparent = t; mt.opacity = a; mt.depthWrite = !t; mt.needsUpdate = true; });
    }

    // team-specific uniform looks; anything not listed falls back to the generic colour-based style
    // ── "fancy" model upgrade (prototype on the pitcher): curved cap with piping, black leather glove, shaded face ──
    // team-specific look (only teams listed here get these colours / wordmark; everyone else keeps their own)
    const FANCY_TEAMS = { Brothers: { cap: '#14224a', ink: '#14224a', trim: '#ffd34a' } };
    // short hair: a thin shell just outside the skull below the cap, with a natural hairline (replaces the old hair ball, which poked through the skull in ragged patches)
    function addHair(p) {
        if (p.F && !p.F.hairShell) { p.F.burnL.visible = p.F.burnR.visible = false; p.F.hair.visible = false;      // the old hair ball fought the skull surface and showed as ragged black patches from the side
            // short hair: a thin shell just outside the skull, round the back and sides below the cap, down to the nape
            const hg = new THREE.SphereGeometry(0.108 * 1.03, 48, 18, Math.PI * 1.5 - 2.05, 4.1, 0.85, 1.12), hp = hg.attributes.position, HR = 0.108 * 1.03;
            for (let i = 0; i < hp.count; i++) {      // natural hairline: lowest at the nape, curving up to above the ears (a flat cut read as a helmet)
                const x = hp.getX(i), y = hp.getY(i), z = hp.getZ(i), a = Math.abs(Math.atan2(x, -z));      // angle from the back of the head
                const yMin = a <= 1.45 ? -0.046 + 0.046 * (a / 1.45) ** 2 : a <= 1.78 ? -0.032 + 0.032 * Math.max(0, (1.6 - a) / 0.15) : -0.032 + 0.075 * Math.min(1, (a - 1.78) / 0.27);   // nape, then a sideburn in front of the ear, then the temple
                if (y < yMin) { const k = Math.sqrt(Math.max(0, HR * HR - yMin * yMin)) / Math.max(1e-6, Math.hypot(x, z)); hp.setXYZ(i, x * k, yMin, z * k); }
            }
            hg.computeVertexNormals();
            const hs = new THREE.Mesh(hg, p.mats.hair); hs.scale.set(0.95, 1.1, 1.02); p.head.add(hs); p.F.hairShell = hs; }
    }
    let capTex = null;
    function upgradePerson(p, withCap = true) {
        const m = p.mats, head = p.head, capG = p.capG;
        p.fancy = true;
        const ball = (mat, parent, sx, sy, sz, x, y, z) => { const me = new THREE.Mesh(geo.ball, mat); me.scale.set(sx, sy, sz); me.position.set(x, y, z); parent.add(me); return me; };
        if (withCap) {
        // ── structured six-panel baseball cap, built from scratch ──
        // crown: higher, near-vertical front panels sloping to a lower back, flat-ish top (a superellipse profile, not a ball);
        // bill: grows out of the crown's front edge, a rounded D shape with a gentle down-curve, thin, with rows of stitching.
        // Both share one fabric texture: panel seams, eyelets and weave for the crown (left 3/4), stitching for the bill (right 1/4).
        capG.children[0].visible = false; p.brim.visible = false;
        const RX = 0.110, RZ = 0.120, YF = 0.052, YB = 0.014, YT = 0.162, PW = 2.6;
        const yb = ph => YF + (YB - YF) * (1 - Math.cos(ph)) / 2;                         // band line: forehead in front, lower at the back
        const sOf = t => Math.pow(Math.max(0, 1 - Math.pow(t, PW)), 1 / PW);              // squarish crown profile
        const zc = t => -0.014 * t * t;                                                   // top sits a little back: upright front, sloping back
        const crownPt = (ph, t) => { const sc = sOf(t); return [RX * sc * Math.sin(ph), yb(ph) + (YT - yb(ph)) * t, RZ * sc * Math.cos(ph) + zc(t)]; };
        const NU = 60, NT = 18, cp = [], cu = [], ci = [];
        for (let k = 0; k <= NT; k++) for (let i = 0; i <= NU; i++) { const ph = -Math.PI + 2 * Math.PI * i / NU, t = k / NT; cp.push(...crownPt(ph, t)); cu.push(0.75 * i / NU, t); }
        for (let k = 0; k < NT; k++) for (let i = 0; i < NU; i++) { const a = k * (NU + 1) + i, b = a + 1, c = a + NU + 1, d = c + 1; ci.push(a, b, c, b, d, c); }
        const cg = new THREE.BufferGeometry(); cg.setAttribute('position', new THREE.Float32BufferAttribute(cp, 3)); cg.setAttribute('uv', new THREE.Float32BufferAttribute(cu, 2)); cg.setIndex(ci); cg.computeVertexNormals();
        const crown = new THREE.Mesh(cg, m.cap); crown.castShadow = true; capG.add(crown);
        // bill
        const A = 1.0, L = 0.084, TH = 0.004, nu = 40, nv = 10;
        const billPt = (u, v) => {
            const ph = u * A, b = crownPt(ph, 0), reach = L * Math.pow(Math.cos(u * Math.PI / 2), 0.38);
            return [b[0] * (1 + 0.07 * v), b[1] + 0.002 - 0.004 * v - 0.014 * v * v - 0.028 * u * u * Math.pow(v, 1.3), b[2] * 0.995 + reach * v];      // pitched down a touch and bending further down toward the tip, as a worn-in bill does
        };
        const bpos = [], buv = [], bidx = [], rows = nv + 1, cols = nu + 1;
        for (let sh = 0; sh < 2; sh++) for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
            const q = billPt(-1 + 2 * i / nu, j / nv); bpos.push(q[0], q[1] - sh * TH, q[2]);
            if (sh === 0) buv.push(0.76 + 0.23 * i / nu, 0.04 + 0.92 * j / nv); else buv.push(0.755, 0.02);      // underside: plain fabric
        }
        const at = (sh, j, i) => sh * rows * cols + j * cols + i;
        for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
            bidx.push(at(0, j, i), at(0, j + 1, i), at(0, j, i + 1), at(0, j, i + 1), at(0, j + 1, i), at(0, j + 1, i + 1));
            bidx.push(at(1, j, i), at(1, j, i + 1), at(1, j + 1, i), at(1, j, i + 1), at(1, j + 1, i + 1), at(1, j + 1, i));
        }
        for (let i = 0; i < nu; i++) bidx.push(at(0, nv, i), at(1, nv, i), at(0, nv, i + 1), at(0, nv, i + 1), at(1, nv, i), at(1, nv, i + 1));      // front edge
        for (const i of [0, nu]) for (let j = 0; j < nv; j++) bidx.push(at(0, j, i), at(1, j, i), at(0, j + 1, i), at(0, j + 1, i), at(1, j, i), at(1, j + 1, i));      // side edges
        const bgm = new THREE.BufferGeometry(); bgm.setAttribute('position', new THREE.Float32BufferAttribute(bpos, 3)); bgm.setAttribute('uv', new THREE.Float32BufferAttribute(buv, 2)); bgm.setIndex(bidx); bgm.computeVertexNormals();
        m.cap.side = THREE.DoubleSide;
        const bill = new THREE.Mesh(bgm, m.cap); bill.castShadow = true; capG.add(bill);
        const rim = []; for (let i = 0; i <= nu; i++) { const q = billPt(-1 + 2 * i / nu, 1); rim.push(new THREE.Vector3(q[0], q[1] - TH / 2, q[2])); }
        m.pipe = std(0xffd23a, { roughness: 0.6 }); const rimM = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(rim), 64, TH * 0.65, 8, false), m.pipe); capG.add(rimM);      // contrasting piping along the bill edge
        // button on top
        ball(m.cap, capG, 0.011, 0.0055, 0.011, 0, YT + 0.001, zc(1));
        // fabric texture (multiplies the team cap colour): weave, panel seams with twin stitching, eyelets, bill stitching
        if (!capTex) {
            const c = canvasOf(1024, 256), g = c.getContext('2d'), R = seeded(11);
            g.fillStyle = '#ffffff'; g.fillRect(0, 0, 1024, 256);
            for (let n = 0; n < 9000; n++) { g.fillStyle = `rgba(0,0,0,${0.025 + R() * 0.04})`; g.fillRect(R() * 1024, R() * 256, 2, 1); }      // twill weave
            for (let y = 0; y < 256; y += 3) { g.fillStyle = 'rgba(0,0,0,0.025)'; g.fillRect(0, y, 1024, 1); }
            const X = ph => 768 * (ph + Math.PI) / (2 * Math.PI), Yv = t => 256 * (1 - t);
            for (let k = -3; k <= 3; k++) {      // six panels: seams at 0, ±60°, ±120°, 180°
                const x = X(k * Math.PI / 3);
                g.fillStyle = 'rgba(0,0,0,0.42)'; g.fillRect(x - 1.5, 0, 3, 256);                  // the seam
                g.fillStyle = 'rgba(0,0,0,0.16)'; for (let y = 4; y < 256; y += 7) { g.fillRect(x - 7, y, 1.5, 4); g.fillRect(x + 5.5, y, 1.5, 4); }   // twin stitching
                const gr = g.createLinearGradient(x - 10, 0, x + 10, 0); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.12)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
                g.fillStyle = gr; g.fillRect(x - 10, 0, 20, 256);                                  // slight valley along the seam
            }
            for (const ph of [-5, -3, -1, 1, 3, 5].map(n => n * Math.PI / 6)) { const x = X(ph), y = Yv(0.72); g.fillStyle = 'rgba(0,0,0,0.45)'; g.beginPath(); g.arc(x, y, 4.5, 0, Math.PI * 2); g.fill(); g.fillStyle = 'rgba(0,0,0,0.2)'; g.beginPath(); g.arc(x, y, 7.5, 0, Math.PI * 2); g.fill(); }   // eyelets
            g.fillStyle = 'rgba(0,0,0,0.2)'; for (let x = 0; x < 768; x += 6) g.fillRect(x, 248, 3.5, 1.5);      // stitching just above the band
            for (const cx of [0, 768]) {      // snapback at the back: an arched opening above an adjustable strap with snap holes (the texture wraps at the back seam)
                g.save(); g.beginPath(); g.rect(0, 0, 768, 256); g.clip();
                g.fillStyle = 'rgba(0,0,0,0.75)'; g.beginPath(); g.ellipse(cx, 256, 44, 62, 0, Math.PI, 0); g.fill();
                g.fillStyle = 'rgba(255,255,255,0.15)'; g.fillRect(cx - 58, 226, 116, 30);
                g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(cx - 58, 224, 116, 2.5); for (let k = -3; k <= 3; k++) { g.beginPath(); g.arc(cx + k * 12, 241, 3.2, 0, Math.PI * 2); g.fill(); }
                g.restore();
            }
            const bx0 = 778, bx1 = 1014;
            for (let r = 0; r < 7; r++) { const y = 256 * (1 - (0.36 + r * 0.085)); g.fillStyle = 'rgba(0,0,0,0.26)'; for (let x = bx0 + 6; x < bx1 - 6; x += 7) g.fillRect(x, y, 4.5, 1.6); }   // rows of stitching parallel to the bill's edge
            capTex = new THREE.CanvasTexture(c); capTex.anisotropy = maxAniso;
        }
        p.capMap = capTex;
        // move the cap logo onto the new crown's front panels
        const lt = 0.44, l0 = crownPt(0, lt), l1 = crownPt(0, lt + 0.02), tilt = Math.atan2(l1[2] - l0[2], l1[1] - l0[1]);
        head.children.forEach(o => { if (o.material && o.material.map === p.logoT) { o.position.set(0, l0[1], l0[2] + 0.003); o.rotation.set(tilt, 0, 0); o.scale.setScalar(0.92); } });
        }
        // black leather glove
        m.glove.color.set(0x15151a); m.glove.roughness = 0.5;
        // soft facial shading (eye sockets, under the nose, cheeks, chin)
        m.shade = std(0x6b3a22, { transparent: true, opacity: 0.2, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
        addHair(p);
    }

    const UNI = {
        Dodgers: { noPiping: true, trim: '#005A9C', front: h => h ? 'Dodgers' : 'Los Angeles', frontCol: '#005A9C', sock: '#005A9C', accent: '#005A9C', frontSize: 40 },
        // 統一獅 2026: orange jersey with black side panels, white piping, UNILIONS across the chest (road: grey-white with the same trim)
        Lions: { noPiping: true, lions: true, trim: '#111111', front: () => '', frontCol: '#111111', sock: '#111111', accent: '#111111', jerseyOverride: h => h ? '#FF6A13' : '#E6E7EA' },
        // 中華隊 2026: charcoal jersey with fine vertical stripes, white italic "Taiwan" script (blue outline), white pants, black cap
        'Chinese Taipei': { noPiping: true, taiwan: true, trim: '#9fb4c8', front: () => '', frontCol: '#ffffff', sock: '#ffffff', accent: '#9fb4c8', cap: '#111111', whitePants: true, jerseyOverride: () => '#2b2d31' },
        // 亞冠賽 2026 中華隊: black jersey, big red "T" outlined in white on the chest, white pants, black cap
        'APBC Chinese Taipei': { noPiping: true, tlogo: true, trim: '#2a2b2f', front: () => '', frontCol: '#ffffff', sock: '#ffffff', accent: '#2a2b2f', cap: '#111111', whitePants: true, jerseyOverride: () => '#5f6267' },
        // 亞冠賽 2026 日本: white jersey with navy pinstripes, navy JAPAN with gold outline, navy cap, white pinstripe pants
        'APBC Japan': { noPiping: true, jpn: true, pinstripe: '#1b2a5c', always: true, trim: '#1b2a5c', front: () => '', frontCol: '#1b2a5c', sock: '#1b2a5c', accent: '#1b2a5c', cap: '#14234d', whitePants: true, jerseyOverride: () => '#f6f6f8' },
        // 亞冠賽 2026 韓國: white jersey, navy script "Korea" with red outline, navy side panels edged in red, white pants with navy side stripe, navy cap
        'APBC South Korea': { noPiping: true, kor: true, trim: '#14234d', front: () => '', frontCol: '#14234d', sock: '#14234d', accent: '#C8102E', cap: '#14234d', whitePants: true, jerseyOverride: () => '#f6f6f8' },
        // 中職: the English wordmark across the chest (keyed 'CPBL …' apart from Cleveland / 中日, which share the names)
        'CPBL Guardians': { trim: '#ffffff', front: () => 'Guardians', frontCol: '#ffffff', sock: '#002255', accent: '#ffffff', frontSize: 24 },
        'CPBL Monkeys': { trim: '#ffffff', front: () => 'Rakuten', frontCol: '#ffffff', sock: '#990000', accent: '#ffffff', frontSize: 26 },
        'CPBL Dragons': { trim: '#ffffff', front: () => 'Dragons', frontCol: '#ffffff', sock: '#DD0000', accent: '#ffffff', frontSize: 26 },
        Yankees: { noPiping: true, pinstripe: '#0c2340', trim: '#0c2340', front: h => h ? '' : 'NEW YORK', frontCol: '#0c2340', sock: '#0c2340', accent: '#0c2340', frontSize: 34 }
    };
    const uniKey = t => (t.lg === 'CPBL' && UNI['CPBL ' + t.name]) ? 'CPBL ' + t.name : t.name;
    function dressTeam(p, team, isHome, opts = {}) {
        const key = [team.abbr, team.c1, team.c2, team.jersey, team.hatLogo, isHome, opts.helmet, opts.number, p.skinKey, p.chestNum].join('|');      // colours too: the player's own team can be recoloured
        if (p.teamKey === key) return; p.teamKey = key;
        const jl = lum(team.jersey || '#ffffff');
        const U0 = UNI[uniKey(team)] || null;
        const jersey = U0 && U0.jerseyOverride ? U0.jerseyOverride(isHome) : (isHome ? (team.jersey || '#ffffff') : (jl > 0.8 ? '#c4c9d2' : (team.jersey || '#c4c9d2')));
        const c2 = team.c2 && team.c2.toLowerCase() !== '#ffffff' ? team.c2 : team.c1;
        p.mats.jersey.color.set(0xffffff); p.mats.pants.color.set(0xffffff); p.mats.sleeve.color.set(jersey); p.mats.hips.color.set(isHome ? '#f3f3f6' : '#c9ced8');
        p.mats.accent.color.set(isHome ? (jl > 0.6 ? '#f1f1f4' : c2) : c2);
        if (p.fancy && FANCY_TEAMS[team.name] && !UNI[uniKey(team)]) p.mats.accent.color.set(FANCY_TEAMS[team.name].ink);
        p.mats.band.color.set(c2);
        const U = UNI[uniKey(team)] || null, pantsHex = (isHome || (U && U.whitePants)) ? '#f3f3f6' : '#c9ced8';
        if (U) { p.mats.accent.color.set(U.accent); p.mats.band.color.set(U.accent); }
        // jersey texture: front lettering, side piping, subtle fabric noise
        {
            const g = p.jerseyC.getContext('2d'), w = 256, h = 256, pipe = U ? U.trim : (lum(c2) > 0.85 ? team.c1 : c2);
            p._pipe = pipe; p._pantsHex = pantsHex;
            g.fillStyle = jersey; g.fillRect(0, 0, w, h);
            for (let i = 0; i < 700; i++) { g.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.035)' : 'rgba(255,255,255,0.035)'; g.fillRect(Math.random() * w, Math.random() * h, 3, 2); }
            if (!(U && U.noPiping)) { g.fillStyle = pipe; [0.25, 0.75].forEach(f => g.fillRect(f * w - 2.5, 0, 5, h)); }
            if (U && U.lions) {
                // black side panels (centred on u=0.25 / 0.75), black shoulder yoke, white piping along the panel edges
                g.fillStyle = '#111111'; [0.25, 0.75].forEach(f => { g.fillRect(f * w - 18, 44, 36, h - 44); });
                g.fillRect(0, 0, w, 20);
                g.fillStyle = '#ffffff'; [0.25, 0.75].forEach(f => { g.fillRect(f * w - 21, 44, 2, h - 44); g.fillRect(f * w + 19, 44, 2, h - 44); });
                g.fillRect(0, 20, w, 2);
                const word = 'UNILIONS'; g.font = 'italic 900 19px Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
                g.lineWidth = 4; g.strokeStyle = isHome ? '#ffffff' : '#FF6A13'; g.lineJoin = 'round'; g.strokeText(word, w / 2, 104); g.fillStyle = '#111111'; g.fillText(word, w / 2, 104);
            }
            if (U && U.taiwan) {
                g.fillStyle = 'rgba(255,255,255,0.10)'; for (let x = 3; x < w; x += 5) g.fillRect(x, 0, 1, h);       // fine vertical stripes
                const word = 'Taiwan'; g.font = 'italic 900 40px "Brush Script MT","Segoe Script",cursive'; g.textAlign = 'center'; g.textBaseline = 'middle';
                g.lineWidth = 7; g.lineJoin = 'round'; g.strokeStyle = '#1d4fa8'; g.strokeText(word, w / 2, 110);
                g.lineWidth = 3; g.strokeStyle = '#ffffff'; g.strokeText(word, w / 2, 110);
                g.fillStyle = '#ffffff'; g.fillText(word, w / 2, 110);
            }
            if (U && U.kor) {
                g.fillStyle = '#14234d'; [0.25, 0.75].forEach(f => { g.fillRect(f * w - 16, 40, 32, h - 40); });
                g.fillStyle = '#C8102E'; [0.25, 0.75].forEach(f => { g.fillRect(f * w - 19, 40, 3, h - 40); g.fillRect(f * w + 16, 40, 3, h - 40); });
                const word = 'Korea'; g.font = 'italic 900 34px "Brush Script MT","Segoe Script",cursive'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
                g.lineWidth = 6; g.strokeStyle = '#ffffff'; g.strokeText(word, w / 2, 106); g.fillStyle = '#14234d'; g.fillText(word, w / 2, 106);
                g.strokeStyle = '#C8102E'; g.lineWidth = 3; g.beginPath(); g.moveTo(w / 2 - 46, 126); g.quadraticCurveTo(w / 2, 134, w / 2 + 46, 126); g.stroke();
            }
            if (U && U.jpn) {
                g.font = 'italic 900 31px Arial Black,Arial'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
                g.lineWidth = 6; g.strokeStyle = '#d9b44a'; g.strokeText('JAPAN', w / 2, 104); g.fillStyle = '#1b2a5c'; g.fillText('JAPAN', w / 2, 104);
            }
            if (U && U.tlogo) {
                // charcoal-grey jersey: darker side panels, dark piped button placket, geometric shoulder yoke, small red "T" on the wearer's left chest
                g.fillStyle = '#3b3d42'; [0.25, 0.75].forEach(f => g.fillRect(f * w - 20, 40, 40, h - 40));
                g.fillStyle = '#2a2b2f'; g.fillRect(w / 2 - 1.5, 30, 3, h - 30); g.fillRect(w / 2 - 14, 30, 1.5, h - 30); g.fillRect(w / 2 + 12.5, 30, 1.5, h - 30);
                g.fillStyle = '#2d2f33'; g.fillRect(0, 0, w, 24);
                g.fillStyle = 'rgba(255,255,255,0.14)'; for (let x = 0; x < w; x += 12) { g.beginPath(); g.moveTo(x, 24); g.lineTo(x + 6, 4); g.lineTo(x + 12, 24); g.closePath(); g.fill(); }
                g.font = 'italic 900 46px Arial Black,Arial'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
                g.lineWidth = 6; g.strokeStyle = '#ffffff'; g.strokeText('T', w / 2 + 44, 96); g.fillStyle = '#E0345E'; g.fillText('T', w / 2 + 44, 96);
            }
            if (U && U.pinstripe && (isHome || U.always)) { g.fillStyle = U.pinstripe; g.globalAlpha = 0.85; for (let x = 4; x < w; x += 9) g.fillRect(x, 0, 1.6, h); g.globalAlpha = 1; }   // home pinstripes
            g.fillStyle = 'rgba(0,0,0,0.18)'; g.fillRect(0, h - 10, w, 10);
            const fx = p.fancy && !U ? FANCY_TEAMS[team.name] : null;
            const front = fx ? '' : (U ? U.front(isHome) : (team.abbr || '')), lt = front.length;
            if (fx) {
                // script wordmark, placket with buttons, piped collar
                const ink = fx.ink, trim = fx.trim;
                g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(w / 2 - 1, 36, 2, h - 46);
                g.fillStyle = '#f4efe2'; for (let by = 56; by < h - 24; by += 34) { g.beginPath(); g.arc(w / 2, by, 3.2, 0, Math.PI * 2); g.fill(); }
                g.font = 'italic bold ' + (team.name.length > 7 ? 26 : 31) + 'px "Brush Script MT","Segoe Script","Snell Roundhand",cursive'; g.textAlign = 'center'; g.textBaseline = 'middle';
                g.lineJoin = 'round'; g.lineWidth = 6; g.strokeStyle = trim; g.strokeText(team.name, w / 2, 100);
                g.fillStyle = ink; g.fillText(team.name, w / 2, 100);
                g.fillStyle = ink; g.beginPath(); g.moveTo(w / 2 - 30, 0); g.lineTo(w / 2 + 30, 0); g.lineTo(w / 2, 46); g.closePath(); g.fill();   // dark collar V
                g.strokeStyle = trim; g.lineWidth = 3; g.beginPath(); g.moveTo(w / 2 - 33, 0); g.lineTo(w / 2, 50); g.lineTo(w / 2 + 33, 0); g.stroke();
                if (p.chestNum != null) { g.font = 'bold 38px Arial'; g.lineWidth = 5; g.strokeStyle = trim; g.strokeText(String(p.chestNum), w / 2 + 56, 160); g.fillStyle = ink; g.fillText(String(p.chestNum), w / 2 + 56, 160); }
                g.strokeStyle = ink; g.lineWidth = 3.4; g.beginPath(); g.moveTo(w / 2 - 48, 120); g.quadraticCurveTo(w / 2, 130, w / 2 + 48, 120); g.stroke();   // swash underline
            }
            if (front) {
                g.font = (U ? 'italic bold ' + (U.frontSize || 40) : 'bold ' + (lt <= 2 ? 58 : lt === 3 ? 46 : lt === 4 ? 36 : 22)) + 'px "PingFang TC","Microsoft JhengHei",Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
                if (!U) { g.lineWidth = 6; g.strokeStyle = pipe; g.lineJoin = 'round'; g.strokeText(front, w / 2, 112, 120); }
                g.fillStyle = U ? U.frontCol : (lum(jersey) > 0.6 ? team.c1 : '#ffffff'); g.fillText(front, w / 2, 112, 120);
            }
            if (!GLB_KINDS[p.kind]) { g.strokeStyle = pipe; g.lineWidth = 4; g.beginPath(); g.moveTo(w / 2 - 22, 12); g.lineTo(w / 2, 36); g.lineTo(w / 2 + 22, 12); g.stroke(); }   // collar V (the sculpted model has its own collar; this stroke landed on its shoulder as white tears)
            p.jerseyT.needsUpdate = true;
            const q = p.pantsC.getContext('2d'); q.fillStyle = pantsHex; q.fillRect(0, 0, 64, 128);
            if (U && U.kor) { q.fillStyle = '#14234d'; [16, 48].forEach(x => q.fillRect(x - 2, 0, 4, 128)); }
            else if (U && U.lions) { q.fillStyle = '#FF6A13'; [16, 48].forEach(x => q.fillRect(x - 1.5, 0, 3, 128)); }
            else if (U && U.pinstripe && (isHome || U.always)) { q.fillStyle = U.pinstripe; q.globalAlpha = 0.85; for (let x = 3; x < 64; x += 6) q.fillRect(x, 0, 1.2, 128); q.globalAlpha = 1; }
            else if (!(U && U.noPiping)) { q.fillStyle = pipe; [16, 48].forEach(x => q.fillRect(x - 2, 0, 4, 128)); }
            for (let i = 0; i < 200; i++) { q.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.04)' : 'rgba(255,255,255,0.05)'; q.fillRect(Math.random() * 64, Math.random() * 128, 2, 3); }
            p.pantsT.needsUpdate = true;
        }
        p.gloves = !!opts.helmet; p.mats.hand.color.set(p.gloves ? 0xf4f4f6 : (p.skinColor || 0xe0ac84)); p.mats.forearm.color.set(p.skinColor || 0xe0ac84);
        p.mats.sock.color.set(U ? U.sock : c2);
        p.mats.cap.color.set(U && U.cap ? U.cap : (p.fancy && FANCY_TEAMS[team.name] && FANCY_TEAMS[team.name].cap) || team.c1);
        p.flap.visible = !!opts.helmet;
        if (p.mats.pipe) {      // bill piping: the team colour that stands out most against the cap (white / black only if nothing else does)
            const cc = p.mats.cap.color, cand = [team.c1, team.c2, team.c3].filter(Boolean).map(h => new THREE.Color(h));
            const sc = c => { const d = Math.hypot(c.r - cc.r, c.g - cc.g, c.b - cc.b), mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b); return d + (mx - mn) * 0.35; };
            const best = cand.sort((x, y) => sc(y) - sc(x))[0]; if (best) p.mats.pipe.color.copy(best);
        }
        p.mats.cap.roughness = opts.helmet ? 0.18 : 0.92; p.mats.cap.metalness = opts.helmet ? 0.25 : 0; p.mats.cap.envMapIntensity = opts.helmet ? 1.6 : 0.3;
        { const mp = opts.helmet ? null : (p.capMap || null); if (p.mats.cap.map !== mp) { p.mats.cap.map = mp; p.mats.cap.needsUpdate = true; } }      // fabric weave + seams on caps, none on the glossy helmet
        // cap logo
        const g = p.logoC.getContext('2d'); g.clearRect(0, 0, 64, 64);
        const hc = lum(team.c1) > 0.5 ? '#111' : '#fff';
        const fxl = p.fancy && FANCY_TEAMS[team.name];
        g.fillStyle = hc; g.font = (fxl ? 'italic 900 ' : 'bold ') + ((team.hatLogo || '').length > 1 ? 30 : (fxl ? 50 : 42)) + 'px Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
        if (fxl && (team.hatLogo || '').length <= 1) {
            const capHex = '#' + p.mats.cap.color.getHexString(), dark = lum(capHex) <= 0.5;
            g.lineJoin = 'round'; g.lineWidth = 7; g.strokeStyle = dark ? (team.c2 && lum(team.c2) > 0.5 ? team.c2 : '#ffd34a') : '#14224a'; g.strokeText(team.hatLogo || '', 32, 34);
            g.fillStyle = dark ? '#ffffff' : '#14224a';
        }
        g.fillText(team.hatLogo || '', 32, 34); p.logoT.needsUpdate = true;
        if (opts.number != null) {
            const n = p.numC.getContext('2d'); n.clearRect(0, 0, 128, 128);
            n.fillStyle = lum(jersey) > 0.55 ? (lum(team.c1) > 0.7 ? '#222' : team.c1) : '#fff';
            n.font = 'bold 84px Arial'; n.textAlign = 'center'; n.textBaseline = 'middle'; n.fillText(String(opts.number), 64, 70);
            p.numT.needsUpdate = true; p.num.visible = true;
        } else p.num.visible = false;
        setGLB(p, !!(GLB.enabled && GLB_KINDS[p.kind]), team, opts);
    }

    const faceMats = {};
    const SH = { r: 0.1097, p0: Math.PI / 2 - 1.2, pl: 2.4, t0: 0.9, tl: 1.9, W: 256, H: 256 };
    function faceLayer(sp, ey) {
        const key = [sp.toFixed(3), ey.toFixed(3), EYE.noseY, EYE.mouthY, EYE.mouthW, EYE.mouthT].join('|');
        if (faceMats[key]) return faceMats[key];
        const c = canvasOf(SH.W, SH.H), g = c.getContext('2d');
        const P = (x, y) => [((Math.PI / 2 + Math.asin(clamp(x / 0.104, -1, 1))) - SH.p0) / SH.pl * SH.W, ((Math.PI / 2 - y / 0.12) - SH.t0) / SH.tl * SH.H];
        const sx = SH.W / SH.pl / 0.104;
        const blot = (x, y, rx, ry, col, a) => { const [px, py] = P(x, y); g.save(); g.translate(px, py); g.scale(1, ry / rx); const gr = g.createRadialGradient(0, 0, 0, 0, 0, rx * sx); gr.addColorStop(0, `rgba(${col},${a})`); gr.addColorStop(1, `rgba(${col},0)`); g.fillStyle = gr; g.beginPath(); g.arc(0, 0, rx * sx, 0, Math.PI * 2); g.fill(); g.restore(); };
        const SHD = '120,62,40', BL = '235,120,105', ny = EYE.noseY, my = EYE.mouthY, mw = EYE.mouthW;
        [1, -1].forEach(s => { blot(s * 0.052, -0.026, 0.022, 0.014, BL, 0.16); blot(s * sp, ey + 0.012, 0.024, 0.012, SHD, 0.12); });     // cheeks, soft socket shade
        blot(0, ny - 0.01, 0.012, 0.005, SHD, 0.28);                                                                                // under the nose
        // a gentle closed-mouth smile with a hint of lower lip
        const a = P(-mw, my + 0.003), m = P(0, my - 0.006), b = P(mw, my + 0.003);
        g.strokeStyle = 'rgba(105,45,35,0.9)'; g.lineWidth = 2.4; g.lineCap = 'round'; g.beginPath(); g.moveTo(a[0], a[1]); g.quadraticCurveTo(m[0], m[1], b[0], b[1]); g.stroke();
        [a, b].forEach((q, i) => { g.lineWidth = 1.6; g.beginPath(); g.moveTo(q[0], q[1]); g.lineTo(q[0] + (i ? 2.5 : -2.5), q[1] - 2); g.stroke(); });   // tucked corners
        blot(0, my - 0.012, 0.012, 0.004, SHD, 0.22);                                                                               // shadow under the lower lip
        const t = new THREE.CanvasTexture(c); t.anisotropy = maxAniso;
        return faceMats[key] = new THREE.MeshStandardMaterial({ map: t, transparent: true, depthWrite: false, roughness: 0.9, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    }
    function setFace(p, seed) {
        const F = p.F; if (!F) return;
        const R = seeded(hash(String(seed)) + 7), v = EYE.vary, r = (c, amp) => c + (R() - 0.5) * 2 * amp * v;      // base value +/- a per-person amount
        const hairCols = [0x17120e, 0x120e0c, 0x2a1c12, 0x3b2a1a, 0x1d1a1a, 0x0d0b0b];
        p.mats.hair.color.set(hairCols[Math.floor(R() * hairCols.length)]);
        p.head.scale.set(EYE.headW, EYE.headH, EYE.headW);
        const sp = r(EYE.sp, 0.004), ey = r(EYE.ey, 0.004), es = r(1.0, 0.075) * ((p.mask && p.mask.visible) ? 0.74 : 1);      // eyes behind a catcher's/umpire's mask are smaller
        [[F.scL, F.irL, F.hiL, F.lidL, F.skL, F.bL, 1], [F.scR, F.irR, F.hiR, F.lidR, F.skR, F.bR, -1]].forEach(([sc, ir, hi, ld, sk, br, sd]) => {
            sc.position.set(sd * sp, ey, 0.097); ir.position.set(sd * sp, ey, 0.103); hi.position.set(sd * sp, ey, 0.109); sk.position.set(sd * sp, ey, 0.1035); ld.position.set(sd * sp, ey, 0.1105); br.position.set(sd * sp, ey, 0.097);
        });
        const irisCols = ['#5a3418', '#4e2c14', '#633a1c', '#472812', '#5c361e'], ic = irisCols[Math.floor(R() * irisCols.length)];
        const bt = Math.max(6, Math.round(r(EYE.browT, 3)));
        [[F.eyeL, 1, false], [F.eyeR, -1, true]].forEach(([e, sd, mir]) => {
            e.material = eyeMat(ic, mir);
            const dphi = Math.asin(Math.min(0.9, sp / 0.1026)), th = Math.PI / 2 - ey / 0.12, hw = EYE.w * es, hh = EYE.h * es;
            if (e.geometry) e.geometry.dispose();
            e.geometry = new THREE.SphereGeometry(0.1095, 18, 10, Math.PI / 2 + sd * dphi - hw, hw * 2, th - hh, hh * 2);
            const bp = sd === 1 ? F.browPL : F.browPR; bp.material = browMat(p.mats.hair.color.getHexString(), bt, mir);
            if (bp.geometry) bp.geometry.dispose();
            bp.geometry = new THREE.SphereGeometry(0.1095, 18, 6, Math.PI / 2 + sd * dphi - hw * 1.02, hw * 2.04, th - hh - EYE.browGap, 0.13);
        });
        [F.scL, F.scR, F.irL, F.irR, F.hiL, F.hiR, F.lidL, F.lidR, F.skL, F.skR, F.bL, F.bR].forEach(o => { o.visible = false; });      // blob eyes/brows are replaced by the painted ones
        const ns = r(EYE.noseS, 0.15 * EYE.noseS); F.nose.scale.set(0.0085 * ns, 0.0095 * ns, 0.009 * ns); F.nose.position.y = EYE.noseY; F.nose.visible = EYE.noseS > 0.05;
        F.lip.scale.set(r(EYE.mouthW, 0.0025), EYE.mouthT, 0.008); F.lip.position.y = r(EYE.mouthY, 0.003);
        const jw = r(EYE.jawW, 0.07); F.jaw.scale.set(0.044 * jw, r(0.03, 0.002), 0.04);
        F.burnL.visible = F.burnR.visible = false;
        if (!F.layer) { F.layer = new THREE.Mesh(new THREE.SphereGeometry(SH.r, 40, 32, SH.p0, SH.pl, SH.t0, SH.tl)); F.layer.scale.set(0.95, 1.1, 1.02); p.head.add(F.layer); }
        F.layer.material = faceLayer(sp, ey); F.lip.visible = false;      // the painted smile replaces the flat lip blob
        p.faceSeed = seed;
    }
    // skin tone per player, fair → deep. East Asian names (Chinese characters, kana, hangul, romanised Korean / Japanese)
    // spread over the light-to-tan range; other Latin-script names (MLB, imports, Latin America) over the whole range.
    const SKIN_TONES = [0xf3dcc6, 0xe9ccae, 0xdcb893, 0xc9a07c, 0xb58a66, 0x966b4c, 0x74503a, 0x573c2b];
    const KR_SUR = new Set('kim lee park choi jung jeong kang cho jo yoon yun jang lim han oh seo shin kwon hwang ahn song yoo ryu hong jeon ko moon son yang bae baek heo noh nam ha kwak sung cha joo woo min na jin ji um chae won chun bang koo gu'.split(' '));
    const JP_SUR = /^(?:[a-z]\.\s*)?(ohtani|yamamoto|imanaga|suzuki|darvish|senga|kikuchi|yoshida|matsui|sasaki|maeda|tsutsugo|kodai|murakami|okamoto|ogasawara|sugano)$/i;
    function eastAsian(name) {
        if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(name)) return true;      // written in Chinese characters, kana or hangul
        const w = name.toLowerCase().split(/[\s.,]+/).filter(Boolean);
        if (w.length >= 2 && KR_SUR.has(w[0]) && /-/.test(name)) return true;      // Kim Do-yeong
        return w.some(x => JP_SUR.test(x));
    }
    function skinT(name) {
        if (!name || name === 'ump' || name === 'preview') return EYE.skin + 1;
        const r = seeded(hash(name + '#skin') || 1), u = r(), v = r();
        const west = /\|MLB\|/.test(name) || (!/\|/.test(name) && !eastAsian(name) && /[A-Za-z]/.test(name));
        if (!west) return 0.3 + (u * 0.7 + v * 0.3) * 3.4;      // 0.3 – 3.7: fair to sun-tanned
        return u < 0.45 ? 0.2 + v * 2.2 : u < 0.72 ? 2.4 + v * 2.2 : 4.4 + v * 2.6;      // light / olive-tan / brown-to-deep
    }
    function setSkin(p, name) {
        const t = skinT(name || ''), i0 = Math.floor(t), i1 = Math.min(SKIN_TONES.length - 1, i0 + 1);
        const col = new THREE.Color(SKIN_TONES[i0]).lerp(new THREE.Color(SKIN_TONES[i1]), t - i0), hex = col.getHex();
        p.skinKey = Math.round(t * 10); p.skinColor = hex; p.mats.skin.color.set(hex); p.mats.forearm.color.set(hex); p.mats.hand.color.set(p.gloves ? 0xf4f4f6 : hex);
        if (p.faceSeed !== name) setFace(p, name || '');
        p.build = buildOf(name || '');
    }
    // everyone a little different: height, frame, shoulders, hair colour (seeded by the name). A few named players get a
    // tall athletic look: broad shoulders, slim waist, glossy jet-black hair.
    const BUILD0 = { h: 1, w: 1, d: 1, sh: 1, hair: '#17120e' };
    const HANDSOME = { '廖宣皓': 1, '廖宣瑜': 1, '廖奕翔': 1, '廖輝明': 1 };
    const IRIS = ['#4a6b8a', '#5b7a4a', '#7a5a32', '#3d5c7a'];
    const HAIRS = ['#0f0c0a', '#17120e', '#1f1712', '#2a1d14', '#3a2718', '#4a3220', '#6b4a2a'];
    function buildOf(name) {
        if (!name || name === 'ump') return BUILD0;
        if (HANDSOME[name]) return { h: 1.05, w: 0.97, d: 0.95, sh: 1.1, hx: 0.93, hy: 1.05, hair: '#0b0b0d' };      // slimmer, longer face: less round, more grown-up
        const r = seeded(hash(name + '#build') || 1), u = () => r(), tri = () => (u() + u() + u()) / 1.5 - 1;      // -1..1, most near 0
        const deep = skinT(name) >= 4, latin = /[A-Za-z]/.test(name) && !eastAsian(name) && !deep;
        const hi = latin ? (u() < 0.55 ? 0 : u() < 0.5 ? 1 : 2 + Math.floor(u() * 5)) : (u() < 0.6 ? 0 : 1 + Math.floor(u() * 2));
        const iris = latin && u() < 0.3 ? IRIS[Math.floor(u() * IRIS.length)] : null;
        return { hx: 1 + tri() * 0.035, hy: 1 + tri() * 0.03, h: 1 + tri() * 0.055, w: 1 + tri() * 0.075, d: 1 + tri() * 0.08, sh: 1 + tri() * 0.05, hair: HAIRS[Math.min(HAIRS.length - 1, hi)], iris };
    }

    // ───────────── poses ─────────────
    // angles in rad. hip*/shoulder* positive = limb swings forward. knee/elbow positive = flex.
    function applyPose(p, P) {
        p.hips.position.y = HIP_Y - (P.crouch || 0);
        p.hips.rotation.set(P.hipsX || 0, P.hipsY || 0, P.hipsZ || 0);
        p.torso.rotation.set(P.torsoX || 0, P.torsoY || 0, P.torsoZ || 0);
        p.head.rotation.set(P.headX || 0, P.headY || 0, 0);
        const leg = (l, f, k, ab) => { l.hp.rotation.set(-f, 0, ab); l.kn.rotation.x = k; l.an.rotation.x = f - k; };
        leg(p.legL, P.hipL || 0, P.kneeL || 0, P.spreadL || 0);
        leg(p.legR, P.hipR || 0, P.kneeR || 0, -(P.spreadR || 0));
        const arm = (a, f, e, ab) => { a.sh.rotation.set(-f, 0, ab); a.el.rotation.set(-e, 0, 0); };
        arm(p.armL, P.armL || 0.05, P.elbL || 0.15, P.absL || 0.05);
        arm(p.armR, P.armR || 0.05, P.elbR || 0.15, -(P.absR || 0.05));
    }
    function lerpPose(a, b, t) {
        const o = {}; const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        keys.forEach(k => {
            const va = a[k], vb = b[k];
            if (Array.isArray(va) || Array.isArray(vb)) { const A = va || vb, B = vb || va; o[k] = [lerp(A[0], B[0], t), lerp(A[1], B[1], t), lerp(A[2], B[2], t)]; }
            else o[k] = lerp(va || 0, vb || 0, t);
        });
        return o;
    }
    function keyPose(keys, t) { // keys: [[t0,pose],...] sorted
        if (t <= keys[0][0]) return keys[0][1];
        for (let i = 1; i < keys.length; i++) if (t <= keys[i][0]) { const [t0, a] = keys[i - 1], [t1, b] = keys[i]; return lerpPose(a, b, ease((t - t0) / (t1 - t0))); }
        return keys[keys.length - 1][1];
    }

    // two-bone IK: aim arm so its hand reaches worldTarget; hint = elbow direction (world)
    const _S = new THREE.Vector3(), _D = new THREE.Vector3(), _n = new THREE.Vector3(), _e = new THREE.Vector3(), _U = new THREE.Vector3(), _F = new THREE.Vector3(), _A = new THREE.Vector3(), _Y = new THREE.Vector3(), _Z = new THREE.Vector3(), _E = new THREE.Vector3();
    const _M = new THREE.Matrix4(), _q = new THREE.Quaternion(), _pq = new THREE.Quaternion();
    function ikArm(arm, target, hint) {
        const a = 0.29, b = 0.31;
        arm.sh.getWorldPosition(_S);
        _D.copy(target).sub(_S);
        let d = _D.length(); if (d < 1e-4) return;
        _D.multiplyScalar(1 / d);
        d = clamp(d, Math.abs(a - b) + 0.02, a + b - 0.004);
        const cosA = clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1), alpha = Math.acos(cosA);
        _n.crossVectors(_D, hint); if (_n.lengthSq() < 1e-6) _n.set(1, 0, 0); _n.normalize();
        _e.crossVectors(_n, _D).normalize();
        _U.copy(_D).multiplyScalar(Math.cos(alpha)).addScaledVector(_e, Math.sin(alpha)).normalize();
        _E.copy(_S).addScaledVector(_U, a);
        _F.copy(_S).addScaledVector(_D, d).sub(_E).normalize();
        _A.crossVectors(_U, _F); let beta = Math.acos(clamp(_U.dot(_F), -1, 1));
        if (_A.lengthSq() < 1e-8) { _A.copy(_n); beta = 0; } _A.normalize();
        _Y.copy(_U).multiplyScalar(-1);
        _Z.crossVectors(_A, _Y);
        _M.makeBasis(_A, _Y, _Z); _q.setFromRotationMatrix(_M);
        arm.sh.parent.getWorldQuaternion(_pq);
        arm.sh.quaternion.copy(_pq.invert().multiply(_q));
        arm.el.rotation.set(beta, 0, 0);
    }
    const _hintDown = new THREE.Vector3(0, -1, 0);
    const _tmpW = new THREE.Vector3();

    // ───────────────────────── scene actors ─────────────────────────
    const actors = { fielders: [], pitcher: null, catcher: null, umpire: null, batter: null, batterWrap: null, runners: [null, null, null], extras: [] };
    const FIELD_POS = [
        { k: '1B', x: 17.5, z: -21 }, { k: '2B', x: 9.8, z: -33 }, { k: 'SS', x: -9.8, z: -33 }, { k: '3B', x: -17.5, z: -21 },
        { k: 'LF', x: -37, z: -74 }, { k: 'CF', x: 0, z: -90 }, { k: 'RF', x: 37, z: -74 }
    ];
    let ball, hitBall, ballShadow, trail = [], flashSprite, glowTex, mitt, mittT = 0, ballGlow;
    let particles = [];

    function ballTexture() {
        const c = canvasOf(128, 64), g = c.getContext('2d');
        g.fillStyle = '#f7f4ec'; g.fillRect(0, 0, 128, 64);
        g.strokeStyle = '#c4222c'; g.lineWidth = 3;
        for (const cx of [32, 96]) { g.beginPath(); g.arc(cx - 18, 32, 22, -1.0, 1.0); g.stroke(); g.beginPath(); g.arc(cx + 18, 32, 22, Math.PI - 1.0, Math.PI + 1.0); g.stroke(); }
        const t = new THREE.CanvasTexture(c); return t;
    }

    function buildActors() {
        buildGeos();
        for (const f of FIELD_POS) {
            const p = makePerson('field'); upgradePerson(p); p.gloveG.visible = true; p.root.position.set(f.x, 0, f.z);
            p.home = { x: f.x, z: f.z }; p.cur = { x: f.x, z: f.z }; p.pos = f.k; p.phase = rnd(0, 6.28); p.chase = null; p.speed = 0;
            actors.fielders.push(p);
        }
        const pit = makePerson('pitcher'); pit.gloveG.visible = true; pit.root.position.set(0, 0.26, MOUND_Z + 0.1); pit.root.rotation.y = 0; actors.pitcher = pit; upgradePerson(pit);
        const cat = makePerson('catcher'); upgradePerson(cat); cat.chest.visible = true; cat.mask.visible = true; cat.shinGuardL.visible = cat.shinGuardR.visible = true; cat.gloveG.visible = true;
        cat.root.position.set(0, 0, 0.95); cat.root.rotation.y = Math.PI; actors.catcher = cat;
        cat.mats.cap.color.set(0x1a2238); cat.mats.jersey.color.set(0x1a2238); cat.flap.visible = true;
        const ump = makePerson('ump'); ump.mats.jersey.color.set(0x15181f); ump.mats.accent.color.set(0x15181f); ump.mats.pants.color.set(0x6d717a); ump.mats.sock.color.set(0x111111);
        ump.mats.cap.color.set(0x15181f); ump.mask.visible = true; ump.chest.visible = true; ump.root.position.set(0.0, 0, 2.05); ump.root.rotation.y = Math.PI; actors.umpire = ump;
        ump.logoC.getContext('2d').clearRect(0, 0, 64, 64);
        addHair(cat); addHair(ump);

        const wrap = new THREE.Group(); scene.add(wrap); actors.batterWrap = wrap;
        const bt = makePerson('batter'); upgradePerson(bt, false); scene.remove(bt.root); wrap.add(bt.root);
        bt.root.position.set(-0.95, 0, 0.05); bt.root.rotation.y = Math.PI / 2; bt.holder.visible = true; bt.flap.visible = true; actors.batter = bt;

        for (let i = 0; i < 5; i++) { const r = makePerson('runner'); upgradePerson(r, false); r.root.visible = false; r.hold = i; actors.extras.push(r); }

        // ball
        const bm = new THREE.MeshStandardMaterial({ map: ballTexture(), roughness: 0.55, emissive: 0x333330, emissiveIntensity: 0.55 });
        ball = new THREE.Mesh(geo.ball, bm); ball.scale.setScalar(0.045); ball.castShadow = true; ball.visible = false; scene.add(ball);
        hitBall = new THREE.Mesh(geo.ball, bm); hitBall.scale.setScalar(0.04); hitBall.castShadow = true; hitBall.visible = false; scene.add(hitBall);
        for (let i = 0; i < 8; i++) {
            const t = new THREE.Mesh(geo.ball, new THREE.MeshBasicMaterial({ color: 0xfff6d8, transparent: true, opacity: 0.2, depthWrite: false }));
            t.visible = false; scene.add(t); trail.push(t);
        }
        const sc = canvasOf(64, 64), sg = sc.getContext('2d'); const gr = sg.createRadialGradient(32, 32, 0, 32, 32, 32);
        gr.addColorStop(0, 'rgba(0,0,0,0.55)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); sg.fillStyle = gr; sg.fillRect(0, 0, 64, 64);
        ballShadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(sc), transparent: true, depthWrite: false }));
        ballShadow.rotation.x = -Math.PI / 2; ballShadow.position.y = 0.03; ballShadow.visible = false; scene.add(ballShadow);
        // floating catcher's mitt: the visible "target" in the batter camera
        mitt = new THREE.Group();
        const mm = new THREE.MeshStandardMaterial({ color: 0x7a4420, roughness: 0.6 });
        const mb = new THREE.Mesh(geo.ball, mm); mb.scale.set(0.17, 0.19, 0.075); mitt.add(mb);
        const ml = new THREE.Mesh(geo.ball, new THREE.MeshStandardMaterial({ color: 0xc9a06a, roughness: 0.7 })); ml.scale.set(0.1, 0.11, 0.03); ml.position.z = -0.05; mitt.add(ml);
        const lace = new THREE.MeshStandardMaterial({ color: 0x2a1608, roughness: 0.8 });
        for (let i = -1; i <= 1; i += 0.5) { const f = new THREE.Mesh(geo.ball, lace); f.scale.set(0.006, 0.12, 0.004); f.position.set(i * 0.06, 0.02, 0.078); mitt.add(f); }
        const th = new THREE.Mesh(geo.ball, mm); th.scale.set(0.05, 0.1, 0.06); th.position.set(0.15, -0.02, 0); th.rotation.z = -0.5; mitt.add(th);
        mitt.traverse(o => { if (o.isMesh) o.castShadow = false; });
        mitt.visible = false; scene.add(mitt);
        glowTex = glowTexture();
        ballGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0.0, fog: false }));
        ballGlow.visible = false; scene.add(ballGlow);
        flashSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0 }));
        flashSprite.scale.set(1.4, 1.4, 1); scene.add(flashSprite);
    }

    // ───────────────────────── camera rig ─────────────────────────
    const camS = { pos: new THREE.Vector3(0, 1.6, 7.4), look: new THREE.Vector3(0, ZONE_Y, 0), fov: 25, shift: 100 };
    // Pitcher camera: long lens from far behind the mound (so the pitcher, catcher, umpire and batter all read at TV-like sizes)
    const PITCH_CAM = { pos: new THREE.Vector3(-6.0, 4.6, -100), look: new THREE.Vector3(0, ZONE_Y, 0), shift: 55 };
    PITCH_CAM.fov = 2 * Math.atan(GH / (2 * PITCH_CAM.pos.distanceTo(PITCH_CAM.look) * (48 / ZHW))) * 180 / Math.PI;
    const BAT_CAM = { pos: new THREE.Vector3(0, 1.6, 7.4), look: new THREE.Vector3(0, ZONE_Y, 0), shift: 100 };
    BAT_CAM.fov = 2 * Math.atan(GH / (2 * BAT_CAM.pos.distanceTo(BAT_CAM.look) * K)) * 180 / Math.PI;

    function applyCamera(cam, st) {
        cam.position.copy(st.pos); cam.aspect = rect.w / rect.h;
        cam.fov = cam.aspect < 0.9 ? Math.min(78, st.fov * (1 + (0.9 - cam.aspect) * 1.5)) : st.fov;      // portrait: widen the vertical FOV so the sides are not cropped away completely
        const sh = st.shift * rect.h / GH;
        cam.setViewOffset(rect.w, rect.h, -rect.x, -rect.y - sh, cw, ch);
        cam.lookAt(st.look); cam.updateMatrixWorld(true);
    }
    // The 2D aiming UI works in game px. `box` says where the strike zone sits on screen for the current aim camera:
    // batter camera (behind the plate, looking out) or pitcher camera (behind the mound, looking in; screen-right = world -x).
    const BOX = { bat: { cx: SZX, cy: SZY, hw: 55, hh: 55 }, pitch: { cx: SZX, cy: SZY, hw: 48, hh: 48 } };
    let aimMode = 'bat';
    function pxToPlane(sx, sy, out) {
        const b = BOX[aimMode], u = (sx - b.cx) / b.hw, v = (sy - b.cy) / b.hh;
        return (out || new THREE.Vector3()).set((aimMode === 'pitch' ? -1 : 1) * u * ZHW, ZONE_Y - v * ZHH, 0);
    }
    function planeToPx(x, y) {
        const b = BOX[aimMode], u = (aimMode === 'pitch' ? -1 : 1) * x / ZHW, v = (ZONE_Y - y) / ZHH;
        return { x: b.cx + u * b.hw, y: b.cy + v * b.hh };
    }

    function resize(winW, winH, gameRect) {
        if (!renderer) return;
        cw = winW; ch = winH; rect = { x: gameRect.x, y: gameRect.y, w: gameRect.w, h: gameRect.h }; if (gameRect.gw) GW = gameRect.gw; if (gameRect.gh) GH = gameRect.gh;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(cw, ch, false);
        canvas3d.style.width = cw + 'px'; canvas3d.style.height = ch + 'px';
        applyCamera(zoneCam, { pos: BAT_CAM.pos, look: BAT_CAM.look, fov: BAT_CAM.fov, shift: BAT_CAM.shift });
        // where the zone lands on screen for the batter camera: projected from the real camera, so it is right for any screen shape (portrait included)
        { const bc = [[-ZHW, ZONE_Y - ZHH], [ZHW, ZONE_Y + ZHH]].map(([x, y]) => { _pv.set(x, y, 0).project(zoneCam); return { x: ((_pv.x * 0.5 + 0.5) * cw - rect.x) / rect.w * GW, y: ((-_pv.y * 0.5 + 0.5) * ch - rect.y) / rect.h * GH }; });
          BOX.bat = { cx: (bc[0].x + bc[1].x) / 2, cy: (bc[0].y + bc[1].y) / 2, hw: Math.abs(bc[1].x - bc[0].x) / 2, hh: Math.abs(bc[1].y - bc[0].y) / 2 }; }
        // where the zone lands on screen for the pitcher camera (computed from a frozen copy of that camera)
        applyCamera(pitchZoneCam, { pos: PITCH_CAM.pos, look: PITCH_CAM.look, fov: PITCH_CAM.fov, shift: PITCH_CAM.shift });
        const pc = [[-ZHW, ZONE_Y - ZHH], [ZHW, ZONE_Y + ZHH]].map(([x, y]) => { _pv.set(x, y, 0).project(pitchZoneCam); return { x: ((_pv.x * 0.5 + 0.5) * cw - rect.x) / rect.w * GW, y: ((-_pv.y * 0.5 + 0.5) * ch - rect.y) / rect.h * GH }; });
        BOX.pitch = { cx: (pc[0].x + pc[1].x) / 2, cy: (pc[0].y + pc[1].y) / 2, hw: Math.abs(pc[1].x - pc[0].x) / 2, hh: Math.abs(pc[1].y - pc[0].y) / 2 };
        if (flashPts) flashPts.material.uniforms.scale.value = ch * 0.5;
    }

    // ───────────────────────── gameplay state ─────────────────────────
    const S = {
        lastT: 0, lastFrame: null, hitFrame: null, flight: null, lastBallFrame: -1, mitt: new THREE.Vector3(0, ZONE_Y, 0.2),
        lastWu: 0, runnersPrev: [false, false, false], camMode: 'bat', lastPhase: -1, shake: 0, birth: performance.now(), celebrate: 0
    };

    const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();

    function faceToward(p, x, z) { const dx = x - p.root.position.x, dz = z - p.root.position.z; if (dx * dx + dz * dz > 1e-6) p.root.rotation.y = Math.atan2(dx, dz); }

    // pose library -------------------------------------------------
    const P_FIELD = { crouch: 0.16, hipsX: 0, torsoX: 0.45, hipL: 0.5, hipR: 0.5, kneeL: 0.85, kneeR: 0.85, spreadL: 0.12, spreadR: 0.12, armL: 0.9, elbL: 0.5, armR: 0.8, elbR: 0.6, absL: 0.25, absR: 0.25 };
    const P_STAND = { torsoX: 0.05, armL: 0.1, armR: 0.1, elbL: 0.2, elbR: 0.2 };
    const P_LEAD = { crouch: 0.18, torsoX: 0.42, hipL: 0.45, hipR: 0.45, kneeL: 0.9, kneeR: 0.9, spreadL: 0.14, spreadR: 0.14, armL: 0.5, armR: 0.5, elbL: 0.7, elbR: 0.7, absL: 0.2, absR: 0.2 };
    const P_CROUCH = { crouch: 0.46, torsoX: 0.28, hipL: 1.5, hipR: 1.5, kneeL: 2.2, kneeR: 2.2, spreadL: 0.45, spreadR: 0.45, armL: 0.9, elbL: 0.3, armR: 0.6, elbR: 0.5, absL: 0.2, absR: 0.2 };
    const P_UMP = { crouch: 0.12, torsoX: 0.5, hipL: 0.5, hipR: 0.5, kneeL: 0.5, kneeR: 0.5, spreadL: 0.1, spreadR: 0.1, armL: 0.5, elbL: 0.2, armR: 0.5, elbR: 0.2, absL: 0.1, absR: 0.1 };
    const P_SET = { crouch: 0.05, torsoX: 0.2, headX: -0.1, hipL: 0.14, hipR: 0.1, kneeL: 0.3, kneeR: 0.26, spreadL: 0.1, spreadR: 0.1 };
    const P_WIND = [
        [0, P_SET],
        [0.55, { torsoX: -0.06, hipL: 1.0, kneeL: 1.25, hipR: 0.05, kneeR: 0.15, spreadL: 0.05, spreadR: 0.1, handHigh: 1 }],
        [1, { torsoX: -0.22, hipL: 1.5, kneeL: 1.5, hipR: 0.12, kneeR: 0.3, spreadL: 0.05, spreadR: 0.1, handHigh: 2, rootZ: 0.0 }]
    ];
    const P_REL = { torsoX: 0.72, hipL: 0.95, kneeL: 0.35, hipR: -0.35, kneeR: 0.7, spreadL: 0.12, spreadR: 0.12, crouch: 0.1, handHigh: 3, rootZ: 0.85 };
    const P_FOLLOW = { torsoX: 0.95, hipL: 0.8, kneeL: 0.5, hipR: -0.1, kneeR: 0.9, spreadL: 0.12, spreadR: 0.12, crouch: 0.14, handHigh: 4, rootZ: 0.95 };

    // arm slots (right-handed frame; lefties are mirrored): 上壓 overhand, 四分之三, 側投, 低肩側投 / 下勾
    const ARM_SLOTS = {
        over:  { cock: [-0.42, 1.55, -0.42], rel: [-0.25, 2.1, 0.55],  fol: [0.2, 0.95, 0.65],  lean: 0 },
        three: { cock: [-0.62, 1.4, -0.4],   rel: [-0.5, 1.8, 0.55],   fol: [0.1, 0.9, 0.65],   lean: 0.12 },
        side:  { cock: [-0.82, 1.15, -0.3],  rel: [-0.85, 1.35, 0.5],  fol: [0.0, 0.85, 0.7],   lean: 0.3 },
        under: { cock: [-0.75, 0.75, -0.2],  rel: [-0.8, 0.85, 0.55],  fol: [0.05, 0.9, 0.75],  lean: 0.5 }
    };
    function armSlotOf(pt) {
        if (!pt) return 'over';
        if (pt.slot) return pt.slot;
        let h = 11; const n = String(pt.name || ''); for (let i = 0; i < n.length; i++) h = (h * 33 + n.charCodeAt(i)) >>> 0;
        const r = (h % 100) / 100;
        return r < 0.38 ? 'over' : r < 0.82 ? 'three' : r < 0.95 ? 'side' : 'under';
    }
    function pitcherHands(p, hh, t) {
        // returns [rightHandTarget, leftHandTarget] in pitcher-local coords (forward = +z)
        const lerpV = (a, b, t_) => [lerp(a[0], b[0], t_), lerp(a[1], b[1], t_), lerp(a[2], b[2], t_)];
        const setR = [-0.03, 1.28, 0.3], setL = [0.03, 1.3, 0.3];
        const high = [[-0.05, 1.95, 0.2], [0.05, 1.9, 0.2]];
        const sl = ARM_SLOTS[S.slot] || ARM_SLOTS.over;      // arm slot: how high the throwing hand cocks / releases
        const cock = [sl.cock, [0.32, 1.55, 0.55]];
        const rel = [sl.rel, [0.3, 1.45, 0.5]];
        const fol = [sl.fol, [0.15, 1.35, 0.3]];
        if (hh <= 1) return [lerpV(setR, high[0], hh), lerpV(setL, high[1], hh)];
        if (hh <= 2) return [lerpV(high[0], cock[0], hh - 1), lerpV(high[1], cock[1], hh - 1)];
        if (hh <= 3) return [lerpV(cock[0], rel[0], hh - 2), lerpV(cock[1], rel[1], hh - 2)];
        return [lerpV(rel[0], fol[0], clamp(hh - 3, 0, 1)), lerpV(rel[1], fol[1], clamp(hh - 3, 0, 1))];
    }

    // mirror a pose left <-> right (for left-handed pitchers)
    const _SWAP = [['hipL', 'hipR'], ['kneeL', 'kneeR'], ['spreadL', 'spreadR'], ['armL', 'armR'], ['elbL', 'elbR'], ['absL', 'absR']];
    function mirrorPose(P) {
        const o = Object.assign({}, P);
        _SWAP.forEach(([a, b]) => { const va = P[a], vb = P[b]; if (vb !== undefined) o[a] = vb; else delete o[a]; if (va !== undefined) o[b] = va; else delete o[b]; });
        ['torsoY', 'hipsY', 'torsoZ', 'hipsZ', 'headY'].forEach(k => { if (o[k] !== undefined) o[k] = -o[k]; });
        return o;
    }
    function updatePitcher(G, info, df) {
        const p = actors.pitcher;
        let P, hh = 0;
        const f = G.ballActive ? (G.frame - G.ballFrame) : 999;
        const humanPitching = info.humanPitching;
        let wu = 0;
        if (humanPitching && (G.phase === info.PH.POWER_GAUGE || G.phase === info.PH.AIM)) wu = G.phase === info.PH.POWER_GAUGE ? G.gaugePos : 0;
        else if (!humanPitching && G.phase === info.PH.WAIT_PITCH) wu = clamp((46 - G.phaseTimer) / 46, 0, 1);
        if (wu > 0) S.lastWu = wu;
        let rootZ = 0;
        if (f < 4) {
            const w = S.lastWu; const A = keyPose(P_WIND, w), t = ease(clamp(f / 4, 0, 1));
            P = lerpPose(A, P_REL, t); hh = lerp(1 + w, 3, t);
            rootZ = lerp(A.rootZ || 0, P_REL.rootZ, t);
        } else if (f < 28) {
            const t = ease((f - 4) / 24); P = lerpPose(P_REL, P_FOLLOW, t); hh = 3 + t; rootZ = lerp(P_REL.rootZ, P_FOLLOW.rootZ, t);
        } else if (f < 70) {
            const t = ease((f - 28) / 42); P = lerpPose(P_FOLLOW, P_SET, t); hh = 4 - t * 4; rootZ = lerp(P_FOLLOW.rootZ, 0, t);
        } else { P = keyPose(P_WIND, wu); hh = (wu > 0) ? (wu <= 0.55 ? wu / 0.55 : 1 + (wu - 0.55) / 0.45) : 0; rootZ = P.rootZ || 0; S.lastWu = wu > 0 ? S.lastWu : 0; }
        const lefty = info.pitcher && info.pitcher.throws === 'L';
        S.slot = armSlotOf(info.pitcher); const sl = ARM_SLOTS[S.slot];
        REL.x = (lefty ? -1 : 1) * sl.rel[0]; REL.y = sl.rel[1] - 0.18;      // release point is on the throwing-arm side, at the arm slot's height
        if (f >= 0 && f < 40) P = Object.assign({}, P, { torsoZ: (P.torsoZ || 0) + sl.lean * Math.sin(clamp(f / 14, 0, 1) * Math.PI / 2) * (f < 28 ? 1 : 1 - (f - 28) / 12) });      // lower slot leans the trunk away
        p.root.position.z = MOUND_Z + 0.1 + rootZ;
        if (lefty) P = mirrorPose(P);
        applyPose(p, P);
        { const gi = (info.pitcher && info.pitcher.girth) || 1; p.hips.scale.set(gi, 1, gi * 1.1); }      // heavier pitchers: wider hips, belly and shoulders
        // glove on the non-throwing hand
        { const tgtHand = lefty ? p.armR.hand : p.armL.hand; if (p.gloveG.parent !== tgtHand) { tgtHand.add(p.gloveG); p.gloveG.scale.x = lefty ? -1 : 1; } }
        p.root.updateMatrixWorld(true);
        const [hr, hl] = pitcherHands(p, hh, 0);
        const mx = lefty ? -1 : 1;
        p.root.localToWorld(v1.set(hr[0] * mx, hr[1], hr[2])); p.root.localToWorld(v2.set(hl[0] * mx, hl[1], hl[2]));
        ikArm(lefty ? p.armL : p.armR, v1, _hintDown.set(-0.4 * mx, -1, -0.2));       // throwing hand
        ikArm(lefty ? p.armR : p.armL, v2, _hintDown.set(0.5 * mx, -1, 0));            // glove hand
        _hintDown.set(0, -1, 0);
        p.handWorld = v1.clone();
    }

    function updateCatcher(G, info, dt) {
        const p = actors.catcher;
        // mitt target: aim spot while a human pitches, ball landing spot once thrown
        let tgt = _tmpW.set(0, ZONE_Y, 0);
        if (info.humanPitching && (G.phase === info.PH.AIM || G.phase === info.PH.POWER_GAUGE) && G.aimState !== 0)
            { const b = BOX[aimMode]; pxToPlane(b.cx + G.aimX * b.hw, b.cy + G.aimY * b.hh, tgt); }
        if (G.ballActive && G.frame - G.ballFrame < 200) {
            const t = clamp((G.frame - G.ballFrame) / G.ballDur, 0, 1);
            const bw = pitchWorld(G, 1, v3); tgt.copy(bw);
        }
        S.mitt.x = damp(S.mitt.x, tgt.x, 14, dt); S.mitt.y = damp(S.mitt.y, tgt.y, 14, dt);
        applyPose(p, P_CROUCH);
        p.root.rotation.y = Math.PI;                    // a steal throw turns him toward the base; square him back up to face the pitcher
        p.torso.rotation.x = 0.55;
        p.root.updateMatrixWorld(true);
        v1.set(S.mitt.x, S.mitt.y, 0.22);
        ikArm(p.armL, v1, _hintDown.set(0.4, -1, 0));
        v2.set(-0.12, 0.65, 0.5); ikArm(p.armR, v2, _hintDown.set(-0.5, -1, 0.3));
        _hintDown.set(0, -1, 0);
        // catcher faces the pitcher: glove side is world +x? (root rotated by PI -> local +x = world -x)
    }

    // ── pitch ball ───────────────────────────────────────
    const REL = new THREE.Vector3(-0.28, 1.92, MOUND_Z + 1.4);
    // pitch path: straight line release -> (pre-break) aim point, plus the break that arrives late, plus a float for loopy pitches
    const _pa = new THREE.Vector3(), _pl = new THREE.Vector3();
    function pitchWorld(G, t, out) {
        pxToPlane(G.ballAX, G.ballAY, _pa); pxToPlane(G.ballEX, G.ballEY, _pl);
        const f = Math.pow(t, G.ballLate || 1);
        out.copy(REL).lerp(_pa.set(_pa.x, _pa.y, 0), t);
        out.x += (_pl.x - _pa.x) * f; out.y += (_pl.y - _pa.y) * f; out.z = 0 + (REL.z * (1 - t));
        out.y += Math.sin(t * Math.PI) * ((G.ballHump || 0) * 0.55 + 0.04);     // curveballs float up before they fall
        return out;
    }

    function updateBall(G, info, dt, df) {
        const phase = G.phase, PH = info.PH;
        // pitched ball
        const contact = G.hitEffectFrame > G.ballFrame && G.hitEffectFrame > 0;
        let show = G.ballActive && !contact;
        if (show) {
            const t = clamp(info.ballProgress, 0, 1);
            if (G.frame - G.ballFrame < 0) show = false;
            if (show) {
                pitchWorld(G, t, ball.position);
                const Rr = ZHW * (info.ballR || 0.147);                                 // radius at the plate: ~4.5 cm (a real ball is 3.7 cm) = the radius used to call strikes
                const toPlate = 1 - t;                                                  // 0 at the plate, 1 at release
                ball.scale.setScalar(Rr * (1 + (aimMode === 'pitch' ? 0.25 : 0.8) * toPlate));   // only a touch bigger far away so it stays visible
                const near = toPlate;
                ballGlow.visible = true; ballGlow.position.copy(ball.position); ballGlow.scale.setScalar(ZHW * (info.ballR || 0.147) * 2.5 * (1 + 0.6 * near)); ballGlow.material.opacity = 0.38; if (G.lastPitchCol) ballGlow.material.color.set(G.lastPitchCol);
                const pid = G.lastPitchId;
                if (pid === 0) ball.rotation.x -= 0.55 * df;                                   // 4-seam: backspin
                else if (pid === 4 || pid === 6) ball.rotation.x += 0.45 * df;                // curve / fork: topspin
                else if (pid === 2 || pid === 3 || pid === 7) { ball.rotation.y += 0.55 * df; ball.rotation.x -= 0.1 * df; }   // slider family: sidespin
                else if (pid === 5) ball.rotation.x -= 0.18 * df;                              // changeup: slow spin
                else { ball.rotation.x -= 0.4 * df; ball.rotation.z += 0.2 * df; }
                ball.visible = true;
                // trail
                for (let i = 0; i < trail.length; i++) {
                    const tt = t - (i + 1) * 0.035;
                    if (tt <= 0 || t >= 1) { trail[i].visible = false; continue; }
                    pitchWorld(G, tt, trail[i].position); trail[i].visible = true;
                    trail[i].scale.setScalar(ZHW * 0.147 * 0.85 * (1 - i * 0.07) * (1 + 0.6 * (1 - tt))); trail[i].material.opacity = 0.34 * (1 - i / trail.length); if (G.lastPitchCol) trail[i].material.color.set(G.lastPitchCol);
                }
                if (t >= 1) { for (const tr of trail) tr.visible = false; ballGlow.visible = false; }
            }
        }
        if (!show) { ball.visible = false; if (ballGlow) ballGlow.visible = false; if (!S.flight) for (const tr of trail) tr.visible = false; }
        // overlay catcher-mitt contact
        if (show && info.ballProgress >= 1) { ball.position.z = 0.22; }
    }

    // ── fielding range ───────────────────────────────────
    // how far (m) a fielder can be from a spot t frames after contact: a reaction delay, then a sprint
    const _fp = new THREE.Vector3();
    function fieldReach(kind, t, k) { return 1.6 + 0.24 * (k || 1) * Math.max(0, t - (kind === 'fly' ? 8 : kind === 'line' ? 10 : 12)); }      // k: the fielder's 守備 factor (a better glove covers more ground)
    // best chance any fielder has at a provisional batted ball c (t0 = 0): slack > 0 → someone gets there in time
    function catchSlack(c) {
        let best = -1e9, who = null;
        for (let t = 6; t <= c.dur + 1; t += 2) {
            flightPos(c, Math.min(t, c.dur), _fp);
            if (_fp.y > 2.8) continue;                          // above a fielder's glove
            for (const f of actors.fielders) { const s = fieldReach(c.kind, t, f.defF) - Math.hypot(f.cur.x - _fp.x, f.cur.z - _fp.z); if (s > best) { best = s; who = f; } }
        }
        return { slack: best, fielder: who };
    }

    // ── batted ball ──────────────────────────────────────
    function startFlight(G, info) {
        const type = G.hitType; if (!type) return;
        actors.fielders.forEach(f => { const d = info && info.defByPos && info.defByPos[f.pos]; f.defF = d ? clamp(1 + (d - 60) * 0.006, 0.78, 1.25) : 1; });
        const R = Math.random;
        let th = clamp(G.hitFlyDir * 0.5, -0.72, 0.72);
        const dir = new THREE.Vector3(Math.sin(th), 0, -Math.cos(th));
        const start = new THREE.Vector3(clamp(G.curX, -1.5, 1.5) * 0.31, 0.85, -0.15);
        let kind, dist, apex, dur, roll = 0, rollDist = 0;
        if (type === 'FOUL') {                         // tipped / glanced: a short ball into foul territory
            const sgn = Math.sign(G.hitFlyDir) || 1; th = sgn * (0.95 + R() * 0.35);
            dir.set(Math.sin(th), 0, -Math.cos(th)); kind = 'fly'; dist = 18 + R() * 26; apex = 10 + R() * 12; dur = 52;
        } else if (type === 'HR') { kind = 'fly'; dist = bowlR(th) + 18; apex = 38; dur = 112; }
        else if (type === '3B') {                        // into the gap and to the wall
            if (G.hitKind === 'line') { kind = 'line'; dist = 84 + R() * 12; apex = 8 + R() * 3; dur = 56; roll = 44; rollDist = 14; }
            else { kind = 'fly'; dist = 90 + R() * 10; apex = 26; dur = 84; roll = 44; rollDist = 12; }
        }
        else if (type === '2B') {
            if (G.hitKind === 'line') { kind = 'line'; dist = 70 + R() * 14; apex = 7 + R() * 3; dur = 52; roll = 36; rollDist = 18; }
            else { kind = 'fly'; dist = 78 + R() * 12; apex = 22; dur = 76; roll = 36; rollDist = 18; }
        }
        else if (type === '1B' && G.hitKind !== 'bunt') {
            if (G.hitKind === 'ground') { kind = 'grounder'; dist = 42; apex = 0.9; dur = 52; roll = 30; rollDist = 18; }
            else if (G.hitKind === 'line') { kind = 'line'; dist = 38 + R() * 12; apex = 3.5; dur = 34; roll = 28; rollDist = 14; }
            else { kind = 'fly'; dist = 36 + R() * 14; apex = 9; dur = 40; roll = 28; rollDist = 14; }
        } else if (G.hitKind === 'bunt') {                // a bunt dribbles into the infield grass
            th = clamp(G.hitFlyDir * 0.55, -0.55, 0.55); dir.set(Math.sin(th), 0, -Math.cos(th));
            kind = 'grounder'; dist = 5 + R() * 4; apex = 0.25; dur = 22; roll = 26; rollDist = 3 + R() * 2;      // deadened off the bat: a soft tap that dribbles to a stop
        } else { // OUT
            if (G.hitKind === 'ground') { kind = 'grounder'; dist = 26 + R() * 8; apex = 0.7; dur = 30; }
            else if (G.hitKind === 'pop') { kind = 'fly'; dist = 13 + R() * 6; apex = 26; dur = 68; }
            else if (G.hitKind === 'line') { kind = 'line'; dist = 28 + R() * 40; apex = 3 + R() * 3; dur = Math.round(30 + dist / 3); }
            else { kind = 'fly'; dist = 55 + R() * 28; apex = 30; dur = 84; }
        }
        let pickWho = null;
        if (type !== 'FOUL' && type !== 'HR' && G.hitKind !== 'bunt') {
            // fielding range: an out is hit where a fielder can get to it in time, a base hit drops where nobody can
            const fs = actors.fielders, hit = type !== 'OUT', nice = !!G.nicePlay && !hit;
            const mk = (th2, d2) => { const dr = new THREE.Vector3(Math.sin(th2), 0, -Math.cos(th2)); const e = start.clone().addScaledVector(dr, d2); e.y = 0; return { t0: 0, kind, start, dir: dr, dist: d2, apex, dur, roll, rollDist, end: e }; };
            let pick = null, best = null;
            for (let tries = 0; tries < 90 && !pick; tries++) {
                let th2, d2;
                if (!hit) {
                    const pool = fs.filter(f => (kind === 'grounder' || G.hitKind === 'pop') ? !/^(LF|CF|RF)$/.test(f.pos) : G.hitKind === 'fly' ? /^(LF|CF|RF)$/.test(f.pos) : true);      // a fly ball (sacrifice fly) is an outfield catch; an infielder's is a pop-up
                    const f = pool[Math.floor(R() * pool.length)], rr = fieldReach(kind, dur, f.defF) * 0.75;
                    const x = f.cur.x + (R() - 0.5) * 2 * rr, z = f.cur.z + (R() - 0.5) * 2 * rr;
                    d2 = Math.hypot(x, z); th2 = Math.atan2(x, -z);
                    if (!(Math.abs(th2) < 0.7 && (kind !== 'grounder' || d2 > 14) && d2 > 10)) continue;
                } else {
                    th2 = (R() - 0.5) * 1.4; d2 = Math.min(Math.max(dist * (0.82 + R() * 0.36), type === '3B' ? 80 : type === '2B' ? 64 : 0), bowlR(th2) - 8);      // extra-base hits land deep, never a shallow bloop
                }
                // (a grounder only just beyond reach with a man on first would look like a double play, so it must clear by more)
                const sl = catchSlack(mk(th2, d2)), score = hit ? -sl.slack : sl.slack;
                const good = hit ? sl.slack < (kind === 'fly' ? -3.5 : (kind === 'grounder' && G.runners && G.runners[0] && G.outs < 2) ? -4.5 : -1.5) : (sl.slack > 0.8 && (!nice || sl.slack < 3.5 || tries > 45));
                const cand = { th2, d2, who: sl.fielder, score };
                if (good) pick = cand; else if (!best || score > best.score) best = cand;
            }
            const ch = pick || best;
            if (ch) { th = ch.th2; dist = ch.d2; dir.set(Math.sin(th), 0, -Math.cos(th)); if (!hit) pickWho = ch.who; }
        }
        if (roll && type !== 'HR' && type !== 'FOUL') rollDist = Math.min(rollDist, Math.max(0, wallR(th) - 2 - dist));      // a ball that rolls to the wall stops there, however near the wall is
        const end = start.clone().addScaledVector(dir, dist); end.y = 0;
        const landing = end.clone();
        const fl = { t0: G.frame, type, kind, start, dir, dist, apex, dur, roll, rollDist, end, landing, catch: type === 'OUT', fielder: null, arrive: 0, spin: rnd(0.3, 0.9) };
        // the fielder who plays it: the one with the best chance on an out, else whoever is nearest to where it stops
        const rest = roll ? end.clone().addScaledVector(dir, rollDist) : end;
        let best = null, bd = 1e9;
        actors.fielders.forEach(f => { const d = Math.hypot(f.cur.x - rest.x, f.cur.z - rest.z); if (d < bd) { bd = d; best = f; } });
        if (pickWho) best = pickWho;
        if (G.hitKind === 'bunt' && type !== 'FOUL') {          // whoever is closest of pitcher / catcher / corner men charges in
            let bb = null, bdd = 1e9; actors.fielders.forEach(f => { if (!/^(P|C|1B|3B)$/.test(f.pos)) return; const d = Math.hypot(f.cur.x - rest.x, f.cur.z - rest.z); if (d < bdd) { bdd = d; bb = f; } });
            if (bb) best = bb;
        }
        if (type !== 'HR' && type !== 'FOUL') {
            fl.fielder = best; fl.rest = rest;
            const isBunt = G.hitKind === 'bunt', react = isBunt ? 3 : kind === 'grounder' ? 12 : kind === 'line' ? 10 : 8;           // he breaks after this many frames, then runs flat out (same numbers as fieldReach)
            if (isBunt) {                                       // charges in at running pace and scoops it up where it stopped
                fl.pickT = dur + Math.round(roll * 0.7); flightPos(fl, G.frame + fl.pickT, _fp);
                for (let it = 0; it < 4; it++) {
                    const need = Math.ceil(react + Math.hypot(_fp.x - best.cur.x, _fp.z - best.cur.z) / 0.26);
                    if (need <= fl.pickT) break;
                    fl.pickT = need; flightPos(fl, G.frame + fl.pickT, _fp);
                }
                best.chase = { tx: _fp.x, tz: _fp.z, t0: G.frame, arrive: G.frame + fl.pickT, react };
                fl.hold = Math.max(0, fl.pickT - dur - 5);        // the throw waits until he has it
            }
            else if (fl.catch) best.chase = { tx: end.x, tz: end.z, t0: G.frame, arrive: G.frame + (G.hitKind === 'bunt' ? dur + 2 : dur - 2), react };
            else {                                             // a base hit: he reaches it while it is still rolling, as late as his legs make it
                fl.pickT = dur + Math.round(roll * 0.55); flightPos(fl, G.frame + fl.pickT, _fp);
                for (let it = 0; it < 4; it++) {
                    const need = Math.ceil(react + Math.hypot(_fp.x - best.cur.x, _fp.z - best.cur.z) / 0.25);
                    if (need <= fl.pickT) break;
                    fl.pickT = need; flightPos(fl, G.frame + fl.pickT, _fp);
                }
                best.chase = { tx: _fp.x, tz: _fp.z, t0: G.frame, arrive: G.frame + fl.pickT, react };
            }
            fl.nice = !!G.nicePlay && type === 'OUT'; fl.dp = !!G.dpPlay && type === 'OUT';
            if (!isBunt) fl.hold = fl.nice && kind === 'grounder' ? 12 : 0;                          // a diving stop takes a moment to get up and throw
            if (type === 'OUT' && kind === 'grounder') setupLegs(fl, best, G);
            else setupAirLegs(fl, best);
        }
        S.flight = fl;
        // contact flash + shake
        flashSprite.position.copy(start); flashSprite.material.opacity = 1; S.flashT = 0;
        S.shake = type === 'HR' ? 0.9 : G.hitKind === 'bunt' ? 0.12 : 0.5;
        if (type === 'HR') S.celebrate = 1;
    }


    // ── ground-out / double-play throws ──────────────────
    const BAG = [0, 1, 2, 3].map(i => ({ x: BASES[i][0], z: BASES[i][1] }));
    function setupLegs(fl, f, G) {
        let one = actors.fielders.find(p => p.pos === '1B'); const g0 = fl.dur + 5 + (fl.hold || 0);   // leg times are relative to the hit
        fl.legs = [];
        if (fl.dp) {
            const cover = actors.fielders.find(p => p.pos === (f.pos === 'SS' ? '2B' : 'SS'));
            if (cover && one && cover !== f) {
                fl.legs.push({ from: f, to: cover, at: { x: BAG[2].x - 0.5, z: BAG[2].z + 0.7 }, t0: g0, d: 14 });
                fl.legs.push({ from: cover, to: one, at: { x: BAG[1].x - 0.3, z: BAG[1].z + 0.6 }, t0: g0 + 17, d: 14 });
                cover.chase = { tx: BAG[2].x - 0.5, tz: BAG[2].z + 0.7, t0: fl.t0, arrive: fl.t0 + fl.dur + 5 };
                one.chase = { tx: BAG[1].x - 0.3, tz: BAG[1].z + 0.6, t0: fl.t0, arrive: fl.t0 + fl.dur + 24 };
                fl.cover = cover; fl.one = one;
            }
        } else if (one && (one !== f || actors.fielders.find(p => p.pos === '2B'))) {
            if (one === f) one = actors.fielders.find(p => p.pos === '2B');
            fl.legs.push({ from: f, to: one, at: { x: BAG[1].x - 0.3, z: BAG[1].z + 0.6 }, t0: g0, d: 16 });
            one.chase = { tx: BAG[1].x - 0.3, tz: BAG[1].z + 0.6, t0: fl.t0, arrive: fl.t0 + fl.dur + 12 };
            fl.one = one;
        }
        fl.holder = f;
        // the batter runs to first (and is out when the ball gets there); in a double play the runner from first is forced at second
        const arrive = (fl.legs.length ? fl.legs[fl.legs.length - 1].t0 + fl.legs[fl.legs.length - 1].d : fl.t0 + fl.dur + 14) - fl.t0;
        const o = actors.extras.find(q => !q.root.visible && !q.runnerBusy);
        if (o) { o.root.visible = true; o.runnerBusy = true; o.root.position.set(-0.9, 0, 0.1); o.path = [[BAG[1].x, BAG[1].z]]; o.spd = Math.max(0.3, Math.hypot(BAG[1].x + 0.9, BAG[1].z - 0.1) / (arrive + 3)); o.leaving = true; o.fast = false; o.arrived = false; o.phase = 0; o.stealing = false; fl.batRunner = o; }
        S.legCleanup = true;
    }

    // after a catch or a fielded base hit: the ball goes to a base / a teammate
    function setupAirLegs(fl, f) {
        const F = k => actors.fielders.find(p => p.pos === k), isIn = p => !/^(LF|CF|RF)$/.test(p.pos), hit = !fl.catch;
        const fx = f.chase.tx, fz = f.chase.tz;
        let recv, at;
        if (hit && fl.type === '1B' && isIn(f)) { recv = F('1B'); at = { x: BAG[1].x - 0.3, z: BAG[1].z + 0.6 }; }
        else if (!hit && isIn(f)) {                              // caught in the infield: a toss to the nearest other infielder
            recv = actors.fielders.filter(p => p !== f && isIn(p)).sort((a, b) => Math.hypot(a.cur.x - fx, a.cur.z - fz) - Math.hypot(b.cur.x - fx, b.cur.z - fz))[0];
            if (recv) at = { x: recv.cur.x, z: recv.cur.z };
        } else { recv = fx >= 0 ? F('2B') : F('SS'); at = { x: BAG[2].x - 0.5, z: BAG[2].z + 0.7 }; }     // outfielder: throw it in to second
        if (!recv || recv === f) return;
        const rel = (hit ? fl.pickT : fl.dur - 2) + 6, d = clamp(Math.round(Math.hypot(at.x - fx, at.z - fz) / 2.4), 9, 34);
        fl.legs = [{ from: f, to: recv, at, t0: rel, d, h: clamp(d * 0.12, 1.2, 3.4) }];
        recv.chase = { tx: at.x, tz: at.z, t0: fl.t0, arrive: fl.t0 + rel };
        if (hit && fl.type === '3B' && !isIn(f)) {              // a triple: relay man at the cutoff, then on to third
            const third = F('3B'), cut = { x: fx * 0.45, z: fz * 0.45 + 4 }, d1 = clamp(Math.round(Math.hypot(cut.x - fx, cut.z - fz) / 2.4), 9, 34);
            const relay = fx >= 0 ? F('2B') : F('SS');
            if (third && relay && relay !== third) {
                const at3 = { x: BAG[3].x + 0.5, z: BAG[3].z + 0.7 }, d2 = clamp(Math.round(Math.hypot(at3.x - cut.x, at3.z - cut.z) / 2.4), 9, 30);
                fl.legs = [{ from: f, to: relay, at: cut, t0: rel, d: d1, h: clamp(d1 * 0.12, 1.2, 3.4) }, { from: relay, to: third, at: at3, t0: rel + d1 + 3, d: d2, h: 1.6 }];
                relay.chase = { tx: cut.x, tz: cut.z, t0: fl.t0, arrive: fl.t0 + rel }; third.chase = { tx: at3.x, tz: at3.z, t0: fl.t0, arrive: fl.t0 + rel + d1 };
            }
        }
        fl.holder = f;
    }

    // thrower: wind-up then release toward (tx, tz); u in 0..1
    function throwPose(p, tx, tz, u) {
        faceToward(p, tx, tz);
        const P = Object.assign({}, P_FIELD, { torsoX: 0.25 - 0.5 * u, hipL: 0.6 * u, kneeL: 0.5 - 0.3 * u, crouch: 0.1 }); applyPose(p, P);
        p.root.updateMatrixWorld(true);
        const dx = tx - p.root.position.x, dz = tz - p.root.position.z, d = Math.hypot(dx, dz) || 1, ux = dx / d, uz = dz / d, w = u < 0.45 ? u / 0.45 : 1;
        const back = [p.root.position.x - ux * 0.55, 1.75, p.root.position.z - uz * 0.55], fwd = [p.root.position.x + ux * 0.8, 1.55, p.root.position.z + uz * 0.8];
        const k = u < 0.45 ? 0 : (u - 0.45) / 0.55;
        v1.set(lerp(back[0], fwd[0], k), lerp(back[1], fwd[1], k), lerp(back[2], fwd[2], k));
        ikArm(p.armR, v1, _hintDown.set(-0.3, -0.5, 0)); _hintDown.set(0, -1, 0);
    }

    function updateLegs(G, fl, t) {
        if (!fl.legs || !fl.legs.length) return null;
        // where is the ball? in a glove, or flying between two players
        let holder = fl.fielder, pos = null;
        for (const leg of fl.legs) {
            const u = (t - leg.t0) / leg.d;
            if (u >= 1) { holder = leg.to; continue; }
            if (u >= 0) {
                v2.set(leg.from.root.position.x, 1.5, leg.from.root.position.z); v3.set(leg.at.x, 1.25, leg.at.z);
                pos = hitBall.position.copy(v2).lerp(v3, u); pos.y += Math.sin(u * Math.PI) * (leg.h || 1.2);   // a flat, quick throw
            }
            break;
        }
        return { holder, pos };
    }

    function flightPos(fl, f, out) {
        const t = f - fl.t0;
        const air = t / fl.dur;
        if (air < 1) {
            const h = fl.kind === 'grounder' ? Math.abs(Math.sin(air * Math.PI * (fl.dist / 9))) * fl.apex * (1 - air * 0.6) : 4 * fl.apex * air * (1 - air);
            out.copy(fl.start).addScaledVector(fl.dir, fl.dist * (fl.kind === 'grounder' ? 1 - Math.pow(1 - air, 1.6) : air));
            out.y = fl.start.y * (1 - air) + h + 0.075; return out;
        }
        if (fl.roll) {
            const r = clamp((t - fl.dur) / fl.roll, 0, 1);
            out.copy(fl.end).addScaledVector(fl.dir, fl.rollDist * easeOut(r)); out.y = 0.075 + Math.abs(Math.sin(r * 9)) * 0.25 * (1 - r); return out;
        }
        out.copy(fl.end); out.y = 0.075; return out;
    }

    function updateFlight(G, info, dt) {
        if (S.hitFrame !== G.hitEffectFrame) { S.hitFrame = G.hitEffectFrame; if (G.hitEffectFrame > 0 && G.hitType) startFlight(G, info); }
        const fl = S.flight;
        if (!fl) { hitBall.visible = false; ballShadow.visible = false; return; }
        const t = G.frame - fl.t0;
        if (t < 0) { hitBall.visible = false; return; }
        flightPos(fl, G.frame, hitBall.position);
        hitBall.visible = true;
        hitBall.rotation.x += 0.4; hitBall.rotation.z += 0.2;
        hitBall.scale.setScalar(0.04 * clamp(hitBall.position.distanceTo(camera.position) / 14, 1, 2.8));      // keep it readable when the camera is far away
        // catch: ball sticks to the fielder's glove
        if (((fl.catch && fl.pickT === undefined) ? t >= fl.dur - 1 : (fl.pickT !== undefined && t >= fl.pickT)) && fl.fielder) {
            const st = updateLegs(G, fl, t), f = (st && st.holder) || fl.fielder;
            if (st && st.pos) { /* ball already positioned mid-throw */ }
            else { f.gloveG.getWorldPosition(v1); hitBall.position.copy(v1); }
        }
        if (fl.type === 'HR' && t > fl.dur) { hitBall.visible = false; }
        // shadow
        const air = t < fl.dur;
        ballShadow.visible = hitBall.visible && !(fl.type === 'HR' && t > fl.dur * 0.97);
        ballShadow.position.set(hitBall.position.x, 0.03, hitBall.position.z);
        const hs = 1 + hitBall.position.y * 0.12; ballShadow.scale.set(0.4 * hs, 0.4 * hs, 1);
        ballShadow.material.opacity = clamp(1 - hitBall.position.y / 40, 0.15, 1);
        // trail
        for (let i = 0; i < trail.length; i++) {
            const tf = G.frame - (i + 1) * 1.6; if (tf < fl.t0 || !air || fl.kind === 'grounder' && false) { trail[i].visible = false; continue; }
            flightPos(fl, tf, trail[i].position); trail[i].visible = true; trail[i].scale.setScalar(0.045 * (1 - i * 0.09)); trail[i].material.opacity = 0.28 * (1 - i / trail.length);
        }
        if (S.flashT !== undefined) { S.flashT += dt; flashSprite.material.opacity = clamp(1 - S.flashT * 5, 0, 1); flashSprite.scale.setScalar(1.2 + S.flashT * 6); }
        if (fl.type === 'HR' && t === Math.round(fl.dur * 0.7)) { /* placeholder for hooks */ }
        // fireworks on HR
        if (fl.type === 'HR' && t > fl.dur * 0.55 && !fl.fw) { fl.fw = true; for (let i = 0; i < 5; i++) setTimeout(() => burst(rnd(-45, 45), rnd(35, 60), -bowlR(0) - rnd(10, 40), [0xffd23a, 0xff5a3a, 0x6ad0ff, 0xffffff][i % 4], 70), i * 260); }
    }

    function burst(x, y, z, color, n) {
        for (let i = 0; i < n; i++) {
            const a = rnd(0, Math.PI * 2), b = Math.acos(rnd(-1, 1)), sp = rnd(6, 16);
            const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false }));
            s.position.set(x, y, z); s.scale.set(3.2, 3.2, 1); scene.add(s);
            particles.push({ s, v: new THREE.Vector3(Math.sin(b) * Math.cos(a) * sp, Math.cos(b) * sp, Math.sin(b) * Math.sin(a) * sp), life: 1.4 });
        }
    }
    function updateParticles(dt) {
        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i]; p.life -= dt; p.v.y -= 7 * dt; p.v.multiplyScalar(1 - 0.9 * dt);
            p.s.position.addScaledVector(p.v, dt); p.s.material.opacity = clamp(p.life, 0, 1);
            if (p.life <= 0) { scene.remove(p.s); p.s.material.dispose(); particles.splice(i, 1); }
        }
    }

    // ── fielders ────────────────────────────────────────
    function runPose(P, ph, amp) {
        const s = Math.sin(ph), c = Math.cos(ph);
        // sprint: forward lean, high knee drive on the recovery leg, arms pumping from the shoulder with ~90° elbows, a little bounce and counter-twist
        P.torsoX = 0.3 * amp; P.torsoY = -0.12 * s * amp; P.headX = -0.15 * amp;
        P.hipL = 1.0 * s * amp + 0.15; P.hipR = -1.0 * s * amp + 0.15;
        P.kneeL = 0.25 + 1.25 * Math.max(0, c) * amp; P.kneeR = 0.25 + 1.25 * Math.max(0, -c) * amp;
        P.armL = -1.15 * s * amp + 0.1; P.armR = 1.15 * s * amp + 0.1; P.elbL = 1.45 + 0.25 * s * amp; P.elbR = 1.45 - 0.25 * s * amp;
        P.crouch = (0.05 + 0.035 * Math.abs(Math.cos(ph))) * amp; P.absL = 0.14; P.absR = 0.14;
        return P;
    }

    function updateFielders(G, info, dt, df) {
        const fl = S.flight;
        actors.fielders.forEach((f, i) => {
            let tx = f.home.x, tz = f.home.z, sp = 0.09;
            const inWide = true;
            if (f.chase && fl) {
                const c = f.chase, rc = c.react || 0, span = Math.max(1, c.arrive - c.t0 - rc), k = clamp((G.frame - c.t0 - rc) / span, 0, 1), kk = rc ? k : easeOut(k);      // with a reaction time he runs at a steady pace, so a ball he cannot reach visibly gets past him
                tx = lerp(f.home.x, c.tx, kk); tz = lerp(f.home.z, c.tz, kk); sp = 0;
                const moving = k < 0.98;
                f.cur.x = tx; f.cur.z = tz; f.root.position.x = tx; f.root.position.z = tz;
                if (moving) faceToward(f, c.tx, c.tz);
                else faceToward(f, 0, 0);
                if (moving) { f.phase += 0.55 * df; applyPose(f, runPose({}, f.phase, 1)); }
                else { f.phase += 0.04 * df; applyPose(f, P_FIELD); }
                f.root.rotation.x = 0; f.root.position.y = 0;
                // spectacular play: lay out for the ball
                const ft = fl ? G.frame - fl.t0 : 0;
                if (fl && fl.nice && fl.fielder === f) {
                    const u = clamp((ft - (fl.dur - 10)) / 10, 0, 1), rec = clamp((ft - (fl.dur + 14 + (fl.hold || 0))) / 12, 0, 1), amt = ease(u) * (1 - ease(rec));
                    if (amt > 0.01) {
                        faceToward(f, fl.end.x, fl.end.z);
                        applyPose(f, { crouch: 0.2, torsoX: 0.2, hipL: -0.3, hipR: -0.35, kneeL: 0.2, kneeR: 0.3, armL: 2.3, armR: 2.0, elbL: 0.1, elbR: 0.2, absL: 0.3, absR: 0.3 });
                        f.root.rotation.x = 1.3 * amt; f.root.position.y = 0.5 * amt;
                    }
                }
                f.root.updateMatrixWorld(true);
                if (fl && fl.catch && fl.fielder === f && k >= 0.9) { // glove up to the ball
                    ikArm(f.armL, hitBall.position, _hintDown.set(0.3, -1, 0)); _hintDown.set(0, -1, 0);
                }
                // throwing / receiving on a ground out or a double play
                if (fl && fl.legs && fl.legs.length) {
                    for (const leg of fl.legs) {
                        const u = (ft - leg.t0 + 4) / (leg.d + 4);
                        if (leg.from === f && u > 0 && u < 1.15) { throwPose(f, leg.at.x, leg.at.z, clamp(u, 0, 1)); }
                        else if (leg.to === f && ft >= leg.t0 && ft < leg.t0 + leg.d + 10) {
                            faceToward(f, leg.from.root.position.x, leg.from.root.position.z); f.root.updateMatrixWorld(true);
                            ikArm(f.armL, v1.set(f.root.position.x + (leg.from.root.position.x - f.root.position.x) * 0.12, 1.3, f.root.position.z + (leg.from.root.position.z - f.root.position.z) * 0.12), _hintDown.set(0.3, -1, 0)); _hintDown.set(0, -1, 0);
                        }
                    }
                }
                return;
            }
            if (!fl || !f.chase) f.chase = null;
            f.root.rotation.x = 0; f.root.position.y = 0;
            if (!f.base0) f.base0 = { x: f.home.x, z: f.home.z };
            if (!fl && info.batter) {
                // pre-pitch positioning: pull-side shift and depth by the batter's power (the shifted spot becomes the fielder's new base)
                const pull = (info.batSide || info.batter.bats) === 'L' ? 1 : -1, out = /^(LF|CF|RF)$/.test(f.pos), pw = info.batter.pow || 60;
                const gx = f.base0.x + pull * (out ? 5 : 2.2) * (f.pos === '1B' ? 0.3 : 1), gz = f.base0.z - (out ? clamp((pw - 60) / 6, -4, 6) : 0);
                f.home.x += (gx - f.home.x) * 0.03 * df; f.home.z += (gz - f.home.z) * 0.03 * df;
            }
            if (fl && fl.type !== 'FOUL' && fl.fielder !== f) {
                // everybody else breaks toward the ball a few metres (first step / backing up)
                const k = clamp((G.frame - fl.t0) / 30, 0, 1), bx = fl.landing.x, bz = fl.landing.z, d = Math.hypot(bx - f.home.x, bz - f.home.z) || 1, mv = Math.min(5, d * 0.3) * ease(k);
                const tx2 = f.home.x + (bx - f.home.x) / d * mv, tz2 = f.home.z + (bz - f.home.z) / d * mv;
                f.cur.x += (tx2 - f.cur.x) * 0.12 * df; f.cur.z += (tz2 - f.cur.z) * 0.12 * df;
                f.root.position.x = f.cur.x; f.root.position.z = f.cur.z; faceToward(f, bx, bz);
                f.phase += 0.4 * df; applyPose(f, runPose({}, f.phase, 0.7)); f.root.visible = true; return;
            }
            // drift back home
            const dx = f.home.x - f.cur.x, dz = f.home.z - f.cur.z, d = Math.hypot(dx, dz);
            if (d > 0.05) { const st = Math.min(d, 0.22 * df); f.cur.x += dx / d * st; f.cur.z += dz / d * st; f.root.position.x = f.cur.x; f.root.position.z = f.cur.z; faceToward(f, f.home.x, f.home.z); f.phase += 0.5 * df; applyPose(f, runPose({}, f.phase, 0.9)); }
            else {
                faceToward(f, 0, 0); f.phase += 0.03 * df; const P = Object.assign({}, P_FIELD); P.crouch += Math.sin(f.phase + i) * 0.015;
                // ready creep: as the pitch is on its way, every fielder sinks into an athletic crouch, weight forward, glove out
                const tgtR = (G.phase === info.PH.BATTING || G.phase === info.PH.BALL_FLIGHT || G.phase === info.PH.POWER_GAUGE || (G.phase === info.PH.WAIT_PITCH && G.phaseTimer < 18)) && f.pos !== 'C' ? 1 : 0;
                f.ready = (f.ready || 0) + (tgtR - (f.ready || 0)) * Math.min(1, 0.18 * df); const k = f.ready;
                if (k > 0.01) { P.crouch += 0.12 * k; P.torsoX += 0.18 * k; P.kneeL += 0.35 * k; P.kneeR += 0.35 * k; P.hipL += 0.25 * k; P.hipR += 0.25 * k; P.spreadL += 0.08 * k; P.spreadR += 0.08 * k; P.armL += 0.25 * k; P.armR += 0.15 * k; }
                applyPose(f, P);
            }
            f.root.visible = true;
        });
    }

    // ── batter ──────────────────────────────────────────
    function updateBatter(G, info, dt, df) {
        const p = actors.batter, wrap = actors.batterWrap;
        const left = (info.batSide || info.batter.bats) === 'L', mr = left ? -1 : 1; S.batLeft = left;   // mr mirrors the right-handed pose for lefties
        wrap.scale.x = 1;
        p.root.position.x = -0.95 * mr; p.root.rotation.y = mr * Math.PI / 2;
        // swing progress
        let s = -1;
        if (G.batSwingFrame >= 0 && G.frame - G.batSwingFrame < 60) s = (G.frame - G.batSwingFrame) / 20 + 0.28;
        else if (!info.humanBatting && G.aiSwing && G.frame >= G.aiSwingFrame - 8 && G.ballActive) s = (G.frame - (G.aiSwingFrame - 8)) / 20 + 0.28;
        s = s >= 0 ? Math.min(s, 1.4) : -1;
        const bunT = info.buntT, buntAct = bunT >= 0 && bunT < 34;      // the bunt itself: bat pushed out to meet the ball, then pulled back
        if (info.bunt || buntAct) s = -1;
        // right-handed reference pose: front (pitcher-side) leg = left leg
        const stance = { crouch: 0.14, torsoX: 0.22, torsoY: 0.08, hipsY: 0.12, hipL: 0.42, hipR: 0.38, kneeL: 0.78, kneeR: 0.85, spreadL: 0.34, spreadR: 0.34, headY: 1.2, headX: 0.08 };
        // each batter gets his own stance: archetype from stats, tweaked by a hash of his name so no two look quite alike
        const bt = info.batter || {}, nm = String(bt.name || ''); let hh = 7; for (let i = 0; i < nm.length; i++) hh = (hh * 31 + nm.charCodeAt(i)) >>> 0;
        const h1 = (hh % 97) / 97, h2 = ((hh >> 7) % 89) / 89, h3 = ((hh >> 13) % 83) / 83;
        const arch = (bt.pow || 0) >= 80 ? (h1 < 0.5 ? 1 : 4) : ((bt.con || 0) >= 75 && (bt.pow || 0) < 70) ? (h1 < 0.6 ? 2 : 3) : Math.floor(h1 * 5);
        const sty = { holdRz: 0, holdPy: 0, waggle: 1, kick: 0 };
        if (arch === 1) { stance.crouch += 0.12; stance.kneeL += 0.12; stance.kneeR += 0.12; stance.spreadL += 0.14; stance.spreadR += 0.14; stance.torsoX += 0.1; sty.holdRz = 0.1; }      // deep, wide power stance
        else if (arch === 2) { stance.crouch -= 0.08; stance.kneeL -= 0.2; stance.kneeR -= 0.2; stance.spreadL -= 0.08; stance.spreadR -= 0.08; stance.torsoX -= 0.08; sty.holdRz = -0.2; sty.holdPy = 0.08; }      // upright, bat held high
        else if (arch === 3) { stance.spreadL -= 0.12; stance.spreadR -= 0.12; stance.torsoY += 0.12; stance.hipsY += 0.08; sty.waggle = 3.2; sty.holdRz = 0.05; }      // narrow, open, big bat waggle
        else if (arch === 4) { sty.kick = 1; stance.crouch += 0.04; sty.waggle = 1.5; }      // leg kick timing mechanism
        stance.crouch += (h2 - 0.5) * 0.06; stance.spreadL += (h3 - 0.5) * 0.08; stance.spreadR += (h3 - 0.5) * 0.08; sty.holdRz += (h3 - 0.5) * 0.14; stance.torsoY += (h2 - 0.5) * 0.08;
        let P, hold = { rx: -0.05, rz: 0.55, ry: 0.0, px: -0.1, py: 0.4, pz: 0.12 };
        const wob = Math.sin(G.frame * 0.09 * (sty.waggle > 1 ? 1.6 : 1)) * 0.03 * sty.waggle;
        if (s < 0) {
            P = Object.assign({}, stance); P.torsoZ = wob; hold.rz += wob + sty.holdRz; hold.py += sty.holdPy;
            if (sty.kick) { const ph = (G.frame % 150) / 150, k = ph > 0.7 ? Math.sin((ph - 0.7) / 0.3 * Math.PI) : 0; P.hipL += 0.55 * k; P.kneeL += 0.5 * k; }
            if (info.bunt || buntAct) { P.torsoY = 1.3; P.hipsY = 1.0; P.headY = -1.1; P.torsoX = 0.35; P.torsoZ = 0; P.crouch = 0.3; P.kneeL = 1.0; P.kneeR = 1.0; P.hipL = 0.6; P.hipR = 0.55; P.spreadL = 0.5; P.spreadR = 0.5; hold = { rx: -0.35, rz: 1.35, ry: 0.0, px: 0.0, py: 0.6, pz: 0.72 };      }       // squared to the pitcher, bat flat across the front with the barrel over the plate
            if (buntAct) {
                const push = bunT < 9 ? Math.sin(bunT / 9 * Math.PI / 2) : Math.max(0, 1 - (bunT - 9) / 14), hit = bunT < 9 ? 0 : Math.max(0, 1 - (bunT - 9) / 8);
                hold.pz = 0.72 + 0.28 * push; hold.py = 0.6 - 0.08 * push; hold.rx = -0.35 - 0.2 * push + 0.15 * hit;      // reach out, then cushion back on contact
                P.torsoX += 0.2 * push; P.kneeL += 0.22 * push; P.kneeR += 0.22 * push; P.crouch += 0.1 * push;
            }
        } else {
            const T = clamp(s, 0, 1), e = ease(clamp(T / 0.9, 0, 1));
            P = Object.assign({}, stance);
            P.hipsY = lerp(stance.hipsY, 1.15, ease(clamp(T / 0.7, 0, 1)));
            P.torsoY = lerp(stance.torsoY, 1.3, e);
            P.headY = clamp(1.2 - P.hipsY - P.torsoY, -0.9, 1.3);
            P.hipL = lerp(stance.hipL, 0.7, e); P.kneeL = lerp(stance.kneeL, 0.35, e); P.kneeR = lerp(stance.kneeR, 1.1, e); P.hipR = lerp(stance.hipR, -0.1, e);
            P.torsoX = lerp(stance.torsoX, 0.2, e);
            hold = { rx: lerp(-0.05, -0.12, e), rz: lerp(0.55 + sty.holdRz, -1.52, ease(clamp(T / 0.55, 0, 1))), ry: lerp(0, 0.25, e), px: lerp(-0.1, 0.0, e), py: lerp(0.4 + sty.holdPy, 0.34, e), pz: lerp(0.12, 0.34, e) };
        }
        if (left) { // mirror: swap legs, flip every lateral rotation
            [P.hipL, P.hipR] = [P.hipR, P.hipL]; [P.kneeL, P.kneeR] = [P.kneeR, P.kneeL];
            P.torsoY *= -1; P.hipsY *= -1; P.headY *= -1; P.torsoZ = -(P.torsoZ || 0);
            hold.rz *= -1; hold.ry *= -1; hold.px *= -1;
        }
        applyPose(p, P);
        p.guards.forEach(gd => gd.visible = false); p.guards[left ? 1 : 0].visible = true;   // lead elbow: left arm for righties, right arm for lefties
        p.holder.position.set(hold.px, hold.py, hold.pz); p.holder.rotation.set(hold.rx, hold.ry, hold.rz);
        p.root.updateMatrixWorld(true);
        // hands grip the handle: bottom hand = the one on the pitcher side
        p.holder.localToWorld(v1.set(0, 0.05, 0)); p.holder.localToWorld(v2.set(0, 0.19, 0));
        const bottom = left ? p.armR : p.armL, top = left ? p.armL : p.armR;
        ikArm(bottom, v1, _hintDown.set(0.3 * (left ? -1 : 1), -1, 0.3));
        ikArm(top, v2, _hintDown.set(-0.3 * (left ? -1 : 1), -1, 0.3));
        _hintDown.set(0, -1, 0);
    }

    // ── runners ─────────────────────────────────────────

    // ── stealing a base: sprint, slide, dust ──────────────
    function slidePose(P) {
        return Object.assign(P, { crouch: 0.62, torsoX: -0.7, hipL: 1.35, kneeL: 0.12, hipR: 0.3, kneeR: 1.7, spreadL: 0.05, spreadR: 0.2, armL: 2.3, elbL: 0.3, armR: 1.9, elbR: 0.4, absL: 0.3, absR: 0.3 });
    }
    function dust(x, z, n = 16) {
        for (let i = 0; i < n; i++) {
            const a = rnd(0, Math.PI * 2), sp = rnd(1, 3.6);
            const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xc9a06a, transparent: true, depthWrite: false, opacity: 0.7 }));
            s.position.set(x, 0.12, z); s.scale.set(0.9, 0.9, 1); scene.add(s);
            particles.push({ s, v: new THREE.Vector3(Math.cos(a) * sp, rnd(0.3, 1.8), Math.sin(a) * sp), life: 0.9 });
        }
    }
    function stealRunners(G, st, holdPos, pool) {
        if (S.stealInit !== st.t0) {
            S.stealInit = st.t0; S.stealRun = [];
            if (!S.runnerObjs) S.runnerObjs = [null, null, null];
            st.moves.forEach(m => {
                let o = S.runnerObjs[m.k];
                if (!o) {
                    o = pool.find(q => !q.root.visible && !q.runnerBusy); if (!o) return;
                    const hp = holdPos(m.k); o.root.visible = true; o.runnerBusy = true; o.root.position.set(hp.x, 0, hp.z); o.path = []; S.runnerObjs[m.k] = o;
                }
                const to = BASES[(m.k + 2) % 4], lead = m.k === st.leadK;
                const arr = m.res === 'out' && lead ? Math.max(30, st.ballArrive + 3) : st.R;       // caught runners arrive just after the ball
                S.stealRun.push({ k: m.k, o, res: m.res, from: { x: o.root.position.x, z: o.root.position.z }, to: { x: to[0], z: to[1] }, arr, phase: 0, dusted: false });
            });
        }
        const t = G.frame - st.t0;
        (S.stealRun || []).forEach(e => {
            const o = e.o; o.stealing = true; o.path = [];
            const u = clamp(t / e.arr, 0, 1), acc = u < 1 ? 0.45 * u + 0.55 * u * u : 1;                // accelerates out of the lead
            const reach = e.res === 'stay' ? 0.3 * Math.sin(Math.PI * u) : acc;
            o.root.position.x = lerp(e.from.x, e.to.x, reach); o.root.position.z = lerp(e.from.z, e.to.z, reach);
            const tx = e.res === 'stay' && u > 0.5 ? e.from.x : e.to.x, tz = e.res === 'stay' && u > 0.5 ? e.from.z : e.to.z;
            if (u < 1) faceToward(o, tx, tz);
            const sliding = e.res !== 'stay' && t > e.arr - 14 && t < e.arr + 14;
            if (sliding) {
                applyPose(o, slidePose({}));
                if (!e.dusted && t >= e.arr - 2) { e.dusted = true; dust(e.to.x, e.to.z, e.res === 'out' ? 22 : 16); }
            } else if (u < 1 || (e.res === 'stay' && u < 1)) { e.phase += 0.7 * df_(); applyPose(o, runPose({}, e.phase, 1)); }
            else applyPose(o, P_LEAD);
            o.root.updateMatrixWorld(true);
        });
    }
    let _df = 1; function df_() { return _df; }

    // defenders, catcher and the throw during a steal (runs late in the frame so it overrides the idle poses)
    function stealActors(G, info, dt, df) {
        const st = G.phase === info.PH.STEAL ? G.steal : null;
        if (!st) { S.stealCoverF = null; return; }
        _df = df;
        const t = G.frame - st.t0, k = st.leadK, bi = (k + 2) % 4, base = BASES[bi], cat = actors.catcher;
        // covering fielder runs to the bag and waits with the glove down
        const d = Math.hypot(base[0], base[1]) || 1, cx = base[0] - base[0] / d * 0.9, cz = base[1] - base[1] / d * 0.9;
        let f = null; if (bi === 2) f = actors.fielders.find(p => p.pos === st.cover); else if (bi === 3) f = actors.fielders.find(p => p.pos === '3B');
        if (f) {
            const u = easeOut(clamp(t / 30, 0, 1));
            f.root.position.x = lerp(f.home.x, cx, u); f.root.position.z = lerp(f.home.z, cz, u); f.cur.x = f.root.position.x; f.cur.z = f.root.position.z;
            faceToward(f, 0, 0);
            if (u < 1) { f.phase += 0.55 * df; applyPose(f, runPose({}, f.phase, 1)); } else applyPose(f, P_FIELD);
            f.root.updateMatrixWorld(true);
            const reach = t >= st.ballArrive - 5;
            ikArm(f.armL, v1.set(base[0], reach ? 0.3 : 0.75, base[1]), _hintDown.set(0.3, -1, 0.2)); _hintDown.set(0, -1, 0);
            S.stealCoverF = f;
        }
        // catcher: receives the pitch, springs up and fires to the base (nothing to throw on a steal of home)
        if (bi !== 0 && t >= 26) {
            const p = clamp((t - 26) / 12, 0, 1);
            applyPose(cat, Object.assign({}, P_STAND, { crouch: 0.1 * (1 - p), torsoX: 0.25 }));
            cat.root.rotation.y = lerp(Math.PI, Math.atan2(base[0], base[1] - 0.95), clamp(p * 2, 0, 1));
            cat.root.updateMatrixWorld(true);
            const wind = [-0.25, 1.72, -0.3], rel = [-0.1, 1.62, 0.6], fol = [0.05, 1.0, 0.55];
            const q = p < 0.45 ? wind : p < 0.8 ? rel : fol;
            cat.root.localToWorld(v2.set(q[0], q[1], q[2]));
            ikArm(cat.armR, v2, _hintDown.set(-0.4, -1, -0.3));
            cat.root.localToWorld(v2.set(0.25, 1.2, 0.3)); ikArm(cat.armL, v2, _hintDown.set(0.4, -1, 0.2)); _hintDown.set(0, -1, 0);
        }
        // the throw
        const t0 = 31;
        if (bi !== 0 && t >= t0) {
            const u = clamp((t - t0) / Math.max(6, st.ballArrive - t0), 0, 1);
            v1.set(0.1, 1.6, 0.4); v3.set(base[0], 0.55, base[1]);
            hitBall.position.copy(v1).lerp(v3, u); hitBall.position.y += Math.sin(u * Math.PI) * 1.4; hitBall.visible = true; hitBall.rotation.x += 0.6;
            ball.visible = false;
            ballShadow.visible = u < 1; ballShadow.position.set(hitBall.position.x, 0.03, hitBall.position.z); ballShadow.scale.set(0.35, 0.35, 1);
        }
    }

    // a grounder the fielder boots (ROE): the batter-runner already on his way to first as if he would be out stays on the field as the safe runner
    function adoptBatRunner(hp) {
        const fl = S.flight, o = fl && fl.batRunner;
        if (!o || !o.root.visible || !o.runnerBusy) return null;
        fl.batRunner = null; o.leaving = false; o.fast = false; o.arrived = false; o.spd = 0; o.slot = 0; o.path = [[hp.x, hp.z]];
        return o;
    }
    function updateRunners(G, info, dt, df) {
        const now = G.runners.slice();
        const pool = actors.extras;
        const holdPos = k => { // lead-off spot near base k (0=1B,1=2B,2=3B)
            const b = BASES[k + 1], n = BASES[(k + 2) % 4], d = Math.hypot(n[0] - b[0], n[1] - b[1]);
            return { x: b[0] + (n[0] - b[0]) / d * 1.5 * (k === 2 ? -1 : 1) * (k === 2 ? 1 : 1), z: b[1] + (n[1] - b[1]) / d * 1.5 };
        };
        const spawn = (fromIdx, toK) => {
            const p = pool.find(q => !q.root.visible && !q.runnerBusy); if (!p) return null;
            p.root.visible = true; p.runnerBusy = true; p.target = toK; p.phase = 0; p.path = [];
            const from = BASES[fromIdx]; p.root.position.set(from[0], 0, from[1]);
            for (let b = fromIdx + 1; b <= toK + 1; b++) p.path.push(BASES[b % 4]);
            const hp = holdPos(toK); p.path[p.path.length - 1] = [hp.x, hp.z];
            p.arrived = false; p.slot = toK;
            return p;
        };
        if (!S.runnerObjs) S.runnerObjs = [null, null, null];
        const prev = S.runnersPrev;
        const phaseHR = G.phase === info.PH.HR_RUN;
        const st = G.phase === info.PH.STEAL ? G.steal : null;
        if (!st) { S.stealRun = null; pool.forEach(o => o.stealing = false); } else stealRunners(G, st, holdPos, pool);
        if (!phaseHR && !st) {
            let changed = false; for (let k = 0; k < 3; k++) if (prev[k] !== now[k]) changed = true;
            // bases loaded + a walk / hit-by-pitch: everyone is forced up a base and the runner from third walks home
            if (!changed && prev[0] && prev[1] && prev[2] && S.runnerObjs[2] && G.score[G.half] > (S.prevScore ? S.prevScore[G.half] : 0) && G.phase !== info.PH.HR_RUN) {
                const o3 = S.runnerObjs[2];
                o3.path = [BASES[0]]; o3.arrived = false; o3.leaving = true; o3.fast = false;
                for (const k of [1, 0]) { const o = S.runnerObjs[k]; if (!o) continue; const hp = holdPos(k + 1); o.path = [BASES[k + 2], [hp.x, hp.z]]; o.arrived = false; o.slot = k + 1; S.runnerObjs[k + 1] = o; }
                S.runnerObjs[0] = spawn(0, 0);
            }
            if (changed) {
                const used = [false, false, false];
                const newObjs = [null, null, null];
                for (let j = 2; j >= 0; j--) {
                    if (now[j] && !prev[j]) {
                        let src = -1; for (let k = j - 1; k >= 0; k--) if (prev[k] && !used[k] && S.runnerObjs[k]) { src = k; break; }
                        if (src >= 0) { used[src] = true; const o = S.runnerObjs[src]; o.path = []; for (let b = src + 2; b <= j + 1; b++) o.path.push(BASES[b % 4]); const hp = holdPos(j); if (o.path.length) o.path[o.path.length - 1] = [hp.x, hp.z]; else o.path.push([hp.x, hp.z]); o.arrived = false; newObjs[j] = o; o.slot = j; }
                        else newObjs[j] = (j === 0 && adoptBatRunner(holdPos(0))) || spawn(0, j);
                    }
                }
                const leavers = [];
                for (let k = 0; k < 3; k++) {
                    const o = S.runnerObjs[k];
                    if (!o) continue;
                    if (used[k]) { if (now[k] && !newObjs[k]) newObjs[k] = spawn(0, k); continue; }
                    if (now[k]) { if (!newObjs[k]) newObjs[k] = o; } else leavers.push([k, o]);
                }
                // runners who left their base: the most advanced ones score (run home), the rest were put out
                let runs = Math.max(0, G.score[G.half] - (S.prevScore ? S.prevScore[G.half] : 0));
                leavers.sort((x, y) => y[0] - x[0]).forEach(([k, o]) => {
                    if (runs > 0) { runs--; o.path = []; for (let b = k + 2; b <= 4; b++) o.path.push(BASES[b % 4]); o.arrived = false; o.leaving = true; }
                    else if (S.flight && S.flight.dp && k === 0) {          // double play: the runner from first is forced at second
                        o.path = [[BASES[2][0], BASES[2][1]]]; o.spd = Math.hypot(o.root.position.x - BASES[2][0], o.root.position.z - BASES[2][1]) / (S.flight.dur + 19);
                        o.leaving = true; o.fast = false; o.arrived = false;
                    }
                    else releaseRunner(o);
                });
                for (let k = 0; k < 3; k++) if (now[k] && !newObjs[k]) newObjs[k] = (k === 0 && adoptBatRunner(holdPos(0))) || spawn(0, k);
                S.runnerObjs = newObjs;
                // a base hit: run so as to beat the throw, not to stroll in after the ball is already at the bag
                const hf = S.flight;
                if (hf && (hf.type === '1B' || hf.type === '2B' || hf.type === '3B') && hf.legs && hf.legs.length) {
                    const lg = hf.legs[hf.legs.length - 1], target = Math.max(36, lg.t0 + lg.d - Math.max(0, G.frame - hf.t0) - 8);
                    pool.forEach(o => {
                        if (!o.root.visible || !o.path || !o.path.length || o.spd) return;
                        let len = 0, px = o.root.position.x, pz = o.root.position.z;
                        o.path.forEach(q => { len += Math.hypot(q[0] - px, q[1] - pz); px = q[0]; pz = q[1]; });
                        o.spd = clamp(len / target, 0.34, 0.9);
                    });
                }
            }
            S.runnersPrev = now;
        } else if (phaseHR && !S.hrHandled) {
            // home run: everyone circles the bases
            S.hrHandled = true;
            S.runnersPrev = [false, false, false];
            const total = 4 * 45;
            const objs = S.runnerObjs.filter(Boolean);
            objs.forEach(o => { const from = o.slot + 1; o.path = []; for (let b = from + 1; b <= 4; b++) o.path.push(BASES[b % 4]); o.arrived = false; o.leaving = true; o.fast = true; });
            const bt = spawn(0, 2); if (bt) { bt.path = [BASES[1], BASES[2], BASES[3], BASES[0]]; bt.arrived = false; bt.leaving = true; bt.fast = true; } S.hrBatter = bt;
            S.runnerObjs = [null, null, null];
        }
        if (!phaseHR) S.hrHandled = false;
        pool.forEach(o => {
            if (!o.root.visible || o.stealing) return;
            if (!o.path || !o.path.length) { // standing at base
                applyPose(o, P_LEAD); o.phase += 0.05 * df; o.root.position.y = 0;
                faceToward(o, 0, MOUND_Z);   // a runner leading off watches the pitcher o.hips.position.y += Math.sin(o.phase) * 0.01;
                return;
            }
            const sp = (o.spd || (o.fast ? 0.62 : 0.34)) * df;
            let step = sp;
            while (step > 0 && o.path.length) {
                const tgt = o.path[0], dx = tgt[0] - o.root.position.x, dz = tgt[1] - o.root.position.z, d = Math.hypot(dx, dz);
                if (d <= step) { o.root.position.x = tgt[0]; o.root.position.z = tgt[1]; o.path.shift(); step -= d; }
                else { o.root.position.x += dx / d * step; o.root.position.z += dz / d * step; faceToward(o, tgt[0], tgt[1]); step = 0; }
            }
            o.phase += 0.62 * df; applyPose(o, runPose({}, o.phase, 1));
            if (!o.path.length && !o.leaving) o.spd = 0;
            if (!o.path.length && o.leaving) releaseRunner(o);
        });
        // colours
        const home = G.half === 1; // bottom half → home team bats
        pool.forEach((o, i) => { if (o.root.visible) { setSkin(o, info.batTeam.abbr + '|' + info.batTeam.lg + '|run' + i); dressTeam(o, info.batTeam, home, { helmet: true }); } });
    }
    function releaseRunner(o) { o.root.visible = false; o.runnerBusy = false; o.path = []; o.leaving = false; o.fast = false; o.spd = 0; }

    // ── umpire + catcher teams, colours ─────────────────
    function syncTeams(G, info) {
        const fieldHome = G.half === 0;
        const fn = info.fieldNames || {};
        actors.fielders.forEach(f => { setSkin(f, fn[f.pos] || info.pitTeam.abbr + '|' + info.pitTeam.lg + '|' + f.pos); f.chestNum = 1 + hash(info.pitTeam.abbr + f.pos) % 60; dressTeam(f, info.pitTeam, fieldHome, {}); });
        setSkin(actors.catcher, fn.C || info.pitTeam.abbr + '|' + info.pitTeam.lg + '|C'); setSkin(actors.umpire, 'ump');
        dressTeam(actors.catcher, info.pitTeam, fieldHome, {}); dressUmp(actors.umpire);
        actors.pitcher.chestNum = info.pitcher.num != null ? info.pitcher.num : 11; dressTeam(actors.pitcher, info.pitTeam, fieldHome, {});
        setSkin(actors.pitcher, info.pitcher.name);
        const bs = G.half === 1;
        actors.batter.chestNum = info.batter.num != null ? info.batter.num : null; dressTeam(actors.batter, info.batTeam, bs, { helmet: true, number: G.batOrder[G.half] + 1 });
        setSkin(actors.batter, info.batter.name);
    }

    // umpire: navy shirt, heather-grey slacks, black cap and shoes, no lettering
    function dressUmp(p) {
        if (p.teamKey === 'ump') return; p.teamKey = 'ump';
        const g = p.jerseyC.getContext('2d'); g.fillStyle = '#1b2233'; g.fillRect(0, 0, 256, 256);
        for (let i = 0; i < 700; i++) { g.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.03)'; g.fillRect(Math.random() * 256, Math.random() * 256, 3, 2); }
        g.fillStyle = '#c9ced8'; g.font = 'bold 22px Arial'; g.textAlign = 'center'; g.fillText('UMP', 256 / 2 + 50, 96);      // small chest crest
        p.jerseyT.needsUpdate = true;
        const q = p.pantsC.getContext('2d'); q.fillStyle = '#545861'; q.fillRect(0, 0, 64, 128);
        for (let i = 0; i < 300; i++) { q.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.06)'; q.fillRect(Math.random() * 64, Math.random() * 128, 2, 2); }
        p.pantsT.needsUpdate = true;
        p.mats.sleeve.color.set('#1b2233'); p.mats.accent.color.set('#1b2233'); p.mats.cap.color.set('#14161c'); p.mats.sock.color.set('#111111');
        p.mats.shoe.color.set('#0d0d10'); p.mats.dark.color.set('#0d0d10'); p._pantsHex = '#6d717a'; p._pipe = '#14161c'; p.num.visible = false;
        setGLB(p, !!(GLB.enabled && GLB_KINDS[p.kind]), { name: '__ump' }, {});
    }

    // ───────────────────────── camera modes ─────────────────────────
    const WIDE = { pos: new THREE.Vector3(0, 13, 22), look: new THREE.Vector3(0, 2, -42), fov: 50, shift: 0 };
    const HRCAM = { pos: new THREE.Vector3(-26, 12, 16), look: new THREE.Vector3(0, 0, -22), fov: 52, shift: 0 };
    const _look = new THREE.Vector3();
    // brief cut to the umpire for the big calls only: strikeouts and foul balls (other calls are visible on the video board)
    function umpGestureCut(G, PH) { const g = umpGesture(G, PH); return !!g && (g.kind === 'strike3' || g.kind === 'foul') && g.e < 52 && !(S.flight && S.flight.type !== 'FOUL' && hitBall.visible); }
    function cameraTarget(G, info) {
        const PH = info.PH; let tgt;
        const fl = S.flight;
        const flying = fl && fl.type !== 'FOUL' && (G.frame - fl.t0) < fl.dur + fl.roll + 10 && hitBall.visible;
        const pc = fl && fl.type === 'OUT' ? playCam(fl, G) : null;
        if (pc && (G.phase === PH.RESULT || G.phase === PH.BATTING)) tgt = pc;
        else if (G.phase === PH.HR_RUN || (fl && fl.type === 'HR' && G.phase === PH.RESULT)) {
            if (fl && G.frame - fl.t0 < fl.dur * 0.62) tgt = followCam(fl, G);
            else tgt = (G.phase === PH.HR_RUN && trotCam()) || HRCAM;      // broadcast style: once the ball is gone, follow the hitter on his trot
        } else if (flying && G.phase === PH.RESULT) tgt = followCam(fl, G);
        else if (G.phase === PH.RESULT && (G.resSub === 'HIT' || G.resSub === '2 BASE HIT' || G.resSub === '3 BASE HIT' || G.resSub === 'OUT' || G.resSub === 'WALK')) tgt = flying ? followCam(fl, G) : (G.resSub === 'WALK' ? BAT_CAM : WIDE);
        else if (G.phase === PH.STEAL) tgt = stealCam(G);
        else if (umpGestureCut(G, PH)) { UMP_CAM.pos.x = S.batLeft ? -4.2 : 4.2; UMP_CAM.look.x = S.batLeft ? 0.1 : -0.1; UMP_CAM.look.y = 2.7; tgt = UMP_CAM; }
        else if (G.phase === PH.INNING_START) tgt = WIDE;
        else if (info.intro && (G.phase === PH.WAIT_PITCH || G.phase === PH.PITCH_SELECT) && introCam()) tgt = INTRO_CAM;
        else tgt = info.pitchView ? PITCH_CAM : BAT_CAM;
        return tgt;
    }
    // new batter: a TV-style close-up from the pitcher's side of the plate, then the camera settles back behind him
    const INTRO_CAM = { pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 24, shift: 0 };
    function introCam() {
        const b = actors.batter; if (!b || !b.root || !b.root.visible) return null;
        const p = b.root.position, s = p.x < 0 ? 1 : -1;      // toward the plate
        INTRO_CAM.pos.set(p.x + s * 1.2, 1.5, p.z - 5.4); INTRO_CAM.look.set(p.x + 0.5, 1.2, p.z); INTRO_CAM.fov = 27;      // looking toward +x puts the batter right of centre for both hands      // batter framed head to knees, on the right of the shot (the card sits on the left)
        return INTRO_CAM;
    }
    // home-run trot: a low tele shot from the infield side, slightly ahead of the hitter, as on TV
    const TROT_CAM = { pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 30, shift: 0 };
    function trotCam() {
        const b = S.hrBatter; if (!b || !b.root || !b.root.visible) return null;
        const p = b.root.position;
        TROT_CAM.look.set(p.x, 1.2, p.z);
        TROT_CAM.pos.set(0, 5.2, -BASE - 2);      // from the middle of the diamond, above the pitcher's head: a long lens swinging round with him, the stands behind
        const d = Math.hypot(p.x - TROT_CAM.pos.x, p.z - TROT_CAM.pos.z); TROT_CAM.fov = clamp(8 + d * 0.9, 16, 30);
        return TROT_CAM;
    }
    const STEAL_CAM = { pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 38, shift: 0 };
    function stealCam(G) {
        const e = S.stealRun && (S.stealRun.find(x => x.k === G.steal.leadK) || S.stealRun[0]);
        if (!e) return WIDE;
        if (G.steal.moves.length > 1) { STEAL_CAM.look.set(0, 1.0, -22); STEAL_CAM.pos.set(-4, 13, 20); STEAL_CAM.fov = 58; return STEAL_CAM; }   // double steal: show the whole diamond
        STEAL_CAM.fov = 38;
        const p = e.o.root.position;
        STEAL_CAM.look.set(lerp(p.x, e.to.x, 0.35), 1.0, lerp(p.z, e.to.z, 0.35));
        const side = e.k === 0 ? -1 : 1;
        STEAL_CAM.pos.set(STEAL_CAM.look.x + side * 15, 6.5, STEAL_CAM.look.z + 17);
        return STEAL_CAM;
    }

    // ── home-plate umpire: strike / ball / foul / walk signals ──────────────────────────
    function umpGesture(G, PH) {
        if (G.phase !== PH.RESULT) return null;
        const e = 95 - G.resTimer;
        switch (G.resSub) {
            case 'STRIKE': case 'SWINGING STRIKE': return { kind: 'strike', e };
            case 'STRIKEOUT': return { kind: 'strike3', e };
            case 'BALL': return { kind: 'ball', e };
            case 'FOUL BALL': return { kind: 'foul', e };
            case 'WALK': return { kind: 'walk', e };
        }
        return null;
    }
    function updateUmpire(G, info) {
        const u = actors.umpire, g = umpGesture(G, info.PH);
        const P = Object.assign({}, P_UMP);
        let r = null, l = null, headY = 0;
        const at = (x, y, z) => u.root.localToWorld(v2.set(x, y, z)).clone();
        if (g) {
            const e = g.e, ease_ = x => clamp(x, 0, 1);
            Object.assign(P, { crouch: 0.03, torsoX: 0.12, hipL: 0.1, hipR: 0.1, kneeL: 0.12, kneeR: 0.12 });   // stand up to make the call
            if (g.kind === 'strike' || g.kind === 'strike3') {
                // raise the right fist beside the head, then punch it forward (3 quick punches on a strikeout)
                const up = ease_(e / 8), hits = g.kind === 'strike3' ? 3 : 1, ph = (e - 8) / 9;
                const punch = e > 8 ? Math.max(0, Math.sin(Math.min(ph, hits) * Math.PI * 2)) : 0;
                r = at(-0.3, lerp(1.35, 1.82, up) - 0.1 * punch, 0.12 + 0.55 * punch);
                if (g.kind === 'strike3') headY = 0;
            } else if (g.kind === 'ball') {
                // no big signal for a ball: a small outward wave of the open left hand + a shake of the head
                const w = Math.sin(e * 0.5) * 0.1, up = ease_(e / 6);
                l = at(0.5 + w, lerp(1.25, 1.5, up), 0.35); headY = Math.sin(e * 0.45) * 0.35 * up;
            } else if (g.kind === 'foul') {
                const up = ease_(e / 7), w = Math.sin(e * 0.55) * 0.08;
                r = at(-0.25 + w, lerp(1.3, 2.3, up), 0.1); l = at(0.25 - w, lerp(1.3, 2.3, up), 0.1);       // both arms overhead
            } else if (g.kind === 'walk') {
                const up = ease_(e / 8);                                                                       // point toward first base
                r = at(-0.7 * up - 0.1, 1.55, -0.05 + 0.15 * up); headY = -0.4 * up;
            }
        }
        applyPose(u, P);
        u.head.rotation.y = headY;
        u.root.updateMatrixWorld(true);
        if (r) { ikArm(u.armR, r, _hintDown.set(-0.6, -0.5, -0.3)); _hintDown.set(0, -1, 0); }
        if (l) { ikArm(u.armL, l, _hintDown.set(0.5, -0.6, -0.2)); _hintDown.set(0, -1, 0); }
    }
    const UMP_CAM = { pos: new THREE.Vector3(4.2, 2.0, -6.0), look: new THREE.Vector3(-0.1, 2.7, 2.0), fov: 22, shift: 0 };

    const NICE_CAM = { pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 30, shift: 0 };
    const DP_CAM = { pos: new THREE.Vector3(-17, 7.5, -2), look: new THREE.Vector3(0.5, 1.0, -21), fov: 44, shift: 0 };
    function playCam(fl, G) {                        // returns a camera for the key moment of a defensive play, or null
        const t = G.frame - fl.t0;
        if (fl.nice && fl.fielder && t >= fl.dur - 20 && t < fl.dur + 52 + (fl.hold || 0)) {
            const p = fl.fielder.root.position, side = p.x >= 0 ? 1 : -1, back = p.z < -45 ? 1 : 0.6;
            NICE_CAM.look.set(p.x, 0.75, p.z); NICE_CAM.pos.set(p.x - side * 6.5 * back, 2.1, p.z + 9 * back); NICE_CAM.fov = 28; return NICE_CAM;
        }
        if (fl.legs && fl.legs.length && t >= fl.dur - 6 && t < fl.dur + 70) return DP_CAM;
        return null;
    }
    const FOLLOW = { pos: new THREE.Vector3(), look: new THREE.Vector3(), fov: 38, shift: 0 };
    function followCam(fl, G) {
        const b = hitBall.position, far = Math.hypot(b.x, b.z);
        FOLLOW.pos.set(b.x * 0.18, 6 + Math.min(far, 120) * 0.05, 15 + clamp(far * 0.04, 0, 6));
        FOLLOW.look.set(b.x * 0.9, Math.max(1.5, b.y * 0.55), b.z);
        FOLLOW.fov = clamp(30 + far * 0.2, 30, 46);
        return FOLLOW;
    }

    function updateCamera(G, info, dt) {
        if (S.dbgCam) { applyCamera(camera, S.dbgCam); S.nearBat = false; S.nearPitch = false; return; }
        const tgt = cameraTarget(G, info);
        const k = tgt === INTRO_CAM ? 7 : tgt === TROT_CAM ? 9 : tgt === BAT_CAM ? 5.5 : (tgt === PITCH_CAM ? 4 : tgt === FOLLOW ? 7 : (tgt === STEAL_CAM ? 5 : (tgt === UMP_CAM ? 11 : (tgt === NICE_CAM || tgt === DP_CAM ? 6 : 3.2))));
        camS.pos.x = damp(camS.pos.x, tgt.pos.x, k, dt); camS.pos.y = damp(camS.pos.y, tgt.pos.y, k, dt); camS.pos.z = damp(camS.pos.z, tgt.pos.z, k, dt);
        camS.look.x = damp(camS.look.x, tgt.look.x, k * 1.2, dt); camS.look.y = damp(camS.look.y, tgt.look.y, k * 1.2, dt); camS.look.z = damp(camS.look.z, tgt.look.z, k * 1.2, dt);
        camS.fov = damp(camS.fov, tgt.fov, k, dt); camS.shift = damp(camS.shift, tgt.shift, k, dt);
        if (tgt === BAT_CAM) { // snap once settled so the zone overlay is pixel-exact
            if (camS.pos.distanceTo(BAT_CAM.pos) < 0.01 && Math.abs(camS.fov - BAT_CAM.fov) < 0.02 && Math.abs(camS.shift - 100) < 0.2) { camS.pos.copy(BAT_CAM.pos); camS.look.copy(BAT_CAM.look); camS.fov = BAT_CAM.fov; camS.shift = 100; }
        }
        const st = { pos: camS.pos, look: camS.look, fov: camS.fov, shift: camS.shift };
        if (S.shake > 0) { S.shake = Math.max(0, S.shake - dt * 2.2); st.pos = camS.pos.clone().add(v3.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(S.shake * 0.05)); }
        applyCamera(camera, st);
        if (tgt === PITCH_CAM) {      // snap once settled so the zone overlay is pixel-exact
            if (camS.pos.distanceTo(PITCH_CAM.pos) < 0.25 && Math.abs(camS.fov - PITCH_CAM.fov) < 0.03 && Math.abs(camS.shift - PITCH_CAM.shift) < 0.3) { camS.pos.copy(PITCH_CAM.pos); camS.look.copy(PITCH_CAM.look); camS.fov = PITCH_CAM.fov; camS.shift = PITCH_CAM.shift; S.nearPitch = true; } else S.nearPitch = false;
        } else S.nearPitch = false;
        if (tgt === PITCH_CAM) aimMode = 'pitch'; else if (tgt === BAT_CAM) aimMode = 'bat';
        S.camMode = tgt === BAT_CAM ? 'bat' : (tgt === PITCH_CAM ? 'pitch' : 'wide');
    }

    // ───────────────────────── title camera ─────────────────────────
    function titleCamera(t) {
        const a = t * 0.12, r = 46;
        camS.pos.set(Math.sin(a) * r * 0.55, 15 + Math.sin(t * 0.2) * 2, 30 + Math.cos(a) * 10); camS.look.set(0, 3, -48); camS.fov = 48; camS.shift = 0;
        applyCamera(camera, camS);
    }

    // ───────────────────────── public API ─────────────────────────
    api.init = function (canvasEl) {
        try {
            canvas3d = canvasEl;
            renderer = new THREE.WebGLRenderer({ canvas: canvasEl, antialias: true, alpha: false, powerPreference: 'high-performance' });
            renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
            maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
            const small = Math.min(window.innerWidth, window.innerHeight) < 600;
            sun.shadow.mapSize.set(small ? 1024 : 2048, small ? 1024 : 2048);
            scene = new THREE.Scene();
            camera = new THREE.PerspectiveCamera(30, 4 / 3, 0.2, 700);
            zoneCam = new THREE.PerspectiveCamera(30, 4 / 3, 0.2, 700);
            pitchZoneCam = new THREE.PerspectiveCamera(5, 4 / 3, 0.2, 700);
            CUR = { id: PARK.id, team: '', time: 'day' }; buildStadium(null); buildActors(); loadPlayerGLB();
            api.ok = true;
            api.debug = { scene, camera, renderer, S, actors };
        } catch (e) { console.error('Stadium3D init failed', e); api.ok = false; }
        return api.ok;
    };
    // pick the ballpark: rebuilt only when the park, the home team's colours or the time of day change
    api.setPark = function (id, team, time) {
        if (!api.ok) return;
        const p = PARKS.get(id), tk = time === 'night' ? 'night' : 'day', tm = team ? team.lg + ':' + team.name : '';
        if (CUR.id === p.id && CUR.team === tm && CUR.time === tk) return;
        CUR = { id: p.id, team: tm, time: tk };
        teardownStadium(); setProfile(p); buildStadium(team);
        S.flight = null;
    };
    api.parkId = () => CUR.id;
    api.wallDist = th => wallR(th);
    // test hook: sample many batted balls and report how often the landing logic fails to honour hit / out
    api._ball = () => ({ v: hitBall.visible, x: +hitBall.position.x.toFixed(1), y: +hitBall.position.y.toFixed(1), z: +hitBall.position.z.toFixed(1) });
    api._probe = function (n, defv) {
        const out = {}; const keep = S.flight;
        const cases = [['OUT', 'ground'], ['OUT', 'fly'], ['OUT', 'pop'], ['OUT', 'line'], ['1B', 'ground'], ['1B', 'line'], ['1B', 'fly'], ['2B', 'line'], ['2B', 'fly'], ['3B', 'line'], ['3B', 'fly']];
        for (const [type, hk] of cases) {
            let bad = 0, sl = 0, mx = 0, vs = 0, late = 0;
            for (let i = 0; i < n; i++) {
                startFlight({ hitType: type, hitKind: hk, hitFlyDir: (Math.random() < 0.5 ? 1 : -1) * (0.6 + Math.random() * 0.8), curX: 0, frame: 0, nicePlay: false, dpPlay: false, runners: [true, false, false], outs: 0 }, defv ? { defByPos: { P: defv, C: defv, '1B': defv, '2B': defv, '3B': defv, SS: defv, LF: defv, CF: defv, RF: defv } } : {});
                const fl = S.flight, c = { t0: 0, kind: fl.kind, start: fl.start, dir: fl.dir, dist: fl.dist, apex: fl.apex, dur: fl.dur, roll: fl.roll, rollDist: fl.rollDist, end: fl.end };
                const r = catchSlack(c); sl += r.slack;
                { const f = fl.fielder; if (f && f.chase) { const cc = f.chase, v = Math.hypot(cc.tx - f.home.x, cc.tz - f.home.z) / Math.max(1, cc.arrive - cc.t0 - cc.react); mx = Math.max(mx, v); vs += v; if (fl.pickT !== undefined && fl.pickT > fl.dur + Math.round(fl.roll * 0.55)) late++; } }
                if (type === 'OUT' ? r.slack <= 0 : r.slack >= 0) bad++;
            }
            out[type + '/' + hk] = { bad, avgSlack: +(sl / n).toFixed(2), maxV: +mx.toFixed(2), avgV: +(vs / n).toFixed(2), late };
        }
        S.flight = keep; return out;
    };
    api._batterVisible = () => actors.batterWrap.visible;     // test hook
    api._who = function (type, hk, n) {       // test hook: who plays a batted ball of this kind
        const out = {}, keep = S.flight;
        for (let i = 0; i < n; i++) { startFlight({ hitType: type, hitKind: hk, hitFlyDir: (Math.random() < 0.5 ? 1 : -1) * (0.6 + Math.random() * 0.8), curX: 0, frame: 0, nicePlay: false, dpPlay: false }, {}); const f = S.flight.fielder; const k = f ? f.pos : '-'; out[k] = (out[k] || 0) + 1; }
        S.flight = keep; return out;
    };
    // a stand-alone head-and-shoulders preview on its own canvas (used by the face tuning panel on the team-select screen)
    const previews = [];
    api.facePreview = function (cvs, team, yaw, dist) {
        if (!api.ok) return null;
        const w = cvs.clientWidth || 240, h = cvs.clientHeight || 240;
        const rd = new THREE.WebGLRenderer({ canvas: cvs, antialias: true, alpha: true });
        rd.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); rd.setSize(w, h, false);
        rd.outputEncoding = renderer.outputEncoding; rd.toneMapping = renderer.toneMapping; rd.toneMappingExposure = renderer.toneMappingExposure;
        const sc = new THREE.Scene(); if (scene.environment) sc.environment = scene.environment;
        sc.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 0.9)); const dl = new THREE.DirectionalLight(0xffffff, 0.9); dl.position.set(1.5, 2.5, 3); sc.add(dl);
        const p = makePerson('pitcher'); scene.remove(p.root); sc.add(p.root); upgradePerson(p);
        p.faceSeed = null; setSkin(p, 'preview'); if (team) dressTeam(p, team, true, {});
        if (yaw) p.root.rotation.y = yaw;
        p.root.updateMatrixWorld(true);
        const hv = new THREE.Vector3(); p.head.getWorldPosition(hv);
        const cam = new THREE.PerspectiveCamera(22, w / h, 0.05, 10); const D = dist || 0.85; cam.position.set(hv.x, hv.y + 0.02 + (D - 0.85) * 0.1, hv.z + D); cam.lookAt(hv.x, hv.y - 0.02 + (D - 0.85) * 0.12, hv.z);
        const o = {
            render() { rd.render(sc, cam); },
            refresh() { setSkin(p, 'preview'); setFace(p, 'preview'); },
            dispose() { const i = previews.indexOf(o); if (i >= 0) previews.splice(i, 1); sc.remove(p.root); rd.dispose(); }
        };
        previews.push(o); return o;
    };
    api.eye = EYE;
    api.rebuildEyes = function () {
        Object.keys(eyeMats).forEach(k => delete eyeMats[k]);
        const all = [...actors.fielders, actors.pitcher, actors.catcher, actors.umpire, actors.batter, ...actors.extras];
        all.forEach(p => { if (p && p.F) { const sd = p.faceSeed != null ? p.faceSeed : ''; setSkin(p, sd); setFace(p, sd); } });
        previews.forEach(o => o.refresh());
    };
    api._glb = function (on) { GLB.enabled = !!on; glbPeople().forEach(p => { p.teamKey = ''; }); };      // test hook: sculpted players on / off
    api.debugCam = function (pos, look, fov) { S.dbgCam = pos ? { pos: new THREE.Vector3(...pos), look: new THREE.Vector3(...look), fov: fov || 30, shift: 0 } : null; };
    api.pitchPoint = (G, t) => { const o = new THREE.Vector3(); pitchWorld(G, t, o); return [+o.x.toFixed(2), +o.y.toFixed(2), +o.z.toFixed(2)]; };
    api.resize = resize;
    api.pxToPlane = pxToPlane;
    // project a world point to game px using the (settled) batter camera
    const _pv = new THREE.Vector3();
    function worldToPx(x, y, z) {
        _pv.set(x, y, z).project(zoneCam);
        const cx = (_pv.x * 0.5 + 0.5) * cw, cy = (-_pv.y * 0.5 + 0.5) * ch;
        return { x: (cx - rect.x) / rect.w * GW, y: (cy - rect.y) / rect.h * GH };
    }
    // predicted pitch path (release -> plate, with break) as game-px points; same maths as pitchWorld()
    api.previewPath = function (ex, ey, cxPx, cyPx, n) {
        const E = pxToPlane(ex, ey, new THREE.Vector3()), pts = [], p = new THREE.Vector3();
        for (let i = 0; i <= n; i++) {
            const k = i / n;
            p.copy(REL).lerp(new THREE.Vector3(E.x + (cxPx / K) * k, E.y - (cyPx / K) * k, 0), k);
            p.y += Math.sin(k * Math.PI) * 0.06;
            pts.push(worldToPx(p.x, p.y, p.z));
        }
        return pts;
    };
    api.isBatCam = function () { return !!S.nearBat; };
    api.isAimCam = function () { return !!(S.nearBat || S.nearPitch); };
    api.aimBox = function () { return BOX[aimMode]; };
    api.aimMode = function () { return aimMode; };
    api.show = function (v) { if (!api.ok) return; api.visible = v; canvas3d.style.display = v ? 'block' : 'none'; };

    api.renderTitle = function () {
        if (!api.ok) return;
        const now = performance.now(); const dt = Math.min(0.1, (now - (S.lastT || now)) / 1000); S.lastT = now;
        flashPts.material.uniforms.time.value = now / 1000; waveFlags(now / 1000);
        titleCamera((now - S.birth) / 1000);
        updateParticles(dt);
        actors.fielders.forEach(f => { f.root.visible = false; });
        actors.pitcher.root.visible = actors.catcher.root.visible = actors.umpire.root.visible = actors.batterWrap.visible = false;
        actors.extras.forEach(e => e.root.visible = false);
        renderer.render(scene, camera);
    };

    api.frame = function (G, info) {
        if (!api.ok) return;
        const now = performance.now(); const dt = Math.min(0.1, (now - (S.lastT || now)) / 1000); S.lastT = now;
        const df = S.lastFrame === null ? 0 : clamp(G.frame - S.lastFrame, 0, 4); S.lastFrame = G.frame;
        flashPts.material.uniforms.time.value = now / 1000; waveFlags(now / 1000);
        actors.fielders.forEach(f => f.root.visible = true);
        actors.pitcher.root.visible = actors.catcher.root.visible = actors.umpire.root.visible = true;

        syncTeams(G, info);
        setFlagTeam(info.homeTeam);
        drawScoreboard(info.hud || G, info);
        // batter hides once he becomes a runner
        // after the swing is over a ball in play: the batter-runner is already running, so the one at the plate must not stay behind
        const swungAway = (G.phase === info.PH.BATTING || G.phase === info.PH.RESULT) && ['1B', '2B', '3B', 'HR', 'OUT'].includes(G.hitType) && G.hitEffectFrame > 0 && G.hitEffectFrame > G.ballFrame && G.frame - G.hitEffectFrame > 16;      // only for the pitch that was just hit (hitType lingers from earlier at-bats)
        const hide = swungAway || G.phase === info.PH.HR_RUN || (G.phase === info.PH.RESULT && ['OUT', 'HIT', '2 BASE HIT', '3 BASE HIT', 'WALK', 'HOMERUN'].includes(G.resSub));
        actors.batterWrap.visible = !hide;
        if (G.phase === info.PH.INNING_START || (!G.ballActive && G.phase !== info.PH.RESULT)) { S.flight = null; }
        updateFlight(G, info, dt);
        updatePitcher(G, info, df);
        updateCatcher(G, info, dt);
        updateUmpire(G, info);
        updateBatter(G, info, dt, df);
        updateFielders(G, info, dt, df);
        updateRunners(G, info, dt, df);
        S.prevScore = G.score.slice();
        updateBall(G, info, dt, df);
        stealActors(G, info, dt, df);
        updateParticles(dt);
        updateCamera(G, info, dt);
        // catcher/umpire would cover the strike zone from the batter camera: show only the mitt there
        const nearBat = camS.pos.distanceTo(BAT_CAM.pos) < 3.2 && camS.shift > 60;
        S.nearBat = nearBat && camS.pos.distanceTo(BAT_CAM.pos) < 0.6;
        actors.catcher.root.visible = actors.umpire.root.visible = !nearBat;
        mitt.visible = nearBat;
        if (nearBat) {
            const pop = G.ballActive && info.ballProgress >= 1 ? clamp(1 - (G.frame - G.ballFrame - G.ballDur) / 10, 0, 1) : 0;
            mitt.position.set(S.mitt.x, S.mitt.y, 0.3); mitt.scale.setScalar(1 + pop * 0.12);
            mitt.rotation.set(0.1, 0, Math.sin(G.frame * 0.05) * 0.04);
        }
        glbPeople().forEach(p => { if (p.glb && p.glb.on && p.root.visible) syncGLB(p); });
        renderVideoBoard(info);
        renderer.render(scene, camera);
    };

    // second camera on the mound looking at the batter, drawn into the video board texture
    function renderVideoBoard(info) {
        if (!vidRT || (vidTick++ & 1)) return;
        const bp = actors.batter.root.getWorldPosition(v1);
        vidCam.position.set(0.35, 1.62, MOUND_Z + 1.2);
        vidCam.lookAt(bp.x * 0.85, 1.05, 0); vidCam.updateMatrixWorld(true);
        const hid = [actors.catcher.root, actors.umpire.root], was = hid.map(o => o.visible);
        hid.forEach(o => o.visible = true); actors.pitcher.root.visible = false; mitt.visible = false; videoPlane.visible = false;
        renderer.setRenderTarget(vidRT); renderer.render(scene, vidCam); renderer.setRenderTarget(null);
        hid.forEach((o, i) => o.visible = was[i]); actors.pitcher.root.visible = true; videoPlane.visible = true; mitt.visible = was[0] === false;
    }

    return api;
})();
