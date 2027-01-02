/**
 * Image and geometry arithmetic for face recognition -- no models, no I/O.
 *
 * Images here are `{ width, height, data }` with `data` an RGBA byte array, as
 * jpeg-js decodes them. Every function is pure, so the engine's maths can be
 * tested without loading a neural network.
 */

/* ------------------------------------------------------------- sampling -- */

/** Bilinear sample of one channel at a fractional position, edge-clamped. */
const sample = (image, x, y, channel) => {
  const { width, height, data } = image;
  const cx = Math.min(Math.max(x, 0), width - 1);
  const cy = Math.min(Math.max(y, 0), height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const at = (px, py) => data[(py * width + px) * 4 + channel];
  const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
  const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
  return top * (1 - fy) + bottom * fy;
};

/**
 * Fills a planar NCHW float tensor of `size` from a source-coordinate mapping.
 * `order` is 'BGR' or 'RGB'; values stay 0-255, which is what these models take.
 * A mapping returning null leaves the pixel black (letterbox padding).
 */
const toTensor = (image, outWidth, outHeight, mapXY, order) => {
  const plane = outWidth * outHeight;
  const tensor = new Float32Array(plane * 3);
  const channels = order === 'BGR' ? [2, 1, 0] : [0, 1, 2];

  for (let v = 0; v < outHeight; v += 1) {
    for (let u = 0; u < outWidth; u += 1) {
      const source = mapXY(u, v);
      if (!source) continue;
      const offset = v * outWidth + u;
      tensor[offset] = sample(image, source[0], source[1], channels[0]);
      tensor[plane + offset] = sample(image, source[0], source[1], channels[1]);
      tensor[2 * plane + offset] = sample(image, source[0], source[1], channels[2]);
    }
  }

  return tensor;
};

/* -------------------------------------------------------------- detection -- */

/**
 * Scales an image into a square detector input, top-left aligned, padded black.
 * Returns the tensor and the factor that maps detector coordinates back.
 */
export const letterbox = (image, size) => {
  const scale = size / Math.max(image.width, image.height);
  const drawnWidth = image.width * scale;
  const drawnHeight = image.height * scale;

  const tensor = toTensor(
    image,
    size,
    size,
    (u, v) => (u < drawnWidth && v < drawnHeight ? [(u + 0.5) / scale - 0.5, (v + 0.5) / scale - 0.5] : null),
    'BGR',
  );

  return { tensor, scale };
};

const clamp01 = (value) => Math.min(Math.max(value, 0), 1);

/**
 * Decodes YuNet (2023mar) outputs into faces in detector coordinates.
 *
 * Per stride the model gives a class score, an objectness score, a box as
 * offsets from the cell plus log-size, and five landmarks as cell offsets.
 * Landmark order: right eye, left eye, nose tip, right and left mouth corner
 * -- "right" meaning the person's right, which is the image's left.
 */
export const decodeYunet = (outputs, inputSize, threshold) => {
  const faces = [];

  [8, 16, 32].forEach((stride) => {
    const cls = outputs[`cls_${stride}`];
    const obj = outputs[`obj_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    const kps = outputs[`kps_${stride}`];
    const cols = inputSize / stride;
    const rows = inputSize / stride;

    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const index = r * cols + c;
        const score = Math.sqrt(clamp01(cls[index]) * clamp01(obj[index]));
        if (score < threshold) continue;

        const cx = (c + bbox[index * 4]) * stride;
        const cy = (r + bbox[index * 4 + 1]) * stride;
        const w = Math.exp(bbox[index * 4 + 2]) * stride;
        const h = Math.exp(bbox[index * 4 + 3]) * stride;

        const landmarks = [];
        for (let n = 0; n < 5; n += 1) {
          landmarks.push([(kps[index * 10 + 2 * n] + c) * stride, (kps[index * 10 + 2 * n + 1] + r) * stride]);
        }

        faces.push({ box: [cx - w / 2, cy - h / 2, w, h], score, landmarks });
      }
    }
  });

  return faces;
};

const iou = (a, b) => {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a[2] * a[3] + b[2] * b[3] - overlap;
  return union > 0 ? overlap / union : 0;
};

/** Greedy non-maximum suppression, highest score first. */
export const nonMaxSuppression = (faces, threshold = 0.3) => {
  const kept = [];
  [...faces]
    .sort((a, b) => b.score - a.score)
    .forEach((face) => {
      if (kept.every((other) => iou(face.box, other.box) < threshold)) kept.push(face);
    });
  return kept;
};

/** Maps a face from detector coordinates back to the source image. */
export const unscaleFace = (face, scale) => ({
  score: face.score,
  box: face.box.map((value) => value / scale),
  landmarks: face.landmarks.map(([x, y]) => [x / scale, y / scale]),
});

/* -------------------------------------------------------------- alignment -- */

/** Where SFace expects the five landmarks in its 112x112 input. */
export const SFACE_TEMPLATE = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

/**
 * Least-squares similarity transform (rotation, uniform scale, translation)
 * taking `src` points onto `dst`. Returns [a, b, tx, ty] for
 *   x' = a*x - b*y + tx,   y' = b*x + a*y + ty.
 */
export const similarityTransform = (src, dst) => {
  const n = src.length;
  const mean = (points, axis) => points.reduce((sum, point) => sum + point[axis], 0) / n;
  const [sx, sy, dx, dy] = [mean(src, 0), mean(src, 1), mean(dst, 0), mean(dst, 1)];

  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (let i = 0; i < n; i += 1) {
    const xs = src[i][0] - sx;
    const ys = src[i][1] - sy;
    const xd = dst[i][0] - dx;
    const yd = dst[i][1] - dy;
    dot += xs * xd + ys * yd;
    cross += xs * yd - ys * xd;
    norm += xs * xs + ys * ys;
  }

  const a = dot / norm;
  const b = cross / norm;
  return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)];
};

/** The 112x112 RGB tensor SFace takes, aligned on the five landmarks. */
export const alignedFaceTensor = (image, landmarks) => {
  const [a, b, tx, ty] = similarityTransform(landmarks, SFACE_TEMPLATE);
  const det = a * a + b * b;

  // Inverse mapping: output pixel -> source position.
  return toTensor(
    image,
    112,
    112,
    (u, v) => {
      const px = u - tx;
      const py = v - ty;
      return [(a * px + b * py) / det, (-b * px + a * py) / det];
    },
    'RGB',
  );
};

/* ----------------------------------------------------------- anti-spoof -- */

/**
 * The anti-spoofing crop: the face box enlarged `scale` times about its centre
 * (capped to fit the image), resized to `size`, BGR. Context around the face --
 * a phone bezel, a paper edge, screen moire -- is what these models read.
 */
export const spoofCropTensor = (image, box, scale, size = 80) => {
  const [x, y, w, h] = box;
  const fit = Math.min((image.height - 1) / h, (image.width - 1) / w, scale);
  const newW = w * fit;
  const newH = h * fit;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const x1 = Math.max(0, Math.trunc(cx - newW / 2));
  const y1 = Math.max(0, Math.trunc(cy - newH / 2));
  const x2 = Math.min(image.width - 1, Math.trunc(cx + newW / 2));
  const y2 = Math.min(image.height - 1, Math.trunc(cy + newH / 2));
  const cropW = x2 - x1 + 1;
  const cropH = y2 - y1 + 1;

  return toTensor(
    image,
    size,
    size,
    (u, v) => [x1 + ((u + 0.5) * cropW) / size - 0.5, y1 + ((v + 0.5) * cropH) / size - 0.5],
    'BGR',
  );
};

export const softmax = (logits) => {
  const max = Math.max(...logits);
  const exps = logits.map((value) => Math.exp(value - max));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
};

/* -------------------------------------------------------------- pose/crop -- */

/**
 * Head yaw from the landmarks, as where the nose sits between the eyes:
 * 0 looking straight at the camera, positive when the person turns to THEIR
 * left, negative to their right. The frames are the camera's own, unmirrored.
 */
export const yawOf = (landmarks) => {
  const [rightEye, leftEye, nose] = landmarks;
  const span = leftEye[0] - rightEye[0];
  if (Math.abs(span) < 1e-6) return 0;
  return (nose[0] - rightEye[0]) / span - 0.5;
};

/** A square crop around the face, for the approver's review photo. */
export const cropFace = (image, box, { margin = 1.6, size = 160 } = {}) => {
  const [x, y, w, h] = box;
  const side = Math.max(w, h) * margin;
  const left = x + w / 2 - side / 2;
  const top = y + h / 2 - side / 2;
  const data = new Uint8Array(size * size * 4);

  for (let v = 0; v < size; v += 1) {
    for (let u = 0; u < size; u += 1) {
      const sx = left + ((u + 0.5) * side) / size - 0.5;
      const sy = top + ((v + 0.5) * side) / size - 0.5;
      const offset = (v * size + u) * 4;
      for (let channel = 0; channel < 3; channel += 1) data[offset + channel] = sample(image, sx, sy, channel);
      data[offset + 3] = 255;
    }
  }

  return { width: size, height: size, data };
};

/* ------------------------------------------------------------- embeddings -- */

export const l2normalize = (vector) => {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return Array.from(vector, (value) => value / norm);
};

/** Cosine similarity of two L2-normalised vectors. */
export const cosine = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
};

/** The mean of normalised vectors, renormalised -- one probe from several frames. */
export const meanEmbedding = (vectors) => {
  const mean = new Array(vectors[0].length).fill(0);
  vectors.forEach((vector) => vector.forEach((value, i) => (mean[i] += value)));
  return l2normalize(mean);
};

/** Best similarity between a probe and any of a template's embeddings. */
export const bestSimilarity = (probe, embeddings) =>
  embeddings.reduce((best, embedding) => Math.max(best, cosine(probe, embedding)), -1);

export default {
  letterbox,
  decodeYunet,
  nonMaxSuppression,
  unscaleFace,
  similarityTransform,
  alignedFaceTensor,
  spoofCropTensor,
  softmax,
  yawOf,
  cropFace,
  l2normalize,
  cosine,
  meanEmbedding,
  bestSimilarity,
  SFACE_TEMPLATE,
};
