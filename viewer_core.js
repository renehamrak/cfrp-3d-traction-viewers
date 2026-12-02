/**
 * viewer_core.js
 * Shared lightweight binary-gzip (.bin.gz) loader and Plotly WebGL 3D interface
 * traction & QUADS damage evolution engine for both Circular (32 models) and
 * Non-Circular (64 models) thesis suites.
 */

(function () {
  "use strict";

  const CFG = window.VIEWER_CONFIG; // set by circular.html or non-circular.html

  // Application state
  let currentArch = CFG.defaultArch;
  let currentConfig = CFG.defaultConfig || "";
  let currentPhi = CFG.defaultPhi;
  let currentModelId = CFG.defaultModelId;
  let currentField = "d_init";
  let damageMode = "cumulative"; // 'cumulative' | 'instantaneous'
  let currentAspectMode = "balanced";
  let currentInc = 0;
  let jumpToPeakOnNextLoad = true;
  let nInt = 57.0; // Camarena et al. (2021) thesis baseline (Table 5.2)
  let sInt = 85.0; // Camarena et al. (2021) thesis baseline (Table 5.2)
  let isPlaying = false;
  let playTimer = null;
  let currentModel = null;
  let activeLoadToken = 0;
  let userCamera = null;
  let plotBound = false;

  // In-memory LRU model cache (capped to keep mobile RAM low)
  const MAX_CACHE = 6;
  const modelCache = new Map();
  let manifestMap = new Map();

  const DEFAULT_CAMERA = {
    eye: { x: 0.0, y: -2.6, z: 1.3 },
    center: { x: 0, y: 0, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    projection: { type: "perspective" }
  };

  const COLORMAPS = {
    yield_zone: {
      title: "Interface Debond Zone<br>(Red: QUADS ≥ 1.0)",
      colorscale: [
        [0.0, "rgba(30, 41, 59, 0.48)"],
        [0.499, "rgba(45, 58, 78, 0.58)"],
        [0.5, "#ff1744"],
        [1.0, "#ff1744"]
      ],
      cmin: 0.0,
      cmax: 1.0,
      cmid: 0.5
    },
    d_init: {
      title: "QUADS Index d_init<br>(Onset ≥ 1.0)",
      colorscale: "Turbo",
      cmin: 0.0,
      cmax: 1.5,
      cmid: 0.75
    },
    tn: {
      title: "Normal Traction t_n [MPa]<br>(Tension > 0, Comp < 0)",
      colorscale: "RdBu_r",
      cmin: -100.0,
      cmax: 100.0,
      cmid: 0.0
    },
    ts: {
      title: "Resultant Shear τ_s [MPa]<br>(Matrix Flow ~50–54 MPa)",
      colorscale: "Viridis",
      cmin: 0.0,
      cmax: 55.0,
      cmid: 27.5
    },
    ts_max: {
      title: "Peak Shear History τ_s,max<br>[MPa]",
      colorscale: "Viridis",
      cmin: 0.0,
      cmax: 55.0,
      cmid: 27.5
    },
    tlong: {
      title: "Axial Shear τ_long [MPa]",
      colorscale: "Picnic",
      cmin: -48.0,
      cmax: 48.0,
      cmid: 0.0
    },
    tcirc: {
      title: "Circumf. Shear τ_circ [MPa]",
      colorscale: "Picnic",
      cmin: -35.0,
      cmax: 35.0,
      cmid: 0.0
    },
    tmag: {
      title: "Total Traction |t| [MPa]",
      colorscale: "Plasma",
      cmin: 0.0,
      cmax: 120.0,
      cmid: 60.0
    }
  };

  function $(id) {
    return document.getElementById(id);
  }

  function showLoading(msg) {
    const el = $("loading-overlay");
    if (!el) return;
    const txt = $("loading-text");
    if (txt && msg) txt.textContent = msg;
    el.classList.remove("hidden");
  }

  function hideLoading() {
    const el = $("loading-overlay");
    if (el) el.classList.add("hidden");
  }

  async function fetchAndDecompressGzip(url) {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} while fetching ${url}`);
    }
    if (typeof DecompressionStream !== "undefined") {
      const ds = new DecompressionStream("gzip");
      const decompressedStream = resp.body.pipeThrough(ds);
      return await new Response(decompressedStream).arrayBuffer();
    }
    if (window.pako && window.pako.ungzip) {
      const compressed = new Uint8Array(await resp.arrayBuffer());
      const out = window.pako.ungzip(compressed);
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    }
    throw new Error("Browser does not support gzip decompression.");
  }

  function parseBinaryModel(buffer) {
    const dv = new DataView(buffer);
    let offset = 0;

    const headerLen = dv.getUint32(offset, true);
    offset += 4;

    const headerBytes = new Uint8Array(buffer, offset, headerLen);
    const header = JSON.parse(new TextDecoder("utf-8").decode(headerBytes));
    offset += headerLen;
    offset = (offset + 3) & ~3; // 4-byte align

    const nNodes = header.n_nodes;
    const nTri = header.n_triangles;
    const nInc = header.n_inc;
    const scale = header.scale || 0.1;

    const x = new Float32Array(buffer, offset, nNodes);
    offset += nNodes * 4;
    const y = new Float32Array(buffer, offset, nNodes);
    offset += nNodes * 4;
    const z = new Float32Array(buffer, offset, nNodes);
    offset += nNodes * 4;

    let triFlat;
    if (header.tri_u32) {
      triFlat = new Uint32Array(buffer, offset, 3 * nTri);
      offset += 3 * nTri * 4;
    } else {
      triFlat = new Uint16Array(buffer, offset, 3 * nTri);
      offset += 3 * nTri * 2;
    }
    offset = (offset + 3) & ~3; // 4-byte align

    // Pre-split triangles into i, j, k once per model
    const iArr = new Int32Array(nTri);
    const jArr = new Int32Array(nTri);
    const kArr = new Int32Array(nTri);
    for (let t = 0; t < nTri; t++) {
      iArr[t] = triFlat[t * 3];
      jArr[t] = triFlat[t * 3 + 1];
      kArr[t] = triFlat[t * 3 + 2];
    }

    // Store raw quantized int16 slice per increment (super low RAM!)
    const totalQ = nInc * 3 * nNodes;
    const allQ = new Int16Array(buffer, offset, totalQ);

    const increments = header.increments.map((meta, k) => {
      const base = k * 3 * nNodes;
      return {
        ...meta,
        tn_q: allQ.subarray(base, base + nNodes),
        tl_q: allQ.subarray(base + nNodes, base + 2 * nNodes),
        tc_q: allQ.subarray(base + 2 * nNodes, base + 3 * nNodes)
      };
    });

    return {
      ...header,
      scale,
      x,
      y,
      z,
      iArr,
      jArr,
      kArr,
      increments
    };
  }

  function computeModelId() {
    const phiStr = currentPhi.toFixed(1).replace(".", "_");
    if (CFG.suite === "circular") {
      if (currentArch === "Square") return `Circ_Squa_P${phiStr}`;
      if (currentArch === "Diamond") return `Circ_Diam_P${phiStr}`;
      if (currentArch === "Hexagonal_Y") return `Circ_Hexa_Y_P${phiStr}`;
      if (currentArch === "Hexagonal_Z") return `Circ_Hexa_Z_P${phiStr}`;
      return `Circ_Squa_P${phiStr}`;
    }
    return `${currentArch}_${currentConfig}_P${phiStr}`;
  }

  function syncToolbarButtons() {
    document.querySelectorAll("#arch-btn-group button").forEach((b) => {
      b.classList.toggle("active", b.dataset.arch === currentArch);
    });
    if (CFG.suite === "non-circular") {
      document.querySelectorAll("#config-btn-group button").forEach((b) => {
        b.classList.toggle("active", b.dataset.config === currentConfig);
      });
    }
    document.querySelectorAll("#phi-btn-group button").forEach((b) => {
      b.classList.toggle("active", Math.abs(parseFloat(b.dataset.phi) - currentPhi) < 1e-6);
    });
  }

  async function loadModel(modelId) {
    const token = ++activeLoadToken;
    currentModelId = modelId;
    $("badge-model").textContent = modelId;
    syncToolbarButtons();

    if (modelCache.has(modelId)) {
      const cached = modelCache.get(modelId);
      // Refresh LRU order
      modelCache.delete(modelId);
      modelCache.set(modelId, cached);
      currentModel = cached;
      setupModel();
      return;
    }

    const entry = manifestMap.get(modelId);
    const sizeNote = entry ? ` (${(entry.size_kb / 1024).toFixed(2)} MB)` : "";
    const url = entry ? entry.file : `${CFG.dataDir}/${modelId}.bin.gz`;

    showLoading(`Loading ${modelId}${sizeNote}...`);
    try {
      const buf = await fetchAndDecompressGzip(url);
      if (token !== activeLoadToken) return; // superseded by newer click
      const parsed = parseBinaryModel(buf);

      // Evict oldest if cache full
      if (modelCache.size >= MAX_CACHE) {
        const oldestKey = modelCache.keys().next().value;
        modelCache.delete(oldestKey);
      }
      modelCache.set(modelId, parsed);
      currentModel = parsed;
      hideLoading();
      setupModel();
    } catch (err) {
      if (token !== activeLoadToken) return;
      hideLoading();
      console.error(err);
      $("badge-status").textContent = "Load Error";
      $("badge-status").className = "badge badge-warn";
      alert(`Could not load ${modelId}: ${err.message}`);
    }
  }

  function computeAspectConfig() {
    if (!currentModel) return { mode: "manual", ratio: { x: 3.6, y: 1.0, z: 1.0 } };
    if (currentAspectMode === "data") return { mode: "data", ratio: null };

    const ys = currentModel.y;
    const zs = currentModel.z;
    let ymin = 1e9, ymax = -1e9, zmin = 1e9, zmax = -1e9;
    for (let i = 0; i < ys.length; i++) {
      if (ys[i] < ymin) ymin = ys[i];
      if (ys[i] > ymax) ymax = ys[i];
      if (zs[i] < zmin) zmin = zs[i];
      if (zs[i] > zmax) zmax = zs[i];
    }
    const dy = Math.max(0.1, ymax - ymin);
    const dz = Math.max(0.1, zmax - zmin);
    const maxTrans = Math.max(dy, dz);
    const ratio_y = 1.2 * (dy / maxTrans);
    const ratio_z = 1.2 * (dz / maxTrans);
    const ratio_x = currentAspectMode === "slender" ? 6.0 : 3.6;
    return { mode: "manual", ratio: { x: ratio_x, y: ratio_y, z: ratio_z } };
  }

  function getLiveCamera() {
    const gd = $("plot-div");
    if (!gd) return userCamera || DEFAULT_CAMERA;
    try {
      const sc = gd._fullLayout && gd._fullLayout.scene && gd._fullLayout.scene._scene;
      if (sc && sc.getCamera) {
        const c = sc.getCamera();
        if (c && c.eye) {
          return {
            eye: Array.isArray(c.eye) ? { x: c.eye[0], y: c.eye[1], z: c.eye[2] } : c.eye,
            center: Array.isArray(c.center) ? { x: c.center[0], y: c.center[1], z: c.center[2] } : c.center,
            up: Array.isArray(c.up) ? { x: c.up[0], y: c.up[1], z: c.up[2] } : c.up,
            projection: {
              type:
                gd.layout && gd.layout.scene && gd.layout.scene.camera && gd.layout.scene.camera.projection
                  ? gd.layout.scene.camera.projection.type
                  : "perspective"
            }
          };
        }
      }
    } catch (_) {}
    if (userCamera) return userCamera;
    return DEFAULT_CAMERA;
  }

  function computeActiveFieldData(incIdx) {
    const m = currentModel;
    if (!m) return { values: new Float32Array(0), percentYielded: 0, incData: null };

    const incData = m.increments[incIdx];
    const nNodes = m.n_nodes;
    const sc = m.scale;
    const invN = 1.0 / nInt;
    const invS = 1.0 / sInt;
    const values = new Float32Array(nNodes);

    const isCumulative = damageMode === "cumulative";
    const kStart = isCumulative ? 0 : incIdx;

    const max_d = new Float32Array(nNodes);
    const has_yielded = new Uint8Array(nNodes);
    const needMaxTs = currentField === "ts_max";
    const max_ts = needMaxTs ? new Float32Array(nNodes) : null;

    for (let k = kStart; k <= incIdx; k++) {
      const ik = m.increments[k];
      const tn_q = ik.tn_q;
      const tl_q = ik.tl_q;
      const tc_q = ik.tc_q;
      for (let i = 0; i < nNodes; i++) {
        const tn = tn_q[i] * sc;
        const tl = tl_q[i] * sc;
        const tc = tc_q[i] * sc;
        const ts2 = tl * tl + tc * tc;
        const tens = tn > 0.0 ? tn : 0.0;
        const d = (tens * invN) * (tens * invN) + ts2 * invS * invS;
        if (d > max_d[i]) max_d[i] = d;
        if (d >= 1.0) has_yielded[i] = 1;
        if (needMaxTs) {
          const ts = Math.sqrt(ts2);
          if (ts > max_ts[i]) max_ts[i] = ts;
        }
      }
    }

    let yieldedCount = 0;
    for (let i = 0; i < nNodes; i++) {
      if (has_yielded[i]) yieldedCount++;
    }

    if (currentField === "yield_zone") {
      for (let i = 0; i < nNodes; i++) values[i] = has_yielded[i] ? 1.0 : 0.0;
    } else if (currentField === "d_init") {
      values.set(max_d);
    } else if (currentField === "ts_max") {
      values.set(max_ts);
    } else {
      const tn_q = incData.tn_q;
      const tl_q = incData.tl_q;
      const tc_q = incData.tc_q;
      if (currentField === "tn") {
        for (let i = 0; i < nNodes; i++) values[i] = tn_q[i] * sc;
      } else if (currentField === "tlong") {
        for (let i = 0; i < nNodes; i++) values[i] = tl_q[i] * sc;
      } else if (currentField === "tcirc") {
        for (let i = 0; i < nNodes; i++) values[i] = tc_q[i] * sc;
      } else if (currentField === "ts") {
        for (let i = 0; i < nNodes; i++) {
          const tl = tl_q[i] * sc;
          const tc = tc_q[i] * sc;
          values[i] = Math.sqrt(tl * tl + tc * tc);
        }
      } else if (currentField === "tmag") {
        for (let i = 0; i < nNodes; i++) {
          const tn = tn_q[i] * sc;
          const tl = tl_q[i] * sc;
          const tc = tc_q[i] * sc;
          values[i] = Math.sqrt(tn * tn + tl * tl + tc * tc);
        }
      }
    }

    return {
      values,
      percentYielded: (yieldedCount / nNodes) * 100.0,
      incData
    };
  }

  function updateMetricsUI(incData, percentYielded) {
    $("inc-display").textContent = `Inc ${currentInc} / ${currentModel.increments.length - 1}`;
    $("metric-macro-stress").textContent = `${incData.macro_stress.toFixed(1)} MPa`;
    $("metric-max-ts").textContent = `${incData.max_ts.toFixed(1)} MPa`;
    $("metric-max-tn").textContent = `${incData.max_tn.toFixed(1)} MPa`;
    $("metric-yield-area").textContent = `${percentYielded.toFixed(1)}%`;

    const statusBadge = $("badge-status");
    if (currentInc < currentModel.peak_frame) {
      const pctPeak = ((incData.macro_stress / Math.max(1e-6, currentModel.peak_macro_stress)) * 100).toFixed(0);
      statusBadge.textContent = `Pre-Peak (${pctPeak}% of Peak)`;
      statusBadge.className = "badge";
    } else if (currentInc === currentModel.peak_frame) {
      statusBadge.textContent = "PEAK COMPRESSIVE LOAD";
      statusBadge.className = "badge badge-warn";
    } else {
      statusBadge.textContent = "Post-Peak Softening";
      statusBadge.className = "badge badge-warn";
    }
  }

  function initPlotlyMesh() {
    const gd = $("plot-div");
    if (!currentModel || !gd) return;

    const { values, percentYielded, incData } = computeActiveFieldData(currentInc);
    const meta = COLORMAPS[currentField];

    const meshTrace = {
      type: "mesh3d",
      x: currentModel.x,
      y: currentModel.y,
      z: currentModel.z,
      i: currentModel.iArr,
      j: currentModel.jArr,
      k: currentModel.kArr,
      intensity: values,
      colorscale: meta.colorscale,
      cmin: meta.cmin,
      cmax: meta.cmax,
      cmid: meta.cmid,
      colorbar: {
        title: { text: meta.title, font: { size: 11.5, color: "#e6edf3" } },
        thickness: 14,
        len: 0.72,
        x: 1.01,
        y: 0.5,
        tickfont: { size: 10.5, color: "#e6edf3" },
        outlinewidth: 1,
        outlinecolor: "#444c56"
      },
      lighting: CFG.suite === "circular"
        ? { ambient: 0.88, diffuse: 0.52, specular: 0.12, roughness: 0.5, fresnel: 0.2 }
        : { ambient: 0.68, diffuse: 0.82, specular: 0.22, roughness: 0.5, fresnel: 0.2 },
      name: "Fiber Interface",
      hoverinfo: "none"
    };

    // Wavy misalignment centerline
    const L_x = 500.0;
    const phi_rad = (currentPhi * Math.PI) / 180.0;
    const isZ = (currentModel.config || currentConfig) === "Z";
    const xSteps = [], ySteps = [], zSteps = [];
    for (let s = 0; s <= 50; s++) {
      const xi = (s / 50.0) * L_x;
      const shift = L_x * (phi_rad / Math.PI) * (1.0 - Math.cos((Math.PI * xi) / L_x));
      xSteps.push(xi);
      ySteps.push(isZ ? 0.0 : shift);
      zSteps.push(isZ ? shift : 0.0);
    }
    const centerLineTrace = {
      type: "scatter3d",
      mode: "lines",
      x: xSteps,
      y: ySteps,
      z: zSteps,
      line: { color: "#8b949e", width: 2.2, dash: "dash" },
      name: "Wavy Centerline",
      hoverinfo: "none"
    };

    // Midspan section indicator (X = 250 um)
    let midTrace;
    if (CFG.suite === "circular") {
      const midX = [], midY = [], midZ = [];
      const midShift = L_x * (phi_rad / Math.PI);
      const cy = isZ ? 0.0 : midShift;
      const cz = isZ ? midShift : 0.0;
      const R_mid = 3.6;
      for (let s = 0; s <= 64; s++) {
        const th = (s / 64.0) * 2.0 * Math.PI;
        midX.push(250.0);
        midY.push(cy + R_mid * Math.cos(th));
        midZ.push(cz + R_mid * Math.sin(th));
      }
      midTrace = {
        type: "scatter3d",
        mode: "lines",
        x: midX,
        y: midY,
        z: midZ,
        line: { color: "#3fb950", width: 3.8 },
        name: "Mid-Span Section (X = 250 μm)",
        hoverinfo: "none"
      };
    } else {
      const mx = [], my = [], mz = [];
      for (let n = 0; n < currentModel.n_nodes; n++) {
        if (Math.abs(currentModel.x[n] - 250.0) < 3.0) {
          mx.push(currentModel.x[n]);
          my.push(currentModel.y[n]);
          mz.push(currentModel.z[n]);
        }
      }
      midTrace = {
        type: "scatter3d",
        mode: "markers",
        x: mx,
        y: my,
        z: mz,
        marker: { size: 3.0, color: "#3fb950", symbol: "circle" },
        name: "Mid-Span Section (X = 250 μm)",
        hoverinfo: "none"
      };
    }

    const asp = computeAspectConfig();
    const liveCam = getLiveCamera();
    const sceneLayout = {
      xaxis: { title: "<b>X [μm] (Axial)</b>", range: [0, 500], gridcolor: "#30363d", zerolinecolor: "#444c56" },
      yaxis: { title: "<b>Y [μm]</b>", gridcolor: "#30363d", zerolinecolor: "#444c56" },
      zaxis: { title: "<b>Z [μm]</b>", gridcolor: "#30363d", zerolinecolor: "#444c56" },
      camera: liveCam,
      uirevision: "persisted_camera"
    };
    if (asp.mode === "data") {
      sceneLayout.aspectmode = "data";
    } else {
      sceneLayout.aspectmode = "manual";
      sceneLayout.aspectratio = asp.ratio;
    }

    const layout = {
      template: "plotly_dark",
      paper_bgcolor: "#090d16",
      plot_bgcolor: "#090d16",
      margin: { l: 0, r: 0, t: 0, b: 0 },
      scene: sceneLayout,
      uirevision: "persisted_camera",
      showlegend: false
    };

    Plotly.react(gd, [meshTrace, centerLineTrace, midTrace], layout, {
      responsive: true,
      displayModeBar: false
    }).then(() => {
      if (!plotBound) {
        plotBound = true;
        gd.on("plotly_relayout", (ev) => {
          if (ev && ev["scene.camera"]) userCamera = ev["scene.camera"];
        });
      }
    });

    updateMetricsUI(incData, percentYielded);
  }

  function setupModel() {
    if (!currentModel) return;
    const maxInc = currentModel.increments.length - 1;
    const slider = $("inc-slider");
    slider.max = maxInc;

    if (jumpToPeakOnNextLoad) {
      currentInc = Math.min(currentModel.peak_frame, maxInc);
      jumpToPeakOnNextLoad = false;
    } else if (currentInc > maxInc) {
      currentInc = maxInc;
    }
    slider.value = currentInc;

    $("metric-peak-stress").textContent = `${currentModel.peak_macro_stress.toFixed(1)} MPa`;
    $("metric-peak-lbl").textContent = `Peak Load (Inc ${currentModel.peak_frame})`;

    if (!userCamera) userCamera = { ...DEFAULT_CAMERA };
    initPlotlyMesh();
  }

  function updateIncrementView() {
    if (!currentModel) return;
    const gd = $("plot-div");
    const { values, percentYielded, incData } = computeActiveFieldData(currentInc);
    updateMetricsUI(incData, percentYielded);
    if (gd && gd.data && gd.data.length > 0) {
      Plotly.restyle(gd, { intensity: [values] }, [0]);
    }
  }

  function updateFooterCzm() {
    const el = $("footer-czm");
    if (el) {
      el.innerHTML = `<i>N</i><sub>int</sub> = ${nInt.toFixed(1)} MPa, <i>S</i><sub>int</sub> = ${sInt.toFixed(1)} MPa`;
    }
  }

  // Public handlers exposed on window
  window.setArchitecture = function (arch) {
    currentArch = arch;
    jumpToPeakOnNextLoad = true;
    loadModel(computeModelId());
  };

  window.setConfig = function (cfg) {
    currentConfig = cfg;
    jumpToPeakOnNextLoad = true;
    loadModel(computeModelId());
  };

  window.setPhi = function (phi) {
    currentPhi = phi;
    jumpToPeakOnNextLoad = true;
    loadModel(computeModelId());
  };

  window.toggleDamageMode = function () {
    const btn = $("btn-damage-mode");
    if (damageMode === "cumulative") {
      damageMode = "instantaneous";
      btn.textContent = "Instantaneous";
      btn.className = "inactive";
    } else {
      damageMode = "cumulative";
      btn.textContent = "Irreversible (Active)";
      btn.className = "active";
    }
    updateIncrementView();
  };

  window.onFieldChange = function (fieldKey) {
    currentField = fieldKey;
    const gd = $("plot-div");
    if (!gd || !currentModel) return;
    const meta = COLORMAPS[currentField];
    const { values, percentYielded, incData } = computeActiveFieldData(currentInc);
    Plotly.restyle(
      gd,
      {
        intensity: [values],
        colorscale: [meta.colorscale],
        cmin: [meta.cmin],
        cmax: [meta.cmax],
        cmid: [meta.cmid],
        "colorbar.title.text": [meta.title]
      },
      [0]
    );
    updateMetricsUI(incData, percentYielded);
  };

  window.onSliderInput = function (val) {
    currentInc = parseInt(val, 10);
    updateIncrementView();
  };

  window.stepIncrement = function (delta) {
    if (!currentModel) return;
    const maxInc = currentModel.increments.length - 1;
    currentInc = Math.max(0, Math.min(maxInc, currentInc + delta));
    $("inc-slider").value = currentInc;
    updateIncrementView();
  };

  window.jumpToPeak = function () {
    if (!currentModel) return;
    currentInc = Math.min(currentModel.peak_frame, currentModel.increments.length - 1);
    $("inc-slider").value = currentInc;
    updateIncrementView();
  };

  window.togglePlay = function () {
    isPlaying = !isPlaying;
    const btn = $("btn-play");
    if (isPlaying) {
      btn.textContent = "⏸ Pause";
      btn.style.background = "#da3633";
      playTimer = setInterval(() => {
        if (!currentModel) return;
        const maxInc = currentModel.increments.length - 1;
        currentInc = currentInc >= maxInc ? 0 : currentInc + 1;
        $("inc-slider").value = currentInc;
        updateIncrementView();
      }, 130);
    } else {
      btn.textContent = "▶ Play";
      btn.style.background = "#21262d";
      clearInterval(playTimer);
    }
  };

  window.onCzmPreset = function (val) {
    const parts = val.split(",");
    if (parts.length === 2) {
      nInt = parseFloat(parts[0]);
      sInt = parseFloat(parts[1]);
      $("nint-input").value = nInt.toFixed(1);
      $("sint-input").value = sInt.toFixed(1);
      updateFooterCzm();
      updateIncrementView();
    }
  };

  window.onNintCustom = function (val) {
    const v = parseFloat(val);
    if (!isNaN(v) && v > 0) {
      nInt = v;
      updateFooterCzm();
      updateIncrementView();
    }
  };

  window.onSintCustom = function (val) {
    const v = parseFloat(val);
    if (!isNaN(v) && v > 0) {
      sInt = v;
      updateFooterCzm();
      updateIncrementView();
    }
  };

  window.onAspectModeChange = function (val) {
    currentAspectMode = val;
    const gd = $("plot-div");
    if (!gd) return;
    const asp = computeAspectConfig();
    const cam = getLiveCamera();
    const upd =
      asp.mode === "data"
        ? { "scene.aspectmode": "data" }
        : { "scene.aspectmode": "manual", "scene.aspectratio": asp.ratio };
    if (cam) upd["scene.camera"] = cam;
    Plotly.relayout(gd, upd);
  };

  window.setCamera = function (camKey) {
    const gd = $("plot-div");
    if (!gd) return;
    let cam = { ...DEFAULT_CAMERA };
    if (camKey === "yz") {
      cam = { eye: { x: -2.4, y: 0, z: 0 }, center: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 }, projection: { type: "orthographic" } };
    } else if (camKey === "xy") {
      cam = { eye: { x: 0, y: -2.4, z: 0 }, center: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 }, projection: { type: "orthographic" } };
    } else if (camKey === "xz") {
      cam = { eye: { x: 0, y: 0, z: 2.4 }, center: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 }, projection: { type: "orthographic" } };
    }
    userCamera = cam;
    Plotly.relayout(gd, { "scene.camera": cam });
  };

  window.fitToScreen = function () {
    const gd = $("plot-div");
    if (!gd) return;
    userCamera = { ...DEFAULT_CAMERA };
    Plotly.relayout(gd, { "scene.camera": DEFAULT_CAMERA });
    Plotly.Plots.resize(gd);
  };

  window.toggleFocusMode = function () {
    const header = $("app-header");
    const footer = $("app-footer");
    const isHidden = header.classList.toggle("hidden");
    if (footer) footer.classList.toggle("hidden", isHidden);
    const btn = $("btn-focus");
    if (btn) btn.classList.toggle("active", isHidden);
    const gd = $("plot-div");
    if (gd) setTimeout(() => Plotly.Plots.resize(gd), 80);
  };

  window.toggleFullscreen = function () {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else if (document.exitFullscreen) {
      document.exitFullscreen();
    }
  };

  window.addEventListener("resize", () => {
    const gd = $("plot-div");
    if (gd) Plotly.Plots.resize(gd);
  });

  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (e.code === "Space") {
      e.preventDefault();
      window.togglePlay();
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      window.stepIncrement(1);
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      window.stepIncrement(-1);
    } else if (e.key === "f" || e.key === "F") {
      window.toggleFullscreen();
    } else if (e.key === "h" || e.key === "H") {
      window.toggleFocusMode();
    } else if (e.key === "r" || e.key === "R") {
      window.fitToScreen();
    }
  });

  // Boot: fetch manifest first (tiny ~5 KB), then load default model
  window.addEventListener("DOMContentLoaded", async () => {
    updateFooterCzm();
    try {
      const resp = await fetch(`${CFG.dataDir}/manifest.json`);
      if (resp.ok) {
        const list = await resp.json();
        list.forEach((item) => manifestMap.set(item.model_id, item));
      }
    } catch (err) {
      console.warn("Manifest load warning:", err);
    }

    // Optional URL query override, e.g. ?model=Circ_Hexa_Z_P0_5&field=tn
    const params = new URLSearchParams(window.location.search);
    const qField = params.get("field");
    if (qField && COLORMAPS[qField]) {
      currentField = qField;
      const sel = $("field-select");
      if (sel) sel.value = qField;
    }
    const qModel = params.get("model");
    if (qModel && manifestMap.has(qModel)) {
      const entry = manifestMap.get(qModel);
      currentPhi = entry.phi_deg;
      if (CFG.suite === "circular") {
        if (qModel.startsWith("Circ_Squa")) currentArch = "Square";
        else if (qModel.startsWith("Circ_Diam")) currentArch = "Diamond";
        else if (qModel.startsWith("Circ_Hexa_Y")) currentArch = "Hexagonal_Y";
        else if (qModel.startsWith("Circ_Hexa_Z")) currentArch = "Hexagonal_Z";
      } else {
        const parts = qModel.split("_");
        currentArch = `${parts[0]}_${parts[1]}`;
        currentConfig = parts[2];
      }
      loadModel(qModel);
    } else {
      loadModel(CFG.defaultModelId);
    }
  });
})();
