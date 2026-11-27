/* Closed-loop BCI demo.
 * A JavaScript port of the affloop simulation: person model (sim/subject.py), state blending of the EEG
 * (sim/env.py), ERP-ridge and EEGNet decoders (decoders/explicit.py, decoders/deep.py), calibration and
 * recalibration (sim/calibration.py, sim/personal.py), self-report (sim/feedback.py) and controllers
 * (controllers/baselines.py, controllers/adaptive.py). Images and Concept2Brain EEG come precomputed from
 * scripts/export_web_demo.py. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const DATA = 'data/';
  const clip = (x, lo = -1, hi = 1) => Math.min(hi, Math.max(lo, x));
  const fmt = (x, d = 2) => (x == null || Number.isNaN(x) ? '–' : (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(d));
  const va2 = (p) => `V ${fmt(p[0])}, A ${fmt(p[1])}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // ---------------------------------------------------------------- random numbers (seeded)
  function rng(seed) {
    let a = seed >>> 0, spare = null;
    const u = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const n = () => { if (spare !== null) { const s = spare; spare = null; return s; } let x, y, r; do { x = u() * 2 - 1; y = u() * 2 - 1; r = x * x + y * y; } while (r >= 1 || r === 0); const f = Math.sqrt(-2 * Math.log(r) / r); spare = y * f; return x * f; };
    return { u, n };
  }

  // ---------------------------------------------------------------- options
  // Goals stay inside the area the generated images can reach (valence −0.38…0.71, arousal −0.33…0.06).
  const GOALS = [
    { id: 'lift', name: 'Lift mood: unpleasant → pleasant', wp: [[-0.25, -0.12], [0.4, -0.12]] },
    { id: 'hold', name: 'Hold steady at pleasant and calm', wp: [[0.35, -0.18]] },
    { id: 'dip', name: 'Neutral → unpleasant → pleasant', wp: [[0, -0.12], [-0.25, -0.15], [0.4, -0.1]] },
    { id: 'down', name: 'Wind down: pleasant → neutral and calm', wp: [[0.4, -0.08], [0.05, -0.22]] },
  ];
  const PERSONS = [
    { name: 'A · reacts as the image scores predict', bias: [0, 0], k_in: 0.35 },
    { name: 'B · finds every picture less pleasant', bias: [-0.25, 0.05], k_in: 0.35 },
    { name: 'C · finds every picture more pleasant, calmer', bias: [0.2, -0.1], k_in: 0.35 },
    { name: 'D · slow to respond, slightly negative', bias: [-0.1, 0], k_in: 0.22 },
  ];
  const DECODERS = {
    erp_ridge: 'ERP ridge (trained on real EEG)',
    eegnet: 'EEGNet (trained on real EEG)',
    oracle: 'Oracle: true state + noise (reference)',
    self: 'No EEG: ask the person',
    sham: 'Sham: another person’s EEG (control)',
  };
  const CALS = { once: '24 ratings before the session', recal: '24 ratings + recalibrate every 5 steps', none: 'None (raw decoder output)' };
  const CONTROLLERS = {
    pid: 'PID', mpc: 'MPC (per-person model)', threshold: 'Threshold (bang-bang)', bandit: 'Bandit (learns from scratch)',
    open_loop: 'Open loop (no feedback)', random: 'Random (sham)', manual: 'You choose every image',
  };

  // parameters (defaults = the benchmark settings)
  const P = {
    person: { k_in: 0.35, k_decay: 0.05, habituation: 0.05, recovery: 0.05, min_gain: 0.6, state_mix: 0.5, noise: 0.02, bias_v: 0, bias_a: 0, seed: 1 },
    pre: { noise_scale: 1.0 },
    decoder: { block: 3, oracle_sd: 0.1 },
    cal: { n: 24, rating_noise: 0.1, levels: 9, every: 5, self_every: 2 },
    controller: { kp: 0.3, ki: 0.05, kd: 0, band: 0.1, magnitude: 0.3, horizon: 3, rho: 0.05, bandit_c: 0.15 },
    session: { n_steps: 40 },
    safety: { min_valence: -0.7, max_arousal: 0.9 },
  };

  const S = { goal: 'lift', person: 1, decoder: 'erp_ridge', cal: 'once', controller: 'pid', speed: 'normal' };
  let bank, dec, eeg = {}, run = null, running = false, busy = false, openModule = null, lastX = null;

  // ---------------------------------------------------------------- target path
  function targetAt(wp, n, t) {
    if (wp.length === 1 || n <= 1) return wp[0].slice();
    const u = clip(t / (n - 1), 0, 1) * (wp.length - 1);
    const i = Math.min(Math.floor(u), wp.length - 2), f = u - i;
    return [0, 1].map((d) => (1 - f) * wp[i][d] + f * wp[i + 1][d]);
  }

  // ---------------------------------------------------------------- person (sim/subject.py FirstOrderSubject)
  class Person {
    constructor(p, seed) { Object.assign(this, p); this.reset(seed); }
    reset(seed) { this.r = rng(seed); this.s = [0, 0]; this.gain = 1; this.last = null; }
    step(x) {
      if (this.last) {
        const sim = Math.exp(-((x[0] - this.last[0]) ** 2 + (x[1] - this.last[1]) ** 2) / (2 * 0.3 ** 2));
        this.gain = clip(this.gain * (1 - this.habituation * sim) + this.recovery * (1 - this.gain), this.min_gain, 1);
      }
      this.last = x.slice();
      const bias = [this.bias_v, this.bias_a];
      for (let d = 0; d < 2; d++) {
        const felt = clip(x[d] + bias[d]);
        this.s[d] = clip(this.s[d] + this.k_in * this.gain * (felt - this.s[d]) + this.k_decay * (0 - this.s[d]) + this.noise * this.r.n());
      }
      return this.s.slice();
    }
  }
  const personParams = () => ({ ...P.person, recovery: P.person.recovery });

  // ---------------------------------------------------------------- generator (template prompt writer + FLUX bank)
  const VAL = [[-0.6, 'distressing, bleak'], [-0.2, 'somber, uneasy'], [0.2, 'neutral, everyday'], [0.6, 'pleasant, warm'], [1.01, 'joyful, delightful']];
  const ARO = [[-0.6, 'very calm, still, quiet'], [-0.2, 'calm, relaxed'], [0.2, 'moderately lively'], [0.6, 'energetic, dynamic'], [1.01, 'intense, thrilling']];
  const pick = (tab, x) => { for (const [thr, w] of tab) if (x < thr) return w; return tab[tab.length - 1][1]; };
  function vaToPrompt(v, a) {
    const scene = v > 0.3 ? 'a sunlit meadow with friends' : v < -0.3 ? 'an abandoned street in the rain' : 'a tidy kitchen table';
    return `photograph of ${scene}, ${pick(VAL, v)} mood, ${pick(ARO, a)}, natural lighting`;
  }
  const safeRequest = (u) => [clip(u[0], P.safety.min_valence, 1), clip(u[1], -1, P.safety.max_arousal)];
  function generate(u, k) {
    const req = safeRequest(u);
    const prompt = vaToPrompt(req[0], req[1]);
    let ci = bank.promptIndex.get(prompt);
    if (ci === undefined) ci = nearest(bank.cells.map((c) => c.center), req);
    const seeds = bank.byCell[ci];
    let item = seeds[k % seeds.length];
    let fallback = false;
    if (!item.safe) { item = bank.items[nearest(bank.items.map((it) => (it.safe ? it.va : [9, 9])), req)]; fallback = true; }
    return { req, prompt: bank.cells[ci].prompt, item, fallback };
  }
  function convexHull(pts) { // monotone chain
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], hi = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (const q of p.reverse()) { while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
    return lo.slice(0, -1).concat(hi.slice(0, -1));
  }
  function nearest(points, x) { let b = 0, bd = Infinity; points.forEach((p, i) => { const d = norm2(p, x); if (d < bd) { bd = d; b = i; } }); return b; }

  // ---------------------------------------------------------------- EEG (precomputed Concept2Brain, harmonized, 200 Hz)
  const NT = 300, NC = 30, LATE = 80; // late part of the epoch: t >= 0.3 s (index 80 at 200 Hz from -0.1 s)
  function clean(pi, k) {
    const e = eeg[pi], off = k * NC * NT, s = bank.encoder.int16_scale[pi][k], out = new Float32Array(NC * NT);
    for (let i = 0; i < NC * NT; i++) out[i] = e[off + i] * s;
    return out;
  }
  // One single trial, in the order of the Python loop: the encoder output for the image and for an image
  // matching the current mood each get their own noise, the late part is blended and scaled by habituation,
  // then the epoch is harmonized (average reference, baseline z-score). Also returns the noise-free
  // response on the same scale, drawn as the thin overlay.
  function synth(pi, item, person, r) {
    const x = clean(pi, item.idx), proto = clean(pi, bank.protoIndex(person.s)), cl = new Float32Array(x);
    const m = person.state_mix, g = person.gain, sd = bank.encoder.noise_sd_200hz * P.pre.noise_scale;
    for (let c = 0; c < NC; c++) {
      for (let t = 0; t < NT; t++) {
        const i = c * NT + t;
        const xn = x[i] + sd * r.n();
        if (t >= LATE) {
          const pn = proto[i] + sd * r.n();
          x[i] = ((1 - m) * xn + m * pn) * g; cl[i] = ((1 - m) * cl[i] + m * proto[i]) * g;
        } else x[i] = xn;
      }
    }
    const div = harmonize(x);
    harmonize(cl, div);
    x.clean = cl;
    return x;
  }
  // average reference, then per-channel baseline z-score (baseline = the 20 samples before the image). The
  // decoders were trained on data z-scored at 500 Hz; the SD of the same baseline at 200 Hz is smaller by a
  // fixed factor, measured in the export (baseline_sd_ratio_500_200), which is applied here.
  function harmonize(x, divisors) {
    const k = bank.encoder.baseline_sd_ratio_500_200, out = divisors || new Float32Array(NC);
    for (let t = 0; t < NT; t++) { let s = 0; for (let c = 0; c < NC; c++) s += x[c * NT + t]; s /= NC; for (let c = 0; c < NC; c++) x[c * NT + t] -= s; }
    for (let c = 0; c < NC; c++) {
      const row = c * NT; let mu = 0; for (let t = 0; t < 20; t++) mu += x[row + t]; mu /= 20;
      if (!divisors) { let v = 0; for (let t = 0; t < 20; t++) v += (x[row + t] - mu) ** 2; out[c] = Math.max(Math.sqrt(v / 20) * k, 1e-6); }
      for (let t = 0; t < NT; t++) x[row + t] = (x[row + t] - mu) / out[c];
    }
    return out;
  }

  // ---------------------------------------------------------------- decoders
  function erpRidge(x) {
    const d = dec.erp_ridge, nb = d.nbins;
    const f = new Float64Array(NC * nb);
    for (let ci = 0; ci < NC; ci++) {
      const c = d.chIndex[ci], row = c * NT;
      let base = 0; for (let t = 0; t < 20; t++) base += x[row + t]; base /= 20;
      for (let b = 0; b < nb; b++) {
        const s0 = d.edges[b], s1 = d.edges[b + 1]; let m = 0;
        for (let t = s0; t < s1; t++) m += x[row + t];
        f[ci * nb + b] = m / (s1 - s0) - base;
      }
    }
    const y = [d.y_mean[0], d.y_mean[1]];
    for (let j = 0; j < f.length; j++) { const z = (f[j] - d.x_mean[j]) / d.x_std[j]; y[0] += z * d.coef[j][0]; y[1] += z * d.coef[j][1]; }
    return [clip(y[0]), clip(y[1])];
  }
  const elu = (v) => (v > 0 ? v : Math.exp(v) - 1);
  function eegnet(x) {
    const w = dec.eegnet, F1 = 8, K = 64, pad = w.shapes.temporal_pad, L1 = NT + 2 * pad - K + 1;
    const y1 = new Float32Array(F1 * NC * L1);
    for (let f = 0; f < F1; f++) {
      const wf = w.temporal[f], s = w.bn_t[0][f], b = w.bn_t[1][f];
      for (let c = 0; c < NC; c++) {
        const row = c * NT, o = (f * NC + c) * L1;
        for (let t = 0; t < L1; t++) {
          let acc = 0; const t0 = t - pad;
          const k0 = Math.max(0, -t0), k1 = Math.min(K, NT - t0);
          for (let k = k0; k < k1; k++) acc += wf[k] * x[row + t0 + k];
          y1[o + t] = acc * s + b;
        }
      }
    }
    const F2 = 16, P1 = Math.floor(L1 / 4), p1 = new Float32Array(F2 * P1);
    for (let o = 0; o < F2; o++) {
      const g = Math.floor(o / w.shapes.groups_D), ws = w.spatial[o], s = w.bn_1[0][o], b = w.bn_1[1][o];
      const tmp = new Float32Array(L1);
      for (let c = 0; c < NC; c++) { const base = (g * NC + c) * L1, wc = ws[c]; for (let t = 0; t < L1; t++) tmp[t] += wc * y1[base + t]; }
      for (let t = 0; t < P1; t++) { let m = 0; for (let j = 0; j < 4; j++) m += elu(tmp[t * 4 + j] * s + b); p1[o * P1 + t] = m / 4; }
    }
    const dp = w.shapes.depth_pad, L2 = P1 + 2 * dp - 16 + 1, y3 = new Float32Array(F2 * L2);
    for (let o = 0; o < F2; o++) {
      const wd = w.depth[o];
      for (let t = 0; t < L2; t++) { let acc = 0; for (let k = 0; k < 16; k++) { const tt = t - dp + k; if (tt >= 0 && tt < P1) acc += wd[k] * p1[o * P1 + tt]; } y3[o * L2 + t] = acc; }
    }
    const P2 = Math.floor(L2 / 8), p2 = new Float32Array(F2 * P2);
    for (let o = 0; o < F2; o++) {
      const s = w.bn_2[0][o], b = w.bn_2[1][o];
      for (let t = 0; t < P2; t++) {
        let m = 0;
        for (let j = 0; j < 8; j++) { const tt = t * 8 + j; let acc = 0; for (let i = 0; i < F2; i++) acc += w.point[o][i] * y3[i * L2 + tt]; m += elu(acc * s + b); }
        p2[o * P2 + t] = m / 8;
      }
    }
    const out = [w.cls_b[0], w.cls_b[1]];
    for (let j = 0; j < 2; j++) for (let i = 0; i < F2; i++) for (let k = 0; k < P2; k++) out[j] += w.cls_w[j][i][k] * p2[i * P2 + k];
    return [clip(out[0]), clip(out[1])];
  }
  function samRating(state, r, sd = P.cal.rating_noise, levels = P.cal.levels) {
    return state.map((s) => { let v = clip(s + sd * r.n()); if (levels) { const st = 2 / (levels - 1); v = Math.round((v + 1) / st) * st - 1; } return v; });
  }

  // ---------------------------------------------------------------- calibration (sim/personal.py)
  function fitMap(Z, Y) {
    const slope = [0, 0], offset = [0, 0], r = [NaN, NaN];
    for (let d = 0; d < 2; d++) {
      const z = Z.map((p) => p[d]), y = Y.map((p) => p[d]), n = z.length;
      const mz = z.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
      let vz = 0, vy = 0, cv = 0; for (let i = 0; i < n; i++) { vz += (z[i] - mz) ** 2; vy += (y[i] - my) ** 2; cv += (z[i] - mz) * (y[i] - my); }
      vz /= n; vy /= n; cv /= n;
      slope[d] = vz < 1e-12 ? 0 : clip(cv / vz, -20, 20); offset[d] = my - slope[d] * mz;
      r[d] = vz > 1e-12 && vy > 1e-12 ? cv / Math.sqrt(vz * vy) : NaN;
    }
    return { slope, offset, r, apply: (v) => [clip(slope[0] * v[0] + offset[0]), clip(slope[1] * v[1] + offset[1])] };
  }
  function solve3(A, b) { // Gaussian elimination, 3x3
    const M = A.map((row, i) => [...row, b[i]]);
    for (let i = 0; i < 3; i++) {
      let p = i; for (let j = i + 1; j < 3; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
      [M[i], M[p]] = [M[p], M[i]]; if (Math.abs(M[i][i]) < 1e-12) return [0, 0, 0];
      for (let j = i + 1; j < 3; j++) { const f = M[j][i] / M[i][i]; for (let k = i; k < 4; k++) M[j][k] -= f * M[i][k]; }
    }
    const x = [0, 0, 0]; for (let i = 2; i >= 0; i--) { let s = M[i][3]; for (let k = i + 1; k < 3; k++) s -= M[i][k] * x[k]; x[i] = s / M[i][i]; }
    return x;
  }
  function fitAffectModel(U, Y) {
    const a = [0, 0], b = [0, 0], c = [0, 0], sd = [0, 0];
    for (let d = 0; d < 2; d++) {
      const xp = [0, ...Y.slice(0, -1).map((p) => p[d])];
      const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], v = [0, 0, 0];
      for (let i = 0; i < U.length; i++) { const row = [xp[i], U[i][d], 1]; for (let p = 0; p < 3; p++) { v[p] += row[p] * Y[i][d]; for (let q = 0; q < 3; q++) A[p][q] += row[p] * row[q]; } }
      const co = solve3(A, v);
      a[d] = clip(co[0], 0, 0.98); b[d] = clip(co[1], 0.02, 1); c[d] = clip(co[2], -0.5, 0.5);
      const res = U.map((u, i) => Y[i][d] - (a[d] * xp[i] + b[d] * u[d] + c[d]));
      const m = res.reduce((s, e) => s + e, 0) / res.length; sd[d] = Math.sqrt(res.reduce((s, e) => s + (e - m) ** 2, 0) / res.length);
    }
    return { a, b, c, resid_sd: sd };
  }
  function measurementFromBlock(Z, Y, cal) {
    const gain = [1, 1], center = [0, 0], sd = [0.1, 0.1];
    for (let d = 0; d < 2; d++) {
      const yh = Z.map((z) => cal.apply(z)[d]), y = Y.map((p) => p[d]), n = y.length;
      const my = y.reduce((a, b) => a + b, 0) / n, mh = yh.reduce((a, b) => a + b, 0) / n;
      let vy = 0, cv = 0; for (let i = 0; i < n; i++) { vy += (y[i] - my) ** 2; cv += (yh[i] - mh) * (y[i] - my); }
      vy /= n; cv /= n; center[d] = my; gain[d] = clip(vy > 1e-12 ? cv / vy : 0, 0.02, 1);
      const res = yh.map((h, i) => h - (my + gain[d] * (y[i] - my)));
      const m = res.reduce((s, e) => s + e, 0) / n; sd[d] = Math.max(Math.sqrt(res.reduce((s, e) => s + (e - m) ** 2, 0) / n), 0.02);
    }
    return { gain, center, sd };
  }

  // ---------------------------------------------------------------- controllers
  function makeController(name, model, meas) {
    const c = P.controller;
    if (name === 'open_loop' || name === 'manual') return { act: (r) => r.slice() };
    if (name === 'random') { const rr = rng(P.person.seed * 31 + 5); return { act: () => { const q = Math.sqrt(rr.u()), th = rr.u() * 2 * Math.PI; return [q * Math.cos(th), q * Math.sin(th)]; } }; }
    if (name === 'threshold') return { act: (r, y) => (y ? r.map((t, d) => { const e = t - y.va[d]; return t + (Math.abs(e) > c.band ? Math.sign(e) * c.magnitude : 0); }) : r.slice()) };
    if (name === 'pid') {
      const I = [0, 0]; let prev = null;
      return { act: (r, y) => { if (!y) return r.slice(); const e = [r[0] - y.va[0], r[1] - y.va[1]]; const de = prev ? [e[0] - prev[0], e[1] - prev[1]] : [0, 0]; prev = e; return r.map((t, d) => { I[d] = clip(I[d] + e[d], -2, 2); return t + c.kp * e[d] + c.ki * I[d] + c.kd * de[d]; }); } };
    }
    if (name === 'mpc') {
      const m = model || { a: [0.6, 0.6], b: [0.4, 0.4], c: [0, 0], resid_sd: [0.1, 0.1] };
      const ms = meas || { gain: [1, 1], center: [0, 0], sd: [0.2, 0.2] };
      const q = m.resid_sd.map((s) => Math.max(s, 0.03) ** 2), rv = ms.sd.map((s) => s * s), ratingR = 0.125 ** 2;
      let x = [0, 0], p = [0.05, 0.05], uPrev = null;
      return {
        act: (r, y) => {
          const u = [0, 0];
          for (let d = 0; d < 2; d++) {
            if (uPrev) { x[d] = clip(m.a[d] * x[d] + m.b[d] * uPrev[d] + m.c[d]); p[d] = m.a[d] ** 2 * p[d] + q[d]; }
            if (y) {
              const rating = y.kind === 'rating', h = rating ? 1 : ms.gain[d], m0 = rating ? 0 : ms.center[d], R = rating ? ratingR : rv[d];
              const k = p[d] * h / (h * h * p[d] + R); x[d] = clip(x[d] + k * (y.va[d] - (m0 + h * (x[d] - m0)))); p[d] = (1 - k * h) * p[d];
            }
            let num = c.rho * r[d], den = c.rho, S = 0;
            for (let n = 1; n <= c.horizon; n++) { S += m.a[d] ** (n - 1); const free = m.a[d] ** n * x[d] + m.c[d] * S, g = m.b[d] * S; num += g * (r[d] - free); den += g * g; }
            u[d] = clip(num / den);
          }
          uPrev = u; return u;
        },
        state: () => x.slice(),
      };
    }
    if (name === 'bandit') {
      const off = [-0.4, -0.2, 0, 0.2, 0.4], n = [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], s = [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]];
      let last = null, t = 0;
      return {
        act: (r, y) => {
          if (last && y) for (let d = 0; d < 2; d++) { n[d][last.arms[d]] += 1; s[d][last.arms[d]] += -Math.abs(y.va[d] - last.r[d]); }
          t += 1; const arms = [0, 0];
          for (let d = 0; d < 2; d++) {
            const un = off.map((_, i) => i).filter((i) => n[d][i] === 0);
            if (un.length) arms[d] = un.reduce((b, i) => (Math.abs(off[i]) < Math.abs(off[b]) ? i : b), un[0]);
            else { let best = 0, bv = -Infinity; for (let i = 0; i < off.length; i++) { const v = s[d][i] / n[d][i] + c.bandit_c * Math.sqrt(Math.log(t) / n[d][i]); if (v > bv) { bv = v; best = i; } } arms[d] = best; }
          }
          last = { arms, r: r.slice() }; return [r[0] + off[arms[0]], r[1] + off[arms[1]]];
        },
      };
    }
    throw new Error('unknown controller ' + name);
  }

  // ---------------------------------------------------------------- one session
  // A session R carries its own configuration (cfg: person index, decoder, calibration, controller), so a
  // second, hidden session can run for the sham control.
  const isEEG = (d) => d === 'erp_ridge' || d === 'eegnet';
  function readEEG(R, item, person) {
    const x = synth(R.cfg.pi, item, person, R.rEEG);
    if (R.cfg.decoder === 'oracle') return { va: person.s.map((s) => clip(s + P.decoder.oracle_sd * R.rEEG.n())), x };
    if (R.cfg.decoder === 'self') return { va: null, x };
    return { va: R.cfg.decoder === 'eegnet' ? eegnet(x) : erpRidge(x), x };
  }
  function seeds(pi) { const s = P.person.seed + 1000 * pi; return { person: s, eeg: s * 7 + 1, rating: s + 104729, cal: s + 7919 }; }
  const paramsFor = (pi) => (pi === S.person ? personParams() : { ...P.person, bias_v: PERSONS[pi].bias[0], bias_a: PERSONS[pi].bias[1], k_in: PERSONS[pi].k_in });

  function calibrate(cfg) {
    // 24 random requests across the plane, the raw decoder reading and the person's rating after each (sim/personal.run_block)
    const sd = seeds(cfg.pi), r = rng(sd.cal), person = new Person(paramsFor(cfg.pi), sd.cal), R = { cfg, rEEG: rng(sd.cal + 1) }, rR = rng(sd.cal + 2);
    const U = [], Y = [], Z = [];
    for (let i = 0; i < P.cal.n; i++) {
      const u = [r.u() * 1.6 - 0.8, r.u() * 1.6 - 0.8];
      const reads = [];
      for (let k = 0; k < P.decoder.block; k++) {
        const g = generate(u, i * P.decoder.block + k);
        person.step(g.item.va);
        const rd = readEEG(R, g.item, person); if (rd.va) reads.push(rd.va);
      }
      U.push(u); Y.push(samRating(person.s, rR)); Z.push(reads.length ? mean2(reads) : [0, 0]);
    }
    const useEEG = isEEG(cfg.decoder);
    const cal = useEEG ? fitMap(Z, Y) : { slope: [1, 1], offset: [0, 0], r: [NaN, NaN], apply: (v) => v };
    const model = fitAffectModel(U, Y);
    const meas = cfg.decoder === 'oracle' ? { gain: [1, 1], center: [0, 0], sd: [P.decoder.oracle_sd, P.decoder.oracle_sd] } : measurementFromBlock(Z, Y, cal);
    return { U, Y, Z, cal, model, meas, useEEG };
  }
  const mean2 = (arr) => [arr.reduce((s, p) => s + p[0], 0) / arr.length, arr.reduce((s, p) => s + p[1], 0) / arr.length];

  function openLoopReference(pi) {
    // the same person, the same seeds, no feedback: requests = target
    const g = GOALS.find((x) => x.id === S.goal), n = P.session.n_steps, person = new Person(paramsFor(pi), seeds(pi).person), err = [], states = [];
    for (let t = 0; t < n; t++) {
      const r = targetAt(g.wp, n, t);
      for (let k = 0; k < P.decoder.block; k++) person.step(generate(r, t * P.decoder.block + k).item.va);
      err.push(norm2(person.s, r)); states.push(person.s.slice());
    }
    return { err, states };
  }

  function newRun(cfg) {
    const g = GOALS.find((x) => x.id === S.goal), sd = seeds(cfg.pi);
    let replay = null;
    if (cfg.decoder === 'sham') {
      // the sham control of R21: the readings the controller would get in another person's session, replayed
      const other = newRun({ ...cfg, pi: (cfg.pi + 1) % PERSONS.length, decoder: 'erp_ridge' });
      while (other.t < other.n) advance(other);
      replay = other.history.map((h) => h.meas);
    }
    const dec = cfg.decoder === 'sham' ? 'erp_ridge' : cfg.decoder;
    const needsBlock = (!replay && cfg.cal !== 'none' && isEEG(dec)) || cfg.controller === 'mpc';
    const calib = needsBlock ? calibrate({ ...cfg, decoder: dec }) : null;
    const applyCal = !replay && calib && calib.useEEG && cfg.cal !== 'none';
    return {
      cfg: { ...cfg, decoder: dec }, goal: g, n: P.session.n_steps, t: 0, calib, replay,
      offsetCal: applyCal ? { slope: calib.cal.slope.slice(), offset: calib.cal.offset.slice() } : null,
      person: new Person(paramsFor(cfg.pi), sd.person), rEEG: rng(sd.eeg), rRate: rng(sd.rating),
      ctrl: makeController(cfg.controller, calib && calib.model, calib && calib.meas),
      lastRaw: null, heldRating: null, history: [], open: openLoopReference(cfg.pi), questions: 0,
    };
  }
  function calApply(R, v) { const o = R.offsetCal; return o ? [clip(o.slope[0] * v[0] + o.offset[0]), clip(o.slope[1] * v[1] + o.offset[1])] : v; }

  // the measurement the controller sees at step t (sim/feedback.FeedbackController)
  function measurementFor(R, t) {
    if (t === 0) return null;
    const c = R.cfg;
    if (R.replay) { const m = R.replay[Math.min(t, R.replay.length - 1)]; return m && { va: m.va, kind: m.kind, label: 'sham: another person\'s reading' }; }
    if (c.decoder === 'self') {
      const due = (t - 1) % P.cal.self_every === 0;
      if (due) { R.questions += 1; R.heldRating = { va: samRating(R.person.s, R.rRate), kind: 'rating', label: 'rating' }; return R.heldRating; }
      return c.controller === 'mpc' ? null : R.heldRating && { ...R.heldRating, label: 'held rating' };
    }
    const raw = R.lastRaw;
    if (c.decoder === 'oracle') return { va: raw, kind: 'eeg', label: 'oracle reading' };
    if (c.cal === 'recal' && R.offsetCal && (t - 1) % P.cal.every === 0) {
      R.questions += 1;
      const y = samRating(R.person.s, R.rRate), cur = calApply(R, raw);
      R.offsetCal.offset = R.offsetCal.offset.map((o, d) => o + 0.5 * (y[d] - cur[d]));
      return { va: y, kind: 'rating', label: 'rating (recalibrates the decoder)' };
    }
    return { va: calApply(R, raw), kind: 'eeg', label: R.offsetCal ? 'calibrated EEG' : 'raw EEG' };
  }

  // one controller step without any display; returns what happened, for the display
  function advance(R, manualItem = null) {
    const t = R.t, r = targetAt(R.goal.wp, R.n, t);
    const m = measurementFor(R, t);
    const u = R.ctrl.act(r, m);
    const block = manualItem ? 1 : P.decoder.block, reads = [], trials = [];
    for (let k = 0; k < block; k++) {
      const gen = manualItem ? { req: manualItem.va, prompt: bank.cells[manualItem.cell].prompt, item: manualItem, fallback: false, manual: true } : generate(u, t * P.decoder.block + k);
      R.person.step(gen.item.va);
      const rd = readEEG(R, gen.item, R.person);
      if (rd.va) reads.push(rd.va);
      trials.push({ gen, rd });
    }
    R.lastRaw = reads.length ? mean2(reads) : null;
    const rec = { t, target: r, u: safeRequest(u), state: R.person.s.slice(), meas: m, raw: R.lastRaw, err: norm2(R.person.s, r), prompt: trials[trials.length - 1].gen.prompt, manual: !!manualItem };
    R.history.push(rec); R.t += 1;
    return { rec, trials, m, u };
  }

  async function step(manualItem = null) {
    if (!run || run.t >= run.n) return;
    busy = true; setButtons();
    const { rec, trials, m, u } = advance(run, manualItem);
    for (let k = 0; k < trials.length; k++) await show(rec.t, trials[k].gen, trials[k].rd, k, trials.length, m, u);
    logStep(rec);
    drawPlane(); drawError(); updateScore();
    busy = false; setButtons();
    if (run.t >= run.n) finish();
  }

  // ---------------------------------------------------------------- display
  const SPEED = { slow: { frame: 380, eeg: 1100, pause: 700 }, normal: { frame: 110, eeg: 380, pause: 160 }, fast: { frame: 0, eeg: 0, pause: 0 } };
  async function show(t, gen, rd, k, block, m, u) {
    const sp = SPEED[S.speed], it = gen.item;
    $('stim-empty').hidden = true;
    $('stim-step').textContent = `step ${t + 1} of ${run.n}${block > 1 ? ` · image ${k + 1} of ${block}` : ''}`;
    $('stim-request').textContent = gen.manual ? 'You chose this image' : `${va2(gen.req)}${S.controller === 'manual' ? '' : ''}`;
    $('stim-prompt').textContent = `“${gen.prompt}”${gen.fallback ? ' (failed the safety gate; nearest safe image shown)' : ''}`;
    $('stim-score').textContent = va2(it.va);
    pulse(['controller', 'generator']);
    if (sp.frame) {
      $('stim-gen').hidden = false;
      for (let f = 1; f <= 3; f++) { $('stim-gen').textContent = `FLUX.1-schnell · denoising step ${f} of 4`; $('stim-img').src = `${DATA}img/${it.id}_f${f}.webp`; await sleep(sp.frame); }
      $('stim-gen').textContent = 'FLUX.1-schnell · step 4 of 4 (final)';
    } else $('stim-gen').hidden = true;
    $('stim-img').src = `${DATA}img/${it.id}.webp`;
    $('stim-img').alt = `Generated image for the prompt: ${gen.prompt}`;
    pulse(['person', 'encoder', 'pre']);
    if (sp.eeg) { const t0 = performance.now(); while (performance.now() - t0 < sp.eeg) { drawEEG(rd.x, (performance.now() - t0) / sp.eeg); await sleep(16); } }
    drawEEG(rd.x, 1); lastX = rd.x;
    pulse(['decoder']);
    $('eeg-read').textContent = rd.va ? `${va2(rd.va)}${block > 1 ? ` (image ${k + 1})` : ''}` : 'not used (no EEG)';
    $('eeg-used').textContent = m ? `${va2(m.va)} · ${m.label}` : t === 0 ? 'nothing yet (first step)' : 'no reading this step';
    if (sp.pause) await sleep(sp.pause);
    $('stim-gen').hidden = true;
  }
  function pulse(ids) { document.querySelectorAll('.cl-mod').forEach((b) => b.classList.toggle('busy', ids.includes(b.dataset.mod))); }

  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth || cv.width, h = Math.round(w * (cv.height / cv.width));
    if (cv._w !== w) { cv._ratio = cv._ratio || cv.height / cv.width; cv.width = Math.round(w * dpr); cv.height = Math.round(w * cv._ratio * dpr); cv._w = w; }
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, W: w, H: Math.round(w * cv._ratio) };
  }
  const CH_SHOW = ['Fz', 'Cz', 'Pz', 'Oz'];
  function drawEEG(x, frac) {
    const { ctx, W, H } = fitCanvas($('eeg-canvas'));
    ctx.clearRect(0, 0, W, H);
    const left = 34, right = W - 8, top = 8, bottom = H - 22, tx = (i) => left + (i / (NT - 1)) * (right - left);
    ctx.fillStyle = '#eef2ff'; ctx.fillRect(tx(100), top, tx(180) - tx(100), bottom - top);
    ctx.fillStyle = '#204bd6'; ctx.font = '10.5px Arial'; ctx.fillText('LPP window', tx(100) + 4, top + 11);
    ctx.strokeStyle = '#191c23'; ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(tx(20), top); ctx.lineTo(tx(20), bottom); ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillStyle = '#666c78'; ctx.font = '10.5px Arial';
    [0, 200, 400, 600, 800, 1000, 1200].forEach((ms) => { const i = 20 + ms / 5; ctx.fillText(ms === 0 ? 'image' : `${ms}`, tx(i) - 8, H - 6); });
    const nCh = CH_SHOW.length, band = (bottom - top) / nCh, n = Math.max(2, Math.round(frac * NT));
    CH_SHOW.forEach((name, j) => {
      const c = bank ? bank.encoder.channels.indexOf(name) : -1, y0 = top + band * (j + 0.5), sc = band / 4.4;
      ctx.fillStyle = '#666c78'; ctx.fillText(name, 4, y0 + 4);
      ctx.strokeStyle = '#e3e5e9'; ctx.beginPath(); ctx.moveTo(left, y0); ctx.lineTo(right, y0); ctx.stroke();
      if (!x || c < 0) return;
      const trace = (arr, col, lw) => { ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.beginPath(); for (let i = 0; i < n; i++) { const y = y0 - clip(arr[c * NT + i], -2.2, 2.2) * sc; i ? ctx.lineTo(tx(i), y) : ctx.moveTo(tx(i), y); } ctx.stroke(); };
      trace(x, '#aeb3bc', 1);
      if (x.clean) trace(x.clean, name === 'Pz' ? '#204bd6' : '#191c23', name === 'Pz' ? 2 : 1.4);
      ctx.lineWidth = 1;
    });
  }
  function drawPlane() {
    const { ctx, W, H } = fitCanvas($('plane-canvas'));
    // zoomed to where the images and goals lie (the full plane runs from −1 to 1 on both axes)
    const V0 = -0.55, V1 = 0.85, A0 = -0.8, A1 = 0.6, padL = 52, padB = 36, padT = 10, padR = 10;
    const sx = (v) => padL + ((v - V0) / (V1 - V0)) * (W - padL - padR), sy = (a) => H - padB - ((a - A0) / (A1 - A0)) * (H - padB - padT);
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 1; ctx.font = '10.5px Arial'; ctx.fillStyle = '#666c78';
    for (let g = -0.5; g <= 0.751; g += 0.25) { ctx.strokeStyle = Math.abs(g) < 1e-9 ? '#b8bdc6' : '#eceef1'; ctx.beginPath(); ctx.moveTo(sx(g), sy(A0)); ctx.lineTo(sx(g), sy(A1)); ctx.stroke(); ctx.textAlign = 'center'; ctx.fillText(g.toFixed(2).replace('-', '−'), sx(g), H - padB + 13); }
    for (let g = -0.75; g <= 0.501; g += 0.25) { ctx.strokeStyle = Math.abs(g) < 1e-9 ? '#b8bdc6' : '#eceef1'; ctx.beginPath(); ctx.moveTo(sx(V0), sy(g)); ctx.lineTo(sx(V1), sy(g)); ctx.stroke(); ctx.textAlign = 'right'; ctx.fillText(g.toFixed(2).replace('-', '−'), padL - 4, sy(g) + 3); }
    ctx.font = '11px Arial'; ctx.textAlign = 'center';
    ctx.fillText('valence: unpleasant ← → pleasant', (padL + W - padR) / 2, H - 6);
    ctx.save(); ctx.translate(10, (padT + H - padB) / 2); ctx.rotate(-Math.PI / 2); ctx.fillText('arousal: calm ← → excited', 0, 0); ctx.restore();
    ctx.textAlign = 'left';
    ctx.save(); ctx.beginPath(); ctx.rect(sx(V0), sy(A1), sx(V1) - sx(V0), sy(A0) - sy(A1)); ctx.clip();
    planeData(ctx, sx, sy);
    ctx.restore();
  }
  function planeData(ctx, sx, sy) {
    const g = GOALS.find((x) => x.id === S.goal), n = P.session.n_steps;
    // the area the generated images cover (convex hull of their scored valence and arousal)
    if (bank && bank.hull) {
      ctx.fillStyle = 'rgba(122,91,214,.09)'; ctx.strokeStyle = 'rgba(122,91,214,.45)'; ctx.setLineDash([3, 3]); ctx.beginPath();
      bank.hull.forEach((p, i) => (i ? ctx.lineTo(sx(p[0]), sy(p[1])) : ctx.moveTo(sx(p[0]), sy(p[1])))); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#7a5bd6'; ctx.font = '10.5px Arial'; ctx.textAlign = 'center'; ctx.fillText('area the generated images reach', sx(0.15), sy(bank.hullLabel[1]) - 8); ctx.textAlign = 'left';
    }
    // target path
    ctx.strokeStyle = '#204bd6'; ctx.globalAlpha = 0.35; ctx.lineWidth = 6; ctx.lineCap = 'round'; ctx.beginPath();
    for (let t = 0; t < n; t++) { const p = targetAt(g.wp, n, t); t ? ctx.lineTo(sx(p[0]), sy(p[1])) : ctx.moveTo(sx(p[0]), sy(p[1])); }
    ctx.stroke(); ctx.globalAlpha = 1; ctx.lineWidth = 1;
    if (!run) return;
    const h = run.history, k = h.length;
    // open-loop reference
    ctx.strokeStyle = '#9aa0ab'; ctx.setLineDash([4, 4]); ctx.beginPath();
    run.open.states.slice(0, Math.max(k, 1)).forEach((p, i) => (i ? ctx.lineTo(sx(p[0]), sy(p[1])) : ctx.moveTo(sx(p[0]), sy(p[1])))); ctx.stroke(); ctx.setLineDash([]);
    // readings
    ctx.strokeStyle = '#d4572a'; h.forEach((e) => { if (!e.meas) return; const x = sx(e.meas.va[0]), y = sy(e.meas.va[1]); ctx.beginPath(); ctx.moveTo(x - 3, y - 3); ctx.lineTo(x + 3, y + 3); ctx.moveTo(x - 3, y + 3); ctx.lineTo(x + 3, y - 3); ctx.stroke(); });
    // true state
    ctx.strokeStyle = '#191c23'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.moveTo(sx(0), sy(0));
    h.forEach((e) => ctx.lineTo(sx(e.state[0]), sy(e.state[1]))); ctx.stroke(); ctx.lineWidth = 1;
    const cur = k ? h[k - 1] : null, tgt = targetAt(g.wp, n, Math.min(run.t, n - 1));
    ctx.strokeStyle = '#204bd6'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(sx(tgt[0]), sy(tgt[1]), 8, 0, 2 * Math.PI); ctx.stroke(); ctx.lineWidth = 1;
    if (cur) { ctx.fillStyle = '#191c23'; ctx.beginPath(); ctx.arc(sx(cur.state[0]), sy(cur.state[1]), 5, 0, 2 * Math.PI); ctx.fill(); }
  }
  function drawError() {
    const { ctx, W, H } = fitCanvas($('err-canvas'));
    ctx.clearRect(0, 0, W, H);
    const peak = run ? Math.max(...run.open.err, ...run.history.map((e) => e.err)) : 0.4;
    const ymax = Math.max(0.2, Math.ceil(peak * 10) / 10);
    const left = 34, right = W - 8, top = 8, bottom = H - 20, n = P.session.n_steps;
    const tx = (t) => left + (t / Math.max(1, n - 1)) * (right - left), ty = (e) => bottom - (Math.min(e, ymax) / ymax) * (bottom - top);
    ctx.strokeStyle = '#e3e5e9'; ctx.fillStyle = '#666c78'; ctx.font = '10.5px Arial';
    [0, 0.25, 0.5, 0.75, 1].map((f) => f * ymax).forEach((v) => { ctx.beginPath(); ctx.moveTo(left, ty(v)); ctx.lineTo(right, ty(v)); ctx.stroke(); ctx.fillText(v.toFixed(2), 4, ty(v) + 3); });
    [0, 10, 20, 30, 39].forEach((t) => t < n && ctx.fillText(`${t + 1}`, tx(t) - 4, H - 5));
    if (!run) return;
    const k = run.history.length;
    const line = (arr, col, dash) => { ctx.strokeStyle = col; ctx.setLineDash(dash || []); ctx.lineWidth = 1.6; ctx.beginPath(); arr.forEach((e, i) => (i ? ctx.lineTo(tx(i), ty(e)) : ctx.moveTo(tx(i), ty(e)))); ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 1; };
    line(run.open.err.slice(0, Math.max(k, 1)), '#9aa0ab', [4, 4]);
    line(run.history.map((e) => e.err), '#191c23');
  }
  const rmse = (a) => Math.sqrt(a.reduce((s, e) => s + e * e, 0) / a.length);
  function updateScore() {
    const k = run.history.length; if (!k) { ['rmse-run', 'rmse-open', 'rmse-delta'].forEach((id) => ($(id).textContent = '–')); return; }
    const a = rmse(run.history.map((e) => e.err)), b = rmse(run.open.err.slice(0, k));
    $('rmse-run').textContent = a.toFixed(3); $('rmse-open').textContent = b.toFixed(3);
    const d = (a / b - 1) * 100; $('rmse-delta').textContent = `${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(0)}%`;
    $('rmse-delta').style.color = d < 0 ? '#1d7a4f' : '#b3261e';
  }
  function logLine(html, cls) { const li = document.createElement('li'); li.innerHTML = html; if (cls) li.className = cls; $('log').prepend(li); }
  function logStep(e) {
    const ctrl = CONTROLLERS[S.controller];
    const heard = e.meas ? `heard ${va2(e.meas.va)} (${e.meas.label})` : 'had no reading yet';
    const what = e.manual ? `You chose an image (“${e.prompt}”); the reading was ${e.meas ? va2(e.meas.va) : 'not available yet'}.`
      : `${ctrl} ${heard} and ${S.controller === 'open_loop' ? `asked for the target itself, ${va2(e.u)}` : `asked for ${va2(e.u)}`}. Prompt: “${e.prompt}”.`;
    logLine(`<b>Step ${e.t + 1}</b><span>Target ${va2(e.target)}. ${what} True state now ${va2(e.state)}, distance ${e.err.toFixed(2)}.</span>`);
  }
  function finish() {
    const a = rmse(run.history.map((e) => e.err)), b = rmse(run.open.err), d = (a / b - 1) * 100;
    logLine(`<b>Done</b><span>Error ${a.toFixed(3)} vs ${b.toFixed(3)} with no feedback (${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(0)}%). Ratings asked: ${run.calib ? P.cal.n : 0} before the session and ${run.questions} during it. Change the person, decoder or controller and press Reset to compare.</span>`);
    running = false; setButtons(); pulse([]);
  }

  // ---------------------------------------------------------------- session control
  function setButtons() {
    const ready = !!bank && !!eeg[S.person];
    const manual = S.controller === 'manual';
    $('btn-run').disabled = !ready || manual || (run && run.t >= run.n) || (busy && !running);
    $('btn-run').textContent = running ? 'Pause' : 'Run';
    $('btn-step').disabled = !ready || busy || manual || running || (run && run.t >= run.n);
    $('btn-reset').disabled = !ready || busy;
    $('btn-bank').disabled = !ready || busy || running || (run && run.t >= run.n);
  }
  async function reset() {
    running = false;
    await ensureEEG(S.person);
    if (S.decoder === 'sham') await ensureEEG((S.person + 1) % PERSONS.length);
    run = newRun({ pi: S.person, decoder: S.decoder, cal: S.cal, controller: S.controller });
    $('log').innerHTML = '';
    if (run.calib) {
      const c = run.calib, eegCal = c.useEEG && S.cal !== 'none';
      logLine(`<b>Before</b><span>Calibration block: ${P.cal.n} requests spread over the plane, ${P.decoder.block} images each, and a 9-point rating after each.${eegCal ? ` Decoder vs rating r = V ${c.cal.r[0].toFixed(2)}, A ${c.cal.r[1].toFixed(2)}; the decoder output is rescaled by ${c.cal.slope.map((s) => s.toFixed(1)).join(' / ')} and shifted to the person's ratings.` : ''}${S.controller === 'mpc' ? ` MPC fitted this person's response: next = ${c.model.a.map((a) => a.toFixed(2)).join('/')} × now + ${c.model.b.map((b) => b.toFixed(2)).join('/')} × request + ${c.model.c.map((x) => x.toFixed(2)).join('/')}.` : ''}</span>`, 'cal');
    }
    $('stim-img').removeAttribute('src'); $('stim-empty').hidden = false; $('stim-step').textContent = ''; lastX = null;
    ['stim-request', 'stim-prompt', 'stim-score', 'eeg-read', 'eeg-used'].forEach((id) => ($(id).textContent = '–'));
    drawEEG(null, 1); drawPlane(); drawError(); updateScore(); setButtons(); renderPipeline();
    status(S.controller === 'manual' ? 'Open the image bank and click an image to show it.' : 'Ready. Press Run, or Step to go one step at a time.');
  }
  async function loop() {
    running = true; setButtons();
    while (running && run.t < run.n) { await step(); if (S.speed === 'fast') await sleep(30); }
    running = false; setButtons();
  }
  function status(msg, err) { const s = $('cl-status'); s.textContent = msg; s.classList.toggle('error', !!err); }

  async function ensureEEG(pi) {
    if (eeg[pi]) return;
    status(`Loading synthetic EEG for person ${'ABCD'[pi]}…`);
    const buf = await (await fetch(`${DATA}eeg_p${pi}.bin`)).arrayBuffer();
    eeg[pi] = new Int16Array(buf);
  }

  // ---------------------------------------------------------------- modules: diagram, panels, docs
  const MODULES = [
    { id: 'controller', name: 'Controller', kind: 'Decides', what: 'Compares the latest reading with the target and chooses the valence and arousal of the next image. With no reading yet (step 1) every controller asks for the target itself.',
      plug: () => CONTROLLERS[S.controller], sel: 'sel-controller',
      plugins: [['PID', 'live'], ['MPC', 'live'], ['Threshold', 'live'], ['Bandit', 'live'], ['Open loop', 'live'], ['Random sham', 'live'], ['You choose', 'live'], ['Gaussian-process BO', 'plan'], ['MindPilot-style search', 'plan'], ['LLM planner', 'plan'], ['In-context RL transformer', 'plan']],
      params: [['controller', 'kp', 'PID proportional gain', 0, 1.5, 0.05, 'How strongly the request overshoots the target to correct the current error.'],
        ['controller', 'ki', 'PID integral gain', 0, 0.3, 0.01, 'Corrects a persistent offset, such as a person who always reacts more negatively.'],
        ['controller', 'kd', 'PID derivative gain', 0, 0.5, 0.05, 'Damps fast changes; 0 in the benchmark.'],
        ['controller', 'band', 'Threshold dead band', 0, 0.5, 0.05, 'Errors smaller than this are ignored.'],
        ['controller', 'magnitude', 'Threshold push', 0, 0.8, 0.05, 'How far beyond the target the request jumps.'],
        ['controller', 'horizon', 'MPC horizon (steps)', 1, 8, 1, 'How far ahead MPC predicts with the person model.'],
        ['controller', 'rho', 'MPC request penalty', 0, 1, 0.01, 'Keeps requests close to the target.'],
        ['controller', 'bandit_c', 'Bandit exploration', 0, 0.6, 0.01, 'UCB exploration weight over offsets −0.4…0.4.']],
      detail: 'PID: request = target + kp·error + ki·sum(errors) + kd·change. MPC fits next = a·now + b·request + c to the 24 calibration ratings, tracks the state with a Kalman filter, and solves for the request that reaches the target over the horizon. The bandit learns a per-dimension offset from scratch (UCB1).' },
    { id: 'generator', name: 'Generator', kind: 'Creates the image', what: 'A prompt writer turns the requested valence and arousal into text; FLUX.1-schnell renders it in 4 denoising steps. Here every prompt the writer can produce was rendered in advance with three seeds, and the loop cycles through them.',
      plug: () => 'Template prompt + FLUX.1-schnell',
      plugins: [['Template prompt writer', 'live'], ['FLUX.1-schnell', 'pre'], ['Stable unCLIP 2.1 (CLIP-embedding path)', 'py'], ['Library retrieval (OASIS)', 'py'], ['FLUX Redux (image prompt)', 'py'], ['LLM prompt writer', 'plan']],
      params: [], detail: 'The prompt has three parts: a scene chosen by valence (rainy abandoned street, kitchen table, sunlit meadow), a mood word from valence and an energy word from arousal. 35 prompts × 3 seeds = the image bank.' },
    { id: 'scorer', name: 'Scorer + safety', kind: 'Checks the image', what: 'A CLIP ViT-H/14 probe fitted to OASIS norms scores the valence and arousal the image actually carries; that score is what the simulated person reacts to. A safety gate clips requests and rejects images that are too negative or too arousing.',
      plug: () => `ViT-H/14 probe · gate V ≥ ${P.safety.min_valence}, A ≤ ${P.safety.max_arousal}`,
      plugins: [['ViT-H/14 V/A probe', 'pre'], ['Safety gate', 'live'], ['ViT-B/32 probe', 'py']],
      params: [['safety', 'min_valence', 'Lowest valence allowed', -1, 0, 0.05, 'Requests below this are raised to it.'], ['safety', 'max_arousal', 'Highest arousal allowed', 0, 1, 0.05, 'Requests above this are lowered to it.']],
      detail: 'Rejected images fall back to the nearest safe image in the bank. The generated image rarely lands exactly on the request; the gap between “asked for” and “scored as” is part of what feedback must absorb.' },
    { id: 'person', name: 'Person', kind: 'Simulated viewer', what: 'A hidden emotional state that moves toward what the person feels about each image, decays back to baseline, and habituates to repeated similar images. Persons B–D feel pictures differently from the norms, which open-loop control cannot see.',
      plug: () => PERSONS[S.person].name, sel: 'sel-person', plugins: [['First-order affect model', 'live'], ['Stateless viewer', 'py'], ['Randomized population (24 people)', 'py']],
      params: [['person', 'k_in', 'Response speed', 0.05, 0.8, 0.01, 'Fraction of the gap to the felt emotion closed per image.'],
        ['person', 'k_decay', 'Decay to baseline', 0, 0.2, 0.01, 'Pull back toward neutral per image.'],
        ['person', 'habituation', 'Habituation', 0, 0.3, 0.01, 'Loss of response to repeated similar images (also shrinks the late EEG).'],
        ['person', 'bias_v', 'Valence bias', -0.5, 0.5, 0.05, 'How much more (or less) pleasant every picture feels than its norm.'],
        ['person', 'bias_a', 'Arousal bias', -0.5, 0.5, 0.05, 'How much more (or less) arousing every picture feels.'],
        ['person', 'state_mix', 'Mood in the EEG', 0, 1, 0.05, 'Share of the late EEG that reflects the current mood rather than the image.'],
        ['person', 'noise', 'State noise', 0, 0.1, 0.005, 'Random drift per image.'],
        ['person', 'seed', 'Random seed', 1, 50, 1, 'Changes the noise draws; the open-loop comparison uses the same seed.']],
      detail: 'state ← state + k·gain·(felt − state) + decay·(0 − state) + noise, where felt = image emotion + bias. These dynamics are assumptions: there is no published model of image-induced affect dynamics.' },
    { id: 'encoder', name: 'EEG encoder', kind: 'Synthesizes EEG', what: 'Concept2Brain maps the image\'s CLIP embedding to the 129-channel EEG one of its 88 training subjects would show. The late part (after 300 ms) is blended with the response to an image matching the current mood and scaled by habituation.',
      plug: () => `Concept2Brain · subject ${bank ? bank.encoder.persons[S.person] + 1 : ''}`, plugins: [['Concept2Brain', 'pre'], ['Toy encoder', 'py']],
      params: [], detail: 'Concept2Brain (Santos-Mayo et al., 2025) reproduces the late positive potential (LPP): unpleasant images give larger responses than neutral ones in 88 of 88 subjects. Its weights stay private; only outputs are published.' },
    { id: 'pre', name: 'Preprocess + stream', kind: 'Prepares the signal', what: 'Adds single-trial noise to the model\'s average response, then harmonizes the epoch as the real training EEG was: 30 standard 10-10 sites, average reference, and a z-score against the 100 ms before the image, at 200 Hz.',
      plug: () => `30 ch · 200 Hz · noise ×${P.pre.noise_scale}`, plugins: [['Harmonize', 'live'], ['Single-trial noise', 'live'], ['Nearest-electrode mapping', 'pre'], ['Lab Streaming Layer rig', 'py']],
      params: [['pre', 'noise_scale', 'Single-trial noise (× benchmark)', 0.25, 2, 0.05, '1 matches the benchmark: white noise of SD 0.5 per sample at 500 Hz, in Concept2Brain units.']],
      detail: 'In the Python package the same modules can run as separate processes that stream EEG and markers over Lab Streaming Layer, as a real rig would. The browser runs them in one process, like the package\'s fast simulation mode.' },
    { id: 'decoder', name: 'Decoder + calibration', kind: 'Reads the response', what: 'Turns each EEG epoch into valence and arousal, averages the images of one step, and maps the result to this person\'s own ratings from a 24-step calibration block. The controller only ever sees this reading, never the true state.',
      plug: () => `${DECODERS[S.decoder]}${(S.decoder === 'erp_ridge' || S.decoder === 'eegnet') ? ' · ' + (S.cal === 'none' ? 'uncalibrated' : S.cal === 'recal' ? 'recalibrated' : 'calibrated') : ''}`, sel: 'sel-decoder',
      plugins: [['ERP ridge', 'live'], ['EEGNet', 'live'], ['Oracle (reference)', 'live'], ['Self-report', 'live'], ['Sham (control)', 'live'], ['ShallowConvNet', 'py'], ['DGCNN', 'py'], ['LaBraM', 'py'], ['CBraMod', 'py'], ['EEGPT', 'py'], ['BENDR', 'py'], ['Signal-JEPA', 'py'], ['BIOT', 'py'], ['Frozen-embedding read-outs', 'py'], ['Subject-layer decoder', 'py'], ['EEG → CLIP embedding', 'plan']],
      params: [['decoder', 'block', 'Images per step', 1, 5, 1, 'Readings are averaged over this many images.'], ['cal', 'every', 'Recalibrate every (steps)', 2, 10, 1, 'With recalibration, a rating is asked this often and shifts the decoder map.'], ['cal', 'self_every', 'Self-report every (steps)', 1, 10, 1, 'With “ask the person”, how often a rating is asked.'], ['cal', 'rating_noise', 'Rating noise (SD)', 0, 0.5, 0.05, 'Noise of the 9-point ratings.'], ['decoder', 'oracle_sd', 'Oracle noise (SD)', 0, 0.5, 0.05, 'Noise of the reference decoder that reads the true state.']],
      detail: 'ERP ridge: mean voltage in 23 bins of 50 ms (0.05–1.2 s) on 30 channels → ridge regression. EEGNet: a compact convolutional network. Both were trained on 29,015 trials from 228 people (Tilburg IAPS EEG) and run here with their trained weights; on 48 noisy test trials the JavaScript matches the Python pipeline (r = 0.97 for ERP ridge, 0.99 for EEGNet). Two controls: the oracle reads the true state plus noise, and the sham replays the readings from another person\'s session. A calibrated weak decoder shrinks its readings toward the person\'s average, so PID sees a larger error and pushes harder; with the benchmark\'s PID gains that extra push can even beat the oracle. Compare with the sham to see what the person\'s own signal adds.' },
  ];

  function renderPipeline() {
    const ol = $('pipeline'); ol.innerHTML = '';
    MODULES.forEach((m) => {
      const li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button'; b.className = 'cl-mod' + (openModule === m.id ? ' active' : ''); b.dataset.mod = m.id;
      b.setAttribute('aria-expanded', openModule === m.id ? 'true' : 'false'); b.setAttribute('aria-controls', 'module-panel');
      const kinds = [...new Set(m.plugins.map((p) => p[1]))];
      b.innerHTML = `<span class="m-name">${m.name}</span><span class="m-plug">${m.plug()}</span><span class="m-alt">${kinds.map((k) => `<span class="m-count ${k}">${m.plugins.filter((p) => p[1] === k).length} ${SHORT[k]}</span>`).join('')}</span>`;
      b.addEventListener('click', () => { openModule = openModule === m.id ? null : m.id; renderPipeline(); renderPanel(); });
      li.appendChild(b); ol.appendChild(li);
    });
    const ret = document.createElement('li'); ret.className = 'cl-pipe-return'; ret.textContent = '↺ the reading goes back to the controller, which chooses the next image';
    ol.appendChild(ret);
  }
  const LABEL = { live: 'live in browser', pre: 'rendered in advance', py: 'Python package', plan: 'planned' };
  const SHORT = { live: 'live', pre: 'precomputed', py: 'in Python', plan: 'planned' };
  function renderPanel() {
    const panel = $('module-panel');
    if (!openModule) { panel.hidden = true; return; }
    const m = MODULES.find((x) => x.id === openModule);
    panel.hidden = false;
    panel.innerHTML = `<div class="mp-head"><h3>${m.name}: ${m.plug()}</h3><button type="button" id="mp-close">Close</button></div><p>${m.what}</p><p>${m.detail}</p>
      <div class="cl-plugins">${m.plugins.map(([n, k]) => `<span class="chip ${k}" title="${LABEL[k]}">${n}</span>`).join('')}</div>
      ${m.params.length ? `<div class="cl-params">${m.params.map(([sec, key, label, lo, hi, st, help]) => `<label class="cl-param">${label}<span class="p-row"><input type="range" min="${lo}" max="${hi}" step="${st}" value="${P[sec][key]}" data-sec="${sec}" data-key="${key}"><output>${P[sec][key]}</output></span><small>${help}</small></label>`).join('')}</div><p class="cl-mono">Changing a parameter restarts the session.</p>` : ''}`;
    $('mp-close').addEventListener('click', () => { openModule = null; renderPipeline(); renderPanel(); });
    panel.querySelectorAll('input[type=range]').forEach((inp) => {
      inp.addEventListener('input', () => { inp.nextElementSibling.textContent = inp.value; });
      inp.addEventListener('change', () => { P[inp.dataset.sec][inp.dataset.key] = Number(inp.value); reset(); });
    });
  }
  function renderDocs() {
    $('module-docs').innerHTML = MODULES.map((m) => `<article class="cl-doc"><span class="d-kind">${m.kind}</span><h3>${m.name}</h3><p>${m.what}</p><p>${m.detail}</p>
      <div class="cl-plugins">${m.plugins.map(([n, k]) => `<span class="chip ${k}" title="${LABEL[k]}">${n}</span>`).join('')}</div>
      ${m.params.length ? `<table><thead><tr><th>Default</th><th>Parameter</th><th>Meaning</th></tr></thead><tbody>${m.params.map(([sec, key, label, , , , help]) => `<tr><td>${DEFAULTS[sec][key]}</td><td>${label}</td><td>${help}</td></tr>`).join('')}</tbody></table>` : ''}</article>`).join('');
  }
  const DEFAULTS = JSON.parse(JSON.stringify(P));

  // ---------------------------------------------------------------- image bank dialog
  function renderBank() {
    const grid = $('bank-grid');
    const items = bank.items.filter((it) => it.safe).slice().sort((a, b) => a.va[0] - b.va[0]);
    grid.innerHTML = `<p class="cl-bank-axis-x">Most unpleasant first, most pleasant last (valence as scored).</p><div class="cl-bank-cells">${items.map((it) => `<button type="button" data-idx="${it.idx}" title="${bank.cells[it.cell].prompt}"><img loading="lazy" src="${DATA}img/${it.id}.webp" alt="${bank.cells[it.cell].prompt}"><span>${va2(it.va)}</span></button>`).join('')}</div>`;
    grid.querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => {
      $('bank').close();
      const it = bank.items[Number(b.dataset.idx)];
      if (!run || run.t >= run.n) await reset();
      step(it);
    }));
  }

  // ---------------------------------------------------------------- setup
  function fillSelect(id, entries, val) { const s = $(id); s.innerHTML = entries.map(([k, v]) => `<option value="${k}">${v}</option>`).join(''); s.value = val; }
  function applyPerson() { const p = PERSONS[S.person]; P.person.bias_v = p.bias[0]; P.person.bias_a = p.bias[1]; P.person.k_in = p.k_in; }
  function syncCal() {
    const eegDec = S.decoder === 'erp_ridge' || S.decoder === 'eegnet' || S.decoder === 'sham';
    $('sel-cal').disabled = !eegDec;
    if (!eegDec) $('sel-cal').title = 'Calibration applies to EEG decoders only'; else $('sel-cal').removeAttribute('title');
  }
  async function init() {
    fillSelect('sel-goal', GOALS.map((g) => [g.id, g.name]), S.goal);
    fillSelect('sel-person', PERSONS.map((p, i) => [i, p.name]), S.person);
    fillSelect('sel-decoder', Object.entries(DECODERS), S.decoder);
    fillSelect('sel-cal', Object.entries(CALS), S.cal);
    fillSelect('sel-controller', Object.entries(CONTROLLERS), S.controller);
    applyPerson(); renderPipeline(); renderDocs(); drawPlane(); drawError(); drawEEG(null, 1);
    try {
      [bank, dec] = await Promise.all([fetch(`${DATA}bank.json`).then((r) => r.json()), fetch(`${DATA}decoders.json`).then((r) => r.json())]);
    } catch (e) { status('Could not load the demo data. Please reload the page.', true); throw e; }
    bank.items.forEach((it, i) => (it.idx = i));
    bank.promptIndex = new Map(bank.cells.map((c, i) => [c.prompt, i]));
    bank.byCell = bank.cells.map((_, ci) => bank.items.filter((it) => it.cell === ci));
    const safeIdx = bank.items.filter((it) => it.safe).map((it) => it.idx);
    bank.protoIndex = (s) => safeIdx[nearest(safeIdx.map((i) => bank.items[i].va), s)];
    P.safety.min_valence = bank.safety.min_valence; P.safety.max_arousal = bank.safety.max_arousal;
    bank.hull = convexHull(bank.items.filter((it) => it.safe).map((it) => it.va));
    bank.hullLabel = bank.hull.reduce((b, p) => (p[1] > b[1] ? p : b), bank.hull[0]);
    const d = dec.erp_ridge; d.nbins = Math.round((d.bins[1] - d.bins[0]) / d.bins[2]);
    d.edges = Array.from({ length: d.nbins + 1 }, (_, k) => Math.round((d.bins[0] + k * d.bins[2] + 0.1) * 200));
    d.chIndex = d.channels.map((c) => bank.encoder.channels.indexOf(c));
    renderBank(); renderPipeline(); renderDocs();
    const onChange = (key, fn) => (e) => { S[key] = e.target.value; if (fn) fn(); syncCal(); reset(); };
    $('sel-goal').addEventListener('change', onChange('goal'));
    $('sel-person').addEventListener('change', (e) => { S.person = Number(e.target.value); applyPerson(); renderPanel(); reset(); });
    $('sel-decoder').addEventListener('change', onChange('decoder'));
    $('sel-cal').addEventListener('change', onChange('cal'));
    $('sel-controller').addEventListener('change', onChange('controller'));
    $('sel-speed').addEventListener('change', (e) => { S.speed = e.target.value; });
    $('btn-run').addEventListener('click', () => { if (running) { running = false; setButtons(); } else loop(); });
    $('btn-step').addEventListener('click', () => step());
    $('btn-reset').addEventListener('click', () => reset());
    $('btn-bank').addEventListener('click', () => $('bank').showModal());
    $('bank-close').addEventListener('click', () => $('bank').close());
    window.addEventListener('resize', () => { drawPlane(); drawError(); drawEEG(lastX, 1); });
    syncCal();
    await reset();
    // ?preview: run part of a session at once and show only the panels (used to make the Work page image)
    if (new URLSearchParams(location.search).has('preview')) {
      document.body.classList.add('cl-preview'); S.speed = 'fast';
      for (let i = 0; i < 26; i++) await step();
      drawEEG(lastX, 1);
    }
  }

  // Check the JavaScript decoders against the Python outputs on clean epochs (open the console and run clCheck()).
  // Noisy single trials exported with the Python decoders' outputs (full 500 Hz pipeline): harmonize them here
  // and decode with the JavaScript decoders. Not part of the published page's data.
  window.clCheck = async () => {
    const ref = await (await fetch(`${DATA}decoder_check.json`)).json(), out = {};
    const raw = new Float32Array(await (await fetch(`${DATA}check_inputs.bin`)).arrayBuffer());
    for (const [name, key, fn] of [['erp_ridge', 'erp_ridge_python', erpRidge], ['eegnet', 'eegnet_python', eegnet]]) {
      let maxd = 0, sad = 0; const ss = [0, 0, 0, 0, 0]; let n = 0;
      for (let j = 0; j < ref.n; j++) {
        const x = raw.slice(j * NC * NT, (j + 1) * NC * NT); harmonize(x);
        const js = fn(x), py = ref[key][j];
        for (let d = 0; d < 2; d++) { const e = Math.abs(js[d] - py[d]); maxd = Math.max(maxd, e); sad += e; ss[0] += js[d]; ss[1] += py[d]; ss[2] += js[d] * py[d]; ss[3] += js[d] ** 2; ss[4] += py[d] ** 2; n++; }
      }
      const r = (ss[2] - ss[0] * ss[1] / n) / Math.sqrt((ss[3] - ss[0] ** 2 / n) * (ss[4] - ss[1] ** 2 / n));
      out[name] = { mean_abs_diff: +(sad / n).toFixed(4), max_abs_diff: +maxd.toFixed(4), r_js_vs_python: +r.toFixed(4), n };
    }
    console.table(out); return out;
  };

  window.__cl = { P, S, reset: () => reset() }; // for inspection from the console
  init();
})();
