#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Enlarge a low-resolution clip before it is turned into the scroll film.

AI video tools usually export 1280x720, which looks soft stretched over a large or high-density
screen. This script enlarges every frame with Real-ESRGAN ("general-x4v3", the small, fast model)
and writes them as PNGs that scripts/build-scroll-film.mjs can read directly:

    python3 scripts/upscale-frames.py clip.mp4 upscaled/ --end 222
    npm run film -- "upscaled/%03d.png" --focus=0.6
    python3 scripts/build-film-flow.py

Setup (once):

    pip install numpy onnx onnxruntime pillow
    # the two weight files, from https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0
    #   realesr-general-x4v3.pth   realesr-general-wdn-x4v3.pth
    # put them next to each other and pass the folder with --weights (default: ./weights)

It runs on the CPU through ONNX Runtime (no PyTorch, no GPU needed): roughly 8 s per 720p frame on
four cores. It needs ffmpeg on the PATH to read the clip. Re-running continues where it stopped.

Options
    --start / --end   first and last frame to keep (0-based, inclusive)
    --width           output width in px (default 2560 - twice a 720p clip; height follows)
    --denoise         0..1, how much of the model's smoothing to keep (default 0.5; lower keeps
                      more of the original grain and fine texture)
"""
import argparse
import collections
import os
import pickle
import subprocess
import tempfile
import time
import zipfile

import numpy as np


def load_weights(path):
    """Read a PyTorch state dict as numpy arrays, allowing only the classes a state dict needs."""
    zf = zipfile.ZipFile(path)
    pkl = next(n for n in zf.namelist() if n.endswith('data.pkl'))
    root = pkl[: -len('data.pkl')]
    dtypes = {'FloatStorage': np.float32, 'HalfStorage': np.float16, 'DoubleStorage': np.float64}

    def rebuild(storage, offset, size, stride, *rest):
        n = int(np.prod(size)) if len(size) else 1
        return storage[offset : offset + n].reshape(size).astype(np.float32)

    class Loader(pickle.Unpickler):
        def find_class(self, module, name):
            if (module, name) == ('collections', 'OrderedDict'):
                return collections.OrderedDict
            if (module, name) == ('torch._utils', '_rebuild_tensor_v2'):
                return rebuild
            if module == 'torch' and name in dtypes:
                return name
            raise pickle.UnpicklingError(f'refusing to load {module}.{name}')

        def persistent_load(self, pid):
            _, storage, key, _, _ = pid
            return np.frombuffer(zf.read(f'{root}data/{key}'), dtype=dtypes[storage])

    obj = Loader(zf.open(pkl)).load()
    return obj.get('params_ema') or obj.get('params') or obj


def build_model(weights_dir, denoise, out):
    """SRVGGNetCompact as an ONNX graph: a stack of 3x3 convolutions + PReLU, then a 4x pixel shuffle
    added to the nearest-neighbour enlargement of the input."""
    import onnx
    from onnx import TensorProto as T, helper as h, numpy_helper as nh

    a = load_weights(os.path.join(weights_dir, 'realesr-general-x4v3.pth'))
    b = load_weights(os.path.join(weights_dir, 'realesr-general-wdn-x4v3.pth'))
    w = {k: (denoise * a[k] + (1 - denoise) * b[k]).astype(np.float32) for k in a}
    nodes, inits, cur = [], [], 'x'
    for i in sorted({int(k.split('.')[1]) for k in w}):
        if f'body.{i}.bias' in w:  # convolution
            inits += [nh.from_array(w[f'body.{i}.weight'], f'w{i}'), nh.from_array(w[f'body.{i}.bias'], f'b{i}')]
            nodes.append(h.make_node('Conv', [cur, f'w{i}', f'b{i}'], [f't{i}'], kernel_shape=[3, 3], pads=[1, 1, 1, 1]))
        else:  # PReLU, one slope per channel
            inits.append(nh.from_array(w[f'body.{i}.weight'].reshape(-1, 1, 1), f'p{i}'))
            nodes.append(h.make_node('PRelu', [cur, f'p{i}'], [f't{i}']))
        cur = f't{i}'
    inits.append(nh.from_array(np.array([1, 1, 4, 4], np.float32), 'scales'))
    nodes += [
        h.make_node('DepthToSpace', [cur], ['shuffled'], blocksize=4, mode='CRD'),
        h.make_node('Resize', ['x', '', 'scales'], ['base'], mode='nearest', coordinate_transformation_mode='asymmetric', nearest_mode='floor'),
        h.make_node('Add', ['shuffled', 'base'], ['y']),
    ]
    graph = h.make_graph(nodes, 'srvgg', [h.make_tensor_value_info('x', T.FLOAT, [1, 3, 'h', 'w'])], [h.make_tensor_value_info('y', T.FLOAT, [1, 3, 'H', 'W'])], inits)
    model = h.make_model(graph, opset_imports=[h.make_opsetid('', 17)])
    model.ir_version = 9
    onnx.checker.check_model(model)
    onnx.save(model, out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('video')
    ap.add_argument('out_dir')
    ap.add_argument('--weights', default='weights')
    ap.add_argument('--start', type=int, default=0)
    ap.add_argument('--end', type=int, default=10**9)
    ap.add_argument('--width', type=int, default=2560)
    ap.add_argument('--denoise', type=float, default=0.5)
    args = ap.parse_args()

    import onnxruntime as ort
    from PIL import Image

    os.makedirs(args.out_dir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        # 1. Source frames as PNG. `format=rgb24` converts with the clip's own colour matrix.
        src = os.path.join(tmp, 'src')
        os.makedirs(src)
        select = f"select='between(n\\,{args.start}\\,{args.end})',format=rgb24"
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', args.video, '-vf', select, '-fps_mode', 'passthrough', '-start_number', '0', os.path.join(src, '%03d.png')], check=True)
        names = sorted(os.listdir(src))

        # 2. The model.
        model = os.path.join(tmp, 'model.onnx')
        build_model(args.weights, args.denoise, model)
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = os.cpu_count()
        session = ort.InferenceSession(model, opts, providers=['CPUExecutionProvider'])

        # 3. Enlarge 4x, then scale down to the requested width (cleaner than a direct 2x).
        for n in names:
            out = os.path.join(args.out_dir, n)
            if os.path.exists(out):
                continue
            t = time.time()
            image = Image.open(os.path.join(src, n)).convert('RGB')
            x = np.asarray(image, np.float32) / 255.0
            y = session.run(None, {'x': x.transpose(2, 0, 1)[None]})[0][0]
            y = (np.clip(y, 0, 1) * 255.0 + 0.5).astype(np.uint8).transpose(1, 2, 0)
            height = round(args.width * image.height / image.width / 2) * 2
            Image.fromarray(y).resize((args.width, height), Image.LANCZOS).save(out + '.part.png', compress_level=1)
            os.replace(out + '.part.png', out)
            print(f'{n}  {time.time() - t:.1f}s', flush=True)


if __name__ == '__main__':
    main()
