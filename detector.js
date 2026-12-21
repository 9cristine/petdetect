"use strict";
// Browser inference with ONNX Runtime Web (same approach as the Object Detection Lab Kit):
// letterbox to a square, run the YOLO11 ONNX model, decode [1, 4 + classes, N] and apply per-class NMS.
const Detector = (() => {
  const sessions = new Map();
  const IOU = 0.45;

  function session(model) {
    if (!sessions.has(model.id)) {
      const p = ort.InferenceSession.create(model.file, { executionProviders: ["wasm"] })
        .catch((e) => { sessions.delete(model.id); throw new Error(`Could not load ${model.file}: ${e.message}`); });
      sessions.set(model.id, p);
    }
    return sessions.get(model.id);
  }

  const dims = (src) => [src.naturalWidth || src.videoWidth || src.width, src.naturalHeight || src.videoHeight || src.height];

  function prepare(src, size) {
    const [w, h] = dims(src);
    if (!w || !h) throw new Error("The image or video frame is not ready yet.");
    const scale = Math.min(size / w, size / h);
    const dw = Math.max(1, Math.round(w * scale)), dh = Math.max(1, Math.round(h * scale));
    const left = Math.floor((size - dw) / 2), top = Math.floor((size - dh) / 2);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "rgb(114,114,114)"; ctx.fillRect(0, 0, size, size);
    ctx.drawImage(src, left, top, dw, dh);
    const rgba = ctx.getImageData(0, 0, size, size).data;
    const plane = size * size, rgb = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      rgb[i] = rgba[4 * i] / 255; rgb[plane + i] = rgba[4 * i + 1] / 255; rgb[2 * plane + i] = rgba[4 * i + 2] / 255;
    }
    return { tensor: new ort.Tensor("float32", rgb, [1, 3, size, size]), left, top, sx: dw / w, sy: dh / h, w, h };
  }

  // Runs the network once. The raw output is returned so the threshold can be changed without re-running.
  // Timing = preprocessing + ONNX forward pass in this browser. It excludes image loading, box decoding,
  // drawing and any network request (the models are cached after the first load).
  async function infer(src, model) {
    const sess = await session(model);
    const t0 = performance.now();
    const frame = prepare(src, model.size);
    let result;
    try {
      result = await sess.run({ [sess.inputNames[0]]: frame.tensor });
      const out = result[sess.outputNames[0]];
      const raw = { data: Float32Array.from(out.data), dims: [...out.dims] };
      return { raw, frame: { left: frame.left, top: frame.top, sx: frame.sx, sy: frame.sy, w: frame.w, h: frame.h }, ms: performance.now() - t0 };
    } finally {
      frame.tensor.dispose();
      if (result) Object.values(result).forEach((t) => t.dispose());
    }
  }

  function overlap(a, b) {
    const iw = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const ih = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const inter = iw * ih, area = (x) => (x.right - x.left) * (x.bottom - x.top);
    return inter / (area(a) + area(b) - inter || 1);
  }

  function decode(raw, model, frame, confidence) {
    const [batch, channels, count] = raw.dims;
    if (raw.dims.length !== 3 || batch !== 1 || channels !== 4 + model.labels.length)
      throw new Error(`Model output ${raw.dims.join("x")} does not match ${model.labels.length} class label(s) in the model list.`);
    const d = raw.data, cands = [];
    const clamp = (n, max) => Math.max(0, Math.min(n, max));
    for (let i = 0; i < count; i++) {
      let cls = 0;
      for (let j = 1; j < model.labels.length; j++) if (d[(4 + j) * count + i] > d[(4 + cls) * count + i]) cls = j;
      const score = d[(4 + cls) * count + i];
      if (!(score >= confidence)) continue;
      const cx = d[i], cy = d[count + i], w = d[2 * count + i], h = d[3 * count + i];
      const left = clamp((cx - w / 2 - frame.left) / frame.sx, frame.w), right = clamp((cx + w / 2 - frame.left) / frame.sx, frame.w);
      const top = clamp((cy - h / 2 - frame.top) / frame.sy, frame.h), bottom = clamp((cy + h / 2 - frame.top) / frame.sy, frame.h);
      if (right > left && bottom > top) cands.push({ left, top, right, bottom, cls, score, label: model.labels[cls] });
    }
    cands.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const box of cands) {
      if (!kept.some((k) => k.cls === box.cls && overlap(k, box) > IOU)) kept.push(box);
      if (kept.length >= 300) break;
    }
    return kept;
  }

  return { infer, decode, preload: session, IOU };
})();
