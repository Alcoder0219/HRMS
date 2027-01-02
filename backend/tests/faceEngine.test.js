import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The face engine's arithmetic and encryption, and -- when the models are
 * installed (`npm run face:models`) -- the real ONNX models loading and
 * running on the CPU.
 */

Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/unused',
  JWT_ACCESS_SECRET: 'test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret',
  LOG_TO_FILE: 'false',
  LOG_LEVEL: 'error',
});

const geometry = (await import('../helpers/faceGeometry.helper.js')).default;
const crypto = (await import('../helpers/faceCrypto.helper.js')).default;
const { default: env } = await import('../config/env.js');
const { FACE_MODELS } = await import('../services/face/faceModels.js');

const close = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;

describe('face geometry', () => {
  test('the similarity transform recovers a known rotation, scale and shift', () => {
    const angle = 0.3;
    const scale = 1.7;
    const [tx, ty] = [12, -5];
    const a = scale * Math.cos(angle);
    const b = scale * Math.sin(angle);
    const source = [[10, 10], [50, 12], [30, 40], [15, 60], [45, 62]];
    const target = source.map(([x, y]) => [a * x - b * y + tx, b * x + a * y + ty]);

    const [ra, rb, rtx, rty] = geometry.similarityTransform(source, target);
    assert.ok(close(ra, a) && close(rb, b) && close(rtx, tx) && close(rty, ty));
  });

  test('yaw: 0 facing the camera, positive when the person turns to their left', () => {
    const face = (noseX) => [[100, 100], [200, 100], [noseX, 150], [110, 200], [190, 200]];
    assert.ok(close(geometry.yawOf(face(150)), 0));
    assert.ok(geometry.yawOf(face(185)) > 0.3, 'nose toward the image right = person\'s left');
    assert.ok(geometry.yawOf(face(115)) < -0.3);
  });

  test('YuNet decoding places a box and landmarks from cell offsets; NMS keeps the best', () => {
    const size = 64;
    const outputs = {};
    for (const stride of [8, 16, 32]) {
      const cells = (size / stride) ** 2;
      outputs[`cls_${stride}`] = new Float32Array(cells);
      outputs[`obj_${stride}`] = new Float32Array(cells);
      outputs[`bbox_${stride}`] = new Float32Array(cells * 4);
      outputs[`kps_${stride}`] = new Float32Array(cells * 10);
    }
    // Stride 8, row 2, col 3: centre (3.5, 2.5) cells -> (28, 20) px; size e^1 * 8.
    const index = 2 * 8 + 3;
    outputs.cls_8[index] = 0.9;
    outputs.obj_8[index] = 0.9;
    outputs.bbox_8.set([0.5, 0.5, 1, 1], index * 4);
    outputs.kps_8.set([0, 0, 1, 0, 0.5, 0.5, 0, 1, 1, 1], index * 10);
    // A weaker overlapping duplicate.
    outputs.cls_8[index + 1] = 0.8;
    outputs.obj_8[index + 1] = 0.8;
    outputs.bbox_8.set([-0.5, 0.5, 1, 1], (index + 1) * 4);

    const faces = geometry.nonMaxSuppression(geometry.decodeYunet(outputs, size, 0.5));
    assert.equal(faces.length, 1);
    const [face] = faces;
    assert.ok(close(face.score, 0.9, 1e-6));
    const side = Math.E * 8;
    assert.ok(close(face.box[0], 28 - side / 2, 1e-4) && close(face.box[1], 20 - side / 2, 1e-4));
    assert.deepEqual(face.landmarks[0], [24, 16]);
    assert.deepEqual(face.landmarks[2], [28, 20]);
  });

  test('embeddings: normalised, cosine, mean and best match', () => {
    const a = geometry.l2normalize([3, 4]);
    assert.ok(close(Math.hypot(...a), 1));
    assert.ok(close(geometry.cosine(a, a), 1));
    const mean = geometry.meanEmbedding([geometry.l2normalize([1, 0]), geometry.l2normalize([0, 1])]);
    assert.ok(close(mean[0], Math.SQRT1_2) && close(mean[1], Math.SQRT1_2));
    assert.ok(close(geometry.bestSimilarity([1, 0], [[0, 1], [1, 0]]), 1));
  });

  test('letterbox scales the long side to the detector size and pads the rest black', () => {
    const image = { width: 4, height: 2, data: new Uint8Array(4 * 2 * 4).fill(200) };
    const { tensor, scale } = geometry.letterbox(image, 8);
    assert.equal(scale, 2);
    const plane = 64;
    assert.equal(tensor[0], 200, 'drawn area');
    assert.equal(tensor[7 * 8], 0, 'padding below the image');
    assert.equal(tensor.length, plane * 3);
  });
});

describe('face template encryption', () => {
  test('templates round-trip and are not stored in clear', () => {
    const embeddings = [geometry.l2normalize(Array.from({ length: 128 }, (_, i) => Math.sin(i))), geometry.l2normalize(Array.from({ length: 128 }, (_, i) => Math.cos(i)))];
    const sealed = crypto.sealEmbeddings(embeddings);
    assert.equal(sealed.keyVersion, 1);
    const opened = crypto.openEmbeddings(sealed);
    assert.equal(opened.length, 2);
    opened.forEach((vector, i) => vector.forEach((value, j) => assert.ok(close(value, embeddings[i][j], 1e-6))));

    const clear = Buffer.from(new Float32Array(embeddings[0]).buffer).toString('base64');
    assert.ok(!sealed.data.includes(clear.slice(0, 24)));
    assert.notEqual(crypto.sealEmbeddings(embeddings).iv, sealed.iv, 'a fresh IV each time');
  });

  test('a tampered template fails to open rather than matching someone', () => {
    const sealed = crypto.sealEmbeddings([[1, 0, 0]]);
    const bytes = Buffer.from(sealed.data, 'base64');
    bytes[5] ^= 0xff;
    assert.throws(() => crypto.openEmbeddings({ ...sealed, data: bytes.toString('base64') }));
  });

  test('the template key: base64 or hex, 32 bytes; anything else is refused with a reason and no value', async () => {
    const nodeCrypto = await import('node:crypto');
    const bytes = nodeCrypto.randomBytes(32);
    for (const good of [bytes.toString('base64'), `${bytes.toString('base64')}\n`, `"${bytes.toString('base64')}"`, bytes.toString('base64url'), bytes.toString('hex'), bytes.toString('hex').toUpperCase()]) {
      assert.ok(crypto.parseTemplateKey(good).key?.equals(bytes), `accepted: ${good.length} chars`);
    }
    const passphrase = 'Amsons-Face-Template-Key-2027-xx';
    for (const bad of ['', '   ', passphrase, nodeCrypto.randomBytes(16).toString('base64'), nodeCrypto.randomBytes(48).toString('base64'), nodeCrypto.randomBytes(31).toString('hex')]) {
      const { key, error } = crypto.parseTemplateKey(bad);
      assert.equal(key, undefined);
      assert.match(error, /FACE_TEMPLATE_KEY/);
    }
    assert.ok(!crypto.parseTemplateKey(passphrase).error.includes('Amsons'), 'the reason never quotes the key');
  });

  test('a configured but unusable key makes the module unavailable and sealing a 503, not a crash', async () => {
    const engine = (await import('../services/face/faceEngine.service.js')).default;
    const original = env.face.templateKey;
    try {
      env.face.templateKey = 'Amsons-Face-Template-Key-2027-xx';
      const state = engine.availability();
      assert.equal(state.available, false);
      assert.match(state.reason, /invalid template key/);
      assert.throws(() => engine.assertAvailable(), (error) => error.statusCode === 503 && error.code === 'FACE_UNAVAILABLE');
      assert.throws(() => crypto.sealEmbeddings([[1, 0, 0]]), (error) => error.statusCode === 503 && error.code === 'FACE_UNAVAILABLE');

      env.face.templateKey = (await import('node:crypto')).randomBytes(32).toString('hex');
      assert.equal(crypto.openEmbeddings(crypto.sealEmbeddings([[1, 0, 0]])).length, 1);
    } finally {
      env.face.templateKey = original;
    }
  });
});

const modelsInstalled = Object.values(FACE_MODELS).every((model) => fs.existsSync(path.join(env.face.modelsDir, model.file)));

describe('face models (real ONNX, CPU)', { skip: !modelsInstalled && 'models not installed -- run `npm run face:models`' }, () => {
  test('the pinned models load and run; a blank frame has no face', async () => {
    const jpeg = (await import('jpeg-js')).default;
    const engine = (await import('../services/face/faceEngine.service.js')).default;
    assert.equal(engine.availability().available, true);

    const width = 480;
    const height = 640;
    const data = Buffer.alloc(width * height * 4, 128);
    const frame = Buffer.from(jpeg.encode({ width, height, data }, 80).data);
    const image = engine.decodeFrame(frame);
    assert.equal(image.width, width);
    assert.deepEqual(await engine.detectFaces(image), []);

    // Recognition and anti-spoofing run and give well-formed output on a box.
    const face = { box: [140, 200, 200, 200], score: 1, landmarks: [[200, 280], [280, 280], [240, 320], [210, 360], [270, 360]] };
    const vector = await engine.embedding(image, face);
    assert.equal(vector.length, 128);
    assert.ok(close(Math.hypot(...vector), 1, 1e-4));
    const live = await engine.livenessScore(image, face);
    assert.ok(live >= 0 && live <= 1);

    // The registration's last steps on a real decoded frame: the review photo
    // is a JPEG, and it and the template seal.
    const photo = engine.reviewPhoto(image, face);
    assert.ok(Buffer.isBuffer(photo) && photo[0] === 0xff && photo[1] === 0xd8, 'a JPEG');
    assert.ok(crypto.open(crypto.seal(photo)).equals(photo));
    assert.equal(crypto.openEmbeddings(crypto.sealEmbeddings([vector, vector]))[0].length, 128);
  });

  test('frames that are not reasonable JPEGs are refused before decoding', async () => {
    const engine = (await import('../services/face/faceEngine.service.js')).default;
    assert.throws(() => engine.decodeFrame(Buffer.from('not an image at all, just text padding'.repeat(5))), /not a JPEG/);
    assert.throws(() => engine.decodeFrame(Buffer.alloc(500 * 1024, 0xff)), /too large/);
  });
});
