import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as ort from "../vendor/onnxruntime-web/ort.min.mjs";
import { normalizeModelProbabilities } from "../plant-model.mjs";

test("the checked-in ONNX model runs and its probabilities are not softmaxed twice", async () => {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = {
    mjs: new URL("../vendor/onnxruntime-web/ort-wasm-simd-threaded.mjs", import.meta.url).href,
    wasm: new URL("../vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm", import.meta.url).href,
  };
  const parts = await Promise.all([0,1,2,3].map(i => readFile(new URL(`../vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm.part${i}`, import.meta.url))));
  ort.env.wasm.wasmBinary = Buffer.concat(parts);
  assert.equal(ort.env.wasm.wasmBinary.length, 14848852);
  const model = await readFile(new URL("../models/greenguard_best_classifier.onnx", import.meta.url));
  const session = await ort.InferenceSession.create(model, {executionProviders: ["wasm"]});
  const result = await session.run({[session.inputNames[0]]: new ort.Tensor("float32", new Float32Array(3*224*224), [1,3,224,224])});
  const output = result[session.outputNames[0]].data;
  const probabilities = normalizeModelProbabilities(output);
  assert.equal(probabilities.length, 38);
  assert.ok(Math.abs(probabilities.reduce((a,b) => a+b,0) - 1) < 1e-6);
  assert.ok(Math.abs(probabilities[0] - output[0]) < 1e-6);
  assert.throws(() => normalizeModelProbabilities(new Float32Array(38)), /sum/);
  await session.release();
});
