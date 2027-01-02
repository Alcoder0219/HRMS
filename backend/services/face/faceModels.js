/**
 * The face models, pinned by SHA-256. scripts/fetchFaceModels.js downloads
 * them (the Docker build runs it) and the engine refuses a file whose hash does
 * not match, so a swapped or truncated model can never run silently.
 *
 *   YuNet (face detection)        OpenCV Zoo, MIT licence
 *   SFace (face recognition)      OpenCV Zoo, Apache-2.0 licence
 *   MiniFASNet V2 / V1SE          Silent-Face-Anti-Spoofing (Minivision),
 *   (passive anti-spoofing)       Apache-2.0; ONNX export by yakhyo/face-anti-spoofing
 */
export const FACE_MODELS = {
  detector: {
    file: 'face_detection_yunet_2023mar.onnx',
    url: 'https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx',
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
  },
  recognizer: {
    file: 'face_recognition_sface_2021dec.onnx',
    url: 'https://huggingface.co/opencv/face_recognition_sface/resolve/main/face_recognition_sface_2021dec.onnx',
    sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
  },
  spoofV2: {
    file: 'MiniFASNetV2.onnx',
    url: 'https://github.com/yakhyo/face-anti-spoofing/releases/download/weights/MiniFASNetV2.onnx',
    sha256: 'b32929adc2d9c34b9486f8c4c7bc97c1b69bc0ea9befefc380e4faae4e463907',
    scale: 2.7,
  },
  spoofV1SE: {
    file: 'MiniFASNetV1SE.onnx',
    url: 'https://github.com/yakhyo/face-anti-spoofing/releases/download/weights/MiniFASNetV1SE.onnx',
    sha256: 'ebab7f90c7833fbccd46d3a555410e78d969db5438e169b6524be444862b3676',
    scale: 4.0,
  },
};

/** Stored with each template: a template is only comparable with its own model. */
export const TEMPLATE_MODEL_VERSION = 'sface-2021dec';

export default { FACE_MODELS, TEMPLATE_MODEL_VERSION };
